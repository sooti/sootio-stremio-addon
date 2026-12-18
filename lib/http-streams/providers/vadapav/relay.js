/**
 * Vadapav.mov Byte Relay
 *
 * `{BASE_URL}/f/:id` (the actual file bytes) is Cloudflare-challenged from every
 * egress tested on this server — direct, the default warp proxy (which clears
 * `/api/*` fine), and the dedicated Tor proxy — while a 302-redirect-based resolve
 * (this app's normal http-streams model, see lib/http-streams/resolvers/http-resolver.js)
 * hands the raw URL to the CLIENT, who then has no way to pass whatever bypass this
 * server used. So for vadapav specifically, this server must fetch the bytes itself
 * (using a FlareSolverr-solved cf_clearance cookie, cached and reused) and relay them
 * to the Stremio client over our own connection instead of redirecting to the origin.
 *
 * Wired in from server.js: `/resolve/httpstreaming/:url` redirects a vadapav.mov/f/:id
 * URL to `/vadapav-relay/:fileId` on this same server, which this module serves.
 *
 * UPSTREAM DEAD since Nov 2026: vadapav.mov apex has no A/AAAA, www/api NXDOMAIN.
 * Disabled by default via DISABLED_HTTP_PROVIDERS=vadapav. The route fails fast with a
 * clear 503 while disabled instead of running a doomed FlareSolverr solve.
 */

import https from 'node:https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import {
    fetchWithFlaresolverr,
    getCachedCookies,
    cacheCookies,
    clearCachedCookies
} from '../../../util/flaresolverr-manager.js';
import * as config from '../../../config.js';
import { BASE_URL } from './search.js';
import { isHttpProviderDisabled } from '../../../util/disabled-http-providers.js';

const COOKIE_DOMAIN = 'vadapav.mov';
const FALLBACK_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const FILE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UPSTREAM_TIMEOUT_MS = parseInt(process.env.VADAPAV_RELAY_UPSTREAM_TIMEOUT_MS, 10) || 20000;
const SOLVE_TIMEOUT_MS = parseInt(process.env.VADAPAV_RELAY_SOLVE_TIMEOUT_MS, 10) || 45000;

// A cf_clearance cookie is bound to the IP that solved it. FlareSolverr solves
// through FLARESOLVERR_PROXY_URL (defaults to the shared warp proxy — see
// flaresolverr-manager.js) — the actual byte fetch MUST go out the same egress,
// or the cookie is presented from a different IP than the one Cloudflare issued
// it to and gets rejected. Forgetting this the first time meant the retry-with-
// cookies request still went out unproxied/direct and could never have worked.
const RELAY_PROXY_URL = config.FLARESOLVERR_PROXY_URL || process.env.FLARESOLVERR_PROXY_URL || '';
let relayProxyAgent = null;
function getRelayProxyAgent() {
    if (!RELAY_PROXY_URL) return null;
    if (!relayProxyAgent) {
        // socks5h://<host> (WARP) needs SocksProxyAgent — HttpsProxyAgent only
        // understands http(s):// CONNECT proxies and would silently misroute a
        // socks5h:// URL (or throw), same mistake caught the first time this
        // proxy fix was written. See lib/util/debrid-proxy.js createProxyAgent
        // for the same scheme dispatch used elsewhere in this codebase.
        relayProxyAgent = /^socks/i.test(RELAY_PROXY_URL)
            ? new SocksProxyAgent(RELAY_PROXY_URL, { timeout: UPSTREAM_TIMEOUT_MS })
            : new HttpsProxyAgent(RELAY_PROXY_URL, { timeout: UPSTREAM_TIMEOUT_MS });
    }
    return relayProxyAgent;
}

function cookiesArrayToHeader(cookies = []) {
    return cookies.map(c => `${c.name}=${c.value}`).join('; ');
}

async function solveAndCacheCookies() {
    const result = await fetchWithFlaresolverr(`${BASE_URL}/`, { timeout: SOLVE_TIMEOUT_MS });
    if (!result?.cookies?.length) {
        console.log('[Vadapav Relay] FlareSolverr solve returned no cookies');
        return null;
    }
    const cookieHeader = cookiesArrayToHeader(result.cookies);
    const userAgent = result.userAgent || FALLBACK_USER_AGENT;
    cacheCookies(COOKIE_DOMAIN, cookieHeader, userAgent);
    return { cookies: cookieHeader, userAgent };
}

function upstreamRequest(fileId, rangeHeader, session) {
    return new Promise((resolve, reject) => {
        const headers = {
            'User-Agent': session?.userAgent || FALLBACK_USER_AGENT,
            Accept: '*/*'
        };
        if (rangeHeader) headers.Range = rangeHeader;
        if (session?.cookies) headers.Cookie = session.cookies;

        const agent = getRelayProxyAgent();
        const req = https.request(`${BASE_URL}/f/${fileId}`, {
            method: 'GET',
            headers,
            timeout: UPSTREAM_TIMEOUT_MS,
            ...(agent ? { agent } : {})
        }, upstreamRes => resolve(upstreamRes));

        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('Upstream request timed out')));
        req.end();
    });
}

function isChallenge(upstreamRes) {
    return upstreamRes.statusCode === 403 && upstreamRes.headers['cf-mitigated'] === 'challenge';
}

function isDnsFailure(err) {
    const text = `${err?.code || ''} ${err?.message || ''}`;
    return /\b(ENOTFOUND|EAI_AGAIN|ENODATA)\b/i.test(text);
}

/**
 * Express handler: proxies `{BASE_URL}/f/:fileId` bytes through this server,
 * refreshing (and caching) a solved Cloudflare session on demand.
 */
export async function streamVadapavFile(fileId, req, res) {
    if (!FILE_ID_PATTERN.test(fileId)) {
        res.status(400).send('Invalid Vadapav file id');
        return;
    }
    if (isHttpProviderDisabled('vadapav')) {
        res.status(503).send('Vadapav upstream is offline (DNS dead since Nov 2026; provider disabled)');
        return;
    }

    const rangeHeader = req.headers.range;
    let session = getCachedCookies(COOKIE_DOMAIN);

    let upstreamRes;
    let upstreamError = null;
    try {
        upstreamRes = await upstreamRequest(fileId, rangeHeader, session);
    } catch (err) {
        upstreamError = err;
        console.log(`[Vadapav Relay] Upstream request failed: ${err.message}`);
        upstreamRes = null;
    }

    if (upstreamError && isDnsFailure(upstreamError)) {
        // vadapav.mov has no A/AAAA records since Nov 2026: a FlareSolverr solve cannot
        // fix authoritative DNS, so fail fast instead of burning the shared solver pool.
        res.status(502).send('Vadapav upstream DNS lookup failed (vadapav.mov is offline/dead)');
        return;
    }

    if (!upstreamRes || isChallenge(upstreamRes)) {
        if (upstreamRes) upstreamRes.resume(); // drain the challenge body before retrying
        console.log('[Vadapav Relay] Cached session missing/stale, solving via FlareSolverr...');
        clearCachedCookies(COOKIE_DOMAIN);
        session = await solveAndCacheCookies();

        if (!session) {
            res.status(502).send('Could not bypass upstream Cloudflare challenge (FlareSolverr unavailable)');
            return;
        }

        try {
            upstreamRes = await upstreamRequest(fileId, rangeHeader, session);
        } catch (err) {
            console.log(`[Vadapav Relay] Upstream request failed after solve: ${err.message}`);
            res.status(502).send('Upstream file request failed after solving challenge');
            return;
        }
    }

    if (isChallenge(upstreamRes)) {
        upstreamRes.resume();
        clearCachedCookies(COOKIE_DOMAIN);
        res.status(502).send('Upstream still Cloudflare-challenged after a fresh solve');
        return;
    }

    if (upstreamRes.statusCode >= 400) {
        upstreamRes.resume();
        res.status(upstreamRes.statusCode).send('Upstream returned an error');
        return;
    }

    res.status(upstreamRes.statusCode);
    ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach(header => {
        if (upstreamRes.headers[header]) res.setHeader(header, upstreamRes.headers[header]);
    });
    if (!upstreamRes.headers['accept-ranges']) res.setHeader('Accept-Ranges', 'bytes');

    upstreamRes.pipe(res);
    req.on('close', () => upstreamRes.destroy());
    upstreamRes.on('error', err => {
        console.log(`[Vadapav Relay] Upstream stream error: ${err.message}`);
        if (!res.headersSent) res.status(502).end();
        else res.end();
    });
}
