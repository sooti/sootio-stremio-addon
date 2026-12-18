/**
 * MkvBase search helpers
 * mkvbase.site is a Next.js "private link search" index: it doesn't host anything
 * itself, it just returns third-party download-host links (hubcloud, gdflix, ...)
 * for a query. Its /api/links endpoint is gated by a home-rolled anti-bot scheme:
 *   1. GET / issues cookies: mkv_client_key, mkv_challenge ("<prefix>:<difficulty>:..."),
 *      mkv_seq, mkv_session (HttpOnly).
 *   2. Client XORs the query with (timestamp % 256), solves a SHA-256 proof-of-work
 *      against the challenge prefix/difficulty, then HMAC-SHA256-signs
 *      "<xoredQuery>:<timestamp>:<seq>:<nonce>:<mouseEntropy>" using mkv_client_key.
 *   3. GET /api/links?q=<xoredQuery>&t=<timestamp>&seq=<seq>&pow=<nonce>&ent=<entropy>&sig=<hmac>
 *      with the same cookies attached. A zero "ent" (no simulated mouse movement)
 *      is rejected as a bot signal, so a small nonzero value is sent.
 * All of this is reverse-engineered from mkvbase's own client JS bundle (no auth
 * bypass — it's the same request their web page makes) and re-implemented here in
 * Node since we don't run a browser for this provider.
 */

import crypto from 'crypto';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { makeRequest } from '../../utils/http.js';
import { getPatchrightProxyUrl } from '../../utils/patchright-fetch.js';
import { getPatchrightContext, clickTurnstileOnce } from '../../util/patchright-browser.js';

const BASE_URL = (process.env.MKVBASE_BASE_URL || 'https://mkvbase.site').replace(/\/+$/, '');
const PROVIDER = 'MkvBase';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// mkv_challenge itself expires after 30 minutes server-side (Max-Age=1800); refresh a
// bit early so we're never caught trying to sign against an already-expired challenge.
const CHALLENGE_TTL_MS = parseInt(process.env.MKVBASE_CHALLENGE_TTL_MS, 10) || 25 * 60 * 1000;
const POW_MAX_ITERATIONS = 2_000_000;

let cachedSession = null; // { cookies: {...}, fetchedAt }
let sessionPromise = null; // in-flight fetchChallenge(), so concurrent searches share one handshake

// Three-tier fallback for reaching mkvbase.site, cheapest/fastest first:
//   1. Direct — normally fine, but has been getting rate-limited/blocked by the site.
//   2. The shared SOCKS proxy every other http-streams provider uses.
//   3. A dedicated Tor rotating proxy (docker-compose service mkvbase-tor-proxy),
//      only reached for once tiers 1+2 have both failed. Deliberately last: Tor
//      exit latency is high/variable, and mkvbase.site sits behind Cloudflare,
//      which flags a fair number of exit nodes itself, so it's a lower hit-rate
//      option than the other two, not a preferred one.
// Each tier backs off for a while after failing so we're not paying for a failed
// hop on every single request; re-probed periodically in case it recovers.
// Env var is shared (not mkvbase-specific) — 4khdhub/extraction.js uses the same
// rotating Tor proxy for its own Cloudflare-challenged hosts (hubdrive.tips etc).
const TOR_PROXY_URL = process.env.HTTP_STREAMS_TOR_PROXY_URL || '';
const RECHECK_MS = parseInt(process.env.MKVBASE_TIER_RECHECK_MS, 10) || 10 * 60 * 1000;
let directBlockedUntil = 0;
let proxyBlockedUntil = 0;
let torAgent = null;

function getTorAgent() {
    if (!TOR_PROXY_URL) return null;
    if (!torAgent) {
        torAgent = new HttpsProxyAgent(TOR_PROXY_URL, { timeout: 15000 });
    }
    return torAgent;
}

// makeRequest resolves on every status code (no throw for 4xx/5xx — see
// lib/http-streams/utils/http.js), so a rate-limit/block response sails through
// as a "successful" promise. Without this check, requestWithFallback only ever
// escalated tiers on a thrown network error and a 429 (mkvbase's own rate-limit,
// observed directly) would resolve as if it worked, skip the proxy/Tor tiers
// entirely, and only fail downstream once fetchChallenge() found no anti-bot
// cookies on the 429 body — by which point it was too late to retry a tier.
function isBlockedResponse(response) {
    const status = response?.statusCode;
    return !status || status === 429 || status === 403 || status >= 500;
}

async function requestWithFallback(url, options = {}) {
    if (Date.now() >= directBlockedUntil) {
        try {
            const response = await makeRequest(url, { ...options, disableProxy: true });
            if (!isBlockedResponse(response)) return response;
            console.log(`[${PROVIDER}] Direct request got status ${response.statusCode} for ${url}, falling back to shared proxy`);
            directBlockedUntil = Date.now() + RECHECK_MS;
        } catch (err) {
            console.log(`[${PROVIDER}] Direct request failed for ${url} (${err.message}), falling back to shared proxy`);
            directBlockedUntil = Date.now() + RECHECK_MS;
        }
    }

    if (Date.now() >= proxyBlockedUntil) {
        try {
            const response = await makeRequest(url, { ...options, disableProxy: false });
            if (!isBlockedResponse(response)) return response;
            console.log(`[${PROVIDER}] Shared-proxy request got status ${response.statusCode} for ${url}, falling back to Tor`);
            proxyBlockedUntil = Date.now() + RECHECK_MS;
        } catch (err) {
            console.log(`[${PROVIDER}] Shared-proxy request failed for ${url} (${err.message}), falling back to Tor`);
            proxyBlockedUntil = Date.now() + RECHECK_MS;
        }
    }

    const agent = getTorAgent();
    if (!agent) {
        // No Tor proxy configured (or both other tiers currently backed off with
        // no Tor to fall back to) — surface the real failure instead of a
        // confusing "no agent" error.
        return makeRequest(url, { ...options, disableProxy: false });
    }
    console.log(`[${PROVIDER}] Trying Tor rotating proxy for ${url}`);
    return makeRequest(url, { ...options, agent });
}

function parseSetCookies(setCookieHeader) {
    const jar = {};
    const list = Array.isArray(setCookieHeader) ? setCookieHeader : (setCookieHeader ? [setCookieHeader] : []);
    for (const entry of list) {
        const pair = entry.split(';')[0];
        const eqIdx = pair.indexOf('=');
        if (eqIdx === -1) continue;
        const key = pair.slice(0, eqIdx).trim();
        const value = pair.slice(eqIdx + 1).trim();
        try {
            jar[key] = decodeURIComponent(value);
        } catch {
            jar[key] = value;
        }
    }
    return jar;
}

function getCookieValue(cookies, name) {
    const raw = cookies?.[name];
    if (raw == null) return '';
    const value = String(raw);
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function cookiesFromContext(cookies = []) {
    const jar = {};
    for (const c of cookies || []) {
        if (!c?.name || c.value === undefined) continue;
        const domain = String(c.domain || '').toLowerCase();
        if (domain && !domain.includes('mkvbase.site')) continue;
        if (/^(?:_ga|_gid|_gat)/.test(c.name)) continue;
        jar[c.name] = String(c.value);
    }
    return jar;
}

function mergeSetCookieHeaders(session, setCookieHeader) {
    if (!session?.cookies) return;
    const fresh = parseSetCookies(setCookieHeader);
    for (const [name, value] of Object.entries(fresh)) {
        if (value !== undefined) session.cookies[name] = value;
    }
}

async function fetchChallenge() {
    let response = null;
    try {
        response = await requestWithFallback(`${BASE_URL}/`, {
            headers: { 'User-Agent': UA },
            timeout: 10000
        });
    } catch (err) {
        throw new Error(`Direct/proxy challenge fetch failed: ${err.message}`);
    }

    const cookies = parseSetCookies(response?.headers?.['set-cookie']);
    if (!cookies.mkv_client_key || !cookies.mkv_challenge) {
        throw new Error(`Homepage blocked (${response?.statusCode ?? 'no response'}): missing anti-bot cookies`);
    }

    cachedSession = { cookies, userAgent: UA, fetchedAt: Date.now() };
    return cachedSession;
}

async function getSession(forceRefresh = false) {
    if (!forceRefresh && cachedSession && (Date.now() - cachedSession.fetchedAt) < CHALLENGE_TTL_MS) {
        return cachedSession;
    }
    if (!sessionPromise) {
        sessionPromise = fetchChallenge().finally(() => { sessionPromise = null; });
    }
    return sessionPromise;
}

function sha256Hex(str) {
    return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function hmacSha256Hex(key, message) {
    return crypto.createHmac('sha256', key).update(message, 'utf8').digest('hex');
}

function xorHex(str, keyByte) {
    // The site XORs the UTF-8 bytes of the query with the low byte of the
    // timestamp, then hex-encodes each byte (matches the browser bundle's
    // TextEncoder-based loop, including non-ASCII queries).
    const bytes = Buffer.from(String(str || ''), 'utf8');
    let out = '';
    for (const byte of bytes) {
        out += ((byte ^ keyByte) & 0xff).toString(16).padStart(2, '0');
    }
    return out;
}

// Mirrors the client-side PoW: find a nonce so that
// sha256(sha256(`${challengePrefix}:${nonce}`) + ':' + r) starts with `difficulty` zero hex chars.
function solvePow(challengePrefix, difficulty, r) {
    const zeros = '0'.repeat(difficulty);
    for (let nonce = 0; nonce < POW_MAX_ITERATIONS; nonce++) {
        const inner = sha256Hex(`${challengePrefix}:${nonce}`);
        const outer = sha256Hex(`${inner}:${r}`);
        if (outer.startsWith(zeros)) return nonce;
    }
    throw new Error('MkvBase PoW solve exceeded iteration cap');
}

function cookieHeaderFrom(cookies) {
    return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
}

function buildSignedApiUrl(query, cookies, now = Date.now()) {
    const challenge = getCookieValue(cookies, 'mkv_challenge');
    const [challengePrefix, difficultyStr] = challenge.split(':');
    const difficulty = Number(difficultyStr) || 2;
    const seq = getCookieValue(cookies, 'mkv_seq') || '1';
    const clientKey = getCookieValue(cookies, 'mkv_client_key');
    if (!challengePrefix || !clientKey) {
        throw new Error('Missing mkvbase PoW challenge/client key cookies');
    }

    const t = now;
    const r = xorHex(query, t % 256);
    const nonce = solvePow(challengePrefix, difficulty, r);
    // The bundle sends the mouse/keyboard entropy ref floored at 10 (no
    // movement yet on a fresh page), and the server accepts that value.
    const ent = 10;
    const message = `${r}:${t}:${seq}:${nonce}:${ent}`;
    const sig = hmacSha256Hex(clientKey, message);
    return `${BASE_URL}/api/links?q=${encodeURIComponent(r)}&t=${t}&seq=${seq}&pow=${nonce}&ent=${ent}&sig=${sig}`;
}

async function callLinksApi(query, session) {
    const { cookies } = session;
    const apiUrl = buildSignedApiUrl(query, cookies);

    const response = await requestWithFallback(apiUrl, {
        headers: {
            'User-Agent': session.userAgent || UA,
            'X-Requested-With': 'XMLHttpRequest',
            'Accept': 'application/json, text/plain, */*',
            'Cookie': cookieHeaderFrom(cookies)
        },
        timeout: 10000
    });

    mergeSetCookieHeaders(session, response.headers?.['set-cookie']);

    if (response.statusCode !== 200) {
        throw new Error(`/api/links returned ${response.statusCode}: ${(response.body || '').slice(0, 200)}`);
    }

    let parsed;
    try {
        parsed = JSON.parse(response.body);
    } catch {
        throw new Error('/api/links returned non-JSON body');
    }

    if (parsed?.error) {
        throw new Error(`/api/links error: ${parsed.error}`);
    }
    return Array.isArray(parsed?.results) ? parsed.results : [];
}

async function waitForReadyMkvBasePage(page, timeoutMs = 45000) {
    const readyDeadline = Date.now() + timeoutMs;
    while (Date.now() < readyDeadline) {
        await new Promise(r => setTimeout(r, 600));
        const state = await page.evaluate(() => {
            const input = document.querySelector('input[placeholder*="Search" i], input[type="search"], input[type="text"]');
            const rect = input?.getBoundingClientRect?.();
            return {
                title: document.title || '',
                url: location.href || '',
                body: (document.body?.innerText || '').slice(0, 400),
                hasInput: Boolean(input && rect && rect.width > 0 && rect.height > 0)
            };
        }).catch(() => null);
        if (!state) continue;
        const looksBlocked = /just a moment|attention required|performing security verification|verify you are human|too many requests|error 1\d{3}|access denied|forbidden|rate limit/i.test(`${state.title}\n${state.body}`);
        if (!looksBlocked && /mkv\s*base/i.test(state.title) && state.hasInput) {
            return true;
        }
        await clickTurnstileOnce(page).catch(() => {});
    }
    return false;
}

/**
 * Tier 2: compute the PoW/signature in Node, but route the API request through
 * an already Cloudflare-cleared patchright page (plain Node HTTP cannot pass
 * mkvbase's CF TLS/fingerprint check even with copied cookies).
 */
async function searchMkvBaseWithNodePowOnPage(query, ctx, page) {
    for (let attempt = 0; attempt < 2; attempt++) {
        let cookies = cookiesFromContext(await ctx.cookies().catch(() => []));
        if (!cookies.mkv_client_key || !cookies.mkv_challenge) {
            await page.evaluate(async () => {
                try { await fetch('/api/links', { headers: { 'X-Requested-With': 'XMLHttpRequest' } }); } catch { /* ignore */ }
            }).catch(() => {});
            await new Promise(r => setTimeout(r, 300));
            cookies = cookiesFromContext(await ctx.cookies().catch(() => []));
        }
        if (!cookies.mkv_client_key || !cookies.mkv_challenge) {
            console.log(`[${PROVIDER}] Node-PoW browser path missing mkvbase cookies`);
            return null;
        }

        const apiUrl = buildSignedApiUrl(query, cookies);
        const result = await page.evaluate(async (u) => {
            try {
                const r = await fetch(u, {
                    headers: {
                        'Accept': 'application/json, text/plain, */*',
                        'X-Requested-With': 'XMLHttpRequest'
                    },
                    credentials: 'include'
                });
                return { status: r.status, text: await r.text() };
            } catch (err) {
                return { error: err?.message || String(err) };
            }
        }, apiUrl).catch(err => ({ error: err?.message || String(err) }));

        // Persist the freshly rotated challenge cookies for later queries.
        const postCookies = cookiesFromContext(await ctx.cookies().catch(() => []));
        if (postCookies.mkv_client_key && postCookies.mkv_challenge) {
            const userAgent = await page.evaluate(() => navigator.userAgent).catch(() => UA);
            cachedSession = { cookies: postCookies, userAgent: userAgent || UA, fetchedAt: Date.now() };
        }

        if (result?.error) {
            console.log(`[${PROVIDER}] Node-PoW browser fetch error: ${result.error}`);
            return null;
        }
        if (result?.status === 200) {
            let parsed;
            try {
                parsed = JSON.parse(result.text);
            } catch {
                console.log(`[${PROVIDER}] Node-PoW browser fetch returned non-JSON`);
                return null;
            }
            if (parsed?.error) {
                console.log(`[${PROVIDER}] Node-PoW browser API error: ${parsed.error}`);
                continue;
            }
            const results = Array.isArray(parsed?.results) ? parsed.results : [];
            console.log(`[${PROVIDER}] Node-PoW search "${query}" returned ${results.length} result(s)`);
            return results;
        }
        console.log(`[${PROVIDER}] Node-PoW browser API returned ${result?.status}: ${String(result?.text || '').slice(0, 160)}`);
        // A CF rate-limit / hard challenge won't be fixed by a retry or the UI
        // fallback in the same page; stop here instead of adding more requests.
        if (result?.status === 429) return [];
        await new Promise(r => setTimeout(r, 300));
    }
    return null;
}

/**
 * Tier 3: full browser-driven UI search on the same ready page (the page's own
 * JS computes/signs the PoW and issues the /api/links request).
 */
async function runMkvBaseUiSearch(query, page) {
    const input = page.locator('input[placeholder*="Search" i], input[type="text"], input[type="search"]').first();
    try {
        await input.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
        if (await input.count() === 0) {
            console.log(`[${PROVIDER}] Browser search input not found on ${page.url()}`);
            return [];
        }
        await input.click().catch(() => {});
        await input.fill(query).catch(() => {});
        await input.evaluate(el => {
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        }).catch(() => {});
        await new Promise(r => setTimeout(r, 500));

        const apiPromise = page.waitForResponse((res) => {
            const u = res.url();
            return u.includes('/api/links') && /[?&]q=/.test(u);
        }, { timeout: 15000 }).catch(() => null);

        const searchButton = page.locator('button', { hasText: /^\s*Search\s*$/i }).first();
        if (await searchButton.count() > 0) {
            await searchButton.click().catch(() => {});
        } else {
            await input.press('Enter').catch(() => {});
        }

        const apiRes = await apiPromise;
        if (!apiRes || apiRes.status() !== 200) {
            console.log(`[${PROVIDER}] Browser search API did not return 200 (${apiRes?.status?.() ?? 'no response'})`);
            return [];
        }
        const json = await apiRes.json().catch(() => null);
        const results = Array.isArray(json?.results) ? json.results : [];
        console.log(`[${PROVIDER}] Browser search "${query}" returned ${results.length} result(s)`);
        return results;
    } catch (err) {
        console.log(`[${PROVIDER}] Browser UI search failed for "${query}": ${err.message}`);
        return [];
    }
}

async function searchMkvBaseWithBrowser(query) {
    const ctx = await getPatchrightContext({ proxyUrl: getPatchrightProxyUrl() });
    const page = await ctx.newPage();
    try {
        await page.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        const ready = await waitForReadyMkvBasePage(page, 45000);
        if (!ready) {
            const info = await page.evaluate(() => ({
                title: document.title || '',
                body: (document.body?.innerText || '').slice(0, 150)
            })).catch(() => null);
            console.log(`[${PROVIDER}] Browser page not ready (${info?.title || 'no title'}): ${(info?.body || '').replace(/\s+/g, ' ').slice(0, 120)}`);
            return [];
        }
        // Let the homepage's initial /api/links (recent links) settle so it
        // doesn't rotate the challenge cookie between read and fetch.
        await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
        await new Promise(r => setTimeout(r, 300));

        const nodePowResults = await searchMkvBaseWithNodePowOnPage(query, ctx, page);
        if (Array.isArray(nodePowResults)) return nodePowResults;

        return await runMkvBaseUiSearch(query, page);
    } catch (err) {
        console.log(`[${PROVIDER}] Browser search failed for "${query}": ${err.message}`);
        return [];
    } finally {
        await page.close().catch(() => {});
    }
}

export async function searchMkvBase(query) {
    if (!query) return [];

    // Tier 1: pure Node PoW over direct/shared-proxy/Tor HTTP. Fastest path and
    // works whenever plain HTTP can reach /api/links past Cloudflare.
    let session = null;
    try {
        session = await getSession();
    } catch (err) {
        console.log(`[${PROVIDER}] Node challenge fetch failed for "${query}": ${err.message}`);
    }
    if (session) {
        try {
            const results = await callLinksApi(query, session);
            console.log(`[${PROVIDER}] Node PoW search "${query}" returned ${results.length} result(s)`);
            return results;
        } catch (err) {
            console.log(`[${PROVIDER}] Node PoW search failed for "${query}": ${err.message}`);
            // A rotated/expired challenge is worth one fresh-session retry.
            try {
                const freshSession = await getSession(true);
                const results = await callLinksApi(query, freshSession);
                console.log(`[${PROVIDER}] Node PoW search (fresh session) "${query}" returned ${results.length} result(s)`);
                return results;
            } catch (retryErr) {
                console.log(`[${PROVIDER}] Node PoW retry failed for "${query}": ${retryErr.message}`);
            }
        }
    }

    // Tier 2/3 share a single Cloudflare-cleared browser page: Node PoW fetch
    // first, then the page's own UI search flow as fallback.
    return await searchMkvBaseWithBrowser(query);
}
