/**
 * Generic DriveSeed / SID link resolver.
 *
 * Resolves DriveSeed-style lazy stream URLs to a final direct download URL:
 *   1) Resolve LinkPilot / tech SID links to a driveleech/driveseed redirect URL
 *   2) Follow the redirect to the DriveSeed file page
 *   3) Extract and validate the final direct download link
 *
 * Used by both AnimeFlix DriveSeed URLs and generic HTTP stream resolution.
 */

import axios from 'axios';
import * as cheerio from 'cheerio';
import { URL, URLSearchParams } from 'url';
import { CookieJar } from 'tough-cookie';
import debridProxyManager from './debrid-proxy.js';
import { makeRequest as sharedMakeRequest } from '../http-streams/utils/http.js';
import { validateVideoUrl } from '../http-streams/utils/validation.js';
import { followRedirectToFilePage, extractFinalDownloadFromFilePage } from './linkResolver.js';
import { resolveLinkpilotWithPatchright } from '../http-streams/utils/patchright-fetch.js';
import { resolveLinkpilotWithHttp } from '../http-streams/utils/linkpilot-http.js';

const DRIVESEED_PROXY_URL = process.env.DRIVESEED_PROXY_URL;
const USE_HTTPSTREAMS_PROXY = debridProxyManager.shouldUseProxy('httpstreams');

// Cache final resolved URLs per SID to avoid repeated heavy work
const resolvedCache = new Map(); // sidUrl -> { url, ts, fileName, size }
const RESOLVED_CACHE_TTL = parseInt(process.env.DRIVESEED_RESOLVED_CACHE_TTL, 10) || (15 * 60 * 1000);

// In-memory cache to avoid repeating heavy SID resolutions
const sidCache = new Map(); // sidUrl -> { value, promise, timestamp }
const SID_CACHE_TTL = parseInt(process.env.DRIVESEED_SID_CACHE_TTL, 10) || (15 * 60 * 1000);

const DEFAULT_REQUEST_TIMEOUT_MS = 9000;

function resolveRequestTimeout(options = {}) {
  const callerTimeout = Number(options.timeout);
  if (Number.isFinite(callerTimeout) && callerTimeout > 0) {
    return callerTimeout;
  }
  const envTimeout = parseInt(process.env.DRIVESEED_REQUEST_TIMEOUT, 10);
  if (Number.isFinite(envTimeout) && envTimeout > 0) return envTimeout;
  return DEFAULT_REQUEST_TIMEOUT_MS;
}

function maybeParseJson(body, headers) {
  const contentType = String(headers?.['content-type'] || headers?.['Content-Type'] || '').toLowerCase();
  const text = typeof body === 'string' ? body : '';
  if (contentType.includes('json') || /^\s*[{[]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      return body;
    }
  }
  return body;
}

/**
 * Send an HTTP request through the shared HTTP stream client while keeping the
 * legacy axios-like response shape expected by linkResolver helpers.
 */
async function makeDriveseedRequest(url, options = {}, data) {
  const method = String(options.method || (data !== undefined ? 'POST' : 'GET')).toUpperCase();
  const isGet = method === 'GET';
  const envRetries = parseInt(process.env.DRIVESEED_REQUEST_MAX_RETRIES, 10);
  const maxRetries = Number.isFinite(envRetries) && envRetries >= 0
    ? envRetries
    : (isGet ? 1 : 2);
  const retryDelay = parseInt(process.env.DRIVESEED_REQUEST_RETRY_DELAY, 10) || 1000;
  const timeout = resolveRequestTimeout(options);

  let body = data;
  let headers = { ...(options.headers || {}) };
  if (data && typeof data.getBuffer === 'function') {
    body = data.getBuffer();
    if (typeof data.getHeaders === 'function') {
      headers = { ...data.getHeaders(), ...headers };
    }
  } else if (data && typeof data === 'object' && !Buffer.isBuffer(data)) {
    body = new URLSearchParams(data).toString();
    if (!headers['Content-Type'] && !headers['content-type']) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
  }

  const proxiedUrl = DRIVESEED_PROXY_URL
    ? `${DRIVESEED_PROXY_URL}${encodeURIComponent(url)}`
    : null;
  const targetUrl = proxiedUrl || url;

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await sharedMakeRequest(targetUrl, {
        method,
        headers,
        body,
        timeout,
        maxRetries: 0,
        retryDelay,
        signal: options.signal,
        allowRedirects: options.allowRedirects,
        maxBodySize: options.maxBodySize
      });

      if (response.statusCode < 200 || response.statusCode >= 300) {
        const statusError = new Error(`Request failed with status code ${response.statusCode}`);
        statusError.response = {
          status: response.statusCode,
          statusCode: response.statusCode,
          headers: response.headers || {},
          data: response.body
        };
        throw statusError;
      }

      const finalUrl = proxiedUrl ? url : (response.url || url);
      const parsedData = maybeParseJson(response.body, response.headers);
      return {
        status: response.statusCode,
        statusCode: response.statusCode,
        data: parsedData,
        body: response.body,
        headers: response.headers || {},
        config: { url },
        request: { res: { responseUrl: finalUrl } }
      };
    } catch (error) {
      lastError = error;
      if (attempt < maxRetries) {
        console.log(`[DRIVESEED-RESOLVE] Request attempt ${attempt + 1} failed for ${url}, retrying in ${retryDelay}ms... Error: ${error.message}`);
        await new Promise(resolve => setTimeout(resolve, retryDelay));
        continue;
      }
    }
  }

  throw lastError;
}

const makeGetRequest = (url, options = {}) => makeDriveseedRequest(url, { ...options, method: 'GET' });
const makePostRequest = (url, data, options = {}) => makeDriveseedRequest(url, { ...options, method: 'POST' }, data);

// Dynamic import for axios-cookiejar-support
let axiosCookieJarSupport = null;
const getAxiosCookieJarSupport = async () => {
  if (!axiosCookieJarSupport) {
    axiosCookieJarSupport = await import('axios-cookiejar-support');
  }
  return axiosCookieJarSupport;
};

// Helper function to extract cookies from jar for a specific URL
const getCookiesForUrl = async (jar, url) => {
  try {
    const cookies = await jar.getCookies(url);
    if (cookies && cookies.length > 0) {
      return cookies.map(cookie => cookie.toString()).join('; ');
    }
  } catch (error) {
    console.log(`[DRIVESEED-RESOLVE] Error extracting cookies for ${url}: ${error.message}`);
  }
  return null;
};

// Helper function to create a proxied session for SID resolution
const createProxiedSession = async (jar) => {
  const { wrapper } = await getAxiosCookieJarSupport();

  // Rotate User-Agent to avoid detection
  const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:127.0) Gecko/20100101 Firefox/127.0'
  ];

  const randomUserAgent = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];

  const sessionConfig = {
    headers: {
      'User-Agent': randomUserAgent,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': 'gzip, deflate, br',
      'Connection': 'keep-alive',
      'Upgrade-Insecure-Requests': '1',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Cache-Control': 'max-age=0',
      'DNT': '1', // Do not track
      'Sec-GPC': '1' // Sec-GPC header
    }
  };

  // Use debrid-proxy system if httpstreams proxy is enabled, otherwise use legacy proxy
  if (!DRIVESEED_PROXY_URL && USE_HTTPSTREAMS_PROXY) {
    // Apply debrid-proxy system to the session config
    const proxyAgent = debridProxyManager.getProxyAgent('httpstreams');
    if (proxyAgent) {
      sessionConfig.httpAgent = proxyAgent;
      sessionConfig.httpsAgent = proxyAgent;
      sessionConfig.proxy = false; // Disable axios built-in proxy handling
      console.log('[DRIVESEED-RESOLVE] Creating SID session with debrid-proxy system for httpstreams');

      // Create axios instance with proxy agent but without cookie jar wrapper
      // We'll handle cookies manually in the request functions
      const session = axios.create(sessionConfig);

      // Wrap the session methods to handle cookies manually
      const originalGet = session.get.bind(session);
      const originalPost = session.post.bind(session);

      session.get = async (url, options = {}) => {
        // Extract cookies from jar and add to headers
        const cookieString = await getCookiesForUrl(jar, url);
        if (cookieString) {
          console.log(`[DRIVESEED-RESOLVE] Adding cookies to request: ${cookieString}`);
          options.headers = {
            ...options.headers,
            'Cookie': cookieString
          };
        }

        const response = await originalGet(url, options);

        // Extract and store cookies from response
        if (response.headers && response.headers['set-cookie']) {
          for (const cookie of response.headers['set-cookie']) {
            try {
              await jar.setCookie(cookie, url);
            } catch (e) {
              console.log(`[DRIVESEED-RESOLVE] Failed to set cookie: ${e.message}`);
            }
          }
        }

        return response;
      };

      session.post = async (url, data, options = {}) => {
        // Extract cookies from jar and add to headers
        const cookieString = await getCookiesForUrl(jar, url);
        if (cookieString) {
          console.log(`[DRIVESEED-RESOLVE] Adding cookies to request: ${cookieString}`);
          options.headers = {
            ...options.headers,
            'Cookie': cookieString
          };
        }

        const response = await originalPost(url, data, options);

        // Extract and store cookies from response
        if (response.headers && response.headers['set-cookie']) {
          for (const cookie of response.headers['set-cookie']) {
            try {
              await jar.setCookie(cookie, url);
            } catch (e) {
              console.log(`[DRIVESEED-RESOLVE] Failed to set cookie: ${e.message}`);
            }
          }
        }

        return response;
      };

      // Also wrap the general request method
      session.request = async (config) => {
        // Extract cookies from jar and add to headers
        if (config.url) {
          const cookieString = await getCookiesForUrl(jar, config.url);
          if (cookieString) {
            console.log(`[DRIVESEED-RESOLVE] Adding cookies to request: ${cookieString}`);
            config.headers = {
              ...config.headers,
              'Cookie': cookieString
            };
          }
        }

        const response = await session(config);

        // Extract and store cookies from response
        if (response.headers && response.headers['set-cookie']) {
          for (const cookie of response.headers['set-cookie']) {
            try {
              await jar.setCookie(cookie, config.url);
            } catch (e) {
              console.log(`[DRIVESEED-RESOLVE] Failed to set cookie: ${e.message}`);
            }
          }
        }

        return response;
      };

      return session;
    }
  }

  // If we're not using httpstreams proxy, use cookie jar wrapper
  sessionConfig.jar = jar;
  const session = wrapper(axios.create(sessionConfig));

  // If legacy proxy is enabled, wrap the session methods to use legacy proxy
  if (DRIVESEED_PROXY_URL) {
    console.log(`[DRIVESEED-RESOLVE] Creating SID session with legacy proxy: ${DRIVESEED_PROXY_URL}`);
    const originalGet = session.get.bind(session);
    const originalPost = session.post.bind(session);

    session.get = async (url, options = {}) => {
      const proxiedUrl = `${DRIVESEED_PROXY_URL}${encodeURIComponent(url)}`;
      console.log(`[DRIVESEED-RESOLVE] Making legacy proxied SID GET request to: ${url}`);

      // Extract cookies from jar and add to headers
      const cookieString = await getCookiesForUrl(jar, url);
      if (cookieString) {
        console.log(`[DRIVESEED-RESOLVE] Adding cookies to proxied request: ${cookieString}`);
        options.headers = {
          ...options.headers,
          'Cookie': cookieString
        };
      }

      return originalGet(proxiedUrl, options);
    };

    session.post = async (url, data, options = {}) => {
      const proxiedUrl = `${DRIVESEED_PROXY_URL}${encodeURIComponent(url)}`;
      console.log(`[DRIVESEED-RESOLVE] Making legacy proxied SID POST request to: ${url}`);

      // Extract cookies from jar and add to headers
      const cookieString = await getCookiesForUrl(jar, url);
      if (cookieString) {
        console.log(`[DRIVESEED-RESOLVE] Adding cookies to proxied request: ${cookieString}`);
        options.headers = {
          ...options.headers,
          'Cookie': cookieString
        };
      }

      return originalPost(proxiedUrl, data, options);
    };
  }

  return session;
};

// Helper function to add realistic delays between requests to avoid anti-bot detection
async function addRealisticDelay(minDelay = 1000, maxDelay = 3000) {
  const delay = Math.floor(Math.random() * (maxDelay - minDelay + 1)) + minDelay;
  await new Promise(resolve => setTimeout(resolve, delay));
}

async function resolveSidToDriveleech(sidUrl) {
  console.log(`[DRIVESEED-RESOLVE] Resolving SID link: ${sidUrl}`);

  // Fast path: reuse recent result or in-flight promise
  const now = Date.now();
  const cached = sidCache.get(sidUrl);
  if (cached) {
    if (cached.value && now - cached.timestamp < SID_CACHE_TTL) {
      console.log('[DRIVESEED-RESOLVE] Using cached SID resolution result');
      return cached.value;
    }
    if (cached.promise) {
      console.log('[DRIVESEED-RESOLVE] Joining in-flight SID resolution');
      return cached.promise;
    }
  }

  // Start a new resolution and cache the in-flight promise
  const resolverPromise = (async () => {
    const { origin } = new URL(sidUrl);
    const jar = new CookieJar();

    // Configure retry parameters
    const MAX_RETRIES = parseInt(process.env.DRIVESEED_SID_MAX_RETRIES) || 2;
    const RETRY_DELAY = parseInt(process.env.DRIVESEED_SID_RETRY_DELAY) || 2000;
    const REQUEST_TIMEOUT = parseInt(process.env.DRIVESEED_SID_TIMEOUT) || 8000;

    // Create session with proxy support
    const session = await createProxiedSession(jar);

    // Wrapper function to add timeout to requests
    const requestWithTimeout = async (requestFn, timeout = REQUEST_TIMEOUT) => {
      return Promise.race([
        requestFn(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Request timeout')), timeout)
        )
      ]);
    };

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        console.log(`  [SID] Attempt ${attempt + 1}/${MAX_RETRIES + 1}: Starting SID resolution for ${sidUrl}`);

      // Add initial delay to make requests look more human-like
      await addRealisticDelay(500, 1500);

      // Step 0: Get the _wp_http value
      console.log("  [SID] Step 0: Fetching initial page...");
      const responseStep0 = await requestWithTimeout(() => session.get(sidUrl));
      let $ = cheerio.load(responseStep0.data);
      const initialForm = $('#landing');
      const wp_http_step1 = initialForm.find('input[name="_wp_http"]').val();
      const action_url_step1 = initialForm.attr('action');

      if (!wp_http_step1 || !action_url_step1) {
        console.error("  [SID] Error: Could not find _wp_http in initial form.");
        if (attempt < MAX_RETRIES) {
          console.log(`  [SID] Retrying in ${RETRY_DELAY}ms...`);
          await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
          continue;
        }
        return null;
      }

      // Add delay before next request
      await addRealisticDelay(800, 1800);

      // Step 1: POST to the first form's action URL
      console.log("  [SID] Step 1: Submitting initial form...");
      const step1Data = new URLSearchParams({ '_wp_http': wp_http_step1 });
      const responseStep1 = await requestWithTimeout(() => session.post(action_url_step1, step1Data, {
        headers: {
          'Referer': sidUrl,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
          'Accept-Language': 'en-US,en;q=0.9',
          'Cache-Control': 'no-cache',
          'Pragma': 'no-cache',
          'Sec-Ch-Ua': '"Not/A)Brand";v="8", "Chromium";v="126", "Google Chrome";v="126"',
          'Sec-Ch-Ua-Mobile': '?0',
          'Sec-Ch-Ua-Platform': '"Windows"'
        }
      }));

      // Step 2: Parse verification page for second form
      console.log("  [SID] Step 2: Parsing verification page...");
      $ = cheerio.load(responseStep1.data);
      const verificationForm = $('#landing');
      const action_url_step2 = verificationForm.attr('action');
      const wp_http2 = verificationForm.find('input[name="_wp_http2"]').val();
      const token = verificationForm.find('input[name="token"]').val();

      if (!action_url_step2) {
        console.error("  [SID] Error: Could not find verification form.");
        if (attempt < MAX_RETRIES) {
          console.log(`  [SID] Retrying in ${RETRY_DELAY}ms...`);
          await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
          continue;
        }
        return null;
      }

      // Add delay before next request
      await addRealisticDelay(1000, 2000);

      // Step 3: POST to the verification URL
      console.log("  [SID] Step 3: Submitting verification...");
      const step2Data = new URLSearchParams({ '_wp_http2': wp_http2, token: token });
      const responseStep2 = await requestWithTimeout(() => session.post(action_url_step2, step2Data, {
        headers: {
          'Referer': responseStep1.request.res.responseUrl,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
          'Accept-Language': 'en-US,en;q=0.9',
          'Cache-Control': 'no-cache',
          'Pragma': 'no-cache',
          'Sec-Ch-Ua': '"Not/A)Brand";v="8", "Chromium";v="126", "Google Chrome";v="126"',
          'Sec-Ch-Ua-Mobile': '?0',
          'Sec-Ch-Ua-Platform': '"Windows"'
        }
      }));

      // Step 4: Find dynamic cookie and link from JavaScript
      console.log("  [SID] Step 4: Parsing final page for JS data...");
      let finalLinkPath = null;
      let cookieName = null;
      let cookieValue = null;

      const scriptContent = responseStep2.data;
      const cookieMatch = scriptContent.match(/s_343\('([^']+)',\s*'([^']+)'/);
      const linkMatch = scriptContent.match(/c\.setAttribute\(\"href\",\s*\"([^\"]+)\"\)/);

      if (cookieMatch) {
        cookieName = cookieMatch[1].trim();
        cookieValue = cookieMatch[2].trim();
      }
      if (linkMatch) {
        finalLinkPath = linkMatch[1].trim();
      }

      if (!finalLinkPath || !cookieName || !cookieValue) {
        console.error("  [SID] Error: Could not extract dynamic cookie/link from JS.");
        if (attempt < MAX_RETRIES) {
          console.log(`  [SID] Retrying in ${RETRY_DELAY}ms...`);
          await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
          continue;
        }
        return null;
      }

      const finalUrl = new URL(finalLinkPath, origin).href;
      console.log(`  [SID] Dynamic link found: ${finalUrl}`);
      console.log(`  [SID] Dynamic cookie found: ${cookieName}`);

      // Add delay before final request
      await addRealisticDelay(1200, 2500);

      // Step 5: Set cookie and make final request
      console.log("  [SID] Step 5: Setting cookie and making final request...");
      await jar.setCookie(`${cookieName}=${cookieValue}`, origin);

      const finalResponse = await requestWithTimeout(() => session.get(finalUrl, {
        headers: {
          'Referer': responseStep2.request.res.responseUrl,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
          'Accept-Language': 'en-US,en;q=0.9',
          'Cache-Control': 'no-cache',
          'Pragma': 'no-cache',
          'Sec-Ch-Ua': '"Not/A)Brand";v="8", "Chromium";v="126", "Google Chrome";v="126"',
          'Sec-Ch-Ua-Mobile': '?0',
          'Sec-Ch-Ua-Platform': '"Windows"'
        }
      }));

      // Step 6: Extract driveleech URL from meta refresh tag
      $ = cheerio.load(finalResponse.data);
      const metaRefresh = $('meta[http-equiv="refresh"]');
      if (metaRefresh.length > 0) {
        const content = metaRefresh.attr('content');
        const urlMatch = content.match(/url=(.*)/i);
        if (urlMatch && urlMatch[1]) {
          const driveleechUrl = urlMatch[1].replace(/"/g, "").replace(/'/g, "");
          console.log(`  [SID] SUCCESS! Resolved Driveleech URL: ${driveleechUrl}`);
          return driveleechUrl;
        }
      }

      console.error("  [SID] Error: Could not find meta refresh tag with Driveleech URL.");
      if (attempt < MAX_RETRIES) {
        console.log(`  [SID] Retrying in ${RETRY_DELAY}ms...`);
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
        continue;
      }
      return null;

    } catch (error) {
      console.error(`  [SID] Error during SID resolution on attempt ${attempt + 1}: ${error.message}`);

      if (error.response) {
        console.error(`  [SID] Status: ${error.response.status}`);
        // Specific handling for 403 Forbidden errors
        if (error.response.status === 403) {
          console.log(`  [SID] 403 Forbidden - possibly blocked by anti-bot measures`);
          if (attempt < MAX_RETRIES) {
            // Much longer delay after 403 to allow anti-bot systems to reset
            const antiBotDelay = RETRY_DELAY * 1;
            console.log(`  [SID] Waiting longer for anti-bot cooldown... ${antiBotDelay}ms`);
            await new Promise(resolve => setTimeout(resolve, antiBotDelay));
            continue;
          }
        } else if (error.response.status === 429) {
          console.log(`  [SID] 429 Too Many Requests - rate limited`);
          // Wait longer for rate limiting
          const rateLimitDelay = parseInt(process.env.DRIVESEED_SID_RATE_LIMIT_DELAY) || 2500;
          if (attempt < MAX_RETRIES) {
            console.log(`  [SID] Waiting for rate limit cooldown... ${rateLimitDelay}ms`);
            await new Promise(resolve => setTimeout(resolve, rateLimitDelay));
            continue;
          }
        } else if (error.response.status === 400 || error.response.status === 401) {
          console.log(`  [SID] ${error.response.status} Error - possible invalid request or auth issue`);
          // These errors are less likely to resolve with retry, but let's try with longer delay
          if (attempt < MAX_RETRIES) {
            await new Promise(resolve => setTimeout(resolve, RETRY_DELAY * 2));
            continue;
          }
        }
      }

      if (attempt < MAX_RETRIES) {
        console.log(`  [SID] Retrying in ${RETRY_DELAY}ms...`);
        // Add extra delay for network errors before retrying
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
        continue;
      }

      // Log the error but don't completely fail - just return null to signal failure
        console.error(`  [SID] Final failure after ${MAX_RETRIES + 1} attempts`);
        return null;
      }
    }
  })();

  sidCache.set(sidUrl, { promise: resolverPromise });

  const result = await resolverPromise;
  sidCache.set(sidUrl, { value: result, timestamp: Date.now() });
  return result;
}

/**
 * Resolve a DriveSeed/SID URL to its final direct download link.
 * Called lazily when the user selects a stream.
 * Steps: 1) Resolve SID to driveleech URL, 2) Follow redirect to file page, 3) Extract final URL
 * @param {string} sidUrl - The original SID/DriveSeed URL that needs resolution
 * @returns {Promise<{url: string, fileName: string|null, size: string|null}|null>} - Result object or null
 */
export async function resolveDriveseedUrl(sidUrl) {
  try {
    console.log('[DRIVESEED-RESOLVE] Starting resolution for SID URL:', sidUrl.substring(0, 100) + '...');

    const cached = resolvedCache.get(sidUrl);
    const now = Date.now();
    if (cached && cached.url && (now - cached.ts < RESOLVED_CACHE_TTL)) {
      console.log('[DRIVESEED-RESOLVE] Using cached resolved URL');
      return cached;
    }

    // Add small delay before SID resolution to prevent request flooding
    if (sidUrl.includes('tech.unblockedgames.world') || sidUrl.includes('tech.creativeexpressionsblog.com') || sidUrl.includes('tech.examzculture.in')) {
      await new Promise(resolve => setTimeout(resolve, 500)); // Small delay before SID resolution
    }

    // Step 1: Resolve SID to driveleech URL
    let driveleechUrl = null;
    if (sidUrl.includes('thenaukriadda.in')) {
      console.log('[DRIVESEED-RESOLVE] Resolving linkpilot SID to file host URL...');
      // Tier 1: HTTP form replication (no browser). Tier 2: Patchright fallback.
      driveleechUrl = await resolveLinkpilotWithHttp(sidUrl, { timeout: 120000 }).catch(() => null);
      if (!driveleechUrl) {
        console.log('[DRIVESEED-RESOLVE] LinkPilot HTTP resolution failed, falling back to browser...');
        driveleechUrl = await resolveLinkpilotWithPatchright(sidUrl);
      }
      console.log('[DRIVESEED-RESOLVE] Linkpilot resolved to:', driveleechUrl ? driveleechUrl.substring(0, 100) + '...' : 'null');
    } else if (sidUrl.includes('tech.unblockedgames.world') || sidUrl.includes('tech.creativeexpressionsblog.com') || sidUrl.includes('tech.examzculture.in')) {
      console.log('[DRIVESEED-RESOLVE] Resolving SID to driveleech URL...');
      driveleechUrl = await resolveSidToDriveleech(sidUrl);
    } else if (sidUrl.includes('driveseed.org') || sidUrl.includes('driveleech.net') || sidUrl.includes('driveseed.xyz')) {
      // If it's already a driveseed/driveleech link, use it
      driveleechUrl = sidUrl;
      console.log('[DRIVESEED-RESOLVE] URL is already a driveleech URL');
    }

    if (!driveleechUrl) {
      console.log('[DRIVESEED-RESOLVE] Failed to resolve SID URL');
      return null;
    }

    console.log('[DRIVESEED-RESOLVE] Resolved SID to driveleech URL:', driveleechUrl.substring(0, 100) + '...');

    // Step 2: Follow redirect to file page
    const { finalFilePageUrl, $ } = await followRedirectToFilePage({
      redirectUrl: driveleechUrl,
      get: (url, opts) => makeGetRequest(url, opts),
      log: console
    });
    console.log(`[DRIVESEED-RESOLVE] Resolved redirect to final file page: ${finalFilePageUrl}`);

    // Extract file metadata (name/size) from the DriveSeed file page
    let fileName = null;
    let fileSize = null;
    try {
      const metaItems = $('li.list-group-item');
      metaItems.each((_, el) => {
        const text = $(el).text().trim();
        if (!text) return;
        const nameMatch = text.match(/Name\s*:\s*(.+)/i);
        const sizeMatch = text.match(/Size\s*:\s*([0-9.]+\s*(?:GB|MB|KB|TB))/i);
        if (nameMatch && nameMatch[1]) fileName = nameMatch[1].trim();
        if (sizeMatch && sizeMatch[1]) fileSize = sizeMatch[1].replace(/\s+/g, ''); // normalize spacing
      });
    } catch (metaErr) {
      console.log(`[DRIVESEED-RESOLVE] Failed to parse file metadata: ${metaErr.message}`);
    }

    // Step 3: Extract final download URL from file page
    // Use the full file page URL as the base so relative /zfile links resolve correctly
    const origin = finalFilePageUrl;
    const pollAttemptsRaw = parseInt(process.env.DRIVESEED_ZFILE_POLL_ATTEMPTS || '15', 10);
    const pollDelayRaw = parseInt(process.env.DRIVESEED_ZFILE_POLL_DELAY_MS || '5000', 10);
    const pollOptions = {
      attempts: Number.isFinite(pollAttemptsRaw) ? Math.max(0, pollAttemptsRaw) : 15,
      delayMs: Number.isFinite(pollDelayRaw) ? Math.max(250, pollDelayRaw) : 5000
    };
    const finalUrl = await extractFinalDownloadFromFilePage($, {
      origin,
      get: (url, opts) => makeGetRequest(url, opts),
      post: (url, data, opts) => makePostRequest(url, data, opts),
      validate: (url) => validateVideoUrl(url),
      pollOptions,
      log: console
    });

    if (!finalUrl) {
      console.log(`[DRIVESEED-RESOLVE] Could not extract final video URL`);
      return null;
    }

    // Filter out googleusercontent links entirely - they do not support 206 for our use case
    if (finalUrl && finalUrl.includes('googleusercontent.com')) {
      console.log('[DRIVESEED-RESOLVE] Filtering out googleusercontent.com link (no 206 support)');
      return null;
    }

    const result = { url: finalUrl, fileName, size: fileSize };
    console.log('[DRIVESEED-RESOLVE] Successfully resolved to:', finalUrl.substring(0, 100) + '...');
    resolvedCache.set(sidUrl, { ...result, ts: Date.now() });
    return result;
  } catch (error) {
    console.error('[DRIVESEED-RESOLVE] Error resolving DriveSeed stream:', error.message);
    return null;
  }
}
