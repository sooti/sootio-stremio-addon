/**
 * FlareSolverr Manager
 * Provides global rate limiting, circuit breaker, and overload protection for FlareSolverr
 */

import axios from 'axios';
import * as config from '../config.js';

// Configuration
const FLARESOLVERR_URL = config.FLARESOLVERR_URL || process.env.FLARESOLVERR_URL || '';
// Default proxy for all solves. Cloudflare hard-challenges this host's datacenter IP
// (0% solve rate); routing through the rotating residential proxy clears them instantly.
const FLARESOLVERR_PROXY_URL = config.FLARESOLVERR_PROXY_URL || process.env.FLARESOLVERR_PROXY_URL || '';
const CONFIGURED_MAX_CONCURRENT = parseInt(process.env.FLARESOLVERR_MAX_CONCURRENT, 10) || 2; // Reduced from 3
// The solver (trawl) has a fixed browser pool shared by EVERY cluster worker; it answers
// 429 (PoolExhaustedError) once all browsers are busy past its acquire timeout. This
// manager's limit is per worker, so cap it to the worker's fair share of the pool:
// 4 workers x 2 slots = 8 concurrent solves against a 5-browser pool guarantees 429s.
// FLARESOLVERR_POOL_SIZE=0 disables the clamp.
const SOLVER_POOL_SIZE = parseInt(process.env.FLARESOLVERR_POOL_SIZE ?? '5', 10);
const WORKER_COUNT = Math.max(1, parseInt(process.env.MAX_WORKERS, 10) || 1);
export function computeMaxConcurrent(configured, poolSize, workers) {
    if (!(poolSize > 0)) return configured;
    return Math.max(1, Math.min(configured, Math.floor(poolSize / Math.max(1, workers))));
}
const MAX_CONCURRENT = computeMaxConcurrent(CONFIGURED_MAX_CONCURRENT, SOLVER_POOL_SIZE, WORKER_COUNT);
if (MAX_CONCURRENT !== CONFIGURED_MAX_CONCURRENT) {
    console.error(`[FlareSolverr Manager] Per-worker concurrency clamped ${CONFIGURED_MAX_CONCURRENT} -> ${MAX_CONCURRENT} (solver pool ${SOLVER_POOL_SIZE} / ${WORKER_COUNT} workers)`);
}
// Negative cache for solver 429s: back off (exponentially, capped) instead of letting
// every queued caller immediately fire another request into an exhausted pool.
const BUSY_BACKOFF_BASE_MS = parseInt(process.env.FLARESOLVERR_BUSY_BACKOFF_MS, 10) || 5000;
const BUSY_BACKOFF_MAX_MS = parseInt(process.env.FLARESOLVERR_BUSY_BACKOFF_MAX_MS, 10) || 60000;
const QUEUE_MAX_DEPTH = parseInt(process.env.FLARESOLVERR_QUEUE_MAX_DEPTH, 10) || 10; // Reduced from 30
const CIRCUIT_BREAKER_THRESHOLD = parseInt(process.env.FLARESOLVERR_CIRCUIT_THRESHOLD, 10) || 3; // Reduced from 10
const CIRCUIT_BREAKER_RESET_MS = parseInt(process.env.FLARESOLVERR_CIRCUIT_RESET_MS, 10) || 120000; // Increased from 60s
const TIMEOUT_THRESHOLD_MS = parseInt(process.env.FLARESOLVERR_TIMEOUT_THRESHOLD_MS, 10) || 30000; // Consider slow if >30s

// Per-IP rate limiting
const PER_IP_HOURLY_LIMIT = parseInt(process.env.FLARESOLVERR_PER_IP_HOURLY_LIMIT, 10) || 30; // Max FlareSolverr requests per IP per hour
const IP_TRACKING_WINDOW_MS = 60 * 60 * 1000; // 1 hour window
const DIRECT_FIRST_DOMAINS = new Set([
    'hubcloud.foo', 'hubcloud.fyi', 'hubcloud.one', 'hubcloud.lol',
    'hubdrive.dad', 'hubdrive.co', 'hubcdn.fans'
]);

/**
 * Hosts that answer with an interactive Cloudflare Turnstile widget and wedge the solver.
 *
 * Verified live 2026-12: one `request.get` against vik1ngf1le.online took 66s (the solver
 * overran the 60s maxTimeout) and left `/health` reporting 5/5 browsers busy *permanently* —
 * every later solve then gets HTTP 429 until trawl is restarted. The same pages drive
 * driveseed.org / driveleech.net (their instant-download now POSTs an `action_token` that
 * only a completed Turnstile produces) and cdn.video-plex.xyz.
 *
 * Since trawl holds the browsers for the whole cluster, letting one of these through costs
 * every other provider its solver. Failing fast here keeps the pool usable for the hosts the
 * solver *can* clear (ouo.io, viewcrate, moviesmod-style managed challenges).
 * Override with FLARESOLVERR_SKIP_HOSTS (comma-separated; empty string disables the default).
 */
const DEFAULT_SKIP_HOSTS = [
    'driveseed.org',
    'driveleech.net',
    'vik1ngf1le.online',
    'vikingfile.com',
    'cdn.video-plex.xyz',
    // Verified 2026-12 (1h of logs): 23 of 26 solver calls were these two hosts and every
    // one was a 35s timeout — 0 successes. Each attempt also parks a trawl browser, which is
    // what turns a wedged pool into "Server busy" for every other provider. moviesmod.army
    // now answers with an IIS default page; moviesleech.bar never clears its challenge.
    // vadapav.mov search is Cloudflare-gated too and its playback goes through the byte relay.
    'moviesmod.army',
    'moviesleech.bar',
    'vadapav.mov'
];
const SKIP_HOSTS = (process.env.FLARESOLVERR_SKIP_HOSTS === undefined
    ? DEFAULT_SKIP_HOSTS
    : String(process.env.FLARESOLVERR_SKIP_HOSTS).split(','))
    .map(host => host.trim().toLowerCase())
    .filter(Boolean);

/**
 * True when `url` belongs to a host that poisons the solver (see DEFAULT_SKIP_HOSTS).
 * Subdomains are matched too (`x.driveseed.org`).
 */
export function isTurnstileTrapHost(url, skipHosts = SKIP_HOSTS) {
    let hostname = '';
    try {
        hostname = new URL(url).hostname.toLowerCase();
    } catch {
        return false;
    }
    return skipHosts.some(host => hostname === host || hostname.endsWith(`.${host}`));
}

// State
let activeCalls = 0;
const pendingQueue = [];
let circuitFailures = 0;
let circuitOpenedAt = null;
let lastQueueWarningTime = 0;
let consecutiveSlowResponses = 0;
let lastResponseTime = 0;
let busyUntil = 0;
let busyStreak = 0;

// Per-IP request tracking: Map<ip, { count: number, windowStart: number }>
const ipRequestCounts = new Map();
let lastIpCleanup = Date.now();

// Domain-level cookie cache (shared across all extraction calls)
const domainCookieCache = new Map(); // domain -> { cookies, userAgent, timestamp, directAccessOk }
const COOKIE_CACHE_TTL = parseInt(process.env.FLARESOLVERR_COOKIE_TTL_MS, 10) || 30 * 60 * 1000; // 30 minutes

// Metrics
const metrics = {
    totalCalls: 0,
    directSuccesses: 0,
    flaresolverrCalls: 0,
    flaresolverrSuccesses: 0,
    flaresolverrFailures: 0,
    circuitBreakerTrips: 0,
    busyBackoffs: 0,
    busyRejections: 0,
    queueOverflows: 0,
    cacheHits: 0
};

/**
 * Get the current queue depth and load status
 */
export function getStatus() {
    return {
        activeCalls,
        queueDepth: pendingQueue.length,
        circuitOpen: isCircuitOpen(),
        solverBusyForMs: Math.max(0, busyUntil - Date.now()),
        maxConcurrent: MAX_CONCURRENT,
        metrics: { ...metrics }
    };
}

/**
 * Check if FlareSolverr is available and not overloaded
 * @param {string} clientIp - Optional client IP for per-IP rate limiting
 */
export function isAvailable(clientIp = null) {
    if (!FLARESOLVERR_URL) return false;
    if (isCircuitOpen()) return false;
    if (isSolverBusy()) return false;
    if (pendingQueue.length >= QUEUE_MAX_DEPTH) return false;
    // Check per-IP limit if IP provided
    if (clientIp && isIpRateLimited(clientIp)) return false;
    return true;
}

/**
 * Check if an IP has exceeded its hourly rate limit
 * @param {string} ip - Client IP address
 * @returns {boolean} True if rate limited
 */
export function isIpRateLimited(ip) {
    if (!ip || PER_IP_HOURLY_LIMIT <= 0) return false;

    cleanupExpiredIpCounts();

    const record = ipRequestCounts.get(ip);
    if (!record) return false;

    const now = Date.now();
    if (now - record.windowStart >= IP_TRACKING_WINDOW_MS) {
        // Window expired, reset
        ipRequestCounts.delete(ip);
        return false;
    }

    return record.count >= PER_IP_HOURLY_LIMIT;
}

/**
 * Record a FlareSolverr request for an IP
 * @param {string} ip - Client IP address
 */
export function recordIpRequest(ip) {
    if (!ip || PER_IP_HOURLY_LIMIT <= 0) return;

    const now = Date.now();
    const record = ipRequestCounts.get(ip);

    if (!record || (now - record.windowStart >= IP_TRACKING_WINDOW_MS)) {
        // New window
        ipRequestCounts.set(ip, { count: 1, windowStart: now });
    } else {
        record.count++;
    }
}

/**
 * Get remaining FlareSolverr requests for an IP in current hour
 * @param {string} ip - Client IP address
 * @returns {number} Remaining requests (-1 if unlimited)
 */
export function getIpRemainingRequests(ip) {
    if (!ip || PER_IP_HOURLY_LIMIT <= 0) return -1;

    const record = ipRequestCounts.get(ip);
    if (!record) return PER_IP_HOURLY_LIMIT;

    const now = Date.now();
    if (now - record.windowStart >= IP_TRACKING_WINDOW_MS) {
        return PER_IP_HOURLY_LIMIT;
    }

    return Math.max(0, PER_IP_HOURLY_LIMIT - record.count);
}

/**
 * Clean up expired IP tracking records (called periodically)
 */
function cleanupExpiredIpCounts() {
    const now = Date.now();
    // Only cleanup every 5 minutes
    if (now - lastIpCleanup < 5 * 60 * 1000) return;
    lastIpCleanup = now;

    for (const [ip, record] of ipRequestCounts.entries()) {
        if (now - record.windowStart >= IP_TRACKING_WINDOW_MS) {
            ipRequestCounts.delete(ip);
        }
    }
}

/**
 * Check if the circuit breaker is open (FlareSolverr failing)
 */
function isCircuitOpen() {
    if (circuitOpenedAt === null) return false;
    const elapsed = Date.now() - circuitOpenedAt;
    if (elapsed > CIRCUIT_BREAKER_RESET_MS) {
        // Reset circuit breaker
        circuitOpenedAt = null;
        circuitFailures = 0;
        console.log('[FlareSolverr Manager] Circuit breaker reset');
        return false;
    }
    return true;
}

/**
 * True while we are backing off after the solver reported its browser pool exhausted.
 */
export function isSolverBusy() {
    return Date.now() < busyUntil;
}

/**
 * True when an axios error / response means "solver at capacity" (HTTP 429 or
 * trawl's PoolExhaustedError message) rather than a real solve failure.
 */
export function isSolverBusyError(error) {
    if (!error) return false;
    if (error.response?.status === 429) return true;
    const msg = String(error.response?.data?.message || error.message || '').toLowerCase();
    return msg.includes('pool exhausted') || msg.includes('poolexhausted');
}

function parseRetryAfterMs(error) {
    const raw = error?.response?.headers?.['retry-after'];
    const secs = parseInt(raw, 10);
    return Number.isFinite(secs) && secs > 0 ? secs * 1000 : 0;
}

/**
 * Record that the solver is at capacity. Does NOT count toward the circuit breaker
 * (capacity is not breakage) but makes acquireSlot()/isAvailable() refuse for a
 * short, exponentially growing window so callers stop hammering the shared pool.
 * @param {number} retryAfterMs - Optional server-provided Retry-After in ms
 * @returns {number} backoff applied in ms
 */
export function reportBusy(retryAfterMs = 0) {
    busyStreak++;
    const backoff = Math.min(BUSY_BACKOFF_MAX_MS, BUSY_BACKOFF_BASE_MS * 2 ** (busyStreak - 1));
    const applied = Math.min(BUSY_BACKOFF_MAX_MS, Math.max(backoff, retryAfterMs || 0));
    busyUntil = Math.max(busyUntil, Date.now() + applied);
    metrics.busyBackoffs++;
    console.warn(`[FlareSolverr Manager] Solver busy (429/pool exhausted), backing off ${applied}ms (streak ${busyStreak})`);
    return applied;
}

/**
 * Record a FlareSolverr failure
 */
function recordFailure() {
    circuitFailures++;
    if (circuitFailures >= CIRCUIT_BREAKER_THRESHOLD) {
        circuitOpenedAt = Date.now();
        metrics.circuitBreakerTrips++;
        console.warn(`[FlareSolverr Manager] Circuit breaker OPENED after ${circuitFailures} failures`);
    }
}

/**
 * Record a FlareSolverr success (resets failure counter)
 */
function recordSuccess() {
    circuitFailures = Math.max(0, circuitFailures - 1);
    busyStreak = 0;
    consecutiveSlowResponses = 0;
}

/**
 * Record a slow response (may trip circuit breaker)
 */
function recordSlowResponse(durationMs) {
    lastResponseTime = durationMs;
    if (durationMs > TIMEOUT_THRESHOLD_MS) {
        consecutiveSlowResponses++;
        console.warn(`[FlareSolverr Manager] Slow response: ${durationMs}ms (consecutive: ${consecutiveSlowResponses})`);
        if (consecutiveSlowResponses >= CIRCUIT_BREAKER_THRESHOLD) {
            circuitOpenedAt = Date.now();
            metrics.circuitBreakerTrips++;
            console.warn(`[FlareSolverr Manager] Circuit breaker OPENED due to slow responses`);
        }
    } else {
        consecutiveSlowResponses = Math.max(0, consecutiveSlowResponses - 1);
    }
}

/**
 * Public function to record a failure from external code
 */
export function reportFailure() {
    recordFailure();
}

/**
 * Public function to record a timeout from external code
 */
export function reportTimeout() {
    consecutiveSlowResponses++;
    recordFailure();
    console.warn(`[FlareSolverr Manager] Timeout reported (consecutive: ${consecutiveSlowResponses}, failures: ${circuitFailures})`);
}

/**
 * Get cached cookies for a domain
 * @param {string} domain - Domain to get cookies for
 * @returns {{ cookies: string, userAgent: string, directAccessOk: boolean } | null}
 */
export function getCachedCookies(domain) {
    const cached = domainCookieCache.get(domain);
    if (!cached) return null;

    // Check TTL
    if (Date.now() - cached.timestamp > COOKIE_CACHE_TTL) {
        domainCookieCache.delete(domain);
        return null;
    }

    metrics.cacheHits++;
    return cached;
}

/**
 * Cache cookies for a domain
 * @param {string} domain - Domain to cache cookies for
 * @param {string} cookies - Cookie string
 * @param {string} userAgent - User agent string
 * @param {boolean} directAccessOk - Whether direct access worked (no FlareSolverr needed)
 */
export function cacheCookies(domain, cookies, userAgent, directAccessOk = false) {
    domainCookieCache.set(domain, {
        cookies,
        userAgent,
        timestamp: Date.now(),
        directAccessOk
    });
    console.log(`[FlareSolverr Manager] Cached cookies for ${domain} (directOk: ${directAccessOk})`);
}

/**
 * Mark that a domain doesn't need FlareSolverr (direct HTTP works)
 * @param {string} domain - Domain to mark
 */
export function markDirectAccessOk(domain) {
    const cached = domainCookieCache.get(domain);
    if (cached) {
        cached.directAccessOk = true;
        cached.timestamp = Date.now();
    } else {
        domainCookieCache.set(domain, {
            cookies: '',
            userAgent: '',
            timestamp: Date.now(),
            directAccessOk: true
        });
    }
    metrics.directSuccesses++;
}

/**
 * Clear cached cookies for a domain
 * @param {string} domain - Domain to clear
 */
export function clearCachedCookies(domain) {
    domainCookieCache.delete(domain);
}

/**
 * Check if a domain should try direct access first
 * @param {string} domain - Domain to check
 * @returns {boolean}
 */
export function shouldTryDirectFirst(domain) {
    // Check if we've cached that direct access works for this domain
    const cached = getCachedCookies(domain);
    if (cached?.directAccessOk) return true;

    // Check if domain is in known "direct-first" list
    return DIRECT_FIRST_DOMAINS.has(domain);
}

/**
 * Acquire a slot for FlareSolverr request (rate limiting)
 * @param {number} timeout - Max wait time in ms
 * @param {string} clientIp - Optional client IP for per-IP rate limiting
 * @returns {Promise<{acquired: boolean, release: Function}>}
 */
export async function acquireSlot(timeout = 30000, clientIp = null) {
    metrics.totalCalls++;

    // Check circuit breaker
    if (isCircuitOpen()) {
        console.warn('[FlareSolverr Manager] Circuit breaker is OPEN, rejecting request');
        return { acquired: false, release: () => {}, reason: 'circuit_open' };
    }

    // Solver recently answered 429 (browser pool exhausted) - don't pile on.
    if (isSolverBusy()) {
        metrics.busyRejections++;
        return { acquired: false, release: () => {}, reason: 'solver_busy' };
    }

    // Check per-IP rate limit
    if (clientIp && isIpRateLimited(clientIp)) {
        const remaining = getIpRemainingRequests(clientIp);
        console.warn(`[FlareSolverr Manager] IP ${clientIp} rate limited (${remaining} remaining this hour)`);
        return { acquired: false, release: () => {}, reason: 'ip_rate_limited', remaining };
    }

    // Check queue depth
    if (pendingQueue.length >= QUEUE_MAX_DEPTH) {
        const now = Date.now();
        if (now - lastQueueWarningTime > 5000) {
            console.warn(`[FlareSolverr Manager] Queue full (${pendingQueue.length}/${QUEUE_MAX_DEPTH}), rejecting request`);
            lastQueueWarningTime = now;
        }
        metrics.queueOverflows++;
        return { acquired: false, release: () => {}, reason: 'queue_full' };
    }

    // Record this request for the IP
    if (clientIp) {
        recordIpRequest(clientIp);
    }

    // If we have capacity, grant immediately
    if (activeCalls < MAX_CONCURRENT) {
        activeCalls++;
        return {
            acquired: true,
            release: () => {
                activeCalls--;
                processQueue();
            }
        };
    }

    // Queue the request
    return new Promise((resolve) => {
        const timeoutId = setTimeout(() => {
            const idx = pendingQueue.findIndex(p => p.resolve === resolve);
            if (idx !== -1) pendingQueue.splice(idx, 1);
            resolve({ acquired: false, release: () => {}, reason: 'timeout' });
        }, timeout);

        pendingQueue.push({
            resolve,
            timeoutId
        });
    });
}

/**
 * Process the pending queue when a slot becomes available
 */
function processQueue() {
    if (activeCalls >= MAX_CONCURRENT || pendingQueue.length === 0) return;

    const next = pendingQueue.shift();
    if (!next) return;

    clearTimeout(next.timeoutId);
    activeCalls++;

    next.resolve({
        acquired: true,
        release: () => {
            activeCalls--;
            processQueue();
        }
    });
}

/**
 * Make a FlareSolverr request with rate limiting
 * @param {string} url - URL to fetch
 * @param {Object} options - Options
 * @returns {Promise<{body: string, cookies: Array, userAgent: string}|null>}
 */
export async function fetchWithFlaresolverr(url, options = {}) {
    if (!FLARESOLVERR_URL) {
        console.log('[FlareSolverr Manager] FlareSolverr not configured');
        return null;
    }

    // Default to the configured proxy unless a caller overrides it. Without this,
    // manager callers (HubDrive/animeflix/moviesleech/http-resolver) solve proxy-less
    // and hit Cloudflare's unsolvable datacenter-IP challenge.
    const defaultProxy = FLARESOLVERR_PROXY_URL ? { url: FLARESOLVERR_PROXY_URL } : null;
    const { timeout = 45000, headers = {}, proxy = defaultProxy } = options;

    // Refuse Turnstile traps: they leave every browser in trawl's pool busy forever, which
    // 429s the solver for unrelated providers until the container is restarted.
    if (isTurnstileTrapHost(url)) {
        console.warn(`[FlareSolverr Manager] Skipping Turnstile-gated host (would wedge the browser pool): ${url}`);
        metrics.busyRejections++;
        return null;
    }

    const slot = await acquireSlot(timeout);
    if (!slot.acquired) {
        console.warn(`[FlareSolverr Manager] Could not acquire slot: ${slot.reason}`);
        return null;
    }

    // A 429 may have arrived while we were queued; bail instead of adding to the pile.
    if (isSolverBusy()) {
        slot.release();
        metrics.busyRejections++;
        console.warn(`[FlareSolverr Manager] Solver busy, skipping ${url}`);
        return null;
    }

    metrics.flaresolverrCalls++;
    const startTime = Date.now();

    try {
        const requestBody = {
            cmd: 'request.get',
            url,
            maxTimeout: timeout
        };

        if (headers['User-Agent']) {
            requestBody.userAgent = headers['User-Agent'];
        }

        // Pass proxy to FlareSolverr if provided (e.g. { url: 'socks5://host:port' })
        if (proxy) {
            requestBody.proxy = proxy;
        }

        const response = await axios.post(`${FLARESOLVERR_URL}/v1`, requestBody, {
            timeout: timeout + 5000,
            headers: { 'Content-Type': 'application/json' }
        });

        const solution = response?.data?.solution;
        if (!solution?.response) {
            console.log(`[FlareSolverr Manager] No response from FlareSolverr for ${url}`);
            recordFailure();
            metrics.flaresolverrFailures++;
            return null;
        }

        recordSuccess();
        metrics.flaresolverrSuccesses++;

        const duration = Date.now() - startTime;
        console.log(`[FlareSolverr Manager] Success for ${url} in ${duration}ms`);

        return {
            body: solution.response,
            cookies: solution.cookies || [],
            userAgent: solution.userAgent || headers['User-Agent'] || '',
            url: solution.url || url,
            status: solution.status
        };
    } catch (error) {
        console.error(`[FlareSolverr Manager] Error for ${url}: ${error.message}`);
        if (isSolverBusyError(error)) {
            reportBusy(parseRetryAfterMs(error));
        } else {
            recordFailure();
        }
        metrics.flaresolverrFailures++;
        return null;
    } finally {
        slot.release();
    }
}

/**
 * Get an "overloaded" error response for HTTP streams
 * Used when FlareSolverr is unavailable/overloaded
 */
export function getOverloadedResponse() {
    return {
        overloaded: true,
        message: 'Server is processing many requests. Please try again in a moment.',
        retryAfter: 30
    };
}

/**
 * Reset all state (for testing)
 */
export function reset() {
    activeCalls = 0;
    pendingQueue.length = 0;
    circuitFailures = 0;
    circuitOpenedAt = null;
    busyUntil = 0;
    busyStreak = 0;
    domainCookieCache.clear();
    ipRequestCounts.clear();
    Object.keys(metrics).forEach(k => metrics[k] = 0);
}

export default {
    getStatus,
    isAvailable,
    isIpRateLimited,
    recordIpRequest,
    getIpRemainingRequests,
    getCachedCookies,
    cacheCookies,
    clearCachedCookies,
    markDirectAccessOk,
    shouldTryDirectFirst,
    acquireSlot,
    fetchWithFlaresolverr,
    getOverloadedResponse,
    reportFailure,
    reportTimeout,
    reportBusy,
    isSolverBusy,
    isSolverBusyError,
    isTurnstileTrapHost,
    computeMaxConcurrent,
    reset
};
