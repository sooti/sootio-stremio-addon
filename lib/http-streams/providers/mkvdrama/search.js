/**
 * MKVDrama search + content parsing.
 *
 * There are two live sites and they behave very differently:
 *
 *   mkvdrama.net (PRIMARY) — the catalogue. It is one FastAPI app serving two skins off the
 *   same routes, chosen by `Accept`:
 *     • `Accept: text/html`  → the real site. Search is `${BASE}/search?q=<query>`, titles are
 *       `${BASE}/<slug>` (e.g. `/a-love-other-than-yours-e8fngctq`).
 *     • `Accept: application/json` (or the default) → a metadata API: `/titles` (4,636 rows,
 *       200/page, filterable by type/genre/country/status, no title search), `/<slug>` detail
 *       (`download_blocks: null`, `episodes: []`), and `/mkvapi/*` which needs an API key.
 *
 *   The HTML title page does not ship download links. Its JS does a two-step handshake:
 *     POST /<slug>/_vb3k_mnxr_w → { gate_path, pass_path, dec_key }
 *     POST <gate_path>          → 403 + Turnstile sitekey until the widget is solved
 *     POST <pass_path>          → { d: "<encrypted>" }, decrypted in-page into
 *                                 `.soraddlx` (episode range, password, `.soraurlx` quality
 *                                 blocks whose links are `/<slug>/_c/<token>`)
 *   Those `_c` links 307 to `https://ouo.io/<id>` — the same shortlinks the shared resolver
 *   already turns into pixeldrain 206s. Plain HTTP gets 403 on both the gate and `_c`, and
 *   solving the widget wedges trawl's shared pool (see flaresolverr-manager), so this path
 *   uses the in-process headed patchright context, which passes the widget in ~5s warm and
 *   lets the page decrypt for us. `ctx.request.get(..., {maxRedirects:0})` then reads the
 *   `Location` off each `_c` link with the same cookies.
 *
 *   mkvdrama.top (FALLBACK) — a WordPress mirror. Search is `${BASE}/?s=<query>`, and title
 *   pages expose `.soraddlx/.soraurlx` with bare `ouo.io` links straight in the HTML. No
 *   browser needed; one plain HTTP fetch (FlareSolverr for the occasional interstitial).
 *   It has no episode range/password/`_c` step, so `.net` is preferred whenever a browser
 *   can be used.
 */

import * as cheerio from 'cheerio';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { makeRequest } from '../../utils/http.js';
import { getResolutionFromName } from '../../utils/parsing.js';
import { fetchWithFlaresolverr, getCachedCookies, cacheCookies } from '../../../util/flaresolverr-manager.js';

export const BASE_URL = (
    process.env.MKVDRAMA_BASE_URL
    || process.env.MKVDRAMA_API_URL
    || 'https://mkvdrama.net'
).replace(/\/+$/, '');

// WordPress mirror used when the browser path is unavailable or the .net page has no links.
export const FALLBACK_BASE_URL = (
    process.env.MKVDRAMA_FALLBACK_BASE_URL || 'https://mkvdrama.top'
).replace(/\/+$/, '');

// 'net' (browser, default) | 'top' (plain HTTP) | 'auto' (net, then top on failure).
const CONTENT_SOURCE = String(process.env.MKVDRAMA_SOURCE || 'auto').toLowerCase();
const NET_GATE_TIMEOUT_MS = parseInt(process.env.MKVDRAMA_NET_GATE_TIMEOUT_MS, 10) || 30000;
const NET_POLL_INTERVAL_MS = parseInt(process.env.MKVDRAMA_NET_POLL_INTERVAL_MS, 10) || 1500;
const NET_MAX_LINKS_PER_QUALITY = Math.max(1, parseInt(process.env.MKVDRAMA_NET_LINKS_PER_QUALITY, 10) || 2);
// Inspect more links per quality block than we emit so we can pick a resolvable mirror
// (e.g. ouo.io) instead of a dead one (e.g. exe.io) before applying the emit cap.
const NET_INSPECT_LINKS_PER_QUALITY = Math.max(NET_MAX_LINKS_PER_QUALITY, 4);

// exe.io/exeygo.com Turnstile widget does not complete in the in-container patchright
// context (token never minted, 5/5 attempts), so those links are unresolvable and must
// not be advertised. Rank supported hosts so the best mirror is emitted first.
const UNSUPPORTED_SHORTLINK_HOSTS = ['exe.io', 'exeygo.com'];
function hostPriority(host = '') {
    const lower = String(host || '').toLowerCase();
    if (lower.includes('pixeldrain') || lower.includes('viewcrate') || lower.includes('filecrypt')) return 0;
    if (lower.includes('ouo.io') || lower.includes('ouo.press')) return 1;
    if (lower.includes('oii.la')) return 2;
    if (UNSUPPORTED_SHORTLINK_HOSTS.some(h => lower.includes(h))) return 3;
    return 4;
}
function isUnsupportedShortlinkHost(host = '') {
    const lower = String(host || '').toLowerCase();
    return UNSUPPORTED_SHORTLINK_HOSTS.some(h => lower.includes(h));
}

const DIRECT_TIMEOUT_MS = parseInt(process.env.MKVDRAMA_DIRECT_PROXY_TIMEOUT_MS, 10) || 15000;
// mkvdrama.net rate-limits /search aggressively on the shared WARP egress (HTTP 429
// storms lasting a few seconds), so a single attempt frequently returns empty even when
// the title exists. Retry a bounded number of times with backoff inside a hard budget.
const NET_SEARCH_MAX_ATTEMPTS = Math.max(1, parseInt(process.env.MKVDRAMA_SEARCH_MAX_ATTEMPTS, 10) || 4);
const NET_SEARCH_RETRY_DELAY_MS = Math.max(100, parseInt(process.env.MKVDRAMA_SEARCH_RETRY_DELAY_MS, 10) || 1500);
// Budget covers WARP (+ optional Tor egress leg) retries without eating the whole 45s
// provider timeout needed for the title-page gate.
const NET_SEARCH_RETRY_BUDGET_MS = Math.max(1000, parseInt(process.env.MKVDRAMA_SEARCH_RETRY_BUDGET_MS, 10) || 25000);
// Server Retry-After is honoured but capped so a long hint cannot strand the request.
const NET_SEARCH_RETRY_AFTER_MAX_MS = Math.max(0, parseInt(process.env.MKVDRAMA_RETRY_AFTER_MAX_MS, 10) || 5000);
// Dedicated rotating Tor proxy (docker-compose mkvbase-tor-proxy). /search rate-limits the
// shared WARP egress buckets independently of Tor's exit pool.
const TOR_PROXY_URL = process.env.HTTP_STREAMS_TOR_PROXY_URL || '';
const TOR_ENABLED = process.env.MKVDRAMA_TOR_ENABLED !== 'false';
const FLARESOLVERR_ENABLED = process.env.MKVDRAMA_FLARESOLVERR_ENABLED !== 'false';
const FLARESOLVERR_TIMEOUT = parseInt(process.env.HTTP_FLARESOLVERR_TIMEOUT, 10) || 30000;
const CACHE_TTL_MS = parseInt(process.env.MKVDRAMA_RESULT_CACHE_TTL_MS, 10) || 15 * 60 * 1000;
const RESULT_CACHE_ENABLED = process.env.MKVDRAMA_RESULT_CACHE_ENABLED !== 'false';
// Deliberately NOT HTTP_STREAM_USER_AGENT: that value is a Firefox string, and Cloudflare
// challenges a Firefox UA arriving over Node's TLS fingerprint (403 on mkvdrama.net). Keep a
// Chrome UA that matches the patchright browser we hand the title page to.
const USER_AGENT = process.env.MKVDRAMA_USER_AGENT
    || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

const searchCache = new Map();  // query -> { value, ts }
const contentCache = new Map(); // slug  -> { value, ts }

const proxyAgents = new Map(); // proxy URL -> SocksProxyAgent
let torAgent = null;

function getProxyRawUrl() {
    return process.env.MKVDRAMA_DIRECT_PROXY_URL
        || process.env.MKVDRAMA_BROWSER_PROXY_URL
        || process.env.DEBRID_HTTP_PROXY
        || '';
}

function getProxyUrl(remoteDns = true) {
    const raw = getProxyRawUrl();
    if (!raw) return '';
    // Remote DNS (socks5h) makes the shared WARP proxy resolve mkvdrama.net and route via
    // its IPv6 egress; resolving locally (socks5) uses the IPv4 egress. mkvdrama.net
    // rate-limits /search per egress IP, and the two families have separate buckets
    // (live 2026-12-14: IPv4-only 100% 429 while IPv6 returned 200, and vice versa once
    // IPv6 was drained), so searchNet alternates between them on retry.
    if (remoteDns) return raw.replace(/^socks5:\/\//, 'socks5h://');
    return raw.replace(/^socks5h:\/\//, 'socks5://');
}

function getProxyAgent(remoteDns = true) {
    const url = getProxyUrl(remoteDns);
    if (!url) return null;
    const existing = proxyAgents.get(url);
    if (existing) return existing;
    try {
        const agent = new SocksProxyAgent(url);
        proxyAgents.set(url, agent);
        return agent;
    } catch (err) {
        console.warn(`[MKVDrama] Failed to create proxy agent: ${err.message}`);
        return null;
    }
}

function getTorAgent() {
    if (!TOR_PROXY_URL || !TOR_ENABLED) return null;
    if (!torAgent) {
        try {
            torAgent = new HttpsProxyAgent(TOR_PROXY_URL, { timeout: 15000 });
        } catch (err) {
            console.warn(`[MKVDrama] Failed to create Tor proxy agent: ${err.message}`);
            return null;
        }
    }
    return torAgent;
}

function parseRetryAfterMs(headers) {
    const raw = headers?.['retry-after'];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value) return 0;
    const seconds = Number(value);
    let delay = 0;
    if (Number.isFinite(seconds)) {
        delay = Math.max(0, seconds * 1000);
    } else {
        const dateMs = Date.parse(value);
        if (Number.isFinite(dateMs)) delay = Math.max(0, dateMs - Date.now());
    }
    return Math.min(delay, NET_SEARCH_RETRY_AFTER_MAX_MS);
}

function isCloudflareChallenge(body = '', statusCode = null) {
    const lower = String(body || '').toLowerCase();
    if (lower.includes('just a moment') || lower.includes('cf_chl') || lower.includes('cf-mitigated')) {
        return true;
    }
    // Turnstile appears on legitimate 200 pages too; only call it a challenge when the
    // request was actually refused.
    const status = Number(statusCode) || 0;
    if (status === 403 || status === 503) {
        return lower.includes('cf-turnstile') || lower.includes('challenge-platform') || lower.includes('cloudflare');
    }
    return false;
}

function cacheGet(map, key) {
    if (!RESULT_CACHE_ENABLED) return null;
    const entry = map.get(key);
    if (!entry) return null;
    if (Date.now() - entry.ts > CACHE_TTL_MS) {
        map.delete(key);
        return null;
    }
    return entry.value;
}

function cacheSet(map, key, value) {
    if (!RESULT_CACHE_ENABLED) return;
    // Bound the maps so a long-lived worker cannot grow them without limit.
    if (map.size > 200) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, { value, ts: Date.now() });
}

async function fetchHtml(url, { retries = 1 } = {}) {
    const agent = getProxyAgent();
    let lastError = null;
    let domain = '';
    try { domain = new URL(url).hostname; } catch { /* ignore */ }

    // A solved session's cookies (cf_clearance) are worth reusing: mkvdrama.top challenges
    // this host's SOCKS egress on every cold request, and a warm cookie turns a ~25s solve
    // into a ~300ms fetch. trawl's browser pool is shared and per-worker budgets are tight,
    // so avoiding a solve is a real win (see scripts/trawl-watchdog.sh).
    const cached = domain ? getCachedCookies(domain) : null;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
            const response = await makeRequest(url, {
                parseHTML: false,
                allowRedirects: true,
                timeout: DIRECT_TIMEOUT_MS,
                maxRetries: 0,
                headers: {
                    'User-Agent': USER_AGENT,
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Accept-Language': 'en-US,en;q=0.9',
                    ...(cached?.cookies ? { Cookie: cached.cookies } : {})
                },
                ...(agent ? { agent } : {})
            });

            if (response.statusCode === 403 || isCloudflareChallenge(response.body, response.statusCode)) {
                lastError = new Error(`Cloudflare challenge (HTTP ${response.statusCode})`);
                break;
            }
            if (response.statusCode >= 400) {
                lastError = new Error(`HTTP ${response.statusCode} for ${url}`);
                continue;
            }
            return response.body || '';
        } catch (err) {
            lastError = err;
        }
    }

    if (FLARESOLVERR_ENABLED) {
        console.log(`[MKVDrama] Direct fetch failed (${lastError?.message}); trying FlareSolverr for ${url}`);
        const solved = await fetchWithFlaresolverr(url, {
            timeout: Math.max(FLARESOLVERR_TIMEOUT, 30000),
            headers: { 'User-Agent': USER_AGENT }
        });
        // Only trust a solved body that is a real page — the solver can hand back the
        // challenge page itself (status 403) when the pool is unhealthy.
        if (solved?.body && !isCloudflareChallenge(solved.body, solved.status)) {
            if (domain && Array.isArray(solved.cookies) && solved.cookies.length > 0) {
                const cookieHeader = solved.cookies
                    .filter(cookie => cookie?.name)
                    .map(cookie => `${cookie.name}=${cookie.value}`)
                    .join('; ');
                if (cookieHeader) cacheCookies(domain, cookieHeader, solved.userAgent || USER_AGENT, false);
            }
            return solved.body;
        }
    }

    throw lastError || new Error(`Failed to fetch ${url}`);
}

function normalizeResolution(label = '') {
    const resolved = getResolutionFromName(label);
    if (resolved !== 'other') return resolved;
    // The site labels blocks with a bare height ("1080"), which getResolutionFromName
    // does not recognise without the "p" suffix.
    const bare = String(label).match(/\b(2160|1080|720|540|480)\b/);
    return bare ? `${bare[1]}p` : 'other';
}

function parseYear(text = '') {
    const match = String(text).match(/\b(19|20)\d{2}\b/);
    return match ? parseInt(match[0], 10) : null;
}

function extractSlug(url = '') {
    try {
        const parts = new URL(url).pathname.split('/').filter(Boolean);
        return parts[parts.length - 1] || '';
    } catch {
        return String(url).replace(/\/+$/, '').split('/').pop() || '';
    }
}

/**
 * Parse the WordPress search results page.
 * Cards look like:
 *   <article class="bs"><a href="..." itemprop="url" title="Title (2026)" class="tip" rel="321">
 */
function parseSearchResults(html) {
    const $ = cheerio.load(html);

    // The search page wraps hits in `.bixbox > .listupd`; a miss renders
    // `<center><h3>Not Found</h3></center>` there. Sidebar "popular" widgets also carry
    // `itemprop="url"` title links, so parsing the whole document would return the
    // homepage's 18 trending titles for a query the site has no match for.
    const $list = $('.bixbox .listupd').first();
    const scope = $list.length ? $list : $('.listupd').first();
    if (!scope.length || /not found/i.test(scope.text())) {
        return [];
    }

    const results = [];
    const seen = new Set();

    scope.find('article.bs a[itemprop="url"], a.series').each((_, el) => {
        const $el = $(el);
        const href = $el.attr('href');
        if (!href) return;
        const absolute = href.startsWith('http') ? href : new URL(href, BASE_URL).toString();
        if (seen.has(absolute)) return;
        // Skip taxonomy/listing links that are not title pages.
        if (/\/(genres?|country|tag|series|movies|page|wp-|feed)(\/|$)/i.test(new URL(absolute).pathname)) return;
        seen.add(absolute);

        const title = ($el.attr('title') || $el.text() || '').replace(/\s+/g, ' ').trim();
        if (!title) return;
        const poster = $el.find('img').attr('src')
            || $el.closest('article').find('img').attr('src')
            || null;

        results.push({
            title,
            url: absolute,
            year: parseYear(title),
            poster,
            slug: extractSlug(absolute),
            normalizedTitle: title.toLowerCase()
        });
    });

    return results;
}

/* ---------------------------------------------------------------------------------------
 * mkvdrama.net — HTML search (no browser needed)
 * ------------------------------------------------------------------------------------- */

// Paths that appear in the nav/footer of every page and must never be treated as titles.
const NET_NON_TITLE_PATHS = /^\/(search|titles|genres|country|cast|tag|account|bookmark|schedule|preferences|how-to-download|contact-us|dmca|disclaimer|page|wp-|static|cdn-cgi|favicon)/i;

function parseNetSearchResults(html) {
    const $ = cheerio.load(html);
    const results = [];
    const seen = new Set();

    $('a[href]').each((_, el) => {
        const $el = $(el);
        const href = $el.attr('href');
        if (!href || !href.startsWith('/') || href.startsWith('//')) return;
        if (NET_NON_TITLE_PATHS.test(href) || href.includes('?')) return;
        if (!/^\/[a-z0-9][a-z0-9-]{3,}$/i.test(href)) return;

        const absolute = `${BASE_URL}${href}`;
        if (seen.has(absolute)) return;
        seen.add(absolute);

        const title = ($el.attr('title') || $el.text() || '').replace(/\s+/g, ' ').trim();
        if (!title || title.length < 2) return;
        const poster = $el.find('img').attr('src') || $el.closest('article, .bs, .bsx').find('img').attr('src') || null;

        results.push({
            title,
            url: absolute,
            year: parseYear(title),
            poster,
            slug: extractSlug(absolute),
            normalizedTitle: title.toLowerCase()
        });
    });

    return results;
}

async function searchNet(query) {
    const url = `${BASE_URL}/search?q=${encodeURIComponent(query)}`;
    const proxyModeEnv = process.env.MKVDRAMA_REMOTE_DNS;
    const routes = [];
    if (proxyModeEnv === 'false') {
        routes.push({ remoteDns: false, label: 'socks5' });
    } else if (proxyModeEnv === 'true') {
        routes.push({ remoteDns: true, label: 'socks5h' });
    } else {
        routes.push({ remoteDns: true, label: 'socks5h' });
        routes.push({ remoteDns: false, label: 'socks5' });
    }
    if (TOR_PROXY_URL && TOR_ENABLED) {
        routes.push({ tor: true, label: 'tor' });
    }
    const startedAt = Date.now();
    let lastError = null;

    const sleepBeforeNext = async (attempt, minDelayMs = 0) => {
        const left = NET_SEARCH_RETRY_BUDGET_MS - (Date.now() - startedAt);
        const backoff = NET_SEARCH_RETRY_DELAY_MS * (2 ** (attempt - 1));
        const delay = Math.min(Math.max(backoff, minDelayMs), Math.max(0, left));
        if (delay > 0) {
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    };

    for (let attempt = 1; attempt <= NET_SEARCH_MAX_ATTEMPTS; attempt += 1) {
        const remaining = NET_SEARCH_RETRY_BUDGET_MS - (Date.now() - startedAt);
        if (remaining <= 0) break;

        let response;
        const route = routes[(attempt - 1) % routes.length];
        const agent = route.tor ? getTorAgent() : getProxyAgent(route.remoteDns);
        if (route.tor && !agent) {
            lastError = new Error('Tor proxy agent unavailable');
            console.log(`[MKVDrama] .net search attempt ${attempt}/${NET_SEARCH_MAX_ATTEMPTS} [tor] for "${query}" failed: ${lastError.message}`);
            if (attempt < NET_SEARCH_MAX_ATTEMPTS) await sleepBeforeNext(attempt);
            continue;
        }
        try {
            response = await makeRequest(url, {
                parseHTML: false,
                allowRedirects: true,
                timeout: Math.max(1000, Math.min(DIRECT_TIMEOUT_MS, remaining)),
                maxRetries: 0,
                // The same route serves JSON without this header, and the JSON skin is 401 for
                // anonymous search ("Invalid API key").
                headers: netHeaders(),
                ...(agent ? { agent } : {})
            });
        } catch (err) {
            lastError = err;
            console.log(`[MKVDrama] .net search attempt ${attempt}/${NET_SEARCH_MAX_ATTEMPTS} [${route.label}] for "${query}" failed: ${err.message}`);
            if (attempt < NET_SEARCH_MAX_ATTEMPTS) await sleepBeforeNext(attempt);
            continue;
        }

        const retryAfterMs = (response.statusCode === 429 || response.statusCode === 503)
            ? parseRetryAfterMs(response.headers)
            : 0;
        if (response.statusCode === 429) {
            lastError = new Error(`HTTP 429 for ${url}`);
            console.log(`[MKVDrama] .net search attempt ${attempt}/${NET_SEARCH_MAX_ATTEMPTS} [${route.label}] for "${query}" returned 429${retryAfterMs ? ` (retry-after ${retryAfterMs}ms)` : ''}`);
        } else if (response.statusCode === 403 || isCloudflareChallenge(response.body, response.statusCode)) {
            lastError = new Error(`Cloudflare challenge (HTTP ${response.statusCode})`);
            console.log(`[MKVDrama] .net search attempt ${attempt}/${NET_SEARCH_MAX_ATTEMPTS} [${route.label}] for "${query}" hit challenge (HTTP ${response.statusCode})`);
        } else if (response.statusCode >= 500) {
            lastError = new Error(`HTTP ${response.statusCode} for ${url}`);
            console.log(`[MKVDrama] .net search attempt ${attempt}/${NET_SEARCH_MAX_ATTEMPTS} [${route.label}] for "${query}" returned HTTP ${response.statusCode}`);
        } else if (response.statusCode >= 400) {
            throw new Error(`HTTP ${response.statusCode} for ${url}`);
        } else {
            if (attempt > 1) {
                console.log(`[MKVDrama] .net search for "${query}" succeeded on attempt ${attempt}/${NET_SEARCH_MAX_ATTEMPTS} [${route.label}]`);
            }
            return parseNetSearchResults(response.body || '');
        }

        if (attempt < NET_SEARCH_MAX_ATTEMPTS) await sleepBeforeNext(attempt, retryAfterMs);
    }

    throw lastError || new Error(`HTTP search budget exhausted for ${url}`);
}

function netHeaders() {
    return {
        'User-Agent': USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9'
    };
}

/* ---------------------------------------------------------------------------------------
 * mkvdrama.net — title page via the headed patchright browser
 * ------------------------------------------------------------------------------------- */

// The browser context is keyed by proxy URL and shared with viewcrate. Use the exact same
// env the resolver feeds it, otherwise the two callers tear each other's context down and
// every OUO click pays a fresh Chrome launch.
function browserProxyUrl() {
    return process.env.HTTP_RESOLVER_BROWSER_PROXY_URL
        || process.env.FLARESOLVERR_PROXY_URL
        || process.env.MKVDRAMA_BROWSER_PROXY_URL
        || '';
}

function parseEpisodeRangeLabel(label) {
    const text = String(label || '');
    if (!text) return null;
    const range = text.match(/(\d{1,3})\s*[-–]\s*(\d{1,3})/);
    if (range) return { start: parseInt(range[1], 10), end: parseInt(range[2], 10) };
    const single = text.match(/episode\s*(\d{1,3})/i) || text.match(/\bE(\d{1,3})\b/i);
    if (single) {
        const n = parseInt(single[1], 10);
        return { start: n, end: n };
    }
    return null;
}

const netContentCache = new Map();   // slug -> { value, ts }
const netInflight = new Map();       // slug -> Promise

async function loadContentNet(slugUrl) {
    const slug = extractSlug(slugUrl);
    if (!slug) return null;

    const cached = cacheGet(netContentCache, slug);
    if (cached) return cached;
    if (netInflight.has(slug)) return netInflight.get(slug);

    const job = (async () => {
        const { getPatchrightContext } = await import('../../util/patchright-browser.js');
        const ctx = await getPatchrightContext({ proxyUrl: browserProxyUrl() });
        const page = await ctx.newPage();
        const target = slugUrl.startsWith('http') ? slugUrl : `${BASE_URL}/${slug}`;

        try {
            await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 });

            // The gate/decrypt handshake runs on its own; poll until the decrypted
            // `.soraddlx` block appears (Turnstile solve ~5s warm, ~20-30s cold).
            const deadline = Date.now() + NET_GATE_TIMEOUT_MS;
            let payload = null;
            while (Date.now() < deadline) {
                payload = await page.evaluate(() => {
                    const root = document.querySelector('.soraddlx');
                    if (!root) return null;
                    const groups = [...root.querySelectorAll('.soraurlx')].map(group => ({
                        quality: (group.querySelector('strong')?.textContent || '').trim(),
                        links: [...group.querySelectorAll('a[href]')].map(a => a.getAttribute('href')).filter(Boolean)
                    })).filter(group => group.links.length > 0);
                    if (groups.length === 0) return null;
                    return {
                        pageTitle: (document.querySelector('h1')?.textContent || '').trim(),
                        range: (root.querySelector('.sorattlx h3')?.textContent || '').trim() || null,
                        password: (root.querySelector('[data-download-password]')?.textContent || '').trim() || null,
                        groups
                    };
                }).catch(() => null);
                if (payload) break;
                await new Promise(resolve => setTimeout(resolve, NET_POLL_INTERVAL_MS));
            }

            if (!payload) {
                console.log(`[MKVDrama] .net gate did not release for ${slug} within ${NET_GATE_TIMEOUT_MS}ms`);
                return null;
            }

            const episodeRange = parseEpisodeRangeLabel(payload.range);
            const downloadLinks = [];
            const seen = new Set();

            for (const group of payload.groups) {
                const quality = normalizeResolution(group.quality);
                const candidates = [];
                for (const href of group.links.slice(0, NET_INSPECT_LINKS_PER_QUALITY)) {
                    const absolute = href.startsWith('http') ? href : `${BASE_URL}${href.startsWith('/') ? '' : '/'}${href}`;
                    // `_c/<token>` 307s to the actual shortlink. Resolve with the page's cookies
                    // (plain HTTP gets 403 on both the gate and these links).
                    let finalUrl = null;
                    try {
                        const response = await ctx.request.get(absolute, { maxRedirects: 0, timeout: 30000 });
                        finalUrl = response.headers()['location'] || null;
                        if (finalUrl && finalUrl.includes('mkvdrama.')) finalUrl = null;
                    } catch (err) {
                        console.log(`[MKVDrama] Failed to resolve ${absolute.slice(-12)}: ${err.message.slice(0, 80)}`);
                    }
                    if (!finalUrl) continue;

                    let host = '';
                    try { host = new URL(finalUrl).hostname; } catch { /* ignore */ }
                    if (isUnsupportedShortlinkHost(host)) continue;
                    candidates.push({
                        url: finalUrl,
                        label: payload.range ? `${group.quality || quality}` : (group.quality || 'Download'),
                        linkText: '',
                        quality,
                        host
                    });
                }

                // Emit the best-ranked resolvable mirror(s); if a quality block only has
                // exe.io links it yields nothing and the quality is dropped entirely.
                candidates.sort((a, b) => hostPriority(a.host) - hostPriority(b.host));
                let emittedForGroup = 0;
                for (const candidate of candidates) {
                    if (emittedForGroup >= NET_MAX_LINKS_PER_QUALITY) break;
                    if (seen.has(candidate.url)) continue;
                    seen.add(candidate.url);
                    downloadLinks.push(candidate);
                    emittedForGroup += 1;
                }
            }

            if (downloadLinks.length === 0) {
                console.log(`[MKVDrama] .net page ${slug} decrypted but yielded no shortlink`);
                return null;
            }

            const value = {
                title: payload.pageTitle || '',
                password: payload.password,
                episodeRange,
                downloadLinks,
                source: 'net'
            };
            cacheSet(netContentCache, slug, value);
            console.log(`[MKVDrama] .net ${slug}: ${downloadLinks.length} link(s)${episodeRange ? `, episodes ${episodeRange.start}-${episodeRange.end}` : ''}`);
            return value;
        } finally {
            await page.close().catch(() => {});
        }
    })();

    netInflight.set(slug, job);
    try {
        return await job;
    } finally {
        netInflight.delete(slug);
    }
}

export async function scrapeMkvDramaSearch(query) {
    const cleanQuery = String(query || '').trim();
    if (!cleanQuery) return [];

    const cached = cacheGet(searchCache, cleanQuery);
    if (cached) return cached;

    console.log(`[MKVDrama] Search: "${cleanQuery}"`);

    // .net HTML search first: it is the canonical catalogue, needs no solver, and returns
    // the slugs the browser path expects.
    if (CONTENT_SOURCE !== 'top' && /mkvdrama\.net/i.test(BASE_URL)) {
        try {
            const results = await searchNet(cleanQuery);
            console.log(`[MKVDrama] Search "${cleanQuery}" (.net): ${results.length} result(s)`);
            if (results.length > 0) {
                cacheSet(searchCache, cleanQuery, results);
                return results;
            }
        } catch (err) {
            console.log(`[MKVDrama] .net search failed for "${cleanQuery}": ${err.message}`);
        }
        if (CONTENT_SOURCE !== 'auto') return [];
    }

    return searchTop(cleanQuery);
}

async function searchTop(cleanQuery) {
    const url = `${FALLBACK_BASE_URL}/?s=${encodeURIComponent(cleanQuery)}`;
    try {
        const html = await fetchHtml(url);
        const results = parseSearchResults(html);
        console.log(`[MKVDrama] Search "${cleanQuery}" (.top): ${results.length} result(s)`);
        if (results.length > 0) cacheSet(searchCache, cleanQuery, results);
        return results;
    } catch (err) {
        console.error(`[MKVDrama] Search failed for "${cleanQuery}": ${err.message}`);
        return [];
    }
}

/**
 * Parse download links from a title page.
 * Each `.soraurlx` block is `<strong>LABEL</strong> <a href="URL">Link N</a>`.
 */
function parseDownloadLinks(html) {
    const $ = cheerio.load(html);
    const links = [];
    const seen = new Set();

    const push = (label, href, linkText) => {
        if (!href || !/^https?:/i.test(href)) return;
        const lowerHref = href.toLowerCase();
        // "Watch" rows point at streaming mirrors (kisskh), not downloadable files.
        if (lowerHref.includes('kisskh')) return;
        if (/^watch$/i.test(String(label).trim())) return;

        const key = href.replace(/#.*$/, '');
        if (seen.has(key)) return;
        seen.add(key);

        const combined = `${label} ${linkText}`.trim();
        let host = '';
        try { host = new URL(href).hostname; } catch { /* ignore */ }

        links.push({
            url: href,
            label: String(label || 'Download').trim(),
            linkText: String(linkText || '').trim(),
            quality: normalizeResolution(combined),
            host
        });
    };

    $('.soraddlx, .soraddl, .soradd').each((_, block) => {
        $(block).find('.soraurlx, .soraurl').each((__, box) => {
            const $box = $(box);
            const label = $box.find('strong').first().text().trim()
                || $box.find('span').first().text().trim()
                || 'Download';
            $box.find('a[href]').each((___, anchor) => {
                const $a = $(anchor);
                push(label, $a.attr('href'), $a.text());
            });
        });
    });

    return links;
}

function parseTitle(html) {
    const $ = cheerio.load(html);
    const title = $('h1.entry-title').first().text()
        || $('.entry-title').first().text()
        || $('h1').first().text()
        || '';
    return title.replace(/\s+/g, ' ').trim();
}

/**
 * The synopsis carries the archive password for the hoster files, e.g.
 * "Password  671". viewcrate's password prompt accepts it, so surface it as a hint
 * instead of making the user read the post body.
 */
function parsePassword(html) {
    const $ = cheerio.load(html);
    const text = $('.entry-content, [itemprop="description"]').first().text()
        || $.root().text();
    const match = String(text).match(/\bpassword\s*[:=]?\s*([A-Za-z0-9_-]{2,32})\b/i);
    return match ? match[1] : null;
}

function parseEpisodeRange(html) {
    const $ = cheerio.load(html);
    const label = $('.soraddlx .sorattlx h3').first().text() || $('.soraddlx h3').first().text();
    return parseEpisodeRangeLabel(label);
}

async function loadContentTop(postUrl) {
    const slug = extractSlug(postUrl);
    if (!slug) return null;

    const cached = cacheGet(contentCache, slug);
    if (cached) return cached;

    try {
        const html = await fetchHtml(postUrl);
        const title = parseTitle(html);
        const password = parsePassword(html);
        const downloadLinks = parseDownloadLinks(html);
        if (downloadLinks.length === 0) return null;
        const result = { title, password, episodeRange: parseEpisodeRange(html), downloadLinks, source: 'top' };
        cacheSet(contentCache, slug, result);
        console.log(`[MKVDrama] .top ${slug}: ${downloadLinks.length} download link(s)`);
        return result;
    } catch (err) {
        console.error(`[MKVDrama] Failed to load ${slug}: ${err.message}`);
        return null;
    }
}

/**
 * Load a title page.
 *
 * `pageUrl` is expected to be a mkvdrama.net slug URL when the .net source is active. If the
 * browser path cannot get past the gate, `opts.title` lets us fall back to the WordPress
 * mirror — the two sites use unrelated slugs (`a-love-other-than-yours-e8fngctq` vs
 * `a-love-other-than-yours-2026`), so the fallback has to re-search by title.
 */
export async function loadMkvDramaContent(pageUrl, opts = {}) {
    const empty = { title: '', password: null, episodeRange: null, downloadLinks: [] };
    if (!pageUrl) return empty;

    const slug = extractSlug(pageUrl);
    if (!slug) return empty;

    const isTopUrl = /mkvdrama\.top/i.test(pageUrl);
    const wantNet = !isTopUrl && CONTENT_SOURCE !== 'top';

    if (wantNet) {
        try {
            const net = await loadContentNet(pageUrl);
            if (net) return net;
        } catch (err) {
            console.log(`[MKVDrama] .net load failed for ${slug}: ${err.message}`);
        }
        if (CONTENT_SOURCE === 'net') return empty;
    }

    if (isTopUrl) {
        return (await loadContentTop(pageUrl)) || empty;
    }

    // Fallback: search the WordPress mirror by title and load its page.
    const title = opts.title || '';
    if (!title) return empty;
    try {
        const results = await searchTop(title);
        if (results.length === 0) return empty;
        const best = results[0];
        return (await loadContentTop(best.url)) || empty;
    } catch (err) {
        console.log(`[MKVDrama] .top fallback failed for "${title}": ${err.message}`);
        return empty;
    }
}
