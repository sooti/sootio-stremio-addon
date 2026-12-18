#!/usr/bin/env node
/**
 * End-to-end 206 verifier for every wired HTTP-streams provider.
 *
 * For each provider: run its search exactly as production does, take the first few
 * stream URLs, resolve them through the shared HTTP resolver, then confirm the final
 * URL answers a Range GET with 206 + a media-like payload.
 *
 * Content is per-provider on purpose: regional/Asian catalogs do not carry Inception.
 *
 * Local runs need:
 *   DEBRID_HTTP_PROXY=socks5h://127.0.0.1:1080
 *   MKVDRAMA_DIRECT_PROXY_URL=socks5h://127.0.0.1:1080
 *   FLARESOLVERR_URL=http://127.0.0.1:8191
 *   POSTGRES_HOST=127.0.0.1   (or leave cache disabled)
 *   HARNESS_PROVIDER_DELAY_MS=8000  (default 3000; spreads CF-gated sites so the shared
 *                                    solver pool is not stampeded — see trawl-watchdog.sh)
 *
 * Two providers are deliberately absent from the "must answer 206" expectation:
 *   111477 and Vadapav serve bytes through this server's own relays
 *   (/111477-relay, /vadapav-relay) because the upstream links are bound to the solver's
 *   egress IP. Their direct URL never 206s by design; verify them against the running
 *   server instead (`/resolve/httpstreaming/:url` -> relay path with a Range GET; note
 *   111477's relay also needs the IPv6 WARP path on this host to avoid CF 1015 on IPv4).
 *   Vadapav's upstream DNS is dead since Nov 2026 (apex no A/AAAA, www/api NXDOMAIN) so
 *   it is disabled by default via DISABLED_HTTP_PROVIDERS and its relay now fails fast
 *   with an explicit 502 instead of a solver solve.
 */

import 'dotenv/config';

import { get4KHDHubStreams } from '../lib/http-streams/providers/4khdhub/streams.js';
import { getHDHub4uStreams } from '../lib/http-streams/providers/hdhub4u/streams.js';
import { getMalluMvStreams } from '../lib/http-streams/providers/mallumv/streams.js';
import { getCineDozeStreams } from '../lib/http-streams/providers/cinedoze/streams.js';
import { getVixSrcStreams } from '../lib/http-streams/providers/vixsrc/streams.js';
import { getAnimeFlixStreams } from '../lib/http-streams/providers/animeflix/streams.js';
import { get111477Streams } from '../lib/http-streams/providers/111477/streams.js';
import { getPixeldrainStreams } from '../lib/http-streams/providers/pixeldrain/streams.js';
import { getMkvBaseStreams } from '../lib/http-streams/providers/mkvbase/streams.js';
import { getVadapavStreams } from '../lib/http-streams/providers/vadapav/streams.js';
import { getInternetArchiveStreams } from '../lib/http-streams/providers/internetarchive/streams.js';
import { getMkvDramaStreams } from '../lib/http-streams/providers/mkvdrama/streams.js';
import { getMoviesDriveStreams } from '../lib/moviesdrive.js';
import { resolveHttpStreamUrl } from '../lib/http-streams/resolvers/http-resolver.js';
import { validateSeekableUrl } from '../lib/http-streams/utils/validation.js';
import { makeRequest } from '../lib/http-streams/utils/http.js';
import Cinemeta from '../lib/util/cinemeta.js';
import { createStickyTorClient } from '../lib/http-streams/utils/sticky-tor.js';

const PROVIDER_TIMEOUT_MS = 90_000;
const PROBE_TIMEOUT_MS = 15_000;
const MAX_STREAMS_TO_TRY = 8; // some posts lead with dead GDrive-backed workers; working mirrors (e.g. pixeldrain) may rank lower
// Space providers out so consecutive Cloudflare-gated sites don't pile onto the shared
// FlareSolverr/trawl pool (a cold full run otherwise trips 429/pool-exhausted backoffs).
const PROVIDER_DELAY_MS = parseInt(process.env.HARNESS_PROVIDER_DELAY_MS || '3000', 10) || 0;
const CONFIG = { clientIp: '127.0.0.1' };

const PROVIDERS = [
  { name: '4KHDHub', fn: get4KHDHubStreams, imdbId: 'tt3566834', type: 'movie' },
  { name: 'HDHub4u', fn: getHDHub4uStreams, imdbId: 'tt3566834', type: 'movie', hdhub4uQuirk: true },
  { name: 'MalluMv', fn: getMalluMvStreams, imdbId: 'tt0816692', type: 'movie' },
  { name: 'CineDoze', fn: getCineDozeStreams, imdbId: 'tt3566834', type: 'movie' },
  { name: 'MoviesDrive', fn: getMoviesDriveStreams, imdbId: 'tt1757678', type: 'movie', moviesdrive: true, resolveTimeoutMs: 60000 },
  { name: 'VixSrc', fn: getVixSrcStreams, imdbId: 'tt0816692', type: 'movie', vixsrc: true },
  // Demon Slayer S1 episode archives on AnimeFlix now dead-end/uncached; Infinity
  // Castle (2025) is the site's cached raw-MKV release (1080p worker serves video/x-matroska).
  { name: 'AnimeFlix', fn: getAnimeFlixStreams, imdbId: 'tt32820897', type: 'movie', resolveTimeoutMs: 180000 },
  { name: '111477', fn: get111477Streams, imdbId: 'tt1375666', type: 'movie' },
  // Pixeldrain serves from a local index of DDLBase-style movie remuxes; Inception has no
  // rows there, so use a title that is actually indexed or the run reports a false negative.
  { name: 'Pixeldrain', fn: getPixeldrainStreams, imdbId: 'tt0993846', type: 'movie' },
  { name: 'MkvBase', fn: getMkvBaseStreams, imdbId: 'tt1375666', type: 'movie' },
  { name: 'Vadapav', fn: getVadapavStreams, imdbId: 'tt1375666', type: 'movie' },
  { name: 'InternetArchive', fn: getInternetArchiveStreams, imdbId: 'tt1375666', type: 'movie' },
  {
    name: 'MkvDrama',
    fn: getMkvDramaStreams,
    imdbId: 'mkvdrama-local',
    type: 'series',
    season: 1,
    episode: 1,
    prefetchedMeta: { name: 'A Love Other than Yours', year: 2026 },
    // OUO -> viewcrate -> pixeldrain is a multi-step solve; cold it takes >2 min.
    resolveTimeoutMs: 300000
  }
];

function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))
  ]);
}

function looksLikeMediaPayload(buffer, contentType = '') {
  if (!buffer || buffer.length === 0) return false;
  const lowerType = String(contentType).toLowerCase();
  if (lowerType.includes('video/') || lowerType.includes('audio/') || lowerType.includes('mp2t')) return true;
  if (buffer[0] === 0x47) return true;
  if (buffer.length > 188 && buffer[188] === 0x47) return true;
  const textPrefix = buffer.subarray(0, 64).toString('utf8').trim().toLowerCase();
  if (!textPrefix) return false;
  if (textPrefix.startsWith('<!doctype') || textPrefix.startsWith('<html') || textPrefix.startsWith('<h1')) return false;
  return true;
}

function isHlsUrl(url) {
  try {
    const u = new URL(url);
    return /\.m3u8(?:$|[?#])/i.test(u.pathname) || /\/playlist\//i.test(u.pathname);
  } catch {
    return /\.m3u8(?:$|[?#])/i.test(String(url || ''));
  }
}

async function fetchTextAnyExit(url, { headers = {}, attempts = 8 } = {}) {
  const torProxy = process.env.HTTP_STREAMS_TOR_PROXY_URL || 'http://mkvbase-tor-proxy:4444';
  let last = { statusCode: null, body: '' };
  try {
    const res = await makeRequest(url, { timeout: PROBE_TIMEOUT_MS, maxBodySize: 4 * 1024 * 1024, headers });
    last = { statusCode: res.statusCode, body: res.body || '' };
    if (res.statusCode === 200 && String(res.body || '').startsWith('#EXTM3U')) return last;
  } catch { /* retry through Tor */ }
  try {
    const host = new URL(url).hostname;
    for (let i = 0; i < attempts; i++) {
      const client = createStickyTorClient(torProxy, host);
      try {
        const res = await client.get(url, headers, PROBE_TIMEOUT_MS);
        last = { statusCode: res.statusCode, body: res.body || '' };
        if (res.statusCode === 200 && String(res.body || '').startsWith('#EXTM3U')) return last;
      } finally {
        client.destroy();
      }
    }
  } catch { /* ignore */ }
  return last;
}

async function probeHls206(playlistUrl) {
  const referer = 'https://vixsrc.to/';
  const headers = {
    'Referer': referer,
    'Accept': '*/*',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'
  };
  const torProxy = process.env.HTTP_STREAMS_TOR_PROXY_URL || 'http://mkvbase-tor-proxy:4444';
  const playlistHost = new URL(playlistUrl).hostname;
  const firstUri = (text) => String(text || '').split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith('#'));
  const resolveUri = (uri, base) => new URL(uri, base).toString();

  let mediaUrl = playlistUrl;
  let mediaBody = null;
  let lastReason = 'HLS playlists unavailable';
  // The VixSrc variant token is tied to the same egress IP that requested the
  // master playlist, so keep master + variant on one sticky Tor connection.
  for (let attempt = 0; attempt < 10 && !mediaBody; attempt++) {
    const client = createStickyTorClient(torProxy, playlistHost);
    try {
      const master = await client.get(playlistUrl, headers, PROBE_TIMEOUT_MS);
      if (master.statusCode !== 200 || !String(master.body || '').startsWith('#EXTM3U')) {
        lastReason = `HLS master playlist returned ${master.statusCode ?? 'no response'}`;
        continue;
      }
      if (!master.body.includes('#EXT-X-STREAM-INF')) {
        mediaBody = master.body;
        mediaUrl = playlistUrl;
        break;
      }
      const variant = firstUri(master.body);
      if (!variant) {
        lastReason = 'HLS master playlist has no variant URL';
        break;
      }
      const variantUrl = resolveUri(variant, playlistUrl);
      const media = await client.get(variantUrl, headers, PROBE_TIMEOUT_MS);
      if (media.statusCode === 200 && String(media.body || '').startsWith('#EXTM3U')) {
        mediaBody = media.body;
        mediaUrl = variantUrl;
        break;
      }
      lastReason = `HLS variant playlist returned ${media.statusCode ?? 'no response'}`;
    } catch (err) {
      lastReason = `HLS playlist fetch failed: ${err.message}`;
    } finally {
      client.destroy();
    }
  }
  if (!mediaBody) return { ok: false, reason: lastReason };

  const segment = firstUri(mediaBody);
  if (!segment) return { ok: false, reason: 'HLS media playlist has no segment URL' };
  const segmentUrl = resolveUri(segment, mediaUrl);
  const segHost = new URL(segmentUrl).hostname;

  for (let attempt = 0; attempt < 16; attempt++) {
    let statusCode = null;
    let headersOut = {};
    try {
      if (attempt === 0) {
        const res = await makeRequest(segmentUrl, {
          timeout: PROBE_TIMEOUT_MS,
          maxBodySize: 4096,
          headers: { ...headers, Range: 'bytes=0-1023' }
        });
        statusCode = res.statusCode;
        headersOut = res.headers || {};
      } else {
        const client = createStickyTorClient(torProxy, segHost);
        try {
          const res = await client.get(segmentUrl, { ...headers, Range: 'bytes=0-1023' }, PROBE_TIMEOUT_MS);
          statusCode = res.statusCode;
          headersOut = res.headers || {};
        } finally {
          client.destroy();
        }
      }
      if (statusCode === 206) {
        const contentType = headersOut['content-type'] || '';
        const contentRange = headersOut['content-range'] || null;
        const low = String(contentType).toLowerCase();
        const mediaLike = low.includes('video/') || low.includes('mp2t') || low.includes('octet-stream');
        if (mediaLike) {
          return { ok: true, statusCode: 206, contentType, contentRange, reason: null };
        }
      }
    } catch { /* try another exit */ }
  }
  return { ok: false, reason: 'HLS segment did not return a 206 media response on any exit' };
}

async function probe206(url) {
  if (isHlsUrl(url)) {
    const hls = await probeHls206(url);
    if (hls.ok) return hls;
    // Fall through only for diagnostics if it was misclassified.
    return hls;
  }
  const validation = await validateSeekableUrl(url, { requirePartialContent: true, timeout: PROBE_TIMEOUT_MS });
  if (!validation?.isValid || validation.statusCode !== 206) {
    return { ok: false, reason: `seek validation failed (${validation?.statusCode ?? 'unknown'})` };
  }
  const rangeResponse = await makeRequest(url, {
    method: 'GET',
    timeout: PROBE_TIMEOUT_MS,
    maxBodySize: 4096,
    headers: { Range: 'bytes=0-1023' }
  });
  const payloadBuffer = Buffer.from(rangeResponse.body || '', 'utf8');
  const contentType = rangeResponse.headers?.['content-type'] || '';
  const isMedia = looksLikeMediaPayload(payloadBuffer, contentType);
  return {
    ok: rangeResponse.statusCode === 206 && isMedia,
    statusCode: rangeResponse.statusCode,
    contentType,
    contentRange: rangeResponse.headers?.['content-range'] || null,
    reason: rangeResponse.statusCode !== 206
      ? `range GET returned ${rangeResponse.statusCode}`
      : (!isMedia ? 'payload not media-like' : null)
  };
}

async function callProvider(p, cinemetaDetails) {
  const { imdbId, type, season = null, episode = null } = p;
  if (p.moviesdrive) return p.fn(imdbId, imdbId, type, season, episode, CONFIG, cinemetaDetails);
  if (p.vixsrc) return p.fn(imdbId, type, season, episode);
  if (p.hdhub4uQuirk) return p.fn(imdbId, type, season, episode, cinemetaDetails);
  if (p.prefetchedMeta) return p.fn(imdbId, type, season, episode, CONFIG, p.prefetchedMeta);
  return p.fn(imdbId, type, season, episode, CONFIG, cinemetaDetails);
}

async function testProvider(p) {
  const startedAt = Date.now();
  let cinemetaDetails = p.prefetchedMeta || null;
  if (!cinemetaDetails) {
    try {
      cinemetaDetails = await Cinemeta.getMeta(p.type, p.imdbId);
    } catch (e) {
      console.log(`[${p.name}] Cinemeta failed: ${e.message}`);
    }
  }

  let streams;
  try {
    streams = await withTimeout(Promise.resolve(callProvider(p, cinemetaDetails)), PROVIDER_TIMEOUT_MS, 'provider timeout');
  } catch (e) {
    return { name: p.name, ok: false, streamsCount: 0, reason: `search error: ${e.message}`, elapsedMs: Date.now() - startedAt };
  }

  if (!Array.isArray(streams) || streams.length === 0) {
    return { name: p.name, ok: false, streamsCount: 0, reason: 'no streams returned', elapsedMs: Date.now() - startedAt };
  }

  // Prefer high-resolution entries first: sub-2GB Driveseed files are sometimes
  // served as ZIP archives while the larger 1080p/4K files are raw video. Trying
  // the likely-playable streams first avoids spending minutes resolving ZIP packs.
  const resRank = (stream) => {
    const text = `${stream?.title || ''} ${stream?.name || ''} ${stream?.resolution || ''}`.toLowerCase();
    if (/2160|4k/.test(text)) return 5;
    if (/1080/.test(text)) return 4;
    if (/720/.test(text)) return 3;
    if (/480/.test(text)) return 2;
    return 1;
  };
  const orderedStreams = [...streams].sort((a, b) => resRank(b) - resRank(a));

  const attempts = [];
  for (const stream of orderedStreams.slice(0, MAX_STREAMS_TO_TRY)) {
    const sourceUrl = stream?.url;
    if (!sourceUrl) continue;
    try {
      const resolveTimeout = p.resolveTimeoutMs || PROBE_TIMEOUT_MS * 2;
      const resolvedUrl = await withTimeout(resolveHttpStreamUrl(sourceUrl), resolveTimeout, 'resolve timeout');
      if (!resolvedUrl) {
        attempts.push({ sourceUrl, ok: false, reason: 'resolver returned null' });
        continue;
      }
      const probe = await probe206(resolvedUrl);
      attempts.push({ sourceUrl, resolvedUrl, ...probe });
      if (probe.ok) {
        return {
          name: p.name,
          ok: true,
          streamsCount: streams.length,
          elapsedMs: Date.now() - startedAt,
          result: {
            streamTitle: (stream.title || stream.name || '').split('\n')[0],
            resolvedUrl,
            statusCode: probe.statusCode,
            contentType: probe.contentType,
            contentRange: probe.contentRange
          }
        };
      }
    } catch (e) {
      attempts.push({ sourceUrl, ok: false, reason: e.message });
    }
  }

  return {
    name: p.name,
    ok: false,
    streamsCount: streams.length,
    elapsedMs: Date.now() - startedAt,
    reason: 'no stream resolved to verified 206 media',
    attempts
  };
}

async function main() {
  const filter = process.argv.slice(2).map(s => s.toLowerCase());
  const providers = filter.length ? PROVIDERS.filter(p => filter.includes(p.name.toLowerCase())) : PROVIDERS;
  console.log(`Testing ${providers.length} http-streams provider(s)...`);

  const results = [];
  let first = true;
  for (const p of providers) {
    if (!first && PROVIDER_DELAY_MS > 0) {
      await new Promise(resolve => setTimeout(resolve, PROVIDER_DELAY_MS));
    }
    first = false;
    try {
      const result = await testProvider(p);
      results.push(result);
      console.log(`[${p.name}] => ${result.ok ? 'PASS' : 'FAIL'} (${result.streamsCount ?? 0} streams, ${result.elapsedMs}ms)${result.reason ? ` — ${result.reason}` : ''}`);
    } catch (e) {
      results.push({ name: p.name, ok: false, reason: `fatal: ${e.message}` });
      console.log(`[${p.name}] => FATAL: ${e.message}`);
    }
  }

  console.log('\n========== SUMMARY ==========');
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(16)} streams=${r.streamsCount ?? 0}  ${r.ok ? r.result.resolvedUrl : (r.reason || '')}`);
  }
  const passed = results.filter(r => r.ok).length;
  console.log(`\n${passed}/${results.length} providers verified end-to-end (search + 206).`);

  const fs = await import('fs');
  fs.writeFileSync('/tmp/http-provider-full-results.json', JSON.stringify(results, null, 2));
  console.log('Full detail: /tmp/http-provider-full-results.json');
  process.exit(0);
}

main().catch(e => { console.error('FATAL', e); process.exit(1); });
