/**
 * Service timeout configuration (in milliseconds)
 * Prevents slow services from blocking fast ones
 */
import { recordTiming } from '../../util/timing-metrics-store.js';
import { getAdaptiveTimeoutSync, getTimeoutBounds } from '../../util/adaptive-timeout.js';

// Default timeout for debrid services (150 seconds)
export const SERVICE_TIMEOUT_MS = parseInt(process.env.SERVICE_TIMEOUT_MS) || 150000;

// Timeout for HTTP streaming services (4 seconds - aggressive to keep UI snappy)
export const HTTP_STREAMING_TIMEOUT_MS = parseInt(process.env.HTTP_STREAMING_TIMEOUT_MS) || 4000;

// Timeout for Usenet services (20 seconds - slower than HTTP but faster than torrents)
export const USENET_TIMEOUT_MS = parseInt(process.env.USENET_TIMEOUT_MS) || 20000;

// Cache version for search results - increment to invalidate all search caches
// This should be bumped when the format of cached results changes or when
// the underlying scrapers (4KHDHub, UHDMovies, etc.) are significantly updated
export const SEARCH_CACHE_VERSION = 'v3';

function parseTimeoutOverride(value) {
  if (value == null || value === '') return null;
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

function getProviderEnvKey(provider) {
  return String(provider || '')
    .trim()
    .replace(/[^a-z0-9]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

export function getHttpStreamingTimeoutMs(provider) {
  const providerKey = getProviderEnvKey(provider);

  // 1. Check for environment variable override (highest priority)
  const override = providerKey
    ? parseTimeoutOverride(
      process.env[`HTTP_STREAMING_TIMEOUT_MS_${providerKey}`]
        ?? process.env[`HTTP_STREAMING_TIMEOUT_${providerKey}`]
    )
    : null;

  if (override !== null) {
    return override;
  }

  // 2. Check for cached adaptive timeout (falls back to provider defaults)
  const adaptiveTimeout = getAdaptiveTimeoutSync(provider);
  const baseTimeout = adaptiveTimeout || HTTP_STREAMING_TIMEOUT_MS;

  // 3. Apply provider-specific minimums to avoid premature timeouts
  if (providerKey === 'MOVIESDRIVE') {
    return Math.max(baseTimeout, 25000);
  }

  if (providerKey === '4KHDHUB' || providerKey === 'HDHUB4U' || providerKey === 'CINEDOZE' || providerKey === 'UHDMOVIES') {
    return Math.max(baseTimeout, 12000);
  }

  // MkvBase pays for an anti-bot handshake (cookie fetch + proof-of-work solve) as a
  // separate round trip before its actual search — the 4s default timeout was cutting
  // it off mid-handshake on a cold (per-worker) session, dropping it silently since
  // the timeout warning itself is console.warn (suppressed under LOG_LEVEL=error).
  if (providerKey === 'MKVBASE') {
    return Math.max(baseTimeout, 12000);
  }

  // Vadapav.mov sits behind a Cloudflare managed challenge; a cold FlareSolverr
  // solve (Tor bypass failing first) can take 15-45s, same class as MKVCinemas.
  if (providerKey === 'VADAPAV') {
    return Math.max(baseTimeout, 30000);
  }

  // Internet Archive costs one Solr search plus up to MAX_CANDIDATES item-manifest
  // fetches; the manifests are large (a 1000-file item is ~400KB of JSON) and are
  // fetched in parallel, so a cold lookup lands around 5-10s.
  if (providerKey === 'INTERNETARCHIVE') {
    return Math.max(baseTimeout, 20000);
  }

  // MkvDrama prefers mkvdrama.net, whose title pages only render `.soraddlx` after the
  // page's Turnstile gate is solved by the headed patchright browser (warm ~5s, cold
  // launch ~15-20s) plus one `.net/search` fetch and one redirect read per quality block.
  // Observed cold end-to-end ~10s warm / ~25s cold, so the 30s floor was clipping.
  if (providerKey === 'MKVDRAMA') {
    const floor = process.env.MKVDRAMA_SOURCE === 'top' ? 30000 : 45000;
    return Math.max(baseTimeout, floor);
  }

  // 111477 serves from a Cloudflare-fronted autoindex that intermittently challenges
  // a.111477.xyz; the provider absorbs that with a 2.5s + 5s backoff, so a series
  // lookup measured 10.5-16.4s against the 5s default — it was being cut off every
  // time, and silently, since the timeout warning is console.warn (suppressed under
  // LOG_LEVEL=error). Same failure shape as MkvBase above.
  if (providerKey === '111477') {
    return Math.max(baseTimeout, 20000);
  }

  return baseTimeout;
}

/**
 * Wraps a promise with a timeout to prevent slow services from blocking fast ones
 * Also records timing metrics for adaptive timeout calculation.
 * @param {Promise} promise - The promise to wrap
 * @param {number} timeoutMs - Timeout in milliseconds
 * @param {string} serviceName - Name of the service (for logging)
 * @returns {Promise} - Promise that resolves/rejects with timeout
 */
export function withTimeout(promise, timeoutMs, serviceName = 'service') {
  const startTime = Date.now();

  const timeoutPromise = new Promise((_, reject) => {
    setTimeout(() => {
      reject(new Error(`${serviceName} timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise])
    .then(result => {
      // Record successful timing
      const duration = Date.now() - startTime;
      const resultCount = Array.isArray(result) ? result.length : (result ? 1 : 0);
      recordTiming(serviceName, duration, 'success', resultCount);
      return result;
    })
    .catch(err => {
      const duration = Date.now() - startTime;

      if (err.message.includes('timeout')) {
        console.warn(`[TIMEOUT] ${serviceName} exceeded ${timeoutMs}ms - returning empty results`);
        recordTiming(serviceName, duration, 'timeout', 0);
      } else {
        console.error(`[ERROR] ${serviceName} failed:`, err.message);
        recordTiming(serviceName, duration, 'error', 0);
      }
      return []; // Return empty array on timeout or error
    });
}
