/**
 * HTTP streaming services orchestration (no caching)
 * Wraps 4KHDHub, HDHub4u, MKVCinemas, MalluMv, CineDoze, UHDMovies, MoviesDrive,
 * MoviesMod, MoviesLeech, AnimeFlix, 111477, XDMovies, Pixeldrain, MkvBase, Vadapav,
 * and Internet Archive
 */

import { get4KHDHubStreams, getHDHub4uStreams, getMKVCinemasStreams, getMalluMvStreams, getCineDozeStreams, getVixSrcStreams, getMoviesModStreams, getMoviesLeechStreams, getAnimeFlixStreams, get111477Streams, getXDMoviesStreams, getPixeldrainStreams, getMkvBaseStreams, getVadapavStreams, getInternetArchiveStreams, getMkvDramaStreams } from '../../http-streams.js';
import { getUHDMoviesStreams } from '../../uhdmovies.js';
import { getMoviesDriveStreams } from '../../moviesdrive.js';
import { wrapHttpStreamsWithResolver } from '../utils/url-validation.js';
import { withTimeout, getHttpStreamingTimeoutMs } from '../config/timeouts.js';
import { preCalculateTimeouts } from '../../util/adaptive-timeout.js';
import { isHttpProviderDisabled } from '../../util/disabled-http-providers.js';
import Cinemeta from '../../util/cinemeta.js';

/**
 * Fetch HTTP streaming results (no caching - always live).
 * Supports both movies and series (season/episode provided via options).
 *
 * PERFORMANCE FIX: Cinemeta metadata is fetched ONCE before the timeout wrappers,
 * then passed to each provider. This prevents the metadata fetch time from eating
 * into the per-provider timeout budget.
 */
export async function getHttpStreamingStreams(config, type, id, options = {}) {
  const { season = null, episode = null } = options;

  const use4KHDHub = config.http4khdhub !== false;
  const useHDHub4u = config.httpHDHub4u !== false && !isHttpProviderDisabled('hdhub4u');
  const useUHDMovies = config.httpUHDMovies !== false;
  const useMoviesDrive = config.httpMoviesDrive !== false && !isHttpProviderDisabled('moviesdrive');
  const useMKVCinemas = config.httpMKVCinemas !== false;
  const useMalluMv = config.httpMalluMv !== false;
  const useCineDoze = config.httpCineDoze !== false;
  const useVixSrc = config.httpVixSrc !== false;
  const useMoviesMod = config.httpMoviesMod !== false;
  const useMoviesLeech = config.httpMoviesLeech !== false;
  const useAnimeFlix = config.httpAnimeFlix !== false && !isHttpProviderDisabled('animeflix');
  const use111477 = config.http111477 !== false;
  const useXDMovies = config.httpXDMovies === true;
  const usePixeldrain = config.httpPixeldrain !== false;
  const useMkvBase = config.httpMkvBase !== false && !isHttpProviderDisabled('mkvbase');
  const useVadapav = config.httpVadapav === true;
  const useInternetArchive = config.httpInternetArchive === true;
  // MkvDrama follows the MkvBase precedent (!== false) so configs saved before the
  // provider existed are not silently opted out; explicit false still disables it.
  const useMkvDrama = config.httpMkvDrama !== false;
  // Webstreamr removed: keep legacy flags no-op

  // Pre-fetch Cinemeta metadata BEFORE starting the timeout-wrapped tasks.
  // This ensures slow Cinemeta responses don't eat into each provider's timeout budget.
  // For series, extract just the IMDB ID (before the colon if present)
  const imdbId = type === 'series' ? id.split(':')[0] : id;
  let cinemetaDetails = null;

  try {
    const startTime = Date.now();
    cinemetaDetails = await Cinemeta.getMeta(type, imdbId);
    const duration = Date.now() - startTime;
    if (cinemetaDetails) {
      console.log(`[HTTP-STREAMS] Pre-fetched Cinemeta metadata for ${imdbId}: "${cinemetaDetails.name}" (${duration}ms)`);
    } else {
      console.log(`[HTTP-STREAMS] Cinemeta returned no metadata for ${imdbId} (${duration}ms)`);
    }
  } catch (err) {
    console.error(`[HTTP-STREAMS] Failed to pre-fetch Cinemeta metadata for ${imdbId}:`, err.message);
  }

  // If Cinemeta failed, we can't search effectively - return empty
  if (!cinemetaDetails || !cinemetaDetails.name) {
    console.log(`[HTTP-STREAMS] Skipping HTTP streaming providers - no metadata available for ${imdbId}`);
    return [];
  }

  // Pre-calculate adaptive timeouts for all enabled providers
  // This warms the cache so getHttpStreamingTimeoutMs() can return sync values
  const enabledProviders = [];
  if (use4KHDHub) enabledProviders.push('4KHDHub');
  if (useHDHub4u) enabledProviders.push('HDHub4u');
  if (useMKVCinemas) enabledProviders.push('MKVCinemas');
  if (useMalluMv) enabledProviders.push('MalluMv');
  if (useCineDoze) enabledProviders.push('CineDoze');
  if (useUHDMovies) enabledProviders.push('UHDMovies');
  if (useMoviesDrive) enabledProviders.push('MoviesDrive');
  if (useVixSrc) enabledProviders.push('VixSrc');
  if (useMoviesMod) enabledProviders.push('MoviesMod');
  if (useMoviesLeech) enabledProviders.push('MoviesLeech');
  if (useAnimeFlix) enabledProviders.push('AnimeFlix');
  if (useXDMovies) enabledProviders.push('XDMovies');
  if (usePixeldrain) enabledProviders.push('Pixeldrain');
  if (useMkvBase) enabledProviders.push('MkvBase');
  if (useVadapav) enabledProviders.push('Vadapav');
  if (useInternetArchive) enabledProviders.push('InternetArchive');

  // Pre-warm timeout cache (non-blocking, best effort)
  preCalculateTimeouts(enabledProviders).catch(() => {});

  const resolverWrapper = streams => {
    const tagged = (streams || []).map(stream => ({ provider: 'httpstreaming', ...stream }));
    return wrapHttpStreamsWithResolver(tagged, config.host);
  };
  const tasks = [];

  const addTask = (label, searchFn) => {
    tasks.push(
      withTimeout(
        Promise.resolve(searchFn()).then(resolverWrapper),
        getHttpStreamingTimeoutMs(label),
        label
      )
    );
  };

  if (use4KHDHub) {
    addTask('4KHDHub', () => get4KHDHubStreams(id, type, season, episode, config, cinemetaDetails));
  }

  if (useHDHub4u) {
    addTask('HDHub4u', () => getHDHub4uStreams(id, type, season, episode, cinemetaDetails));
  }

  if (useMKVCinemas) {
    addTask('MKVCinemas', () => getMKVCinemasStreams(id, type, season, episode, config, cinemetaDetails));
  }

  if (useMalluMv) {
    addTask('MalluMv', () => getMalluMvStreams(id, type, season, episode, config, cinemetaDetails));
  }

  if (useCineDoze) {
    addTask('CineDoze', () => getCineDozeStreams(id, type, season, episode, config, cinemetaDetails));
  }

  if (useUHDMovies) {
    addTask('UHDMovies', () => getUHDMoviesStreams(id, id, type, season, episode, config));
  }

  if (useMoviesDrive) {
    addTask('MoviesDrive', () => getMoviesDriveStreams(id, id, type, season, episode, config, cinemetaDetails));
  }

  if (useVixSrc) {
    addTask('VixSrc', () => getVixSrcStreams(id, type, season, episode));
  }

  if (useMoviesMod) {
    addTask('MoviesMod', () => getMoviesModStreams(id, type, season, episode, config, cinemetaDetails));
  }

  if (useMoviesLeech) {
    addTask('MoviesLeech', () => getMoviesLeechStreams(id, type, season, episode, config, cinemetaDetails));
  }

  if (useAnimeFlix) {
    addTask('AnimeFlix', () => getAnimeFlixStreams(id, type, season, episode, config, cinemetaDetails));
  }

  if (use111477) {
    addTask('111477', () => get111477Streams(id, type, season, episode, config, cinemetaDetails));
  }

  if (useXDMovies) {
    addTask('XDMovies', () => getXDMoviesStreams(id, type, season, episode, config, cinemetaDetails));
  }

  if (usePixeldrain) {
    addTask('Pixeldrain', () => getPixeldrainStreams(id, type, season, episode, config, cinemetaDetails));
  }

  if (useMkvBase) {
    addTask('MkvBase', () => getMkvBaseStreams(id, type, season, episode, config, cinemetaDetails));
  }

  if (useVadapav) {
    addTask('Vadapav', () => getVadapavStreams(id, type, season, episode, config, cinemetaDetails));
  }

  if (useInternetArchive) {
    addTask('InternetArchive', () => getInternetArchiveStreams(id, type, season, episode, config, cinemetaDetails));
  }

  if (useMkvDrama) {
    addTask('MkvDrama', () => getMkvDramaStreams(id, type, season, episode, config, cinemetaDetails));
  }

  if (tasks.length === 0) {
    return [];
  }

  const settled = await Promise.allSettled(tasks);

  return settled
    .filter(result => result.status === 'fulfilled')
    .flatMap(result => (Array.isArray(result.value) ? result.value : []))
    .filter(Boolean);
}
