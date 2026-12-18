/**
 * 111477 Byte Relay
 *
 * How 111477 serves bytes (verified live 2026-11-15):
 *   1. `https://a.111477.xyz/<path>.mkv` 307-redirects (for every UA) to
 *      `https://p.111477.xyz/bulk?u=<that URL>`.
 *   2. `p.111477.xyz` is a Cloudflare MANAGED challenge (`403` + `cf-mitigated: challenge`,
 *      "Just a moment...") from WARP and Tor; this host's direct datacenter IP is hard-blocked
 *      ("Attention Required!", a WAF block no solver can clear).
 *   3. With a valid cf_clearance, `/bulk` 302s to a rotating
 *      `https://<name>.<acct>.workers.dev/d/<hash>/<file>` link that serves real 206 ranges —
 *      but ONLY to the egress IP that generated it; any other IP gets `429 "id busy"`.
 *
 * So redirecting a player to either URL can never work. This server resolves and fetches the
 * bytes itself, entirely over ONE egress (HTTP_111477_RELAY_PROXY_URL, default
 * FLARESOLVERR_PROXY_URL = WARP), and pipes them through — same architecture as
 * lib/http-streams/providers/vadapav/relay.js. cf_clearance is bound to egress IP + UA, so the
 * solve runs through that same proxy and every upstream request reuses the solver's UA.
 *
 * Solving: a one-shot patchright Chrome (organically passes this challenge in ~20-70s, verified)
 * first, the shared FlareSolverr/trawl pool second (it failed 4/4 on this challenge under load).
 * The session is shared across cluster workers via a 0600 file + lock so one solve serves all.
 *
 * Wired from server.js: `/resolve/httpstreaming/:url` 302s any 111477 file/bulk URL to
 * `/111477-relay/<token>/<filename>` on this same origin, served by stream111477File().
 */

import https from 'node:https';
import dns from 'node:dns';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import cluster from 'node:cluster';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import * as config from '../../../config.js';

const FALLBACK_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function hostOf(url, fallback) {
    try { return new URL(url).hostname.toLowerCase(); } catch { return fallback; }
}

// Hosts derive from the same env overrides search.js/streams.js use, so a TLD rotation stays
// a config change. Anything else is refused — this must never become an open proxy.
export const SOURCE_HOST = hostOf(process.env.HTTP_111477_BASE_URL || 'https://a.111477.xyz', 'a.111477.xyz');
export const BULK_BASE_URL = (process.env.HTTP_111477_BULK_BASE_URL || 'https://p.111477.xyz/bulk').replace(/\/+$/, '');
export const BULK_HOST = hostOf(BULK_BASE_URL, 'p.111477.xyz');
// Cheap challenged page; solving /bulk itself would make the solver browser download the file.
const SOLVE_URL = `https://${BULK_HOST}/`;

export const RELAY_ROUTE_PREFIX = '/111477-relay';
const UPSTREAM_TIMEOUT_MS = parseInt(process.env.HTTP_111477_RELAY_UPSTREAM_TIMEOUT_MS, 10) || 25000;
const SOLVE_TIMEOUT_MS = parseInt(process.env.HTTP_111477_RELAY_SOLVE_TIMEOUT_MS, 10) || 90000;
const SOLVE_FAILURE_BACKOFF_MS = parseInt(process.env.HTTP_111477_RELAY_SOLVE_BACKOFF_MS, 10) || 60000;
const SESSION_MAX_TTL_MS = parseInt(process.env.HTTP_111477_RELAY_SESSION_TTL_MS, 10) || 6 * 60 * 60 * 1000;
const WORKER_LINK_TTL_MS = parseInt(process.env.HTTP_111477_RELAY_LINK_TTL_MS, 10) || 20 * 60 * 1000;
const MAX_CONCURRENT_RELAYS = parseInt(process.env.HTTP_111477_RELAY_MAX_CONCURRENT, 10) || 16;
const BULK_429_MIN_BACKOFF_MS = parseInt(process.env.HTTP_111477_RELAY_429_MIN_BACKOFF_MS, 10) || 2000;
const BULK_429_MAX_BACKOFF_MS = parseInt(process.env.HTTP_111477_RELAY_429_MAX_BACKOFF_MS, 10) || 60000;
const SOLVERS = (process.env.HTTP_111477_RELAY_SOLVERS || 'browser,flaresolverr')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const SESSION_FILE = process.env.HTTP_111477_RELAY_SESSION_FILE
    || path.join(process.cwd(), 'data', '111477-relay-session.json');
const WORKER_LINK_CACHE_FILE = process.env.HTTP_111477_RELAY_LINK_CACHE_FILE
    || path.join(process.cwd(), 'data', '111477-relay-worker-links.json');
const MAX_TOKEN_LENGTH = 4096;
const PASSTHROUGH_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];
const CONTENT_TYPES = { '.mkv': 'video/x-matroska', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.avi': 'video/x-msvideo', '.ts': 'video/mp2t' };

// ---------------------------------------------------------------------------
// Pure URL logic (unit-tested in tests/111477-relay.test.js)
// ---------------------------------------------------------------------------

/**
 * Validate that `value` is an https URL on exactly SOURCE_HOST with no credentials/port and a
 * file-looking path. Returns the normalized URL string or null.
 */
export function normalizeSourceUrl(value) {
    let url;
    try { url = new URL(String(value || '')); } catch { return null; }
    if (url.protocol !== 'https:') return null;
    if (url.hostname.toLowerCase() !== SOURCE_HOST) return null;
    if (url.username || url.password || url.port) return null;
    if (!url.pathname || url.pathname === '/' || url.pathname.endsWith('/')) return null;
    if (url.pathname.includes('\\') || /%2e%2e/i.test(url.pathname)) return null;
    url.hash = '';
    return url.toString();
}

/**
 * Accept either a bulk wrapper URL (`https://p.111477.xyz/bulk?u=<source>`) or a bare source
 * file URL and return the validated source URL, or null when it is not a 111477 file URL.
 */
export function extractSourceUrl(value) {
    let url;
    try { url = new URL(String(value || '')); } catch { return null; }
    const host = url.hostname.toLowerCase();
    if (host === BULK_HOST) {
        if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
        const bulkPath = new URL(BULK_BASE_URL).pathname.replace(/\/+$/, '');
        if (url.pathname.replace(/\/+$/, '') !== bulkPath) return null;
        return normalizeSourceUrl(url.searchParams.get('u'));
    }
    if (host === SOURCE_HOST) return normalizeSourceUrl(url.toString());
    return null;
}

export function isRelayable111477Url(value) {
    return extractSourceUrl(value) !== null;
}

/** The upstream bulk URL for a validated source URL. */
export function buildBulkUrl(sourceUrl) {
    const url = new URL(BULK_BASE_URL);
    url.searchParams.set('u', sourceUrl);
    return url.toString();
}

/**
 * Same-origin relay path for a 111477 URL: `/111477-relay/<base64url(source path+query)>/<file>`.
 * The trailing filename is cosmetic (players use it for format sniffing/titles) and ignored on
 * decode. Returns null for anything that is not a relayable 111477 file URL.
 */
export function buildRelayPath(value) {
    const sourceUrl = extractSourceUrl(value);
    if (!sourceUrl) return null;
    const url = new URL(sourceUrl);
    const token = Buffer.from(`${url.pathname}${url.search}`, 'utf8').toString('base64url');
    let fileName = 'video';
    try { fileName = path.posix.basename(decodeURIComponent(url.pathname)) || fileName; } catch { /* keep default */ }
    return `${RELAY_ROUTE_PREFIX}/${token}/${encodeURIComponent(fileName)}`;
}

/** Inverse of buildRelayPath's token: returns the validated source URL or null. */
export function decodeRelayToken(token) {
    if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH) return null;
    if (!/^[A-Za-z0-9_-]+$/.test(token)) return null;
    const decoded = Buffer.from(token, 'base64url').toString('utf8');
    if (!decoded.startsWith('/') || decoded.startsWith('//')) return null;
    return normalizeSourceUrl(`https://${SOURCE_HOST}${decoded}`);
}

/**
 * The bulk endpoint's redirect target. Only https Cloudflare Worker links are followed; any other
 * Location is refused so an upstream redirect can't turn the relay into an SSRF vector.
 */
export function isAllowedWorkerUrl(value) {
    let url;
    try { url = new URL(String(value || '')); } catch { return false; }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
    return /^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/i.test(url.hostname);
}

export function isChallengeResponse(statusCode, headers = {}) {
    if (statusCode !== 403 && statusCode !== 503) return false;
    if (String(headers['cf-mitigated'] || '').toLowerCase() === 'challenge') return true;
    const type = String(headers['content-type'] || '').toLowerCase();
    return String(headers.server || '').toLowerCase() === 'cloudflare' && type.includes('text/html');
}

export function contentTypeFor(sourceUrl, upstreamType) {
    if (upstreamType && !/octet-stream/i.test(upstreamType)) return upstreamType;
    let ext = '';
    try { ext = path.posix.extname(new URL(sourceUrl).pathname).toLowerCase(); } catch { /* ignore */ }
    return CONTENT_TYPES[ext] || upstreamType || 'application/octet-stream';
}

// ---------------------------------------------------------------------------
// Egress
// ---------------------------------------------------------------------------

const RELAY_PROXY_URL = process.env.HTTP_111477_RELAY_PROXY_URL
    || config.FLARESOLVERR_PROXY_URL || process.env.FLARESOLVERR_PROXY_URL || '';
const RELAY_USES_SOCKS = /^socks/i.test(RELAY_PROXY_URL);
let relayProxyAgent = null;
function getRelayProxyAgent() {
    if (!RELAY_PROXY_URL) return null;
    if (!relayProxyAgent) {
        // socks5(h):// (WARP) needs SocksProxyAgent; HttpsProxyAgent only speaks CONNECT.
        relayProxyAgent = RELAY_USES_SOCKS
            ? new SocksProxyAgent(RELAY_PROXY_URL, { timeout: UPSTREAM_TIMEOUT_MS })
            : new HttpsProxyAgent(RELAY_PROXY_URL, { timeout: UPSTREAM_TIMEOUT_MS });
    }
    return relayProxyAgent;
}

/**
 * SocksProxyAgent resolves destination hostnames client-side for socks5:// (socks5h://
 * resolves proxy-side). On this host the WARP IPv4 path is Cloudflare rate-limited on
 * p.111477.xyz (429 "error code: 1015") while the IPv6 path answers 302 immediately;
 * container DNS also returns IPv4 first. Prefer an AAAA answer when one exists so a
 * socks5:// WARP relay uses the working family, and fall back to A for IPv4-only hosts.
 */
export function preferIpv6Lookup(hostname, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    const opts = typeof options === 'number' ? { family: options } : (options || {});
    dns.lookup(hostname, { ...opts, all: true, verbatim: true }, (err, addresses) => {
        if (err) return callback(err);
        const list = Array.isArray(addresses) ? addresses : [];
        if (opts.all) {
            const ordered = [...list].sort((a, b) => (b.family === 6 ? 1 : 0) - (a.family === 6 ? 1 : 0));
            return callback(null, ordered);
        }
        const picked = list.find(a => a.family === 6) || list.find(a => a.family === 4) || list[0];
        if (!picked) return callback(new Error(`No DNS addresses for ${hostname}`));
        callback(null, picked.address, picked.family);
    });
}

/** The relay's egress agent (null when no proxy is configured); reused by search.js listings. */
export function getRelayEgressAgent() {
    return getRelayProxyAgent();
}

// Browsers/solvers take socks5:// (they resolve through the proxy anyway; same exit IP).
function browserProxyUrl() {
    return RELAY_PROXY_URL ? RELAY_PROXY_URL.replace(/^socks5h:/i, 'socks5:') : '';
}

// ---------------------------------------------------------------------------
// Session (cf_clearance) — memory + shared 0600 file across cluster workers
// ---------------------------------------------------------------------------

let memorySession = null;
let solveInFlight = null;
let lastSolveFailureAt = 0;

function sessionValid(s) {
    return Boolean(s?.cookies && s.userAgent && s.expiresAt > Date.now() && s.proxy === RELAY_PROXY_URL);
}

function readSessionFile() {
    try {
        const s = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
        return sessionValid(s) ? s : null;
    } catch { return null; }
}

function writeSessionFile(session) {
    try {
        fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
        const tmp = `${SESSION_FILE}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(session), { mode: 0o600 });
        fs.renameSync(tmp, SESSION_FILE);
        console.error(`[111477 Relay] Session persisted via ${session.solver} (ua=${session.userAgent})`);
    } catch (err) {
        console.error(`[111477 Relay] Could not persist session: ${err.message}`);
    }
}

function getSession() {
    if (sessionValid(memorySession)) return memorySession;
    memorySession = readSessionFile();
    return memorySession;
}

function dropSession(stale) {
    if (memorySession && stale && memorySession.cookies !== stale.cookies) return; // already replaced
    memorySession = null;
    console.error(`[111477 Relay] Dropping session${stale ? ' (challenged/stale)' : ''}`);
    const onDisk = readSessionFile();
    if (onDisk && (!stale || onDisk.cookies === stale.cookies)) {
        try { fs.unlinkSync(SESSION_FILE); } catch { /* ignore */ }
    }
}

function buildSession(cookieList, userAgent, solver) {
    const clearance = cookieList.find(c => c.name === 'cf_clearance');
    if (!clearance || !userAgent) return null;
    const cookieExpiry = Number(clearance.expires || clearance.expiry || 0) * 1000;
    const maxExpiry = Date.now() + SESSION_MAX_TTL_MS;
    const expiresAt = cookieExpiry > Date.now() ? Math.min(cookieExpiry - 60000, maxExpiry) : maxExpiry;
    return {
        cookies: cookieList.map(c => `${c.name}=${c.value}`).join('; '),
        userAgent,
        expiresAt,
        proxy: RELAY_PROXY_URL,
        solver,
        solvedAt: Date.now()
    };
}

async function solveWithBrowser() {
    const { chromium } = await import('patchright');
    const { clickTurnstileOnce } = await import('../../util/patchright-browser.js');
    const proxyUrl = browserProxyUrl();
    let proxy;
    if (proxyUrl) {
        const u = new URL(proxyUrl);
        proxy = { server: `${u.protocol}//${u.hostname}:${u.port}` };
        if (u.username) proxy.username = decodeURIComponent(u.username);
        if (u.password) proxy.password = decodeURIComponent(u.password);
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `111477-solve-${cluster.worker?.id || process.pid}-`));
    let ctx = null;
    try {
        ctx = await chromium.launchPersistentContext(dir, {
            executablePath: process.env.PATCHRIGHT_CHROME_PATH || '/usr/bin/google-chrome',
            headless: false,
            viewport: null,
            acceptDownloads: false,
            proxy,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--window-size=1280,900']
        });
        const page = ctx.pages()[0] || await ctx.newPage();
        // Capture the exact UA Chromium puts on the wire to the bulk host before the page
        // navigates. Reading navigator.userAgent after cf_clearance appears races with the
        // challenge navigation (Execution context was destroyed) and a fabricated UA can
        // never validate the UA-bound cf_clearance.
        let wireUA = null;
        page.on('request', request => {
            try {
                if (wireUA || hostOf(request.url(), '') !== BULK_HOST) return;
                const headers = request.headers();
                const ua = headers['user-agent'] || headers['User-Agent'];
                if (ua) wireUA = ua;
            } catch { /* ignore */ }
        });
        await page.goto(SOLVE_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        const deadline = Date.now() + SOLVE_TIMEOUT_MS;
        let lastClick = 0;
        while (Date.now() < deadline) {
            const cookies = await ctx.cookies(SOLVE_URL).catch(() => []);
            if (cookies.some(c => c.name === 'cf_clearance')) {
                const ua = wireUA || await page.evaluate(() => navigator.userAgent).catch(() => null);
                return buildSession(cookies, ua, 'browser');
            }
            if (Date.now() - lastClick > 6000) {
                await clickTurnstileOnce(page).catch(() => {});
                lastClick = Date.now();
            }
            await new Promise(r => setTimeout(r, 500));
        }
        console.error('[111477 Relay] Browser solve timed out without cf_clearance');
        return null;
    } finally {
        if (ctx) await ctx.close().catch(() => {});
        fs.rm(dir, { recursive: true, force: true }, () => {});
    }
}

async function solveWithFlaresolverr() {
    // Through flaresolverr-manager so its concurrency gate / 429 backoff / circuit apply.
    const m = await import('../../../util/flaresolverr-manager.js');
    const proxyUrl = browserProxyUrl();
    const result = await m.fetchWithFlaresolverr(SOLVE_URL, {
        timeout: Math.min(SOLVE_TIMEOUT_MS, 60000),
        ...(proxyUrl ? { proxy: { url: proxyUrl } } : {})
    });
    return result?.cookies?.length ? buildSession(result.cookies, result.userAgent, 'flaresolverr') : null;
}

const SOLVER_FNS = { browser: solveWithBrowser, flaresolverr: solveWithFlaresolverr };

/** Cross-worker lock so four cluster workers don't each launch a solve at once. */
function tryAcquireSolveLock() {
    const lockPath = `${SESSION_FILE}.lock`;
    try {
        fs.mkdirSync(path.dirname(lockPath), { recursive: true });
        const fd = fs.openSync(lockPath, 'wx');
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
        return () => { try { fs.unlinkSync(lockPath); } catch { /* ignore */ } };
    } catch (err) {
        if (err.code !== 'EEXIST') return () => {}; // unwritable dir: proceed unlocked
        try {
            if (Date.now() - fs.statSync(lockPath).mtimeMs > SOLVE_TIMEOUT_MS * 2 + 30000) {
                fs.unlinkSync(lockPath); // stale lock from a crashed worker
                return tryAcquireSolveLock();
            }
        } catch { /* raced */ }
        return null;
    }
}

async function solveSession() {
    if (solveInFlight) return solveInFlight;
    if (Date.now() - lastSolveFailureAt < SOLVE_FAILURE_BACKOFF_MS) return null;
    solveInFlight = (async () => {
        let release = tryAcquireSolveLock();
        if (!release) {
            // Another worker is solving — wait for its session to land.
            const deadline = Date.now() + SOLVE_TIMEOUT_MS * 2 + 30000;
            while (Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 1000));
                const shared = readSessionFile();
                if (shared) return (memorySession = shared);
                release = tryAcquireSolveLock();
                if (release) break;
            }
            if (!release) return null;
        }
        try {
            const shared = readSessionFile(); // solved by another worker while we queued
            if (shared) return (memorySession = shared);
            console.error(`[111477 Relay] Solving session via ${SOLVERS.join(',')}...`);
            for (const name of SOLVERS) {
                const fn = SOLVER_FNS[name];
                if (!fn) continue;
                const started = Date.now();
                const session = await fn().catch(err => {
                    console.error(`[111477 Relay] ${name} solve failed: ${err.message}`);
                    return null;
                });
                if (session) {
                    console.error(`[111477 Relay] Session solved via ${name} in ${Date.now() - started}ms`);
                    memorySession = session;
                    writeSessionFile(session);
                    return session;
                }
            }
            return null;
        } finally {
            release();
        }
    })().then(session => {
        if (!session) lastSolveFailureAt = Date.now();
        return session;
    }).finally(() => { solveInFlight = null; });
    return solveInFlight;
}

// ---------------------------------------------------------------------------
// Upstream
// ---------------------------------------------------------------------------

function upstreamGet(targetUrl, { rangeHeader, session, referer, onRequest } = {}) {
    return new Promise((resolve, reject) => {
        const headers = {
            'User-Agent': session?.userAgent || FALLBACK_USER_AGENT,
            Accept: '*/*'
        };
        if (referer) headers.Referer = referer;
        if (rangeHeader) headers.Range = rangeHeader;
        if (session?.cookies) headers.Cookie = session.cookies;
        const agent = getRelayProxyAgent();
        const req = https.request(targetUrl, {
            method: 'GET',
            headers,
            timeout: UPSTREAM_TIMEOUT_MS,
            ...(agent ? { agent } : {}),
            // SocksProxyAgent does local DNS for socks5://; steer it to the IPv6 WARP exit
            // (see preferIpv6Lookup). No-op for direct or HTTP-proxy requests.
            ...(agent && RELAY_USES_SOCKS ? { lookup: preferIpv6Lookup } : {})
        }, upstreamRes => {
            req.setTimeout(0); // guards connect/first byte only, not a long playback stream
            resolve(upstreamRes);
        });
        onRequest?.(req);
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('Upstream request timed out')));
        req.end();
    });
}

// sourceUrl -> { url, ts }. The worker link is IP-bound to our egress, so it is only ever used
// by this server and is safe to reuse across a viewer's seek requests. Mirrored to a small shared
// file (like SESSION_FILE) so cluster workers don't each pay a /bulk hit per seek; any file error
// falls back to the in-memory map.
const MAX_WORKER_LINKS = 500;
const workerLinkCache = new Map();

function pruneWorkerLinkCache(now = Date.now()) {
    for (const [key, hit] of workerLinkCache) {
        if (!hit || typeof hit.url !== 'string' || !(now - hit.ts < WORKER_LINK_TTL_MS)) {
            workerLinkCache.delete(key);
        }
    }
    while (workerLinkCache.size > MAX_WORKER_LINKS) workerLinkCache.delete(workerLinkCache.keys().next().value);
}

function persistWorkerLinkCache() {
    try {
        pruneWorkerLinkCache();
        fs.mkdirSync(path.dirname(WORKER_LINK_CACHE_FILE), { recursive: true });
        const tmp = `${WORKER_LINK_CACHE_FILE}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(Array.from(workerLinkCache.entries())), { mode: 0o600 });
        fs.renameSync(tmp, WORKER_LINK_CACHE_FILE);
    } catch { /* fail-open: in-memory cache still works */ }
}

function loadWorkerLinkCache() {
    try {
        const raw = JSON.parse(fs.readFileSync(WORKER_LINK_CACHE_FILE, 'utf8'));
        const entries = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : [];
        const now = Date.now();
        for (const entry of entries) {
            if (!Array.isArray(entry) || entry.length < 2) continue;
            const [sourceUrl, hit] = entry;
            if (typeof sourceUrl !== 'string' || !hit || typeof hit.url !== 'string') continue;
            if (!(now - hit.ts < WORKER_LINK_TTL_MS) || hit.ts > now + 60000) continue;
            if (!workerLinkCache.has(sourceUrl)) workerLinkCache.set(sourceUrl, { url: hit.url, ts: hit.ts });
        }
        pruneWorkerLinkCache(now);
    } catch { /* fail-open: in-memory behaviour as today */ }
}

function cacheWorkerLink(sourceUrl, url) {
    workerLinkCache.set(sourceUrl, { url, ts: Date.now() });
    pruneWorkerLinkCache();
    persistWorkerLinkCache();
}
function deleteWorkerLink(sourceUrl) {
    if (!workerLinkCache.delete(sourceUrl)) return;
    persistWorkerLinkCache();
}
function cachedWorkerLink(sourceUrl) {
    const hit = workerLinkCache.get(sourceUrl);
    if (hit && Date.now() - hit.ts < WORKER_LINK_TTL_MS) return hit.url;
    if (hit) workerLinkCache.delete(sourceUrl);
    loadWorkerLinkCache();
    const shared = workerLinkCache.get(sourceUrl);
    if (shared && Date.now() - shared.ts < WORKER_LINK_TTL_MS) return shared.url;
    return null;
}

class RelayError extends Error {
    constructor(status, message, retryAfter) { super(message); this.status = status; this.retryAfter = retryAfter; }
}

// Cloudflare 1015 on /bulk is an IP/rate-limit, not a stale session: keep a per-worker
// cooldown that honours Retry-After (with exponential fallback when the header is absent
// or zero) so concurrent seek requests fail fast with 429 instead of hammering /bulk.
let bulkBackoff = { until: 0, delayMs: 0 };

export function computeBulkBackoffMs(retryAfterHeader, previousDelayMs = 0, now = Date.now()) {
    const retryAfterSec = Number.parseInt(retryAfterHeader, 10);
    const retryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 0;
    const fallbackMs = previousDelayMs > 0
        ? previousDelayMs * 2
        : BULK_429_MIN_BACKOFF_MS;
    const delayMs = Math.min(Math.max(retryAfterMs || fallbackMs, BULK_429_MIN_BACKOFF_MS), BULK_429_MAX_BACKOFF_MS);
    return { delayMs, until: now + delayMs };
}

function bulkCooldownRemainingMs(now = Date.now()) {
    return Math.max(0, bulkBackoff.until - now);
}

function resetBulkBackoff() {
    if (bulkBackoff.delayMs || bulkBackoff.until) bulkBackoff = { until: 0, delayMs: 0 };
}

/**
 * Ask /bulk for a fresh worker link (solving the challenge if needed). Returns either
 * { workerUrl } or { response } when /bulk answered with bytes directly.
 */
async function resolveViaBulk(sourceUrl, ctx) {
    const bulkUrl = buildBulkUrl(sourceUrl);
    let session = getSession();
    for (let attempt = 0; attempt < 2; attempt++) {
        if (!session) {
            if (ctx.clientGone()) throw new RelayError(499, 'client gone');
            session = await solveSession();
            if (!session) throw new RelayError(502, 'Could not clear upstream Cloudflare challenge (solver unavailable)', '30');
        }
        const cooldownMs = bulkCooldownRemainingMs();
        if (cooldownMs > 0) {
            const retryAfter = String(Math.max(1, Math.ceil(cooldownMs / 1000)));
            throw new RelayError(429, 'Upstream bulk rate-limited (429)', retryAfter);
        }
        let res;
        try {
            res = await upstreamGet(bulkUrl, { rangeHeader: ctx.rangeHeader, session, referer: `https://${SOURCE_HOST}/`, onRequest: ctx.track });
        } catch (err) {
            throw new RelayError(502, `Upstream bulk request failed: ${err.message}`);
        }
        if (res.statusCode === 429) {
            res.resume();
            // Cloudflare 1015 rate-limit: the session is still valid; honour Retry-After and
            // never drop/re-solve on this path. Record a cooldown so other pending requests
            // do not immediately retry the same request.
            bulkBackoff = computeBulkBackoffMs(res.headers['retry-after'], bulkBackoff.delayMs);
            const retryAfter = String(Math.max(1, Math.ceil((bulkBackoff.until - Date.now()) / 1000)));
            console.error(`[111477 Relay] Bulk 429 (1015) — backing off ${bulkBackoff.delayMs}ms (Retry-After: ${res.headers['retry-after'] ?? 'none'})`);
            throw new RelayError(429, 'Upstream bulk rate-limited (429)', retryAfter);
        }
        resetBulkBackoff();
        if (isChallengeResponse(res.statusCode, res.headers)) {
            res.resume();
            dropSession(session);
            session = null;
            continue;
        }
        if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
            res.resume();
            const location = res.headers.location ? new URL(res.headers.location, bulkUrl).toString() : null;
            if (!isAllowedWorkerUrl(location)) throw new RelayError(502, 'Upstream redirected to a non-allowlisted host');
            console.error(`[111477 Relay] Bulk ${res.statusCode} -> worker link`);
            cacheWorkerLink(sourceUrl, location);
            return { workerUrl: location };
        }
        if (res.statusCode >= 200 && res.statusCode < 300) return { response: res };
        res.resume();
        throw new RelayError(res.statusCode >= 400 ? res.statusCode : 502, 'Upstream bulk returned an error');
    }
    throw new RelayError(502, 'Upstream still Cloudflare-challenged after a fresh solve');
}

async function openUpstream(sourceUrl, ctx) {
    let workerUrl = cachedWorkerLink(sourceUrl);
    for (let attempt = 0; attempt < 2; attempt++) {
        if (!workerUrl) {
            const resolved = await resolveViaBulk(sourceUrl, ctx);
            if (resolved.response) return resolved.response;
            workerUrl = resolved.workerUrl;
        }
        if (ctx.clientGone()) throw new RelayError(499, 'client gone');
        let res;
        try {
            // The worker link needs no cookies (only our egress IP); never send the
            // p.111477.xyz cf_clearance to a third-party host.
            res = await upstreamGet(workerUrl, {
                rangeHeader: ctx.rangeHeader,
                session: { userAgent: getSession()?.userAgent || FALLBACK_USER_AGENT },
                onRequest: ctx.track
            });
        } catch (err) {
            throw new RelayError(502, `Upstream worker request failed: ${err.message}`);
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
            console.error(`[111477 Relay] Worker fetch ${res.statusCode}`);
            return res;
        }
        res.resume();
        // 429 "id busy" / 403 / 404 / 410: the link expired or rotated — mint a fresh one once.
        deleteWorkerLink(sourceUrl);
        workerUrl = null;
        if (attempt === 1) throw new RelayError(res.statusCode >= 400 ? res.statusCode : 502, 'Upstream worker link returned an error');
    }
    throw new RelayError(502, 'Upstream unavailable');
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

let activeRelays = 0;
export function getActiveRelayCount() { return activeRelays; }

/** Express handler for GET/HEAD `/111477-relay/:token/:name?`. */
export async function stream111477File(token, req, res) {
    const sourceUrl = decodeRelayToken(token);
    if (!sourceUrl) {
        res.status(400).send('Invalid 111477 relay token');
        return;
    }
    if (activeRelays >= MAX_CONCURRENT_RELAYS) {
        res.setHeader('Retry-After', '5');
        res.status(503).send('111477 relay busy');
        return;
    }

    activeRelays++;
    let released = false;
    let clientGone = false;
    const upstreamReqs = new Set();
    let upstreamRes = null;
    res.on('close', () => {
        clientGone = true;
        if (!released) { released = true; activeRelays--; }
        upstreamRes?.destroy();
        for (const r of upstreamReqs) r.destroy();
    });

    // Express routes HEAD through the GET handler; probe upstream with a 1-byte range when the
    // client sent none so a HEAD never starts pulling a whole file.
    const isHead = req.method === 'HEAD';
    const ctx = {
        rangeHeader: req.headers.range || (isHead ? 'bytes=0-0' : undefined),
        clientGone: () => clientGone,
        track: r => upstreamReqs.add(r)
    };

    try {
        upstreamRes = await openUpstream(sourceUrl, ctx);
        if (clientGone) { upstreamRes.destroy(); return; }

        res.status(upstreamRes.statusCode);
        for (const header of PASSTHROUGH_HEADERS) {
            if (upstreamRes.headers[header]) res.setHeader(header, upstreamRes.headers[header]);
        }
        res.setHeader('Content-Type', contentTypeFor(sourceUrl, upstreamRes.headers['content-type']));
        if (!upstreamRes.headers['accept-ranges']) res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'no-store');

        if (isHead && !req.headers.range && upstreamRes.statusCode === 206) {
            // We probed with bytes=0-0; answer the client's plain HEAD as a full-entity 200.
            const total = /\/(\d+)\s*$/.exec(String(upstreamRes.headers['content-range'] || ''))?.[1];
            res.status(200);
            res.removeHeader('content-range');
            if (total) res.setHeader('Content-Length', total);
            else res.removeHeader('content-length');
        }
        if (isHead) {
            upstreamRes.destroy();
            res.end();
            return;
        }

        upstreamRes.on('error', err => {
            console.error(`[111477 Relay] Upstream stream error: ${err.message}`);
            res.destroy(err);
        });
        upstreamRes.pipe(res);
    } catch (err) {
        if (clientGone) return;
        const status = err instanceof RelayError ? err.status : 500;
        console.error(`[111477 Relay] ${status}: ${err.message}`);
        if (res.headersSent) { res.destroy(err); return; }
        if (err.retryAfter) res.setHeader('Retry-After', err.retryAfter);
        res.status(status).send(err instanceof RelayError ? err.message : 'Error relaying 111477 stream');
    }
}
