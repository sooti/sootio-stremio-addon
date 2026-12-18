/**
 * Node client for scripts/impersonate-sidecar.py (curl_cffi TLS impersonation).
 *
 * Why: passive Cloudflare/WAF pages often allow curl_cffi's browser TLS/HTTP2
 * fingerprint (and reject Node's), while managed JS challenges / Turnstile
 * cannot be solved by curl_cffi and must stay on Patchright.
 *
 * Returns a makeRequest-shaped result:
 *   { statusCode, headers, body, url, cfMitigated }
 * or `null` when the sidecar URL is unset/unreachable, or the response is a
 * Cloudflare challenge (`cf-mitigated` header present, `cf_mitigated` flag, or
 * status 403 with challenge markers). Callers must treat `null` as "fall back
 * to the existing browser/Node path".
 *
 * cf_clearance caveat: Cloudflare binds cf_clearance to egress IP + User-Agent
 * (and a mismatched TLS/HTTP2 fingerprint can still trip it). Any clearance
 * cookies used through this sidecar must come from the exact same UA and
 * proxy/egress. Default pairing here is impersonate "chrome" + Chrome 131 UA;
 * keep that pairing consistent with the proxy passed to the sidecar.
 *
 * Proxy: derived from debrid-proxy for the httpstreams service (same pattern
 * as linkpilot-http.js resolveProxyUrl). socks5h:// URLs are passed through
 * unchanged so curl_cffi resolves DNS remotely.
 */

import http from 'node:http';
import https from 'node:https';
import debridProxyManager from '../../util/debrid-proxy.js';

const DEFAULT_IMPERSONATE = 'chrome';
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

const CHALLENGE_RE = /just a moment|attention required|cf-chl|challenge-platform|verify you are human|checking your browser|performing security verification|enable javascript and cookies to continue/i;

function hasHeaderCaseInsensitive(headers, name) {
    if (!headers || typeof headers !== 'object') return false;
    const lower = name.toLowerCase();
    return Object.keys(headers).some(key => String(key).toLowerCase() === lower);
}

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

function isChallengeResponse(statusCode, headers, body, cfMitigatedFlag) {
    if (cfMitigatedFlag === true) return true;
    if (hasHeaderCaseInsensitive(headers, 'cf-mitigated')) return true;
    if (statusCode === 403) {
        const sample = String(body || '').slice(0, 8000);
        if (CHALLENGE_RE.test(sample)) return true;
    }
    return false;
}

function postJson(endpointUrl, payload, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
        let urlObj;
        try {
            urlObj = new URL(endpointUrl);
        } catch (err) {
            reject(err);
            return;
        }
        if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
            reject(new Error(`Unsupported sidecar protocol: ${urlObj.protocol}`));
            return;
        }
        const transport = urlObj.protocol === 'https:' ? https : http;
        const bodyBuffer = Buffer.from(JSON.stringify(payload), 'utf8');
        let settled = false;
        let req = null;
        const finish = (fn, value) => {
            if (settled) return;
            settled = true;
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
            req = transport.request({
                protocol: urlObj.protocol,
                hostname: urlObj.hostname,
                port: urlObj.port || undefined,
                path: urlObj.pathname + urlObj.search,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': bodyBuffer.length,
                    'Connection': 'close'
                }
            }, (res) => {
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('error', err => finish(reject, err));
                res.on('aborted', () => finish(reject, new Error('Sidecar response aborted')));
                res.on('end', () => {
                    const raw = Buffer.concat(chunks).toString('utf8');
                    finish(resolve, { statusCode: res.statusCode || 0, headers: res.headers, body: raw });
                });
            });
            req.on('error', err => finish(reject, err));
            req.setTimeout(timeoutMs, () => {
                const err = new Error(`Sidecar timeout after ${timeoutMs}ms`);
                err.code = 'ETIMEDOUT';
                try { req.destroy(err); } catch { /* ignore */ }
                finish(reject, err);
            });
            req.write(bodyBuffer);
            req.end();
        } catch (err) {
            finish(reject, err);
        }
    });
}

/**
 * Fetch `url` through the curl_cffi impersonation sidecar.
 *
 * @param {string} url
 * @param {object} [options] - makeRequest-like options: method, headers, body/data,
 *   cookies, timeout (ms), allowRedirects, maxBytes/maxBodySize, serviceName,
 *   disableProxy, forceProxy, proxyUrl, impersonate, signal.
 * @returns {Promise<{statusCode:number, headers:object, body:string, url:string, cfMitigated:boolean}|null>}
 */
export async function fetchViaImpersonate(url, options = {}) {
    const baseUrl = process.env.IMPERSONATE_FETCH_URL;
    if (!baseUrl || !String(baseUrl).trim()) return null;

    let target;
    try {
        target = new URL(String(url || '')).toString();
    } catch {
        return null;
    }
    if (!/^https?:/i.test(target)) return null;

    const timeoutMs = Number.isFinite(options.timeout) && options.timeout > 0
        ? options.timeout
        : DEFAULT_TIMEOUT_MS;
    const maxBytes = Number.isFinite(options.maxBytes)
        ? options.maxBytes
        : (Number.isFinite(options.maxBodySize) ? options.maxBodySize : DEFAULT_MAX_BYTES);

    const headers = {};
    if (options.headers && typeof options.headers === 'object') {
        for (const [key, value] of Object.entries(options.headers)) {
            if (value !== undefined && value !== null) headers[key] = String(value);
        }
    }
    if (!hasHeaderCaseInsensitive(headers, 'user-agent')) {
        headers['User-Agent'] = DEFAULT_USER_AGENT;
    }

    const method = String(options.method || 'GET').toUpperCase();
    let data = null;
    if (options.body !== undefined && options.body !== null) {
        data = Buffer.isBuffer(options.body) ? options.body.toString('utf8') : options.body;
    } else if (options.data !== undefined && options.data !== null) {
        data = options.data;
    }
    const allowRedirects = options.allowRedirects !== false && options.allow_redirects !== false;

    const proxy = resolveProxyUrl(options);
    const endpoint = String(baseUrl).trim().replace(/\/+$/, '').endsWith('/fetch')
        ? String(baseUrl).trim().replace(/\/+$/, '')
        : `${String(baseUrl).trim().replace(/\/+$/, '')}/fetch`;

    const payload = {
        url: target,
        method,
        headers,
        data,
        cookies: options.cookies ?? null,
        proxy,
        impersonate: options.impersonate || DEFAULT_IMPERSONATE,
        timeout: Math.max(0.5, timeoutMs / 1000),
        allow_redirects: allowRedirects,
        max_bytes: maxBytes
    };

    // Give the sidecar a little headroom past its own upstream timeout.
    const clientTimeoutMs = Math.max(1000, timeoutMs + 5000);
    let response;
    try {
        response = await postJson(endpoint, payload, clientTimeoutMs, options.signal || null);
    } catch {
        return null;
    }
    if (!response || response.statusCode !== 200) return null;

    let parsed;
    try {
        parsed = JSON.parse(response.body);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;

    const statusCode = Number(parsed.status);
    if (!Number.isFinite(statusCode)) return null;
    const responseHeaders = parsed.headers && typeof parsed.headers === 'object' ? parsed.headers : {};
    const body = typeof parsed.body === 'string' ? parsed.body : '';
    const finalUrl = parsed.final_url || target;
    const cfMitigated = isChallengeResponse(statusCode, responseHeaders, body, parsed.cf_mitigated === true);
    if (cfMitigated) return null;

    return {
        statusCode,
        headers: responseHeaders,
        body,
        url: finalUrl,
        cfMitigated: false
    };
}

export default { fetchViaImpersonate };
