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
 *   server instead. XDMovies is globally disabled in most deployments
 *   (XDMOVIES_GLOBAL_DISABLED=true), so a 0-stream result there is a config choice.
 */

import 'dotenv/config';

import { get4KHDHubStreams } from '../lib/http-streams/providers/4khdhub/streams.js';
import { getHDHub4uStreams } from '../lib/http-streams/providers/hdhub4u/streams.js';
import { getMKVCinemasStreams } from '../lib/http-streams/providers/mkvcinemas/streams.js';
import { getMalluMvStreams } from '../lib/http-streams/providers/mallumv/streams.js';
import { getCineDozeStreams } from '../lib/http-streams/providers/cinedoze/streams.js';
import { getVixSrcStreams } from '../lib/http-streams/providers/vixsrc/streams.js';
import { getMoviesModStreams } from '../lib/http-streams/providers/moviesmod/streams.js';
import { getMoviesLeechStreams } from '../lib/http-streams/providers/moviesleech/streams.js';
import { getAnimeFlixStreams } from '../lib/http-streams/providers/animeflix/streams.js';
import { get111477Streams } from '../lib/http-streams/providers/111477/streams.js';
import { getXDMoviesStreams } from '../lib/http-streams/providers/xdmovies/streams.js';
import { getPixeldrainStreams } from '../lib/http-streams/providers/pixeldrain/streams.js';
import { getMkvBaseStreams } from '../lib/http-streams/providers/mkvbase/streams.js';
import { getVadapavStreams } from '../lib/http-streams/providers/vadapav/streams.js';
import { getInternetArchiveStreams } from '../lib/http-streams/providers/internetarchive/streams.js';
import { getMkvDramaStreams } from '../lib/http-streams/providers/mkvdrama/streams.js';
import { getUHDMoviesStreams } from '../lib/uhdmovies.js';
import { getMoviesDriveStreams } from '../lib/moviesdrive.js';
import { resolveHttpStreamUrl } from '../lib/http-streams/resolvers/http-resolver.js';
import { validateSeekableUrl } from '../lib/http-streams/utils/validation.js';
import { makeRequest } from '../lib/http-streams/utils/http.js';
import Cinemeta from '../lib/util/cinemeta.js';

const PROVIDER_TIMEOUT_MS = 90_000;
const PROBE_TIMEOUT_MS = 15_000;
const MAX_STREAMS_TO_TRY = 4;
// Space providers out so consecutive Cloudflare-gated sites don't pile onto the shared
// FlareSolverr/trawl pool (a cold full run otherwise trips 429/pool-exhausted backoffs).
const PROVIDER_DELAY_MS = parseInt(process.env.HARNESS_PROVIDER_DELAY_MS || '3000', 10) || 0;
const CONFIG = { clientIp: '127.0.0.1' };

const PROVIDERS = [
  { name: '4KHDHub', fn: get4KHDHubStreams, imdbId: 'tt3566834', type: 'movie' },
  { name: 'HDHub4u', fn: getHDHub4uStreams, imdbId: 'tt3566834', type: 'movie', hdhub4uQuirk: true },
  { name: 'MKVCinemas', fn: getMKVCinemasStreams, imdbId: 'tt3566834', type: 'movie' },
  { name: 'MalluMv', fn: getMalluMvStreams, imdbId: 'tt0816692', type: 'movie' },
  { name: 'CineDoze', fn: getCineDozeStreams, imdbId: 'tt3566834', type: 'movie' },
  { name: 'UHDMovies', fn: getUHDMoviesStreams, imdbId: 'tt1375666', type: 'movie', uhdmovies: true },
  { name: 'MoviesDrive', fn: getMoviesDriveStreams, imdbId: 'tt1375666', type: 'movie', moviesdrive: true },
  { name: 'VixSrc', fn: getVixSrcStreams, imdbId: 'tt0816692', type: 'movie', vixsrc: true },
  { name: 'MoviesMod', fn: getMoviesModStreams, imdbId: 'tt3566834', type: 'movie' },
  { name: 'MoviesLeech', fn: getMoviesLeechStreams, imdbId: 'tt3566834', type: 'movie' },
  { name: 'AnimeFlix', fn: getAnimeFlixStreams, imdbId: 'tt9335498', type: 'series', season: 1, episode: 1 },
  { name: '111477', fn: get111477Streams, imdbId: 'tt1375666', type: 'movie' },
  { name: 'XDMovies', fn: getXDMoviesStreams, imdbId: 'tt1375666', type: 'movie' },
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

async function probe206(url) {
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
  if (p.uhdmovies) return p.fn(imdbId, imdbId, type, season, episode, CONFIG);
  if (p.moviesdrive) return p.fn(imdbId, imdbId, type, season, episode, CONFIG, cinemetaDetails);
  if (p.vixsrc) return p.fn(imdbId, type, season, episode);
  if (p.hdhub4uQuirk) return p.fn(imdbId, type, season, episode, cinemetaDetails);
  if (p.prefetchedMeta) return p.fn(imdbId, type, season, episode, CONFIG, p.prefetchedMeta);
  return p.fn(imdbId, type, season, episode, CONFIG, cinemetaDetails);
}

async function testProvider(p) {
  const startedAt = Date.now();
  let cinemetaDetails = p.prefetchedMeta || null;
  if (!cinemetaDetails && (!p.uhdmovies || true)) {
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

  const attempts = [];
  for (const stream of streams.slice(0, MAX_STREAMS_TO_TRY)) {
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
