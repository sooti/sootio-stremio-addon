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

async function fetchChallenge() {
    const response = await requestWithFallback(`${BASE_URL}/`, {
        headers: { 'User-Agent': UA },
        timeout: 10000
    });

    const cookies = parseSetCookies(response.headers?.['set-cookie']);
    if (!cookies.mkv_client_key || !cookies.mkv_challenge) {
        throw new Error('Missing anti-bot cookies from mkvbase homepage response');
    }

    cachedSession = { cookies, fetchedAt: Date.now() };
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
    let out = '';
    for (let i = 0; i < str.length; i++) {
        out += (str.charCodeAt(i) ^ keyByte).toString(16).padStart(2, '0');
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

async function callLinksApi(query, session) {
    const { cookies } = session;
    const [challengePrefix, difficultyStr] = String(cookies.mkv_challenge || '').split(':');
    const difficulty = Number(difficultyStr) || 4;
    const seq = cookies.mkv_seq || '0';
    const clientKey = cookies.mkv_client_key;

    const t = Date.now();
    const r = xorHex(query, t % 256);
    const nonce = solvePow(challengePrefix, difficulty, r);
    // The site treats ent=0 (no accumulated mouse/touch movement) as a bot signal and
    // 403s "Human interaction verification failed" — send a plausible nonzero value.
    const ent = 300 + Math.floor(Math.random() * 700);
    const message = `${r}:${t}:${seq}:${nonce}:${ent}`;
    const sig = hmacSha256Hex(clientKey, message);

    const apiUrl = `${BASE_URL}/api/links?q=${encodeURIComponent(r)}&t=${t}&seq=${seq}&pow=${nonce}&ent=${ent}&sig=${sig}`;

    const response = await requestWithFallback(apiUrl, {
        headers: {
            'User-Agent': UA,
            'X-Requested-With': 'XMLHttpRequest',
            'Cookie': cookieHeaderFrom(cookies)
        },
        timeout: 10000
    });

    if (response.statusCode !== 200) {
        throw new Error(`/api/links returned ${response.statusCode}: ${(response.body || '').slice(0, 200)}`);
    }

    let parsed;
    try {
        parsed = JSON.parse(response.body);
    } catch {
        throw new Error('/api/links returned non-JSON body');
    }

    return Array.isArray(parsed?.results) ? parsed.results : [];
}

/**
 * Search mkvbase.site's link index.
 * @param {string} query
 * @returns {Promise<Array<{id: number, title: string, url: string, created_at: string}>>}
 */
export async function searchMkvBase(query) {
    if (!query) return [];

    try {
        const session = await getSession();
        try {
            return await callLinksApi(query, session);
        } catch (err) {
            // The challenge cookie can expire (or our cached one may already be stale) —
            // refresh once and retry before giving up on this query.
            console.log(`[${PROVIDER}] Search attempt failed (${err.message}), refreshing challenge and retrying`);
            const freshSession = await getSession(true);
            return await callLinksApi(query, freshSession);
        }
    } catch (err) {
        console.log(`[${PROVIDER}] Search failed for "${query}": ${err.message}`);
        return [];
    }
}
