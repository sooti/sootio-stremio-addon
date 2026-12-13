import { setTimeout as delay } from 'node:timers/promises';

// Network-level failures worth one retry: the shared SOCKS/WARP hop drops the odd connection
// (ECONNABORTED / ECONNRESET / "socket hang up") even when the origin is healthy. A retry is
// much cheaper than treating the whole scraper as down for the search.
const TRANSIENT_NETWORK_CODES = new Set(['ECONNABORTED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ENETUNREACH', 'EAI_AGAIN']);

function isTransient(error) {
    const status = error?.response?.status;
    if (status >= 500 && status <= 599) return true;
    const code = error?.code || error?.cause?.code;
    if (code && TRANSIENT_NETWORK_CODES.has(code)) return true;
    return /socket hang up|ECONNRESET|premature close/i.test(String(error?.message || ''));
}

// Retry transient upstream failures once, without bypassing the configured proxy.
// Pass the search signal to the delay as well as the request so cancelled searches stop.
export async function getWithTransientRetry(client, url, options) {
    try {
        return await client.get(url, options);
    } catch (error) {
        if (!isTransient(error) || options.signal?.aborted) throw error;
        await delay(300, undefined, { signal: options.signal });
        return client.get(url, options);
    }
}
