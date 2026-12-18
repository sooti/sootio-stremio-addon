/**
 * Standalone HTTP replication of the LinkPilot wrapper chain
 * (`en.thenaukriadda.in/?sid=...`).
 *
 * The chain is:
 *   1. GET  /?sid=...           -> auto-submit form `#lp-land` (POST `_lp_http`)
 *   2. POST /                   -> homepage + hidden form `#lp-s1-form`
 *   3. POST /<article-slug>/    -> article page with `#lp-btn-generate` /
 *                                  `#lp-btn-continue` and an inline script that
 *                                  sets a JS cookie (`sc(...)`) and computes the
 *                                  `?lp_go=...` URL
 *   4. GET  /?lp_go=...         -> tiny page with `location.replace("https://driveseed.org/r?...")`
 *   5. GET  driveseed /r?...    -> `window.location.replace("/file/<id>")`
 *
 * None of the stages requires executing arbitrary page JS once the inline
 * cookie/URL strings are extracted. This module mirrors
 * resolveLinkpilotWithPatchright (same signature / null-on-failure behaviour)
 * but uses Node HTTP(S) directly with a private cookie jar, long proxy
 * timeouts and retries on flaky 5xx responses.
 *
 * Note: shared `makeRequest` (utils/http.js) has no cookie jar and auto-follows
 * redirects without capturing intermediate Set-Cookie headers, so this module
 * keeps its own minimal HTTP client. Proxy selection mirrors the shared
 * debrid proxy config but builds a local agent with a timeout matching the
 * site's ~12-15s TTFB (the shared agent's 10s timeout hangs up first).
 */

import https from 'node:https';
import http from 'node:http';
import { URL, URLSearchParams } from 'node:url';
import * as cheerio from 'cheerio';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import debridProxyManager from '../../util/debrid-proxy.js';

const DEFAULT_TIMEOUT_MS = 180000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
const DEFAULT_MAX_RETRIES = 2; // 3 attempts total
const DEFAULT_RETRY_DELAY_MS = 1500;
const DEFAULT_MAX_HOPS = 25;
const DEFAULT_MAX_REDIRECTS = 10;
const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024; // 8MB safety cap
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const RETRYABLE_ERROR_CODES = new Set([
    'ECONNRESET',
    'ETIMEDOUT',
    'ESOCKETTIMEDOUT',
    'EPIPE',
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EAI_AGAIN',
    'ENOTFOUND',
    'UND_ERR_SOCKET'
]);

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function createLogger(options = {}) {
    const logger = options.logger || console;
    const enabled = options.debug === true;
    return {
        debug: (...args) => {
            if (enabled && typeof logger.log === 'function') logger.log('[linkpilot-http]', ...args);
        }
    };
}

function hasHeader(headers, name) {
    const lower = name.toLowerCase();
    return Object.keys(headers).some(key => key.toLowerCase() === lower);
}

function deleteHeaders(headers, names) {
    for (const name of names) {
        const lower = name.toLowerCase();
        for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === lower) delete headers[key];
        }
    }
}

function unescapeJsString(raw) {
    return String(raw || '').replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (match, esc) => {
        if (esc[0] === 'u' || esc[0] === 'x') {
            const code = parseInt(esc.slice(1), 16);
            return Number.isFinite(code) ? String.fromCharCode(code) : match;
        }
        switch (esc) {
            case 'n': return '\n';
            case 'r': return '\r';
            case 't': return '\t';
            case 'b': return '\b';
            case 'f': return '\f';
            case 'v': return '\v';
            case '0': return '\0';
            // \/ -> /, \" -> ", \' -> ', \\ -> \ and any other \x -> x
            default: return esc;
        }
    });
}

// ---------------------------------------------------------------------------
// Minimal cookie jar (RFC-ish host/path/expiry handling)
// ---------------------------------------------------------------------------

function defaultCookiePath(pathname) {
    if (!pathname || !pathname.startsWith('/')) return '/';
    const lastSlash = pathname.lastIndexOf('/');
    if (lastSlash <= 0) return '/';
    return pathname.slice(0, lastSlash);
}

function cookiePathMatches(requestPath, cookiePath) {
    if (!cookiePath) return true;
    if (requestPath === cookiePath) return true;
    if (cookiePath.endsWith('/')) return requestPath.startsWith(cookiePath);
    return requestPath.startsWith(`${cookiePath}/`);
}

class CookieJar {
    constructor() {
        this.cookies = new Map();
    }

    _key(domain, path, name) {
        return `${domain}\0${path}\0${name}`;
    }

    setCookie({ name, value, domain, path = '/', expiresAt = null, secure = false, hostOnly = true }) {
        if (!name) return;
        const normalizedDomain = String(domain || '').replace(/^\.+/, '').toLowerCase();
        if (!normalizedDomain) return;
        const normalizedPath = path && path.startsWith('/') ? path : '/';
        const cookie = {
            name: String(name),
            value: String(value ?? ''),
            domain: normalizedDomain,
            path: normalizedPath,
            hostOnly: Boolean(hostOnly),
            expiresAt: expiresAt ?? null,
            secure: Boolean(secure)
        };
        this.cookies.set(this._key(cookie.domain, cookie.path, cookie.name), cookie);
    }

    deleteCookie(name, domain, path) {
        for (const [key, cookie] of this.cookies) {
            if (cookie.name === name && cookie.domain === domain && cookie.path === path) {
                this.cookies.delete(key);
            }
        }
    }

    setFromHeaders(setCookieHeaders, requestUrl) {
        if (!setCookieHeaders) return;
        const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
        let urlObj;
        try {
            urlObj = new URL(requestUrl);
        } catch {
            return;
        }
        const requestHost = urlObj.hostname.toLowerCase();

        for (const raw of list) {
            if (typeof raw !== 'string' || !raw) continue;
            const parts = raw.split(';');
            const first = parts.shift() || '';
            const eqIndex = first.indexOf('=');
            if (eqIndex === -1) continue;
            const name = first.slice(0, eqIndex).trim();
            const value = first.slice(eqIndex + 1).trim();
            if (!name) continue;

            let domain = requestHost;
            let hostOnly = true;
            let path = defaultCookiePath(urlObj.pathname || '/');
            let expiresAt = null;
            let secure = false;
            let hasMaxAge = false;
            let maxAge = null;

            for (const attr of parts) {
                const idx = attr.indexOf('=');
                const attrName = (idx === -1 ? attr : attr.slice(0, idx)).trim().toLowerCase();
                const attrVal = idx === -1 ? '' : attr.slice(idx + 1).trim();
                if (attrName === 'domain' && attrVal) {
                    const normalized = attrVal.replace(/^\.+/, '').toLowerCase();
                    if (normalized && (requestHost === normalized || requestHost.endsWith(`.${normalized}`))) {
                        domain = normalized;
                        hostOnly = false;
                    }
                } else if (attrName === 'path' && attrVal.startsWith('/')) {
                    path = attrVal;
                } else if (attrName === 'max-age') {
                    const parsed = parseInt(attrVal, 10);
                    if (Number.isFinite(parsed)) {
                        hasMaxAge = true;
                        maxAge = parsed;
                    }
                } else if (attrName === 'expires') {
                    const parsed = Date.parse(attrVal);
                    if (Number.isFinite(parsed)) expiresAt = parsed;
                } else if (attrName === 'secure') {
                    secure = true;
                }
            }

            if (hasMaxAge) {
                if (maxAge <= 0) {
                    this.deleteCookie(name, domain, path);
                    continue;
                }
                expiresAt = Date.now() + maxAge * 1000;
            }
            if (expiresAt !== null && expiresAt <= Date.now()) {
                this.deleteCookie(name, domain, path);
                continue;
            }

            this.cookies.set(this._key(domain, path, name), {
                name,
                value,
                domain,
                path,
                hostOnly,
                expiresAt,
                secure
            });
        }
    }

    getCookieHeader(url) {
        let urlObj;
        try {
            urlObj = new URL(url);
        } catch {
            return '';
        }
        const host = urlObj.hostname.toLowerCase();
        const requestPath = urlObj.pathname || '/';
        const isSecure = urlObj.protocol === 'https:';
        const now = Date.now();
        const matches = [];

        for (const [key, cookie] of this.cookies) {
            if (cookie.expiresAt !== null && cookie.expiresAt <= now) {
                this.cookies.delete(key);
                continue;
            }
            if (cookie.secure && !isSecure) continue;
            const domainMatches = cookie.hostOnly
                ? host === cookie.domain
                : (host === cookie.domain || host.endsWith(`.${cookie.domain}`));
            if (!domainMatches) continue;
            if (!cookiePathMatches(requestPath, cookie.path)) continue;
            matches.push(cookie);
        }

        matches.sort((a, b) => b.path.length - a.path.length);
        return matches.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
    }
}

// ---------------------------------------------------------------------------
// Proxy / HTTP transport
// ---------------------------------------------------------------------------

function resolveProxyUrl(options = {}) {
    if (Object.prototype.hasOwnProperty.call(options, 'proxyUrl')) {
        return options.proxyUrl ? String(options.proxyUrl) : null;
    }
    const serviceName = options.serviceName || 'httpstreams';
    if (options.disableProxy === true && options.forceProxy !== true) return null;
    try {
        if (options.forceProxy !== true) {
            const shouldUse = typeof debridProxyManager.shouldUseProxy === 'function'
                && debridProxyManager.shouldUseProxy(serviceName);
            if (!shouldUse) return null;
        }
        const proxyUrl = typeof debridProxyManager.getProxyUrl === 'function'
            ? debridProxyManager.getProxyUrl(serviceName)
            : null;
        if (proxyUrl) return String(proxyUrl);
        if (options.forceProxy === true) {
            return process.env.DEBRID_HTTP_PROXY || process.env.FLARESOLVERR_PROXY_URL || null;
        }
    } catch {
        // fall through
    }
    return null;
}

function createAgent(proxyUrl, timeout) {
    const agentOptions = {
        keepAlive: true,
        keepAliveMsecs: 1000,
        timeout,
        maxSockets: 8,
        maxFreeSockets: 4
    };
    if (!proxyUrl) return new https.Agent(agentOptions);
    try {
        if (/^socks(?:4|5)?:\/\//i.test(proxyUrl)) {
            let effectiveUrl = proxyUrl;
            // Mirror debrid-proxy: socks5h is rewritten to socks5 unless remote DNS
            // is explicitly enabled (socks5h is unreliable over the WARP hop).
            if (/^socks5h:\/\//i.test(effectiveUrl) && process.env.DEBRID_PROXY_REMOTE_DNS !== 'true') {
                effectiveUrl = effectiveUrl.replace(/^socks5h:\/\//i, 'socks5://');
            }
            return new SocksProxyAgent(effectiveUrl, agentOptions);
        }
        return new HttpsProxyAgent(proxyUrl, agentOptions);
    } catch (err) {
        throw new Error(`Invalid proxy URL: ${err.message}`);
    }
}

function performRequest(url, { method = 'GET', headers = {}, body = null, agent, timeoutMs, jar, maxBodyBytes, signal }) {
    return new Promise((resolve, reject) => {
        let urlObj;
        try {
            urlObj = new URL(url);
        } catch (err) {
            reject(err);
            return;
        }
        if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
            reject(new Error(`Unsupported protocol: ${urlObj.protocol}`));
            return;
        }

        const transport = urlObj.protocol === 'https:' ? https : http;
        const finalHeaders = { ...headers };
        const cookieHeader = jar ? jar.getCookieHeader(url) : '';
        if (cookieHeader) {
            const existingCookie = Object.keys(finalHeaders).find(k => k.toLowerCase() === 'cookie');
            if (existingCookie) {
                finalHeaders[existingCookie] = `${finalHeaders[existingCookie]}; ${cookieHeader}`;
            } else {
                finalHeaders.Cookie = cookieHeader;
            }
        }

        let payload = body;
        if (payload !== null && payload !== undefined) {
            if (!Buffer.isBuffer(payload)) payload = Buffer.from(String(payload));
            if (!hasHeader(finalHeaders, 'content-length')) {
                finalHeaders['Content-Length'] = payload.length;
            }
        }

        const requestOptions = {
            protocol: urlObj.protocol,
            hostname: urlObj.hostname,
            port: urlObj.port || undefined,
            path: urlObj.pathname + urlObj.search,
            method: String(method || 'GET').toUpperCase(),
            headers: finalHeaders,
            agent
        };

        let settled = false;
        let req = null;
        let watchdog = null;

        const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            if (watchdog) clearTimeout(watchdog);
            if (signal) signal.removeEventListener('abort', onAbort);
            fn(value);
        };

        const onAbort = () => {
            try { req?.destroy(); } catch { /* ignore */ }
            finish(reject, new Error('Request aborted'));
        };

        if (signal) {
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
        }

        try {
            req = transport.request(requestOptions, (res) => {
                const statusCode = res.statusCode || 0;
                const chunks = [];
                let totalBytes = 0;
                let tooLarge = false;

                try {
                    if (jar) jar.setFromHeaders(res.headers['set-cookie'], url);
                } catch { /* ignore malformed cookies */ }

                res.on('data', (chunk) => {
                    if (settled || tooLarge) return;
                    totalBytes += chunk.length;
                    if (maxBodyBytes && totalBytes > maxBodyBytes) {
                        tooLarge = true;
                        finish(reject, new Error(`Response exceeded ${maxBodyBytes} bytes for ${url}`));
                        res.destroy();
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on('error', (err) => {
                    if (!tooLarge) finish(reject, err);
                });
                res.on('aborted', () => finish(reject, new Error(`Response aborted for ${url}`)));
                res.on('end', () => {
                    if (settled || tooLarge) return;
                    finish(resolve, {
                        statusCode,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf8'),
                        url
                    });
                });
            });

            req.on('error', (err) => finish(reject, err));
            req.setTimeout(timeoutMs, () => {
                const err = new Error(`Request timeout after ${timeoutMs}ms for ${url}`);
                err.code = 'ETIMEDOUT';
                try { req.destroy(err); } catch { /* ignore */ }
                finish(reject, err);
            });

            // Extra guard for stuck connect phases where socket timeout hasn't fired.
            watchdog = setTimeout(() => {
                const err = new Error(`Request watchdog timeout after ${timeoutMs}ms for ${url}`);
                err.code = 'ETIMEDOUT';
                try { req.destroy(err); } catch { /* ignore */ }
                finish(reject, err);
            }, timeoutMs + 1500);
            if (typeof watchdog.unref === 'function') watchdog.unref();

            if (payload !== null && payload !== undefined) req.write(payload);
            req.end();
        } catch (err) {
            finish(reject, err);
        }
    });
}

async function requestWithRetries(url, requestOptions, ctx) {
    const attempts = ctx.maxRetries + 1;
    let lastError = null;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        if (ctx.signal?.aborted) throw new Error('Request aborted');
        const remaining = ctx.deadline - Date.now();
        if (remaining <= 0) {
            const err = new Error('Overall timeout exceeded');
            err.code = 'ETIMEDOUT';
            throw err;
        }
        const attemptTimeout = Math.max(1000, Math.min(ctx.requestTimeout, remaining));

        try {
            const response = await performRequest(url, {
                ...requestOptions,
                agent: ctx.agent,
                jar: ctx.jar,
                timeoutMs: attemptTimeout,
                maxBodyBytes: ctx.maxBodyBytes,
                signal: ctx.signal
            });

            if (RETRYABLE_STATUS.has(response.statusCode) && attempt < attempts) {
                const delay = Math.min(ctx.retryDelayMs * attempt, Math.max(0, ctx.deadline - Date.now() - 1000));
                ctx.logger.debug(`HTTP ${response.statusCode} for ${url} (attempt ${attempt}/${attempts}); retrying in ${delay}ms`);
                if (delay > 0) await sleep(delay);
                continue;
            }
            return response;
        } catch (err) {
            lastError = err;
            const isRetryable = !ctx.signal?.aborted
                && (RETRYABLE_ERROR_CODES.has(err?.code)
                    || /timeout|socket hang up|ECONNRESET|aborted/i.test(String(err?.message || '')));
            if (isRetryable && attempt < attempts && Date.now() + ctx.retryDelayMs < ctx.deadline) {
                const delay = Math.min(ctx.retryDelayMs * attempt, Math.max(0, ctx.deadline - Date.now() - 1000));
                ctx.logger.debug(`Request error for ${url} (attempt ${attempt}/${attempts}): ${err.message}; retrying in ${delay}ms`);
                if (delay > 0) await sleep(delay);
                continue;
            }
            throw err;
        }
    }

    throw lastError || new Error(`Request failed for ${url}`);
}

async function requestHop(startUrl, initial, ctx) {
    let url = startUrl;
    let method = String(initial.method || 'GET').toUpperCase();
    const headers = { ...(initial.headers || {}) };
    let body = initial.body ?? null;
    let redirects = 0;

    while (true) {
        const response = await requestWithRetries(url, { method, headers, body }, ctx);
        const status = response.statusCode;
        const rawLocation = response.headers?.location || response.headers?.Location;
        const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;

        if (location && [301, 302, 303, 307, 308].includes(status) && redirects < ctx.maxRedirects) {
            let nextUrl;
            try {
                nextUrl = new URL(location, url).toString();
            } catch {
                return { ...response, url, redirects };
            }
            ctx.logger.debug(`HTTP redirect ${status} ${url} -> ${nextUrl}`);
            redirects++;
            if (status === 303 || ((status === 301 || status === 302) && method !== 'GET' && method !== 'HEAD')) {
                method = 'GET';
                body = null;
                deleteHeaders(headers, ['content-type', 'content-length', 'origin']);
            }
            if (body === null) deleteHeaders(headers, ['content-length']);
            url = nextUrl;
            continue;
        }

        return { ...response, url, redirects };
    }
}

// ---------------------------------------------------------------------------
// HTML / inline-script extraction
// ---------------------------------------------------------------------------

function safeOrigin(url) {
    try {
        const parsed = new URL(url);
        return `${parsed.protocol}//${parsed.host}`;
    } catch {
        return null;
    }
}

function isFinalHostUrl(url) {
    try {
        const host = new URL(url).hostname.toLowerCase();
        return /(^|\.)(?:driveseed|driveleech)\.[a-z0-9.-]+$/i.test(host);
    } catch {
        return false;
    }
}

function isFinalFileUrl(url) {
    try {
        if (!isFinalHostUrl(url)) return false;
        const parsed = new URL(url);
        return /\/file\//i.test(parsed.pathname || '');
    } catch {
        return false;
    }
}

function extractLpForm($, pageUrl) {
    if (!$) return null;
    const candidates = [];

    $('form').each((_, formEl) => {
        const form = $(formEl);
        const id = form.attr('id') || '';
        const inputs = [];

        form.find('input, textarea, select').each((__, fieldEl) => {
            const field = $(fieldEl);
            const name = field.attr('name');
            if (!name) return;
            const tag = String(fieldEl.tagName || fieldEl.name || '').toLowerCase();
            const type = (field.attr('type') || '').toLowerCase();
            if (['submit', 'button', 'reset', 'image', 'file'].includes(type)) return;
            let value = field.attr('value');
            if (tag === 'textarea') value = field.text() || '';
            if (tag === 'select') {
                const selected = field.find('option[selected]').first();
                const option = selected.length ? selected : field.find('option').first();
                value = option.length ? (option.attr('value') ?? option.text() ?? '') : '';
            }
            if (value === undefined || value === null) value = '';
            inputs.push([name, String(value)]);
        });

        const hasLpField = inputs.some(([name]) => /^_lp_/i.test(name));
        const isLpId = /^lp-/i.test(id);
        if (!hasLpField && !isLpId) return;
        if (!inputs.length) return;

        const actionRaw = (form.attr('action') || '').trim();
        let action = pageUrl;
        if (actionRaw) {
            try {
                const parsed = new URL(actionRaw, pageUrl);
                if (parsed.protocol === 'http:' || parsed.protocol === 'https:') action = parsed.toString();
            } catch { /* keep pageUrl */ }
        }
        const method = (form.attr('method') || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
        let priority = 4;
        if (id === 'lp-land') priority = 1;
        else if (id === 'lp-s1-form') priority = 2;
        else if (hasLpField) priority = 3;
        candidates.push({ id, action, method, inputs, hasLpField, priority });
    });

    candidates.sort((a, b) => a.priority - b.priority);
    return candidates[0] || null;
}

function encodeFormInputs(inputs) {
    const params = new URLSearchParams();
    for (const [name, value] of inputs) params.append(name, value);
    return params.toString();
}

const LITERAL_RE_SOURCE = '("(?:[^"\\\\]|\\\\.)*"|\'(?:[^\'\\\\]|\\\\.)*\')';

function extractStage2Transition($, html, pageUrl) {
    const cookieUpdates = [];

    const scPatterns = [
        {
            re: new RegExp(`\\bsc\\(\\s*["']([^"']+)["']\\s*,\\s*encodeURIComponent\\(\\s*${LITERAL_RE_SOURCE}\\s*\\)\\s*(?:,[^)]*)?\\)`, 'g'),
            encode: true
        },
        {
            re: new RegExp(`\\bsc\\(\\s*["']([^"']+)["']\\s*,\\s*${LITERAL_RE_SOURCE}\\s*(?:,[^)]*)?\\)`, 'g'),
            encode: false
        }
    ];

    for (const { re, encode } of scPatterns) {
        let match;
        while ((match = re.exec(html)) !== null) {
            const name = match[1];
            const rawLiteral = match[2];
            const rawValue = unescapeJsString(rawLiteral.slice(1, -1));
            const value = encode ? encodeURIComponent(rawValue) : rawValue;
            if (name) cookieUpdates.push({ name, value });
        }
    }

    if (cookieUpdates.length === 0) {
        const directRe = new RegExp(`document\\.cookie\\s*=\\s*${LITERAL_RE_SOURCE}`, 'g');
        let match;
        while ((match = directRe.exec(html)) !== null) {
            const str = unescapeJsString(match[1].slice(1, -1));
            const pair = str.split(';')[0];
            const eq = pair.indexOf('=');
            if (eq > 0) {
                cookieUpdates.push({ name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim() });
            }
        }
    }

    const targets = [];

    if ($) {
        $('a#lp-btn-go, a[href*="lp_go="]').each((_, el) => {
            const href = $(el).attr('href');
            if (!href || href === '#' || !/lp_go=/i.test(href)) return;
            try {
                const abs = new URL(href, pageUrl).toString();
                if (/^https?:\/\//i.test(abs)) targets.push(abs);
            } catch { /* ignore */ }
        });
    }

    // The lp_go URL is assigned in inline JS (setAttribute / location / etc.)
    // as a string literal; scan literals for it.
    const literalRe = new RegExp(LITERAL_RE_SOURCE, 'g');
    let literalMatch;
    while ((literalMatch = literalRe.exec(html)) !== null) {
        const rawLiteral = literalMatch[1];
        if (rawLiteral.length > 20000) continue;
        if (!/lp_go=/i.test(rawLiteral)) continue;
        const str = unescapeJsString(rawLiteral.slice(1, -1)).trim();
        if (!/\blp_go=/i.test(str)) continue;
        if (!/^(?:https?:)?\/\//i.test(str) && !str.startsWith('/') && !str.startsWith('?')) continue;
        try {
            const abs = new URL(str, pageUrl).toString();
            if (/^https?:\/\//i.test(abs)) targets.push(abs);
        } catch { /* ignore */ }
    }

    const lpGoUrl = [...new Set(targets)][0] || null;
    if (!lpGoUrl) return null;
    return { cookies: cookieUpdates, url: lpGoUrl };
}

function extractLocationTargets(html, $, pageUrl) {
    const rawTargets = [];
    const literal = LITERAL_RE_SOURCE;
    const patterns = [
        new RegExp(`\\b(?:window\\.|document\\.)?location\\.(?:replace|assign)\\s*\\(\\s*${literal}`, 'g'),
        new RegExp(`\\b(?:window\\.|document\\.)?location(?:\\.href)?\\s*=\\s*${literal}`, 'g')
    ];

    for (const re of patterns) {
        let match;
        while ((match = re.exec(html)) !== null) {
            const str = unescapeJsString(match[1].slice(1, -1)).trim();
            if (!str || str === '#' || /^javascript:/i.test(str)) continue;
            if (!/^(?:https?:)?\/\//i.test(str) && !str.startsWith('/') && !str.startsWith('?')) continue;
            try {
                const abs = new URL(str, pageUrl).toString();
                if (/^https?:\/\//i.test(abs)) rawTargets.push(abs);
            } catch { /* ignore */ }
        }
    }

    if ($) {
        $('meta[http-equiv]').each((_, el) => {
            const httpEquiv = ($(el).attr('http-equiv') || '').toLowerCase();
            if (httpEquiv !== 'refresh') return;
            const content = $(el).attr('content') || '';
            const match = content.match(/url\s*=\s*['"]?([^'";\s]+)/i);
            if (!match || !match[1]) return;
            try {
                const abs = new URL(match[1], pageUrl).toString();
                if (/^https?:\/\//i.test(abs)) rawTargets.push(abs);
            } catch { /* ignore */ }
        });
    }

    const unique = [...new Set(rawTargets)];
    unique.sort((a, b) => Number(isFinalHostUrl(b)) - Number(isFinalHostUrl(a)));
    return unique;
}

function extractDirectFinalLink($, html, pageUrl) {
    if ($) {
        const anchors = [];
        $('a[href]').each((_, el) => {
            const href = $(el).attr('href');
            if (!href) return;
            try {
                const abs = new URL(href, pageUrl).toString();
                if (isFinalHostUrl(abs)) anchors.push(abs);
            } catch { /* ignore */ }
        });
        if (anchors.length) {
            return anchors.find(isFinalFileUrl) || anchors[0];
        }
    }

    const literalRe = new RegExp(LITERAL_RE_SOURCE, 'g');
    let match;
    while ((match = literalRe.exec(html)) !== null) {
        const rawLiteral = match[1];
        if (rawLiteral.length > 20000) continue;
        if (!/driveseed|driveleech/i.test(rawLiteral)) continue;
        const str = unescapeJsString(rawLiteral.slice(1, -1));
        const urlMatch = str.match(/https?:\/\/(?:[a-z0-9-]+\.)*(?:driveseed|driveleech)\.[^\s"'<>\\]+/i);
        if (urlMatch) return urlMatch[0].replace(/[),;]+$/, '');
    }

    const plainMatch = html.match(/https?:\/\/(?:[a-z0-9-]+\.)*(?:driveseed|driveleech)\.[a-zA-Z0-9./?=&_%#~+:@!$'()*,;\[\]-]+/i);
    if (plainMatch) return plainMatch[0].replace(/[),;]+$/, '');
    return null;
}

function baseHeaders(userAgent) {
    return {
        'User-Agent': userAgent,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'identity',
        'Upgrade-Insecure-Requests': '1'
    };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Resolve a LinkPilot wrapper URL (`https://en.thenaukriadda.in/?sid=...`) to
 * the final driveseed/driveleech URL using plain HTTP(S), replicating the
 * forms and inline-script state transitions without a browser.
 *
 * Mirrors `resolveLinkpilotWithPatchright(url, options)`:
 *   - resolves to a final URL string, or `null` on any failure/timeout
 *   - options: { timeout = 180000, proxyUrl? }
 * Additional options:
 *   requestTimeout (60000), maxRetries (2), retryDelayMs (1500), maxHops (25),
 *   maxRedirects (10), userAgent, serviceName ('httpstreams'),
 *   disableProxy, forceProxy, signal, debug, logger.
 *
 * @param {string} url
 * @param {object} [options]
 * @returns {Promise<string|null>}
 */
export async function resolveLinkpilotWithHttp(url, options = {}) {
    const logger = createLogger(options);
    const startedAt = Date.now();
    const timeout = Number.isFinite(options.timeout) ? Math.max(1000, options.timeout) : DEFAULT_TIMEOUT_MS;
    const deadline = startedAt + timeout;
    const requestTimeout = Number.isFinite(options.requestTimeout)
        ? Math.max(1000, options.requestTimeout)
        : DEFAULT_REQUEST_TIMEOUT_MS;
    const maxRetries = Number.isFinite(options.maxRetries)
        ? Math.max(0, Math.floor(options.maxRetries))
        : DEFAULT_MAX_RETRIES;
    const retryDelayMs = Number.isFinite(options.retryDelayMs)
        ? Math.max(0, options.retryDelayMs)
        : DEFAULT_RETRY_DELAY_MS;
    const maxHops = Number.isFinite(options.maxHops)
        ? Math.max(1, Math.floor(options.maxHops))
        : DEFAULT_MAX_HOPS;
    const maxRedirects = Number.isFinite(options.maxRedirects)
        ? Math.max(0, Math.floor(options.maxRedirects))
        : DEFAULT_MAX_REDIRECTS;
    const maxBodyBytes = Number.isFinite(options.maxBodyBytes)
        ? Math.max(1024, options.maxBodyBytes)
        : DEFAULT_MAX_BODY_BYTES;
    const userAgent = options.userAgent || DEFAULT_USER_AGENT;
    const signal = options.signal || null;

    let startUrl;
    try {
        startUrl = new URL(String(url || '')).toString();
    } catch {
        return null;
    }
    if (!/^https?:/i.test(startUrl)) return null;
    if (isFinalFileUrl(startUrl)) return startUrl;

    const proxyUrl = resolveProxyUrl(options);
    let agent;
    try {
        agent = createAgent(proxyUrl, requestTimeout);
    } catch (err) {
        logger.debug(`Agent creation failed: ${err.message}`);
        return null;
    }

    logger.debug(`Starting with proxy=${proxyUrl ? 'enabled' : 'direct'} timeout=${timeout}ms`);

    const jar = new CookieJar();
    const ctx = {
        agent,
        jar,
        requestTimeout,
        maxRetries,
        retryDelayMs,
        deadline,
        maxRedirects,
        maxBodyBytes,
        logger,
        signal
    };

    let pending = {
        url: startUrl,
        method: 'GET',
        body: null,
        headers: baseHeaders(userAgent)
    };
    const visited = new Set();
    let hops = 0;

    try {
        while (Date.now() < deadline && hops < maxHops) {
            hops++;
            const hopKey = `${pending.method} ${pending.url} ${pending.body || ''}`;
            if (visited.has(hopKey)) {
                logger.debug(`Loop detected at ${pending.method} ${pending.url}`);
                return null;
            }
            visited.add(hopKey);

            logger.debug(`Hop ${hops}: ${pending.method} ${pending.url}`);
            const hopStarted = Date.now();
            let response;
            try {
                response = await requestHop(pending.url, {
                    method: pending.method,
                    headers: pending.headers,
                    body: pending.body
                }, ctx);
            } catch (err) {
                logger.debug(`Hop ${hops} failed: ${err?.message || err}`);
                return null;
            }

            const pageUrl = response.url || pending.url;
            const html = response.body || '';
            logger.debug(
                `Hop ${hops} -> HTTP ${response.statusCode} ${pageUrl} `
                + `(${html.length} bytes, ${Date.now() - hopStarted}ms`
                + `${response.redirects ? `, ${response.redirects} redirect(s)` : ''})`
            );

            if (isFinalFileUrl(pageUrl)) return pageUrl;

            let $ = null;
            try {
                $ = cheerio.load(html);
            } catch { /* ignore parse failures */ }

            // 1) LinkPilot hidden auto-submit form (#lp-land / #lp-s1-form / ...)
            const form = extractLpForm($, pageUrl);
            if (form) {
                const origin = safeOrigin(pageUrl);
                const extraHeaders = { 'Referer': pageUrl };
                if (origin) extraHeaders['Origin'] = origin;
                if (form.method === 'POST') {
                    const encodedBody = encodeFormInputs(form.inputs);
                    logger.debug(`Submitting ${form.id || 'lp-form'} POST ${form.action} fields=[${form.inputs.map(([n]) => n).join(',')}]`);
                    pending = {
                        url: form.action,
                        method: 'POST',
                        body: encodedBody,
                        headers: {
                            ...baseHeaders(userAgent),
                            ...extraHeaders,
                            'Content-Type': 'application/x-www-form-urlencoded'
                        }
                    };
                } else {
                    const target = new URL(form.action || pageUrl);
                    for (const [name, value] of form.inputs) target.searchParams.append(name, value);
                    const targetUrl = target.toString();
                    logger.debug(`Submitting ${form.id || 'lp-form'} GET ${targetUrl} fields=[${form.inputs.map(([n]) => n).join(',')}]`);
                    pending = {
                        url: targetUrl,
                        method: 'GET',
                        body: null,
                        headers: { ...baseHeaders(userAgent), ...extraHeaders }
                    };
                }
                if (isFinalFileUrl(pending.url)) return pending.url;
                continue;
            }

            // 2) Article page stage: JS sets a cookie from `sc(...)` and a JS
            //    button gets the `?lp_go=...` URL. Reproduce both directly.
            const stage2 = extractStage2Transition($, html, pageUrl);
            if (stage2 && stage2.url) {
                let pageHost = null;
                let pageSecure = false;
                try {
                    const parsedPage = new URL(pageUrl);
                    pageHost = parsedPage.hostname.toLowerCase();
                    pageSecure = parsedPage.protocol === 'https:';
                } catch { /* ignore */ }
                if (pageHost) {
                    for (const cookie of stage2.cookies) {
                        jar.setCookie({
                            name: cookie.name,
                            value: cookie.value,
                            domain: pageHost,
                            path: '/',
                            hostOnly: true,
                            secure: pageSecure,
                            expiresAt: null
                        });
                    }
                }
                logger.debug(`Stage2 JS transition -> ${stage2.url} (cookies: ${stage2.cookies.map(c => c.name).join(',') || 'none'})`);
                pending = {
                    url: stage2.url,
                    method: 'GET',
                    body: null,
                    headers: { ...baseHeaders(userAgent), 'Referer': pageUrl }
                };
                if (isFinalFileUrl(pending.url)) return pending.url;
                continue;
            }

            // 3) JS location.replace / location.href / meta-refresh targets
            const locationTargets = extractLocationTargets(html, $, pageUrl);
            let locationTarget = locationTargets[0] || null;
            if (locationTarget === pageUrl && locationTargets.length > 1) {
                locationTarget = locationTargets.find(target => target !== pageUrl) || null;
            }
            if (locationTarget && locationTarget !== pageUrl) {
                logger.debug(`Location target -> ${locationTarget}`);
                if (isFinalFileUrl(locationTarget)) return locationTarget;
                pending = {
                    url: locationTarget,
                    method: 'GET',
                    body: null,
                    headers: { ...baseHeaders(userAgent), 'Referer': pageUrl }
                };
                continue;
            }

            // 4) Reached driveseed/driveleech host; return it if nothing else to follow.
            if (isFinalHostUrl(pageUrl)) {
                logger.debug(`Reached final host URL: ${pageUrl}`);
                return pageUrl;
            }

            // 5) Direct driveseed/driveleech link in HTML/scripts (fallback).
            const direct = extractDirectFinalLink($, html, pageUrl);
            if (direct && direct !== pageUrl) {
                logger.debug(`Direct final link -> ${direct}`);
                if (isFinalFileUrl(direct)) return direct;
                pending = {
                    url: direct,
                    method: 'GET',
                    body: null,
                    headers: { ...baseHeaders(userAgent), 'Referer': pageUrl }
                };
                continue;
            }

            // 6) Known LinkPilot UI that we could not map to an HTTP transition.
            if (/lp-btn-generate|lp-btn-continue|lp-s1-form|lp-stage2/i.test(html)) {
                logger.debug('Page contains LinkPilot controls but no supported HTTP transition was parsed');
            }
            logger.debug(`No supported transition found on ${pageUrl} (HTTP ${response.statusCode})`);
            return null;
        }
    } catch (err) {
        logger.debug(`Resolution error: ${err?.message || err}`);
        return null;
    } finally {
        try { agent?.destroy?.(); } catch { /* ignore */ }
    }

    if (Date.now() >= deadline) logger.debug('Overall timeout exceeded');
    else if (hops >= maxHops) logger.debug('Max hops exceeded');
    return null;
}

export default { resolveLinkpilotWithHttp };
