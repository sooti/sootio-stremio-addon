import RealDebridClient from 'real-debrid-api';
import Fuse from 'fuse.js';
import { fuzzyMatch } from './util/cpu-pool.js';
import PTT from './util/parse-torrent-title.js';
import Cinemeta from './util/cinemeta.js';
import RdLimiter from './util/rd-rate-limit.js';
const rdCall = (fn, apiKey) => RdLimiter.schedule(fn, 'rd-call', apiKey);
import * as config from './config.js';
import * as scrapers from './common/scrapers.js';
import * as torrentUtils from './common/torrent-utils.js';
import { processAndFilterTorrents } from './common/debrid-cache-processor.js';
import { matchesSeriesTitle, hasEpisodeMarker } from './util/seriesTitleMatcher.js';
import { isStrongTitleMatch } from './http-streams/utils/parsing.js';
import { buildSeriesContext, matchesCandidateTitle } from './util/episodeMatcher.js';
import * as sqliteCache from './util/cache-store.js';
import { getCachedScraperResults, getCachedHashesForRelease } from './util/cache-store.js';
import { obfuscateSensitive } from './common/torrent-utils.js';
import personalFilesCache from './util/personal-files-cache.js';
import searchCoordinator from './util/search-coordinator.js';
import { orchestrateScrapers } from './util/scraper-selector.js';
import * as debridHelpers from './util/debrid-helpers.js';
import debridProxyManager from './util/debrid-proxy.js';
import * as stremThru from './util/stremthru.js';
import { withRealDebridMagnetLock } from './util/rd-magnet-lock.js';

const { isValidVideo, isValidTorrentTitle, getResolutionFromName, resolutionOrder, delay, filterByYear, normalizeInfoHash } = torrentUtils;
const LOG_PREFIX = 'RD';

// ---------------------------------------------------------------------------------
// Global state & Cache
// ---------------------------------------------------------------------------------

// Use helper functions from debrid-helpers
const getQualityCategory = debridHelpers.getQualityCategory;
const createAbortControllerWithTimeout = debridHelpers.createAbortControllerWithTimeout;
const addHashToSqlite = (hash, fileName, size, data) => debridHelpers.addHashToSqlite(hash, fileName, size, data, 'realdebrid');
const deferSqliteUpserts = debridHelpers.deferSqliteUpserts;
const uniqueUpserts = debridHelpers.uniqueUpserts;
const norm = debridHelpers.norm;

// ---------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------
function createRealDebridClient(apiKey, options = {}) {
  const proxyConfig = debridProxyManager.getAxiosConfig('realdebrid');
  const clientOptions = { ...options, ...proxyConfig };

  // Add client IP headers if available (for Real-Debrid authentication)
  if (options.clientIp) {
    clientOptions.ip = options.clientIp; // For POST requests
    clientOptions.headers = clientOptions.headers || {};
    clientOptions.headers['X-Forwarded-For'] = options.clientIp; // For all requests
    clientOptions.headers['X-Real-IP'] = options.clientIp;
  }

  return new RealDebridClient(apiKey, clientOptions);
}

const RD_TORRENTS_PAGE_SIZE = 100;
const RD_EXISTING_TORRENT_SCAN_PAGES = Math.max(
  1,
  Number.parseInt(process.env.RD_EXISTING_TORRENT_SCAN_PAGES || '200', 10) || 200
);

async function findExistingTorrentIdByHash(RD, apiKey, hash, blockedStatuses = new Set(['magnet_error', 'error', 'virus', 'dead'])) {
  if (!hash) return null;

  for (let page = 1; page <= RD_EXISTING_TORRENT_SCAN_PAGES; page++) {
    const response = await rdCall(() => RD.torrents.get(0, page, RD_TORRENTS_PAGE_SIZE), apiKey);
    const torrentsList = Array.isArray(response?.data) ? response.data : [];
    const existing = torrentsList.find(t => {
      const torrentHash = String(t?.hash || '').toLowerCase();
      const status = String(t?.status || '').toLowerCase();
      return torrentHash === hash && !blockedStatuses.has(status);
    });
    if (existing?.id) return existing.id;
    if (torrentsList.length < RD_TORRENTS_PAGE_SIZE) break;
  }

  return null;
}

async function saveHashCache() { return; }

async function loadHashCache() { return; }

async function buildPersonalHashCache(apiKey) {
  try {
    const RD = createRealDebridClient(apiKey);
    const existingTorrents = await getAllTorrents(RD, apiKey);
    const personalHashCache = new Set();
    existingTorrents.forEach(t => { if (t.hash) personalHashCache.add(t.hash.toLowerCase()); });
    console.log(`[RD CACHE] Built personal hash cache with ${personalHashCache.size} torrents`);
    return personalHashCache;
  } catch (error) {
    console.error(`[RD CACHE] Error building personal cache: ${error.message}`);
    return new Set();
  }
}

async function cleanupTemporaryTorrents(RD, torrentIds, apiKey) {
  if (torrentIds.size === 0) return;
  console.log(`[RD CLEANUP] 🧹 Starting background deletion of ${torrentIds.size} temporary torrents.`);
  for (const torrentId of torrentIds) {
    try {
      await rdCall(() => RD.torrents.delete(torrentId), apiKey);
    } catch (deleteError) {
      const status = deleteError.response?.status;

      // 404 means torrent already deleted/doesn't exist - this is fine, skip silently
      if (status === 404) {
        continue;
      }

      if (status === 429) {
        console.warn(`[RD CLEANUP] Rate limited. Pausing for 3 seconds...`);
        await delay(3000);
        await rdCall(() => RD.torrents.delete(torrentId), apiKey).catch(retryError => {
          // Also skip 404 on retry
          if (retryError.response?.status === 404) return;
          console.error(`[RD CLEANUP] ❌ Failed to delete torrent ${torrentId} on retry: ${retryError.message}`);
        });
      } else {
        console.error(`[RD CLEANUP] ❌ Error deleting torrent ${torrentId}: ${deleteError.message}`);
      }
    }
  }
  console.log(`[RD CLEANUP] ✅ Finished background deletion task.`);
}


// ---------------------------------------------------------------------------------
// Formatting & combining results (using debrid-helpers)
// ---------------------------------------------------------------------------------
function formatCachedResult(torrent, isCached) {
  const episodeHint = torrent.episodeFileHint || null;
    const definitiveTitle = episodeHint?.filePath || torrent.Title || torrent.name || 'Unknown Title';
    const definitiveSize = (episodeHint && typeof episodeHint.fileBytes === 'number' && episodeHint.fileBytes > 0)
        ? episodeHint.fileBytes
        : (torrent.Size || torrent.size || torrent.filesize || 0);
    const normalizedHash = normalizeInfoHash(torrent.InfoHash || torrent.hash || torrent.infoHash);

    let url;
    if (torrent.isPersonal) {
        // Personal files already have the correct URL format (either realdebrid:torrentId:fileId or direct download URL)
        // Don't convert to magnet links as they're already in RealDebrid
        url = torrent.url || `magnet:?xt=urn:btih:${torrent.hash}`;
    } else {
        const baseMagnet = `magnet:?xt=urn:btih:${normalizedHash || torrent.InfoHash || torrent.hash || ''}`;
        if (episodeHint && torrent.InfoHash) {
            try {
                const hintPayload = { hash: (torrent.InfoHash || '').toLowerCase(), ...episodeHint };
                const encodedHint = Buffer.from(JSON.stringify(hintPayload)).toString('base64');
                url = `${baseMagnet}||HINT||${encodedHint}`;
            } catch { url = baseMagnet; }
        } else {
            url = baseMagnet;
        }
    }

    const searchableTitle = torrent.searchableName || definitiveTitle;

    return {
        name: definitiveTitle,
        info: PTT.parse(definitiveTitle) || { title: definitiveTitle },
        size: definitiveSize,
        seeders: torrent.Seeders || torrent.seeders || 0,
        url,
        source: 'realdebrid',
        hash: normalizedHash || '',
        tracker: torrent.Tracker || (torrent.isPersonal ? 'Personal' : 'Cached'),
        isPersonal: torrent.isPersonal || false,
        isCached,
        languages: Array.isArray(torrent.Langs) ? torrent.Langs : [],
        ...(episodeHint?.filePath ? { searchableName: searchableTitle } : {}),
        ...(episodeHint ? { episodeHint } : {}),
        ...(torrent.id && { id: torrent.id }),
        ...(torrent.torrentId && { torrentId: torrent.torrentId }),
        ...(torrent.fileId && { fileId: torrent.fileId }),
        ...(torrent.isConfirmedCached && { isConfirmedCached: true })
    };
}

function combineAndMarkResults(apiKey, personalFiles, externalSources, specificSearchKey) {
    const markedPersonal = personalFiles.map(file => ({ ...file, isPersonal: true, tracker: 'Personal' }));
    const externalTorrents = [].concat(...externalSources).map(t => ({ ...t, isPersonal: false }));

    // Deduplicate by hash, preferring confirmed cached results (Torz) over others
    const uniqueMap = new Map();
    for (const t of externalTorrents) {
        const hash = normalizeInfoHash(t.InfoHash || t.hash || t.infoHash);
        if (!hash) continue;

        const existing = uniqueMap.get(hash);
        // Prefer confirmed cached (Torz), or add if no existing entry
        if (!existing || (t.isConfirmedCached && !existing.isConfirmedCached)) {
            uniqueMap.set(hash, { ...t, InfoHash: hash });
        }
    }
    const uniqueExternalTorrents = [...uniqueMap.values()];

    const personalHashes = new Set(personalFiles.map(f => normalizeInfoHash(f.hash)).filter(Boolean));
    const newExternalTorrents = uniqueExternalTorrents.filter(t => t.InfoHash && !personalHashes.has(t.InfoHash.toLowerCase()));

    const saneResults = newExternalTorrents;

    const validTitleResults = saneResults.filter(t => isValidTorrentTitle(t.Title, LOG_PREFIX));

    return [...markedPersonal, ...validTitleResults];
}

async function inspectAndFilterNonCached(torrents, rdHandler) {
    console.log(`[RD] Inspecting ${torrents.length} top non-cached torrents for validity...`);
    const validTorrents = [];
    for (const torrent of torrents) {
        const isValid = await rdHandler.liveCheckHash(torrent.InfoHash);
        if (isValid) {
            console.log(`[RD] -> VALID: ${torrent.Title}`);
            validTorrents.push(torrent);
        } else {
            console.log(`[RD] -> REJECTED (see CACHE-CHECK logs for reason): ${torrent.Title}`);
        }
    }
    return validTorrents;
}

// ---------------------------------------------------------------------------------
// Main search functions
// ---------------------------------------------------------------------------------

async function searchRealDebridTorrents(apiKey, type, id, userConfig = {}, clientIp = null, isBackgroundRefresh = false) {
  if (!id || typeof id !== 'string') {
    return [];
  }

  // Reset rate limit abort flag at the start of each new search
  RdLimiter.getLimiter(apiKey).resetRateLimitAbort();

  const imdbId = id.split(':')[0];
  const [season, episode] = id.split(':').slice(1);
  const cinemetaDetails = await Cinemeta.getMeta(type, imdbId);
  if (!cinemetaDetails) return [];

  const searchKey = cinemetaDetails.name;
  const selectedLanguages = Array.isArray(userConfig.Languages) ? userConfig.Languages : [];
  const baseSearchKey = type === 'series'
    ? `${searchKey} s${String(season).padStart(2, '0')}e${String(episode).padStart(2, '0')}`
    : `${searchKey} ${cinemetaDetails.year || ''}`.trim();
  
  const specificSearchKey = baseSearchKey;

  let episodeInfo = null;
  if (type === 'series' && season && episode) {
    episodeInfo = { season: parseInt(season, 10), episode: parseInt(episode, 10) };
  }
  const seriesCtx = type === 'series' ? buildSeriesContext({ search: specificSearchKey, cinemetaTitle: cinemetaDetails.name }) : null;
  const seriesCtxShort = (() => {
    if (type !== 'series') return null;
    const fullTitle = String(cinemetaDetails.name || '').trim();
    if (!fullTitle.includes(':')) return null;
    const shortTitle = fullTitle.split(':')[0].trim();
    if (!shortTitle || shortTitle === fullTitle) return null;
    return buildSeriesContext({ search: specificSearchKey, cinemetaTitle: shortTitle });
  })();

  console.log(`[${LOG_PREFIX}] Comprehensive search for: "${specificSearchKey}"`);

  // Create abort controller with 30s timeout to prevent runaway requests
  const SEARCH_TIMEOUT_MS = parseInt(process.env.SEARCH_TIMEOUT_MS || '30000', 10);
  const { signal, cleanup: cleanupAbort } = createAbortControllerWithTimeout(SEARCH_TIMEOUT_MS, 'RD');

  const torrentIdsToDelete = new Set();

  try {
    const isLikelyEpisode = (t) => {
      if (!seriesCtx) return true;
      if (matchesCandidateTitle(t, { ...seriesCtx })) return true;
      if (seriesCtxShort && matchesCandidateTitle(t, { ...seriesCtxShort })) return true;
      return false;
    };

    // OPTIMIZATION: Fetch personal files, scrapers, AND cached results IN PARALLEL for faster results
    // Phase 0 + Phase 1 + Cache lookup now run concurrently instead of sequentially
    const personalFilesPromise = (async () => {
      if (userConfig.enablePersonalCloud === false) {
        console.log(`[${LOG_PREFIX}] Personal cloud disabled for this service, skipping personal files`);
        return [];
      }
      let files = await searchPersonalFiles(apiKey, searchKey, 0.3, clientIp);

      if (type === 'series' && episodeInfo) {
        const originalCount = files.length;
        files = files.filter(file => {
            const parsed = PTT.parse(file.name || '');
            return parsed.season === episodeInfo.season && parsed.episode === episodeInfo.episode;
        });
        if (files.length < originalCount) {
            console.log(`[${LOG_PREFIX}] Filtered personal files for S${episodeInfo.season}E${episodeInfo.episode}: ${originalCount} -> ${files.length}`);
        }
      }

      // Ensure personal files have category/resolution for quota checking
      return files.map(file => {
        if (!file.category) {
            return {
                ...file,
                category: getQualityCategory(file.name || file.Title),
                resolution: torrentUtils.getResolutionFromName(file.name || file.Title)
            };
        }
        return file;
      });
    })();

    // Phase 1: Execute coordinated scrapers IN PARALLEL with personal files fetch
    const scraperResultsPromise = searchCoordinator.executeSearch(
      'realdebrid',
      async () => {
        // Add debrid service info to userConfig for scrapers that need it (like StremThru Torz API)
        const scraperConfig = {
          ...userConfig,
          DEBRID_SERVICE: 'realdebrid',
          DEBRID_TOKEN: apiKey
        };

        return await orchestrateScrapers({
          type,
          imdbId,
          searchKey,
          baseSearchKey,
          season,
          episode,
          signal,
          logPrefix: LOG_PREFIX,
          userConfig: scraperConfig,
          selectedLanguages,
          forceAllScrapers: isBackgroundRefresh
        });
      },
      type,
      id,
      userConfig
    );

    // NEW: Check cached scraper results in parallel - these are results from previous background scraper runs
    const cachedScraperResultsPromise = (async () => {
      try {
        const cached = await getCachedScraperResults(type, imdbId, season, episode);
        if (cached.length > 0) {
          console.log(`[${LOG_PREFIX}] Found ${cached.length} cached scraper results for ${type}:${imdbId}`);
        }
        return cached;
      } catch (err) {
        console.error(`[${LOG_PREFIX}] Error fetching cached scraper results:`, err.message);
        return [];
      }
    })();

    // OPTIMIZATION: Await all three promises in parallel - saves 200-500ms by not waiting for personal files first
    const [enrichedPersonalFiles, scraperResults, cachedScraperResults] = await Promise.all([
      personalFilesPromise,
      scraperResultsPromise,
      cachedScraperResultsPromise
    ]);

    console.log(`[${LOG_PREFIX}] Parallel fetch complete: ${enrichedPersonalFiles.length} personal files, scrapers returned, ${cachedScraperResults.length} cached results`);

    // Combine live scraper results with cached scraper results (dedup happens in combineAndMarkResults)
    const allExternalResults = [...scraperResults, cachedScraperResults];
    let combinedResults = combineAndMarkResults(apiKey, enrichedPersonalFiles, allExternalResults, specificSearchKey);
    let externalTorrents = combinedResults.filter(t => !t.isPersonal);

    // Separate confirmed cached torrents (from Torz API) from other torrents
    // Confirmed cached torrents should bypass all filters and be returned immediately
    const confirmedCachedTorrents = externalTorrents.filter(t => t.isConfirmedCached === true);
    const unconfirmedTorrents = externalTorrents.filter(t => t.isConfirmedCached !== true);

    console.log(`[${LOG_PREFIX}] Separated ${confirmedCachedTorrents.length} confirmed cached (Torz) from ${unconfirmedTorrents.length} unconfirmed torrents`);

    // Apply filters only to unconfirmed torrents
    let filteredUnconfirmedTorrents = unconfirmedTorrents;

    if (episodeInfo) {
        filteredUnconfirmedTorrents = filteredUnconfirmedTorrents.filter(t => isLikelyEpisode(t));
        // Strict gate: if an explicit S/E is present in title, require exact match; allow season-only packs
        const s = episodeInfo.season, e = episodeInfo.episode;
        filteredUnconfirmedTorrents = filteredUnconfirmedTorrents.filter(t => {
            try {
                const p = PTT.parse(t.Title || t.name || '');
                if (p && p.season != null && p.episode != null) {
                    return Number(p.season) === Number(s) && Number(p.episode) === Number(e);
                }
                if (p && p.season != null && (p.episode === undefined || Array.isArray(p.episode))) {
                    return Number(p.season) === Number(s);
                }
            } catch {}
            return true;
        });
    }

    if (type === 'movie') {
        // 1) Exclude season packs/episodes outright for movie searches
        filteredUnconfirmedTorrents = filteredUnconfirmedTorrents.filter(t => {
            try {
                const title = t.Title || t.name || '';
                if (torrentUtils.isSeriesLikeTitle(title)) return false;
                const parsed = PTT.parse(title) || {};
                if (parsed.season != null || parsed.seasons) return false;
            } catch {}
            return true;
        });
        // 2) Apply year sanity when available
        if (cinemetaDetails.year) {
            filteredUnconfirmedTorrents = filteredUnconfirmedTorrents.filter(torrent => filterByYear(torrent, cinemetaDetails, LOG_PREFIX));
        }
        // 3) Apply title matching to filter out unrelated movies
        if (cinemetaDetails.name) {
            const beforeTitleFilter = filteredUnconfirmedTorrents.length;
            const normalizeTitle = (s) => String(s || '').toLowerCase().replace(/[''`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
            const expectedTitle = normalizeTitle(cinemetaDetails.name);
            filteredUnconfirmedTorrents = filteredUnconfirmedTorrents.filter(torrent => {
                try {
                    const title = torrent.Title || torrent.name || '';
                    const normalizedFullTitle = normalizeTitle(title);

                    // Check if the expected title words are present in the full torrent title
                    const expectedWords = expectedTitle.split(/\s+/).filter(w => w.length > 2);

                    // If no significant words (all words <= 2 chars), use all words
                    const wordsToMatch = expectedWords.length > 0 ? expectedWords : expectedTitle.split(/\s+/).filter(w => w.length > 0);

                    const matchingWords = wordsToMatch.filter(word => normalizedFullTitle.includes(word));

                    // Require at least 50% of significant words to match, or all words if title has 1-2 words
                    const requiredMatches = wordsToMatch.length <= 2 ? wordsToMatch.length : Math.ceil(wordsToMatch.length * 0.5);
                    return matchingWords.length >= requiredMatches;
                } catch {
                    return true; // If parsing fails, keep the torrent to be safe
                }
            });
            if (beforeTitleFilter !== filteredUnconfirmedTorrents.length) {
                console.log(`[${LOG_PREFIX}] Filtered by title matching "${cinemetaDetails.name}". Removed ${beforeTitleFilter - filteredUnconfirmedTorrents.length} unrelated results.`);
            }
        }
    }

    // Combine confirmed cached (no filters applied) with filtered unconfirmed torrents
    externalTorrents = [...confirmedCachedTorrents, ...filteredUnconfirmedTorrents];

    // SERIES TITLE GATE: the series path above only matches the episode NUMBER (SxxExx), so
    // unrelated shows that happen to share the episode number leak through (e.g. "Bright Eyes
    // In The Dark S01E04" for "Dark"). Require the parsed release title to actually be the
    // requested show. Applied to confirmed + unconfirmed alike.
    if (episodeInfo && cinemetaDetails?.name) {
        const fullTitle = String(cinemetaDetails.name).trim();
        const shortTitle = fullTitle.includes(':') ? fullTitle.split(':')[0].trim() : '';
        const before = externalTorrents.length;
        externalTorrents = externalTorrents.filter(t => {
            const raw = t.Title || t.name || '';
            let parsedTitle = raw;
            try { parsedTitle = PTT.parse(raw).title || raw; } catch {}
            return isStrongTitleMatch(parsedTitle, fullTitle)
                || (shortTitle && isStrongTitleMatch(parsedTitle, shortTitle));
        });
        if (before !== externalTorrents.length) {
            console.log(`[${LOG_PREFIX}] Series title gate "${fullTitle}": removed ${before - externalTorrents.length} unrelated result(s).`);
        }
    }

    await loadHashCache();

    // Phase 2: OPTIMIZED - Prioritize high-quality torrents for foreground cache check
    // Instead of checking ALL hashes, we prioritize and check only top torrents to return results faster
    const releaseKey = makeReleaseKey(type, imdbId, episodeInfo?.season, episodeInfo?.episode);
    const allExternalHashes = [...new Set(externalTorrents.map(t => normalizeInfoHash(t.InfoHash || t.hash || t.infoHash)).filter(Boolean))];

    // Sort torrents by priority: 4K/1080p Remux/BluRay first
    const prioritizeTorrents = (torrents) => {
      const qualityScore = { 'Remux': 5, 'BluRay': 4, 'WEB/WEB-DL': 3, 'BRRip/WEBRip': 2, 'Other': 1, 'Audio-Focused': 0 };
      const resolutionScore = { '2160p': 4, '1080p': 3, '720p': 2, '480p': 1 };

      return [...torrents].sort((a, b) => {
        const catA = getQualityCategory(a.Title || a.name || '');
        const catB = getQualityCategory(b.Title || b.name || '');
        const resA = getResolutionFromName(a.Title || a.name || '');
        const resB = getResolutionFromName(b.Title || b.name || '');

        const scoreA = (qualityScore[catA] || 0) * 10 + (resolutionScore[resA] || 0);
        const scoreB = (qualityScore[catB] || 0) * 10 + (resolutionScore[resB] || 0);

        return scoreB - scoreA; // Higher score first
      });
    };

    const prioritizedTorrents = prioritizeTorrents(externalTorrents);

    // Check top 50 priority hashes in foreground for better coverage while maintaining speed
    const FOREGROUND_HASH_LIMIT = parseInt(process.env.FOREGROUND_CACHE_LIMIT, 10) || 20;
    const foregroundTorrents = prioritizedTorrents.slice(0, FOREGROUND_HASH_LIMIT);
    const foregroundHashes = [...new Set(foregroundTorrents.map(t => normalizeInfoHash(t.InfoHash || t.hash || t.infoHash)).filter(Boolean))];

    console.log(`[${LOG_PREFIX}] Fast-path: checking ${foregroundHashes.length}/${allExternalHashes.length} priority hashes in foreground`);

    // OPTIMIZATION: Check SQLite and StremThru IN PARALLEL for maximum speed
    // Both checks run concurrently, saving 200-500ms compared to sequential
    const cacheCheckStart = Date.now();

    // Build SId for episode-specific filtering (like Torz does: imdbid:season:episode)
    let sid = null;
    if (type === 'series' && imdbId && season && episode) {
      sid = `${imdbId}:${season}:${episode}`;
    }

    const [sqliteCachedHashes, stremthruCachedHashes] = await Promise.all([
      // SQLite/PostgreSQL check - check ALL hashes (local DB is fast, ~100ms)
      // This ensures background-cached results from previous requests are found immediately
      (async () => {
        const result = new Set();
        if (sqliteCache?.isEnabled()) {
          try {
            // Check ALL hashes against local cache, not just foreground
            const results = await sqliteCache.getCachedHashes('realdebrid', allExternalHashes);
            for (const hash of results) {
              result.add(hash.toLowerCase());
            }
            if (results.size > 0) {
              console.log(`[${LOG_PREFIX}] Local cache found ${results.size}/${allExternalHashes.length} cached hashes`);
            }
          } catch (error) {
            console.error(`[${LOG_PREFIX}] Error getting SQLite cached hashes:`, error.message);
          }
        }
        return result;
      })(),

      // StremThru check - only check foreground hashes (external API, limit for speed)
      (async () => {
        const result = new Set();
        if (stremThru.isEnabled() && apiKey) {
          try {
            const stResult = await stremThru.checkInstantAvailability(foregroundHashes, 'realdebrid', apiKey, clientIp, sid);
            for (const hash of stResult) {
              result.add(hash.toLowerCase());
            }
          } catch (error) {
            console.error(`[${LOG_PREFIX}] Error querying StremThru:`, error.message);
          }
        }
        return result;
      })()
    ]);

    const cacheCheckDuration = Date.now() - cacheCheckStart;
    console.log(`[${LOG_PREFIX}] Parallel cache check completed in ${cacheCheckDuration}ms: LocalDB=${sqliteCachedHashes.size}/${allExternalHashes.length}, StremThru=${stremthruCachedHashes.size}/${foregroundHashes.length}`)
    
    // Phase 4: Combine all cached results (StremThru = others' cached, SQLite = user's personal, Torz = confirmed cached) and return immediately
    // Add confirmed cached hashes from Torz API to the combined set
    const confirmedCachedHashes = new Set(
      confirmedCachedTorrents.map(t => (t.InfoHash || t.hash || '').toLowerCase()).filter(Boolean)
    );
    const combinedCachedHashes = new Set([...stremthruCachedHashes, ...sqliteCachedHashes, ...confirmedCachedHashes]);

    console.log(`[${LOG_PREFIX}] Total cached hashes: ${combinedCachedHashes.size} (StremThru: ${stremthruCachedHashes.size}, SQLite: ${sqliteCachedHashes.size}, Torz confirmed: ${confirmedCachedHashes.size})`);

    // Enrich torrents with stored episodeFileHint from cache backend (keyed by hash+releaseKey)
    if (episodeInfo && sqliteCache && sqliteCache.isEnabled()) {
      try {
        const db = await sqliteCache.getDatabase();
        if (db) {
          const parseEpisodeHint = (row) => {
            if (!row || !row.data) return null;
            try {
              const parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
              return parsed?.episodeFileHint || null;
            } catch {
              return null;
            }
          };

          const enrichable = [];
          for (const torrent of externalTorrents) {
            const hash = (normalizeInfoHash(torrent.InfoHash || torrent.hash || torrent.infoHash) || '').toLowerCase();
            if (!hash || torrent.episodeFileHint || !sqliteCachedHashes.has(hash)) continue;
            enrichable.push({ torrent, hash });
          }

          if (enrichable.length > 0) {
            if (typeof db.prepare === 'function') {
              const stmt = db.prepare(
                'SELECT data FROM cache WHERE service = ? AND hash = ? AND releaseKey = ? AND (expiresAt IS NULL OR expiresAt > CURRENT_TIMESTAMP) LIMIT 1'
              );

              for (const { torrent, hash } of enrichable) {
                const hint = parseEpisodeHint(stmt.get('realdebrid', hash, releaseKey));
                if (hint) {
                  torrent.episodeFileHint = hint;
                  console.log(`[${LOG_PREFIX}] Enriched ${hash} with episodeFileHint from cache (${releaseKey})`);
                }
              }
            } else if (typeof db.query === 'function') {
              const hashes = [...new Set(enrichable.map(item => item.hash))];
              const rows = await db.query(
                `SELECT hash, data
                 FROM cache
                 WHERE service = $1
                   AND hash = ANY($2)
                   AND release_key = $3
                   AND (expires_at IS NULL OR expires_at > NOW())`,
                ['realdebrid', hashes, releaseKey]
              );
              const hintsByHash = new Map();
              for (const row of rows?.rows || []) {
                const hint = parseEpisodeHint(row);
                if (hint && row.hash) {
                  hintsByHash.set(String(row.hash).toLowerCase(), hint);
                }
              }

              for (const { torrent, hash } of enrichable) {
                const hint = hintsByHash.get(hash);
                if (hint) {
                  torrent.episodeFileHint = hint;
                  console.log(`[${LOG_PREFIX}] Enriched ${hash} with episodeFileHint from cache (${releaseKey})`);
                }
              }
            } else {
              console.warn(`[${LOG_PREFIX}] episodeFileHint enrichment skipped: unsupported cache database client`);
            }
          }
        }
      } catch (e) { console.error(`[${LOG_PREFIX}] episodeFileHint enrichment error:`, e.message); }
    }

    const cachedExternalTorrents = externalTorrents.filter(t => {
      if (!combinedCachedHashes.has((normalizeInfoHash(t.InfoHash || t.hash || t.infoHash) || '').toLowerCase())) return false;
      if (episodeInfo && !t.episodeFileHint) {
        const parsed = t.info || PTT.parse(t.Title || t.name || '');
        const isPack = (parsed.seasons && parsed.seasons.length > 0 || parsed.season != null) && !parsed.episode;
        if (isPack) return false;
      }
      return true;
    });
    const uncachedExternalTorrents = externalTorrents.filter(t => !cachedExternalTorrents.includes(t));

    console.log(`[${LOG_PREFIX}] Returning ${cachedExternalTorrents.length} cached results immediately, ${uncachedExternalTorrents.length} will be checked in background`);

    // Save initially cached results to SQLite with full metadata (from StremThru/SQLite check)
    if (sqliteCache?.isEnabled() && cachedExternalTorrents.length > 0) {
      try {
        const upserts = [];
        for (const t of cachedExternalTorrents) {
          const hash = (t.InfoHash || t.hash || '').toLowerCase();
          if (!hash) continue;
          // Only add if not already in sqliteCachedHashes (to avoid redundant writes)
          if (!sqliteCachedHashes.has(hash)) {
            upserts.push({
              service: 'realdebrid',
              hash,
              fileName: t.Title || t.name || null,
              size: t.Size || t.size || null,
              releaseKey,
              category: getQualityCategory(t.Title || t.name || ''),
              resolution: torrentUtils.getResolutionFromName(t.Title || t.name || ''),
              data: { source: 'initial-cache-check', status: 'cached' }
            });
          }
        }
        if (upserts.length > 0) {
          deferSqliteUpserts(uniqueUpserts(upserts));
          console.log(`[${LOG_PREFIX}] Deferred ${upserts.length} initially cached torrents to SQLite`);
        }
      } catch (error) {
        console.error(`[${LOG_PREFIX}] Error saving initially cached results to SQLite:`, error.message);
      }
    }

    // Format and return cached results immediately (both StremThru cached and SQLite cached)
    const cachedResults = cachedExternalTorrents.map(torrent => formatCachedResult(torrent, true));
    const personalResults = enrichedPersonalFiles.map(file => formatCachedResult(file, true));
    
    const combined = [...personalResults, ...cachedResults];
    let allResults = combined;
    
    // Check if we have StremThru cached results and should bypass quotas
    const hasStremThruResults = stremthruCachedHashes.size > 0;
    
    if (episodeInfo) {
        allResults = allResults.filter(item => {
            // Allow personal files, items from pack inspection, confirmed cached from Torz, and any cached results
            // Cached results are already verified as available, so safe to include even if they're packs
            if (item.isPersonal || item.episodeHint || item.isConfirmedCached || item.isCached) {
                return true;
            }
            // For external files, if it's a pack, it must have come from inspection.
            // Since we are filtering items without episodeHint, we check if it's a pack. If so, reject.
            const title = item.name || '';
            const parsed = item.info || PTT.parse(title);

            const hasSeason = parsed.season !== undefined || (parsed.seasons && parsed.seasons.length > 0);
            const isPackByPtt = hasSeason && (parsed.episode === undefined || Array.isArray(parsed.episode));
            if (isPackByPtt) {
                console.log(`[${LOG_PREFIX}] Filtering uninspected pack (PTT): ${item.name}`);
                return false; // It's a pack that slipped through
            }

            // PTT thinks it's a single episode. Double check for episode ranges like E01-E10.
            if (/\bE\d{2,3}[-~_]E?\d{2,3}\b/i.test(title)) {
                console.log(`[${LOG_PREFIX}] Filtering uninspected pack (range regex): ${item.name}`);
                return false;
            }

            return true;
        });
    }

    allResults.sort((a, b) => {
      const rankA = resolutionOrder[getResolutionFromName(a.name)];
      const rankB = resolutionOrder[getResolutionFromName(b.name)];
      if (rankA !== rankB) return rankB - rankA;
      return (b.size || 0) - (a.size || 0);
    });

    // Phase 5: Start background processing for uncached torrents to update caches (the API cache check)
    if (uncachedExternalTorrents.length > 0) {
      const RD = createRealDebridClient(apiKey, { clientIp });
      let permissionDenied = false;

      // Cache foreground results to reuse in background (OPTIMIZATION)
      const foregroundCacheResults = new Map();
      for (const hash of stremthruCachedHashes) {
        foregroundCacheResults.set(hash.toLowerCase(), 'stremthru');
      }
      for (const hash of sqliteCachedHashes) {
        if (!foregroundCacheResults.has(hash.toLowerCase())) {
          foregroundCacheResults.set(hash.toLowerCase(), 'sqlite');
        }
      }
      for (const hash of confirmedCachedHashes) {
        if (!foregroundCacheResults.has(hash.toLowerCase())) {
          foregroundCacheResults.set(hash.toLowerCase(), 'torz');
        }
      }

      console.log(`[${LOG_PREFIX}] Cached ${foregroundCacheResults.size} foreground results for background reuse`);

      const rdHandler = {
          getIdentifier: () => LOG_PREFIX,
          isAborted: () => permissionDenied || RdLimiter.getLimiter(apiKey).isRateLimitAborted(),
          checkCachedHashes: async (hashes) => {
              if (permissionDenied || RdLimiter.getLimiter(apiKey).isRateLimitAborted()) return new Set();

              let cached = new Set();

              // OPTIMIZATION: First check foreground cache results (instant lookup, no API calls)
              const uncheckedHashes = [];
              for (const hash of hashes) {
                const normalized = normalizeInfoHash(hash);
                if (!normalized) continue;
                if (foregroundCacheResults.has(normalized)) {
                  cached.add(normalized);
                } else {
                  uncheckedHashes.push(normalized);
                }
              }

              if (cached.size > 0) {
                console.log(`[RD CACHE-CHECK] Reused ${cached.size} foreground cache results (no API calls needed)`);
              }

              if (uncheckedHashes.length === 0) {
                // All hashes were already checked in foreground
                return cached;
              }

              console.log(`[RD CACHE-CHECK] Checking ${uncheckedHashes.length} new hashes not in foreground cache`);

              // OPTIMIZATION: Check SQLite and StremThru in PARALLEL for background checks too
              const [sqliteResults, stremthruResults] = await Promise.all([
                // SQLite check
                (async () => {
                  if (!sqliteCache?.isEnabled()) return [];
                  try {
                    return await sqliteCache.getCachedHashes('realdebrid', uncheckedHashes);
                  } catch {
                    return [];
                  }
                })(),

                // StremThru check
                (async () => {
                  if (!stremThru?.isEnabled() || !apiKey) return new Set();
                  try {
                    // Build SId for episode-specific filtering (like Torz does: imdbid:season:episode)
                    let sid = null;
                    if (type === 'series' && imdbId && season && episode) {
                      sid = `${imdbId}:${season}:${episode}`;
                    }

                    return await stremThru.checkInstantAvailability(uncheckedHashes, 'realdebrid', apiKey, clientIp, sid);
                  } catch (stremError) {
                    console.error(`[RD CACHE-CHECK] Error checking StremThru during background:`, stremError.message);
                    return new Set();
                  }
                })()
              ]);

              // Process SQLite results
              for (const hash of sqliteResults) {
                const hashLower = hash.toLowerCase();
                cached.add(hashLower);
                foregroundCacheResults.set(hashLower, 'sqlite-bg');
              }

              // Process StremThru results
              for (const hash of stremthruResults) {
                const hashLower = hash.toLowerCase();
                cached.add(hashLower);
                foregroundCacheResults.set(hashLower, 'stremthru-bg');
              }

              return cached;
          },
          liveCheckHash: async (hash) => {
              if (permissionDenied || RdLimiter.getLimiter(apiKey).isRateLimitAborted()) return false;
              let torrentId;
              try {
                  const normalizedHash = normalizeInfoHash(hash);
                  if (!normalizedHash) {
                    console.log(`[${LOG_PREFIX} CACHE-CHECK] Skipping invalid hash: ${hash}`);
                    return false;
                  }
                  const magnet = `magnet:?xt=urn:btih:${normalizedHash}`;
                  // Don't catch errors here - let the rate limiter handle retries
                  const addResponse = await rdCall(() => RD.torrents.addMagnet(magnet), apiKey);
                  if (!addResponse?.data?.id) {
                    console.log(`[${LOG_PREFIX} CACHE-CHECK] addMagnet failed for ${hash} (no torrent ID returned)`);
                    return false;
                  }
                  torrentId = addResponse.data.id;
                  torrentIdsToDelete.add(torrentId);
                  await rdCall(() => RD.torrents.selectFiles(torrentId, 'all'), apiKey);
                  // Don't catch errors here - let the rate limiter handle retries
                  const torrentInfo = await rdCall(() => RD.torrents.info(torrentId), apiKey);
                  const status = torrentInfo?.data?.status || 'unknown';
                  if (!['downloaded', 'finished'].includes(status)) {
                    console.log(`[${LOG_PREFIX} CACHE-CHECK] ${hash} not cached (status=${status}).`);
                    return false;
                  }
                  const files = torrentInfo?.data?.files || [];
                  const JUNK_EXTENSIONS = ['.iso', '.exe', '.zip', '.rar', '.7z', '.scr'];
                  const hasJunk = files.some(f => JUNK_EXTENSIONS.some(ext => f.path.toLowerCase().endsWith(ext)));
                  const hasVideo = files.some(f => isValidVideo(f.path, f.bytes, 50 * 1024 * 1024, LOG_PREFIX));
                  if (!hasVideo) {
                    console.log(`[${LOG_PREFIX} CACHE-CHECK] ${hash} has no valid video files after finish.`);
                    return false;
                  }
                  if (hasJunk) {
                    const sample = files.find(f => JUNK_EXTENSIONS.some(ext => f.path.toLowerCase().endsWith(ext)))?.path || 'unknown';
                    console.log(`[${LOG_PREFIX} CACHE-CHECK] ${hash} contains junk file(s) e.g. ${sample}.`);
                    return false;
                  }
                  // Persist to SQLite when successful
                  try {
                    const largestVideo = files
                      .filter(f => isValidVideo(f.path, f.bytes, 50 * 1024 * 1024, LOG_PREFIX))
                      .sort((a,b) => (b.bytes||0)-(a.bytes||0))[0] || null;
                    await addHashToSqlite(normalizedHash, largestVideo?.path || null, largestVideo?.bytes || null, { status });
                  } catch {}
                  return true;
              } catch (e) {
                const status = e?.response?.status || e?.status;
                const message = e?.response?.data?.error || e?.message || 'unknown';

                // Check for permission denied (403) and abort the entire search
                if (status === 403 && message && message.toLowerCase().includes('permission')) {
                  console.error(`[${LOG_PREFIX} CACHE-CHECK] ⛔ Permission denied (HTTP 403) - stopping all searches for this user. Please check your RealDebrid API key and account status.`);
                  permissionDenied = true;
                  return false;
                }

                console.log(`[${LOG_PREFIX} CACHE-CHECK] Exception during live check for ${hash}: ${status ? `HTTP ${status}` : ''} ${message}`);
              }
              return false;
          },
          batchCheckSeasonPacks: async (hashes, season, episode) => {
              if (permissionDenied || RdLimiter.getLimiter(apiKey).isRateLimitAborted()) return new Map();
              const MAX_PACKS_TO_INSPECT = config.MAX_PACKS_TO_INSPECT || 3;
              const RD_451_ABORT = config.RD_451_ABORT || 2;
              const packResults = new Map();
              let inspectedCount = 0;
              // HTTP 451 = RealDebrid legally blocks this content/region. Persistent, not
              // transient — after a couple in a row, stop grinding (each pack still costs
              // addMagnet+select+info calls that all 451 and drive RD into 429 rate limiting).
              let consecutive451 = 0;

              for (const hash of hashes) {
                  const normalizedHash = normalizeInfoHash(hash);
                  if (!normalizedHash) continue;
                  if (permissionDenied || RdLimiter.getLimiter(apiKey).isRateLimitAborted()) break;
                  if (inspectedCount >= MAX_PACKS_TO_INSPECT) break;
                  try {
                      let torrentId;
                      const torrentsResponse = await rdCall(() => RD.torrents.get(0, 1, 100), apiKey);
                      const torrentsList = Array.isArray(torrentsResponse?.data) ? torrentsResponse.data : [];
                      const existingTorrent = torrentsList.find(t => t.hash && t.hash.toLowerCase() === normalizedHash);

                      if (existingTorrent) {
                          torrentId = existingTorrent.id;
                      } else {
                          const magnet = `magnet:?xt=urn:btih:${normalizedHash}`;
                          const addResponse = await rdCall(() => RD.torrents.addMagnet(magnet), apiKey);
                          if (!addResponse?.data?.id) continue;
                          torrentId = addResponse.data.id;
                          torrentIdsToDelete.add(torrentId);
                          await rdCall(() => RD.torrents.selectFiles(torrentId, 'all'), apiKey);
                      }
                      const info = await rdCall(() => RD.torrents.info(torrentId), apiKey);
                      consecutive451 = 0; // got served — content not legally blocked
                      if (!info?.data?.files) continue;

                      const JUNK_EXTENSIONS = ['.iso', '.exe', '.zip', '.rar', '.7z', '.scr'];
                      const matchingFiles = info.data.files.filter(file => {
                          const isJunk = JUNK_EXTENSIONS.some(ext => file.path.toLowerCase().endsWith(ext));
                          if (isJunk) return false; // Reject junk files
                          if (torrentUtils.isSamplePath(file.path)) return false; // Never return samples from packs

                          const parsed = PTT.parse(file.path) || {};
                          return parsed.season === season && parsed.episode === episode;
                      });

                      if (matchingFiles.length > 0) {
                          matchingFiles.sort((a, b) => b.bytes - a.bytes);
                          const bestFile = matchingFiles[0];
                          const episodeResult = {
                              InfoHash: normalizedHash, Title: bestFile.path, name: bestFile.path, Size: bestFile.bytes,
                              size: bestFile.bytes, Seeders: 0, Tracker: 'Pack Inspection',
                              episodeFileHint: { filePath: bestFile.path, fileBytes: bestFile.bytes, torrentId: torrentId, fileId: bestFile.id },
                              isCached: true, isFromPack: true, packHash: normalizedHash, searchableName: info.data.filename
                          };
                          packResults.set(normalizedHash, [episodeResult]);
                          inspectedCount++;
                      }
                  } catch (error) {
                      const status = error?.response?.status || error?.status;
                      const message = error?.response?.data?.error || error?.message || 'unknown';

                      // Check for permission denied and abort
                      if (status === 403 && message && message.toLowerCase().includes('permission')) {
                          console.error(`[RD PACK INSPECT] ⛔ Permission denied (HTTP 403) - stopping all searches for this user. Please check your RealDebrid API key and account status.`);
                          permissionDenied = true;
                          break;
                      }

                      // HTTP 451 legal block — persistent. Bail the batch after a couple in a
                      // row instead of hammering RD (which then 429s and aborts cache checks).
                      if (status === 451) {
                          consecutive451++;
                          if (consecutive451 >= RD_451_ABORT) {
                              console.warn(`[RD PACK INSPECT] ${consecutive451} consecutive HTTP 451 (content legally blocked) - aborting pack inspection.`);
                              break;
                          }
                          continue;
                      }
                      consecutive451 = 0;

                      if (error.response?.status === 429) {
                          console.warn(`[RD PACK INSPECT] Rate limited on pack ${hash.substring(0,8)}. Pausing for 2s.`);
                          await delay(2000);
                      }
                      console.error(`[RD PACK INSPECT] 💥 Error inspecting pack ${hash}: ${error.message}`);
                  }
              }
              return packResults;
          },
          cleanup: async () => {
            await saveHashCache(); // no-op; file cache removed
            if (torrentIdsToDelete.size > 0) cleanupTemporaryTorrents(RD, torrentIdsToDelete, apiKey);
          }
      };

      setImmediate(async () => {
        try {
            // Sort by resolution priority first (4K, 1080p, 720p, etc.), then by seeders within each resolution
            uncachedExternalTorrents.sort((a, b) => {
                // First sort by resolution priority (higher resolution first)
                const resolutionA = getResolutionFromName(a.name || a.Title || '');
                const resolutionB = getResolutionFromName(b.name || b.Title || '');

                // If resolutions are different, sort by resolution priority (higher resolution first)
                if (resolutionA !== resolutionB) {
                    const rankA = resolutionOrder[resolutionA] || 0;
                    const rankB = resolutionOrder[resolutionB] || 0;
                    // Higher rank value means higher priority (4K > 1080p > 720p > 480p)
                    return rankB - rankA; // Higher resolution first
                }

                // If same resolution, sort by seeders first, then by size
                const seedersA = a.Seeders || a.seeders || 0;
                const seedersB = b.Seeders || b.seeders || 0;
                if (seedersB !== seedersA) {
                    return seedersB - seedersA; // Higher seeders first within same resolution
                }
                return (b.Size || b.size || 0) - (a.Size || a.size || 0); // Then by size if seeders are equal
            });
            
            // Process the remaining uncached torrents in the background
            // Bypass quotas if we had StremThru cached results to ensure all cached results are returned
            const bypassQuotas = hasStremThruResults;
            const backgroundCachedResults = await processAndFilterTorrents(uncachedExternalTorrents, rdHandler, episodeInfo, { byCategory: {}, byCategoryResolution: {} }, bypassQuotas);
            const backgroundNonCachedTorrents = uncachedExternalTorrents.filter(t => !backgroundCachedResults.some(c => c.InfoHash === t.InfoHash));

            // Update SQLite cache with background results (both API checked and those that were found in background)
            if (backgroundCachedResults.length > 0) {
              try {
                if (sqliteCache?.isEnabled()) {
                  const upserts = [];
                  for (const t of backgroundCachedResults) {
                    const hash = (t.InfoHash || t.hash || '').toLowerCase();
                    if (!hash) continue;

                    // Store full torrent data to preserve important fields like isFromPack, episodeFileHint
                    // This ensures that pack inspection results can be properly identified when loaded from cache
                    const fullData = {
                      ...t,
                      // Ensure these critical fields are preserved
                      source: t.isPersonal ? 'personal' : (t.isCached ? 'cached' : 'checked'),
                      isFromPack: t.isFromPack || false,
                      episodeFileHint: t.episodeFileHint || null,
                      isCached: t.isCached || false
                    };

                    upserts.push({
                      service: 'realdebrid',
                      hash,
                      fileName: t.name || t.Title || null,
                      size: t.size || t.Size || null,
                      releaseKey,
                      category: t.category || getQualityCategory(t.name || t.Title || ''),
                      resolution: torrentUtils.getResolutionFromName(t.name || t.Title || ''),
                      data: fullData
                    });
                  }
                  const uniqueUpsertsToSave = uniqueUpserts(upserts);
                  if (uniqueUpsertsToSave.length > 0) {
                    deferSqliteUpserts(uniqueUpsertsToSave);
                    console.log(`[${LOG_PREFIX}] Background: Deferred ${uniqueUpsertsToSave.length} cached torrents to cache`);
                  }
                }
              } catch (error) {
                console.error(`[${LOG_PREFIX}] Error updating SQLite cache:`, error.message);
              }
            }

            console.log(`[${LOG_PREFIX}] Background cache check completed for ${uncachedExternalTorrents.length} uncached external torrents, found ${backgroundCachedResults.length} cached`);
        } catch (error) {
            console.error(`[${LOG_PREFIX}] Background cache check failed:`, error.message);
        } finally {
            try {
                if (rdHandler && typeof rdHandler.cleanup === 'function') {
                    await rdHandler.cleanup();
                }
            } catch (cleanupError) {
                console.error(`[${LOG_PREFIX}] Background cleanup failed:`, cleanupError.message);
            }
        }
      });
    }

    // If we have 0 streams but uncached packs to inspect, run inspection synchronously
    if (allResults.length === 0 && uncachedExternalTorrents.length > 0 && episodeInfo) {
      console.log(`[${LOG_PREFIX}] 0 immediate streams but ${uncachedExternalTorrents.length} packs need inspection - running synchronously`);
      try {
        const RDsync = createRealDebridClient(apiKey, { clientIp });
        const syncHandler = {
          getIdentifier: () => LOG_PREFIX,
          isAborted: () => false,
          checkCachedHashes: async (hashes) => {
            if (sqliteCache?.isEnabled()) return await sqliteCache.getCachedHashes('realdebrid', hashes);
            return new Set();
          },
          getPersonalTorrentInfo: async (torrentId) => {
            try { return await rdCall(() => RDsync.torrents.info(torrentId), apiKey); } catch { return null; }
          },
          addMagnet: async (magnet) => {
            try { return await rdCall(() => RDsync.torrents.addMagnet(magnet), apiKey); } catch { return null; }
          },
          selectFiles: async (torrentId, fileIds) => {
            try { await rdCall(() => RDsync.torrents.selectFiles(torrentId, fileIds.join(',')), apiKey); } catch {}
          },
          getTorrentInfo: async (torrentId) => {
            try { return await rdCall(() => RDsync.torrents.info(torrentId), apiKey); } catch { return null; }
          },
          cleanup: async () => {}
        };
        const syncResults = await processAndFilterTorrents(uncachedExternalTorrents, syncHandler, episodeInfo, { byCategory: {}, byCategoryResolution: {} }, false);
        if (syncResults.length > 0) {
          if (sqliteCache?.isEnabled()) {
            const upserts = syncResults.map(t => ({
              service: 'realdebrid',
              hash: (t.InfoHash || t.hash || '').toLowerCase(),
              fileName: t.name || t.Title || null,
              size: t.size || t.Size || null,
              releaseKey,
              category: t.category || getQualityCategory(t.name || t.Title || ''),
              resolution: torrentUtils.getResolutionFromName(t.name || t.Title || ''),
              data: { ...t, source: 'sync-pack-inspection', episodeFileHint: t.episodeFileHint || null, isCached: true }
            }));
            deferSqliteUpserts(uniqueUpserts(upserts));
          }
          allResults = [...allResults, ...syncResults.map(t => formatCachedResult(t, true))];
          console.log(`[${LOG_PREFIX}] Sync pack inspection found ${syncResults.length} streams`);
        }
      } catch (syncErr) {
        console.error(`[${LOG_PREFIX}] Sync pack inspection failed:`, syncErr.message);
      }
    }

    console.log(`[${LOG_PREFIX}] Returning ${allResults.length} immediate cached streams (sorted)`);
    return allResults;

  } catch (error) {
    console.error(`[${LOG_PREFIX}] Comprehensive search failed: ${error.message}`);
    return [];
  } finally {
    cleanupAbort(); // Clear the abort timeout
    await saveHashCache();
    cleanupTemporaryTorrents(createRealDebridClient(apiKey), torrentIdsToDelete, apiKey);
  }
}

async function searchTorrents(apiKey, searchKey = null, threshold = 0.3) {
  await loadHashCache(); // no-op; file cache removed
  const RD = createRealDebridClient(apiKey);
  const torrentIdsToDelete = new Set();
  let permissionDenied = false;

  const rdHandler = {
    getIdentifier: () => LOG_PREFIX,
    isAborted: () => permissionDenied || RdLimiter.getLimiter(apiKey).isRateLimitAborted(),
    checkCachedHashes: async (hashes) => {
      if (permissionDenied || RdLimiter.getLimiter(apiKey).isRateLimitAborted()) return new Set();
      let cached = new Set();
      try {
        if (sqliteCache?.isEnabled()) {
          const sqliteResults = await sqliteCache.getCachedHashes('realdebrid', hashes);
          for (const hash of sqliteResults) {
            cached.add(hash.toLowerCase());
          }
        }
      } catch {}
      
      // Additionally check StremThru for any hashes not yet in SQLite
      if (stremThru?.isEnabled() && apiKey && cached.size < hashes.length) {
        try {
          const hashesToCheck = hashes.filter(hash => !cached.has(hash.toLowerCase()));
          if (hashesToCheck.length > 0) {
            const stremthruResults = await stremThru.checkInstantAvailability(hashesToCheck, 'realdebrid', apiKey, null);
            for (const hash of stremthruResults) {
              cached.add(hash.toLowerCase());
            }
          }
        } catch (stremError) {
          console.error(`[RD CACHE-CHECK] Error checking StremThru in searchTorrents:`, stremError.message);
        }
      }
      
      return cached;
    },
    liveCheckHash: async (hash) => {
      if (permissionDenied || RdLimiter.getLimiter(apiKey).isRateLimitAborted()) return false;
      let torrentId;
      try {
        const magnet = `magnet:?xt=urn:btih:${hash}`;
        // Don't catch errors here - let the rate limiter handle retries
        const addResponse = await rdCall(() => RD.torrents.addMagnet(magnet), apiKey);
        if (!addResponse?.data?.id) {
          console.log(`[${LOG_PREFIX} CACHE-CHECK] addMagnet failed for ${hash} (no torrent ID returned)`);
          return false;
        }
        torrentId = addResponse.data.id;
        torrentIdsToDelete.add(torrentId);
        await rdCall(() => RD.torrents.selectFiles(torrentId, 'all'), apiKey);
        // Don't catch errors here - let the rate limiter handle retries
        const torrentInfo = await rdCall(() => RD.torrents.info(torrentId), apiKey);
        const status = torrentInfo?.data?.status || 'unknown';
        if (!['downloaded', 'finished'].includes(status)) {
          console.log(`[${LOG_PREFIX} CACHE-CHECK] ${hash} not cached (status=${status}).`);
          return false;
        }
        const files = torrentInfo?.data?.files || [];
        const hasVideo = files.some(f => f.selected && isValidVideo(f.path, f.bytes, 50 * 1024 * 1024, LOG_PREFIX));
        const hasJunk = files.some(f => /\.(iso|exe|zip|rar|7z)$/i.test(f.path));
        if (!hasVideo) {
          console.log(`[${LOG_PREFIX} CACHE-CHECK] ${hash} has no valid video files after finish.`);
          return false;
        }
        if (hasJunk) {
          const sample = files.find(f => /(\.iso|\.exe|\.zip|\.rar|\.7z)$/i.test(f.path))?.path || 'unknown';
          console.log(`[${LOG_PREFIX} CACHE-CHECK] ${hash} contains junk file(s) e.g. ${sample}.`);
          return false;
        }
        return true;
      } catch (e) {
        const status = e?.response?.status || e?.status;
        const message = e?.response?.data?.error || e?.message || 'unknown';

        // Check for permission denied (403) and abort the entire search
        if (status === 403 && message && message.toLowerCase().includes('permission')) {
          console.error(`[${LOG_PREFIX} CACHE-CHECK] ⛔ Permission denied (HTTP 403) - stopping all searches for this user. Please check your RealDebrid API key and account status.`);
          permissionDenied = true;
          return false;
        }

        console.log(`[${LOG_PREFIX} CACHE-CHECK] Exception during live check for ${hash}: ${status ? `HTTP ${status}` : ''} ${message}`);
      }
      return false;
    },
    cleanup: async () => {
      await saveHashCache(); // no-op; file cache removed
      if (torrentIdsToDelete.size > 0) cleanupTemporaryTorrents(RD, Array.from(torrentIdsToDelete), apiKey);
    }
  };

  // Fetch external torrents using orchestrateScrapers since externalTorrents is not defined in this scope
  const scraperResults = await orchestrateScrapers({
    type: 'all',
    imdbId: null,
    searchKey: searchKey || '',
    baseSearchKey: searchKey || '',
    season: null,
    episode: null,
    signal: null,
    logPrefix: LOG_PREFIX,
    userConfig: {},
    selectedLanguages: []
  });
  
  const externalTorrents = [].concat(...scraperResults).map(t => ({ ...t, isPersonal: false }));
  const uniqueExternalTorrents = [...new Map(externalTorrents.map(t => [t.InfoHash?.toLowerCase(), t])).values()];
  
  // Check if StremThru is enabled and potentially has cached results
  const hasStremThruResults = stremThru.isEnabled() && config.STREMTHRU_API_TOKEN;
  let cachedResults = await processAndFilterTorrents(uniqueExternalTorrents, rdHandler, null, {}, hasStremThruResults);
  if (uniqueExternalTorrents.length > 0) {

  }
  return cachedResults;
}

// ---------------------------------------------------------------------------------
// Other functions
// ---------------------------------------------------------------------------------

async function searchPersonalFiles(apiKey, searchKey, threshold = 0.3, clientIp = null) {
  const RD = createRealDebridClient(apiKey, { clientIp });
  try {
    // Try to get cached personal files first
    let cached = personalFilesCache.get(apiKey);
    let existingTorrents, existingDownloads;

    if (cached) {
      existingTorrents = cached.torrents;
      existingDownloads = cached.downloads;
    } else {
      // Cache miss - fetch from API
      [existingTorrents, existingDownloads] = await Promise.all([
        getAllTorrents(RD, apiKey).catch(() => []),
        getAllDownloads(RD, apiKey).catch(() => [])
      ]);
      // Store in cache
      personalFilesCache.set(apiKey, existingTorrents, existingDownloads);
    }

    const relevantTorrents = filterFilesByKeywords(existingTorrents, searchKey);
    const relevantDownloads = filterFilesByKeywords(existingDownloads, searchKey);

    // Only fetch torrent info for relevant torrents (not all torrents)
    const torrentFiles = await processTorrents(RD, relevantTorrents.slice(0, 3), apiKey); // Reduced from 5 to 3
    const allFiles = [...torrentFiles, ...relevantDownloads.map(d => formatDownloadFile(d))];
    if (allFiles.length === 0) return [];
    const uniqueFiles = [...new Map(allFiles.map(file => [file.url, file])).values()];
    const enhancedFiles = uniqueFiles.map(file => ({ ...file, isPersonal: true, info: PTT.parse(file.name) }));
    return await fuzzyMatch(enhancedFiles, searchKey, { keys: ['info.title', 'name'], threshold, minMatchCharLength: 2 });
  } catch (error) {
    console.error(`[${LOG_PREFIX}] Personal files error: ${error.message}`);
    return [];
  }
}

async function resolveStreamUrl(apiKey, encodedUrl, clientIp) {
    try {
        let decodedUrl = decodeURIComponent(encodedUrl).trim();
        if (decodedUrl.includes('magnet:')) {
            const result = await resolveMagnetUrl(apiKey, decodedUrl, clientIp);
            if (!result) return null;
            if (result.startsWith('http')) return result;
            if (result.startsWith('realdebrid:')) return await unrestrictUrl(apiKey, result, clientIp);
            if (result.includes('magnet:')) return await processMagnetAlternative(apiKey, result, clientIp);
            return result;
        } else {
            return await unrestrictUrl(apiKey, decodedUrl, clientIp);
        }
    } catch (error) {
        console.error(`[${LOG_PREFIX}] Error in resolveStreamUrl: ${error.message}`);
        return null;
    }
}

async function processMagnetAlternative(apiKey, magnetUrl, clientIp) {
  const RD = createRealDebridClient(apiKey, { clientIp });
  let torrentId = null;
  let createdTorrent = false;
  try {
    const hashMatch = magnetUrl.match(/urn:btih:([a-fA-F0-9]+)/);
    if (!hashMatch?.[1]) return null;
    const hash = hashMatch[1].toLowerCase();
    const blockedStatuses = new Set(['magnet_error', 'error', 'virus', 'dead']);

    await withRealDebridMagnetLock(apiKey, hash, async () => {
      torrentId = await findExistingTorrentIdByHash(RD, apiKey, hash, blockedStatuses);
      if (torrentId) {
        console.log(`[${LOG_PREFIX}] processMagnetAlternative: Reusing existing torrent ${torrentId} for hash ${hash.substring(0, 12)}...`);
        return;
      }

      const addResponse = await rdCall(() => RD.torrents.addMagnet(magnetUrl), apiKey);
      if (!addResponse?.data?.id) return;
      torrentId = addResponse.data.id;
      createdTorrent = true;
      console.log(`[${LOG_PREFIX}] processMagnetAlternative: Added new torrent ${torrentId}`);
    });
    if (!torrentId) return null;

    let info = await rdCall(() => RD.torrents.info(torrentId), apiKey);
    const hasSelectedFiles = Array.isArray(info?.data?.files)
      ? info.data.files.some(file => file?.selected)
      : false;
    if (!hasSelectedFiles || info?.data?.status === 'waiting_files_selection') {
      await rdCall(() => RD.torrents.selectFiles(torrentId, 'all'), apiKey);
      info = await rdCall(() => RD.torrents.info(torrentId), apiKey);
    }

    // Add a delay to allow RealDebrid to process the torrent before getting info
    await delay(1000);
    info = await rdCall(() => RD.torrents.info(torrentId), apiKey);
    if (!info?.data?.files) return null;

    // Wait for links to become available with multiple attempts
    let attempts = 0;
    const maxAttempts = 10;
    while (attempts < maxAttempts) {
        if (info.data.links && Array.isArray(info.data.links) && info.data.links.length > 0) {
            break;
        }
        await delay(1000); // Wait 1 second between attempts
        info = await rdCall(() => RD.torrents.info(torrentId), apiKey);
        attempts++;
    }
    
    if (!info.data.links || !Array.isArray(info.data.links) || info.data.links.length === 0) {
        console.log(`[${LOG_PREFIX}] Error: No links available for torrent ${torrentId} in processMagnetAlternative after ${maxAttempts} attempts`);
        return null;
    }

    // Create file-link mapping more robustly
    const files = info.data.files || [];
    const links = info.data.links || [];
    
    // Map files to links more reliably
    const filesWithLinks = files
        .filter(file => file.selected !== false) // Only selected files
        .map(file => {
            // Try to find a matching link for this file
            if (file.links && Array.isArray(file.links) && file.links.length > 0) {
                return { ...file, link: file.links[0] }; // Use the first available link
            }
            // Fallback: match by index
            const link = links[file.id]; // Use file.id as the index
            if (link && link !== 'undefined') {
                return { ...file, link };
            }
            // If no match found by id, try by position in the files array
            const positionIndex = files.indexOf(file);
            if (positionIndex < links.length && links[positionIndex] && links[positionIndex] !== 'undefined') {
                return { ...file, link: links[positionIndex] };
            }
            return null;
        })
        .filter(f => f !== null);

    if (filesWithLinks.length === 0) {
        console.log(`[${LOG_PREFIX}] Error: No files with valid links found in processMagnetAlternative for torrent ${torrentId}`);
        return null;
    }
    
    let selected = filesWithLinks.find(f => isValidVideo(f.path, f.bytes, 50 * 1024 * 1024, LOG_PREFIX));
    if (!selected) { 
        filesWithLinks.sort((a, b) => (b.bytes || 0) - (a.bytes || 0)); 
        selected = filesWithLinks[0]; 
    }
    
    if (!selected) {
        console.log(`[${LOG_PREFIX}] Error: No valid video file found in processMagnetAlternative for torrent ${torrentId}`);
        return null;
    }
    
    // file cache removed; rely on Mongo upsert only
    try { await addHashToSqlite(hash, selected?.path || null, selected?.bytes || null, { torrentId }); } catch {}
    return `realdebrid:${torrentId}:${selected.id}`;
  } catch (error) {
    if (createdTorrent && torrentId) {
      try { await rdCall(() => RD.torrents.delete(torrentId), apiKey); } catch {}
    }
    console.error(`[${LOG_PREFIX}] processMagnetAlternative error: ${error.message}`);
    return null;
  }
}

async function resolveMagnetUrl(apiKey, magnetUrl, clientIp) {
  const RD = createRealDebridClient(apiKey, { clientIp });
  let torrentId = null;
  let createdTorrent = false;
  console.log(`[${LOG_PREFIX} RESOLVER] Resolving magnet URL: ${magnetUrl.substring(0, 100)}...`);
  try {
    // Parse HINT payload if present (for season pack episode files)
    let hintPayload = null;
    if (magnetUrl.includes('||HINT||')) {
      const parts = magnetUrl.split('||HINT||');
      magnetUrl = parts[0];
      try {
        hintPayload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
        console.log(`[${LOG_PREFIX} RESOLVER] Pack hint found:`, hintPayload);
      } catch (e) {
        console.error(`[${LOG_PREFIX} RESOLVER] Failed to parse HINT: ${e.message}`);
      }
    }

    const m = magnetUrl.match(/urn:btih:([a-fA-F0-9]+)/);
    if (!m?.[1]) {
      console.error(`[${LOG_PREFIX} RESOLVER] Could not parse hash from magnet: ${magnetUrl}`);
      return null;
    }
    const hash = m[1].toLowerCase();
    const blockedStatuses = new Set(['magnet_error', 'error', 'virus', 'dead']);

    let torrentData = null;

    // Try to reuse torrentId from hint if available
    if (hintPayload?.torrentId) {
      torrentId = hintPayload.torrentId;
      console.log(`[${LOG_PREFIX} RESOLVER] Using torrentId from hint: ${torrentId}`);
      try {
        const info = await rdCall(() => RD.torrents.info(torrentId), apiKey);
        const status = String(info?.data?.status || '').toLowerCase();
        if (info?.data && !blockedStatuses.has(status)) {
          torrentData = info.data;
        } else {
          console.warn(`[${LOG_PREFIX} RESOLVER] Torrent ${torrentId} from hint is unusable (status: ${info?.data?.status}). Will search for another.`);
          torrentId = null;
        }
      } catch (e) {
        console.warn(`[${LOG_PREFIX} RESOLVER] Failed to get torrent ${torrentId} from hint. It might have been deleted. Falling back to search. Error: ${e.message}`);
        torrentId = null;
      }
    }

    if (!torrentId) {
      await withRealDebridMagnetLock(apiKey, hash, async () => {
        console.log(`[${LOG_PREFIX} RESOLVER] Searching for existing torrent with hash ${hash.substring(0, 16)}...`);
        torrentId = await findExistingTorrentIdByHash(RD, apiKey, hash, blockedStatuses);
        if (torrentId) {
          console.log(`[${LOG_PREFIX} RESOLVER] Found existing torrent: ${torrentId}`);
          return;
        }

        console.log(`[${LOG_PREFIX} RESOLVER] No existing torrent found, uploading magnet...`);
        const addResponse = await rdCall(() => RD.torrents.addMagnet(magnetUrl), apiKey);
        if (!addResponse?.data?.id) return;
        torrentId = addResponse.data.id;
        createdTorrent = true;
      });
      if (!torrentId) return null;
    }

    let info = await rdCall(() => RD.torrents.info(torrentId), apiKey);
    const hasSelectedFiles = Array.isArray(info?.data?.files)
      ? info.data.files.some(file => file?.selected)
      : false;
    if (!hasSelectedFiles || info?.data?.status === 'waiting_files_selection') {
      await rdCall(() => RD.torrents.selectFiles(torrentId, 'all'), apiKey);
      info = await rdCall(() => RD.torrents.info(torrentId), apiKey);
    }

    // Add a delay to allow RealDebrid to process the torrent before getting info
    await delay(1000);

    info = await rdCall(() => RD.torrents.info(torrentId), apiKey);
    if (!info?.data?.files) return null;

    // Wait for links to become available with multiple attempts
    let attempts = 0;
    const maxAttempts = 10;
    while (attempts < maxAttempts) {
        if (info.data.links && Array.isArray(info.data.links) && info.data.links.length > 0) {
            break;
        }
        await delay(1000); // Wait 1 second between attempts
        info = await rdCall(() => RD.torrents.info(torrentId), apiKey);
        attempts++;
    }
    
    if (!info.data.links || !Array.isArray(info.data.links) || info.data.links.length === 0) {
        console.log(`[${LOG_PREFIX}] Error: No links available for torrent ${torrentId} after ${maxAttempts} attempts`);
        return null;
    }

    // Create file-link mapping more robustly
    const files = info.data.files || [];
    const links = info.data.links || [];
    
    // The API sometimes returns more files than links or vice versa
    // Map files to links by matching file size/index info
    const filesWithLinks = files
        .filter(file => file.selected !== false) // Only selected files
        .map(file => {
            // Try to find a matching link for this file
            // First, look for files that have a 'links' array in the file object itself (newer RealDebrid API)
            if (file.links && Array.isArray(file.links) && file.links.length > 0) {
                return { ...file, link: file.links[0] }; // Use the first available link
            }
            // Fallback: match by index (old method)
            const link = links[file.id]; // Use file.id as the index
            if (link && link !== 'undefined') {
                return { ...file, link };
            }
            // If no match found by id, try by position in the files array
            const positionIndex = files.indexOf(file);
            if (positionIndex < links.length && links[positionIndex] && links[positionIndex] !== 'undefined') {
                return { ...file, link: links[positionIndex] };
            }
            return null;
        })
        .filter(f => f !== null);

    if (filesWithLinks.length === 0) {
        console.log(`[${LOG_PREFIX} RESOLVER] Error: No files with valid links found for torrent ${torrentId}`);
        return null;
    }

    // Try to select file using hint if available
    let selected = null;
    if (hintPayload?.fileId != null) {
      selected = filesWithLinks.find(f => f.id === hintPayload.fileId);
      if (selected) {
        console.log(`[${LOG_PREFIX} RESOLVER] Selected file by hint fileId ${hintPayload.fileId}: "${selected.path}"`);
      } else {
        console.error(`[${LOG_PREFIX} RESOLVER] Hint fileId ${hintPayload.fileId} not found in torrent files.`);
        // Try fallback to filePath if provided
        if (hintPayload?.filePath) {
          selected = filesWithLinks.find(f => f.path === hintPayload.filePath);
          if (selected) console.log(`[${LOG_PREFIX} RESOLVER] Selected file by hint path as fallback: "${selected.path}"`);
        }
      }
    } else if (hintPayload?.filePath) {
      selected = filesWithLinks.find(f => f.path === hintPayload.filePath);
      if (selected) {
        console.log(`[${LOG_PREFIX} RESOLVER] Selected file by hint path: "${selected.path}"`);
      }
    }

    // Fallback to heuristic selection if hint didn't work
    if (!selected) {
      console.log(`[${LOG_PREFIX} RESOLVER] No hint match or hint invalid. Falling back to largest video file.`);
      selected = filesWithLinks.find(f => isValidVideo(f.path, f.bytes, 50 * 1024 * 1024, LOG_PREFIX));
      if (!selected) {
        filesWithLinks.sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
        selected = filesWithLinks[0];
      }
      if (selected) {
        console.log(`[${LOG_PREFIX} RESOLVER] Fallback selected file: "${selected.path}"`);
      }
    }

    if (!selected) {
        console.log(`[${LOG_PREFIX} RESOLVER] Error: No valid video file found in torrent ${torrentId}`);
        return null;
    }
    
    // file cache removed; rely on Mongo upsert only
    try { await addHashToSqlite(hash, selected?.path || null, selected?.bytes || null, { torrentId }); } catch {}

    const finalRef = `realdebrid:${torrentId}:${selected.id}`;
    console.log(`[${LOG_PREFIX} RESOLVER] Successfully created file reference: ${finalRef}`);
    return finalRef;
  } catch (error) {
    if (createdTorrent && torrentId) {
      try { await rdCall(() => RD.torrents.delete(torrentId), apiKey); } catch {}
    }
    console.error(`[${LOG_PREFIX} RESOLVER] Exception in resolveMagnetUrl: ${error?.message || error}`);
    return null;
  }
}

async function unrestrictUrl(apiKey, hostUrl, clientIp) {
  const RD = createRealDebridClient(apiKey, { clientIp });
  try {
    if (!hostUrl || hostUrl.includes('undefined')) {
      console.log(`[${LOG_PREFIX}] unrestrictUrl: Invalid hostUrl: ${hostUrl}`);
      return null;
    }
    if (hostUrl.startsWith('realdebrid:')) {
      const parts = hostUrl.split(':');
      const torrentId = parts[1];
      const fileId = parts[2];
      console.log(`[${LOG_PREFIX}] unrestrictUrl: Processing realdebrid format - torrentId: ${torrentId}, fileId: ${fileId}`);
      if (!torrentId || !fileId) {
        console.log(`[${LOG_PREFIX}] unrestrictUrl: Missing torrentId or fileId`);
        return null;
      }
      let info = await rdCall(() => RD.torrents.info(torrentId), apiKey);
      if (!info?.data) {
        console.log(`[${LOG_PREFIX}] unrestrictUrl: No info found for torrent ${torrentId}`);
        return null;
      }

      // Wait for links to be available if they're not ready yet
      let attempts = 0;
      const maxAttempts = 10;
      while ((attempts < maxAttempts) && (!info.data.links || info.data.links.length === 0)) {
        console.log(`[${LOG_PREFIX}] unrestrictUrl: Waiting for links to become available for torrent ${torrentId} (attempt ${attempts + 1}/${maxAttempts})`);
        await delay(1000);
        info = await rdCall(() => RD.torrents.info(torrentId), apiKey);
        attempts++;
      }
      
      if (!info.data.links || info.data.links.length === 0) {
        console.log(`[${LOG_PREFIX}] unrestrictUrl: No links available after ${maxAttempts} attempts for torrent ${torrentId}`);
        return null;
      }
      
      console.log(`[${LOG_PREFIX}] unrestrictUrl: Found ${info.data.files?.length || 0} files, ${info.data.links.length} links`);
      
      // Find the file by ID more robustly
      let directLink = null;
      const files = info.data.files || [];
      
      // First try to find by file ID in the files array
      for (let i = 0; i < files.length; i++) {
        if (files[i]?.id?.toString() === fileId.toString()) {
          // Use the index of this file to get the corresponding link
          if (i < info.data.links.length) {
            directLink = info.data.links[i];
            break;
          }
          // Or if the file has its own links array (newer API)
          if (files[i]?.links && Array.isArray(files[i].links) && files[i].links.length > 0) {
            directLink = files[i].links[0];
            break;
          }
        }
      }
      
      // Fallback: if the direct index doesn't work, try to find by matching on the file ID property
      if (!directLink) {
        const fileObj = files.find(f => f.id?.toString() === fileId.toString());
        if (fileObj && fileObj.links && Array.isArray(fileObj.links) && fileObj.links.length > 0) {
          directLink = fileObj.links[0];
        } else if (fileObj) {
          // Use the position of the file in the array to get the corresponding link
          const fileIndex = files.indexOf(fileObj);
          if (fileIndex >= 0 && fileIndex < info.data.links.length) {
            directLink = info.data.links[fileIndex];
          }
        }
      }
      
      // If still no link found, try using the fileId directly as an index (old API behavior)
      if (!directLink && !isNaN(fileId)) {
        const idx = parseInt(fileId, 10);
        if (idx >= 0 && idx < info.data.links.length) {
          directLink = info.data.links[idx];
        }
      }
      
      console.log(`[${LOG_PREFIX}] unrestrictUrl: Direct link for file ${fileId}: ${directLink ? 'found' : 'not found'}`);
      if (!directLink || directLink === 'undefined') {
        console.log(`[${LOG_PREFIX}] unrestrictUrl: Could not find direct link for file ${fileId} in torrent ${torrentId}`);
        return null;
      }

      const response = await rdCall(() => RD.unrestrict.link(directLink), apiKey);
      const downloadUrl = response?.data?.download || null;
      console.log(`[${LOG_PREFIX}] unrestrictUrl: Final download URL: ${downloadUrl ? 'obtained' : 'failed'}`);
      return downloadUrl;
    } else if (hostUrl.includes('magnet:')) {
      console.log(`[${LOG_PREFIX}] unrestrictUrl: Processing magnet link`);
      const fileReference = await resolveMagnetUrl(apiKey, hostUrl, clientIp);
      if (!fileReference) return null;
      if (fileReference.startsWith('http')) return fileReference;
      return await unrestrictUrl(apiKey, fileReference, clientIp);
    } else {
      console.log(`[${LOG_PREFIX}] unrestrictUrl: Unrestricting direct URL`);
      const response = await rdCall(() => RD.unrestrict.link(hostUrl), apiKey);
      return response?.data?.download || null;
    }
  } catch (error) {
    console.error(`[${LOG_PREFIX}] unrestrictUrl error: ${error.message}`);
    if (error.stack) console.error(error.stack);
    return null;
  }
}

async function getAllTorrents(RD, apiKey) {
  const allTorrents = [];
  try {
    for (let page = 1; page <= 2; page++) {
      const response = await rdCall(() => RD.torrents.get(0, page, 100), apiKey);
      const torrents = Array.isArray(response?.data) ? response.data : [];
      if (torrents.length === 0) break;
      allTorrents.push(...torrents);
      if (torrents.length < 50) break;
    }
  } catch (error) {
    console.error(`[${LOG_PREFIX}] Error fetching torrents: ${error.message}`);
  }
  return allTorrents;
}

async function getAllDownloads(RD, apiKey) {
  try {
    const response = await rdCall(() => RD.downloads.get(0, 1, 100), apiKey);
    const allDownloads = Array.isArray(response?.data) ? response.data : [];
    console.log(`[${LOG_PREFIX}] getAllDownloads: Found ${allDownloads.length} downloads`);
    return allDownloads;
  } catch (error) {
    console.error(`[${LOG_PREFIX}] Error fetching downloads: ${error.message}`);
    return [];
  }
}

async function processTorrents(RD, torrents, apiKey) {
  const allVideoFiles = [];
  for (const torrent of torrents.slice(0, 3)) {
    try {
      const info = await rdCall(() => RD.torrents.info(torrent.id), apiKey);
      if (!info?.data?.files || !info.data.links) continue;
      const videoFiles = info.data.files.filter(file => file.selected && isValidVideo(file.path, file.bytes, 50 * 1024 * 1024, LOG_PREFIX));
      for (const file of videoFiles) {
        const fileReference = `realdebrid:${torrent.id}:${file.id}`;
        allVideoFiles.push({
            id: `${torrent.id}:${file.id}`,
            name: file.path,
            info: PTT.parse(file.path),
            size: file.bytes,
            hash: torrent.hash,
            url: fileReference,
            isPersonal: true,
            isCached: true,
            tracker: 'Personal',
            category: getQualityCategory(file.path),
            resolution: torrentUtils.getResolutionFromName(file.path),
            torrentId: torrent.id,
            fileId: file.id
        });
      }
    } catch (error) {
      console.error(`[${LOG_PREFIX}] Error processing torrent ${torrent.id}: ${error.message}`);
    }
  }
  return allVideoFiles;
}

function formatDownloadFile(download) {
  return {
    id: download.id,
    name: download.filename,
    info: PTT.parse(download.filename),
    size: download.filesize,
    url: download.download,
    isPersonal: true,
    isCached: true,
    tracker: 'Personal',
    category: getQualityCategory(download.filename),
    resolution: torrentUtils.getResolutionFromName(download.filename)
  };
}

function filterFilesByKeywords(files, searchKey) {
  const keywords = (searchKey || '').toLowerCase().split(' ').filter(w => w.length > 2);
  return files.filter(file => {
    const fileName = (file.filename || '').toLowerCase();
    return keywords.some(k => fileName.includes(k));
  });
}

async function listTorrents(apiKey, skip = 0) {
  const RD = createRealDebridClient(apiKey);
  try {
    // Use cached torrents if available to avoid API calls
    let allTorrents;
    const cached = personalFilesCache.get(apiKey);

    if (cached) {
      allTorrents = cached.torrents;
    } else {
      // Cache miss - fetch from API
      allTorrents = await getAllTorrents(RD, apiKey);
      const downloads = await getAllDownloads(RD, apiKey).catch(() => []);
      personalFilesCache.set(apiKey, allTorrents, downloads);
    }

    // Apply pagination to cached results
    const page = Math.floor(skip / 50);
    const start = page * 50;
    const end = start + 50;
    const pageTorrents = allTorrents.slice(start, end);

    const metas = pageTorrents.map(torrent => ({
      id: 'realdebrid:' + torrent.id,
      name: torrent.filename || 'Unknown',
      type: 'other',
      poster: null,
      background: null
    }));
    console.log(`[${LOG_PREFIX}] Returning ${metas.length} catalog items (from ${cached ? 'cache' : 'API'})`);
    return metas;
  } catch (error) {
    console.error(`[${LOG_PREFIX}] Catalog error: ${error.message}`);
    return [];
  }
}

async function getTorrentDetails(apiKey, id) {
  const RD = createRealDebridClient(apiKey);
  const torrentId = id.includes(':') ? id.split(':')[0] : id;
  try {
    const response = await rdCall(() => RD.torrents.info(torrentId), apiKey);
    return toTorrentDetails(apiKey, response.data);
  } catch (error) {
    console.error(`[${LOG_PREFIX}] Torrent details error: ${error.message}`);
    return {
      source: 'realdebrid',
      id: torrentId,
      name: 'Unknown Torrent',
      type: 'other',
      hash: null,
      info: { title: 'Unknown' },
      size: 0,
      created: new Date(),
      videos: []
    };
  }
}

async function toTorrentDetails(apiKey, item) {
  if (!item || !item.files) {
    return {
      source: 'realdebrid',
      id: item?.id || 'unknown',
      name: item?.filename || 'Unknown Torrent',
      type: 'other',
      hash: item?.hash || null,
      info: PTT.parse(item?.filename || '') || { title: 'Unknown' },
      size: item?.bytes || 0,
      created: new Date(item?.added || Date.now()),
      videos: []
    };
  }
  const videos = item.files
    .filter(file => file.selected && isValidVideo(file.path, file.bytes, 50 * 1024 * 1024, LOG_PREFIX))
    .map((file, index) => {
      const idx = item.files.findIndex(f => f.id === file.id);
      const hostUrl = item.links?.[idx];
      if (!hostUrl || hostUrl === 'undefined') return null;
      return {
        id: `${item.id}:${file.id}`,
        name: file.path,
        url: hostUrl,
        size: file.bytes,
        created: new Date(item.added),
        info: PTT.parse(file.path)
      };
    })
    .filter(Boolean);
  return {
    source: 'realdebrid',
    id: item.id,
    name: item.filename,
    type: 'other',
    hash: item.hash,
    info: PTT.parse(item.filename),
    size: item.bytes,
    created: new Date(item.added),
    videos: videos || []
  };
}

async function searchDownloads(apiKey, searchKey = null, threshold = 0.3) {
  try {
    const RD = createRealDebridClient(apiKey);
    const downloads = await getAllDownloads(RD, apiKey);

    // If no search key, return all downloads formatted for catalog
    if (!searchKey || searchKey.trim() === '') {
      return downloads.map(d => formatDownloadFile(d));
    }

    // Otherwise, perform fuzzy search
    const relevant = filterFilesByKeywords(downloads, searchKey).map(d => formatDownloadFile(d));
    return await fuzzyMatch(relevant, searchKey, { keys: ['info.title', 'name'], threshold });
  } catch (error) {
    console.error(`[${LOG_PREFIX}] Downloads search error: ${error.message}`);
    return [];
  }
}

async function checkAndProcessCache(apiKey, externalTorrents) {
  await loadHashCache(); // no-op; file cache removed
  const RD = createRealDebridClient(apiKey);
  const torrentIdsToDelete = new Set();
  let permissionDenied = false;

  const rdHandler = {
    getIdentifier: () => LOG_PREFIX,
    isAborted: () => permissionDenied || RdLimiter.getLimiter(apiKey).isRateLimitAborted(),
    checkCachedHashes: async (hashes) => {
      if (permissionDenied || RdLimiter.getLimiter(apiKey).isRateLimitAborted()) return new Set();
      let cached = new Set();
      try {
        if (sqliteCache?.isEnabled()) {
          const sqliteResults = await sqliteCache.getCachedHashes('realdebrid', hashes);
          for (const hash of sqliteResults) {
            cached.add(hash.toLowerCase());
          }
        }
      } catch {}
      
      // Additionally check StremThru for any hashes not yet in SQLite
      if (stremThru?.isEnabled() && apiKey && cached.size < hashes.length) {
        try {
          const hashesToCheck = hashes.filter(hash => !cached.has(hash.toLowerCase()));
          if (hashesToCheck.length > 0) {
            const stremthruResults = await stremThru.checkInstantAvailability(hashesToCheck, 'realdebrid', apiKey, null);
            for (const hash of stremthruResults) {
              cached.add(hash.toLowerCase());
            }
          }
        } catch (stremError) {
          console.error(`[RD CACHE-CHECK] Error checking StremThru in checkAndProcessCache:`, stremError.message);
        }
      }

      return cached;
    },
    liveCheckHash: async (hash) => {
      if (permissionDenied || RdLimiter.getLimiter(apiKey).isRateLimitAborted()) return false;
      let torrentId;
      try {
        const magnet = `magnet:?xt=urn:btih:${hash}`;
        // Don't catch errors here - let the rate limiter handle retries
        const addResponse = await rdCall(() => RD.torrents.addMagnet(magnet), apiKey);
        if (!addResponse?.data?.id) {
          console.log(`[${LOG_PREFIX} CACHE-CHECK] addMagnet failed for ${hash} (no torrent ID returned)`);
          return false;
        }
        torrentId = addResponse.data.id;
        torrentIdsToDelete.add(torrentId);
        await rdCall(() => RD.torrents.selectFiles(torrentId, 'all'), apiKey);
        // Don't catch errors here - let the rate limiter handle retries
        const torrentInfo = await rdCall(() => RD.torrents.info(torrentId), apiKey);
        if (['downloaded', 'finished'].includes(torrentInfo?.data?.status)) {
          const files = torrentInfo.data.files || [];
          const hasVideo = files.some(f => f.selected && isValidVideo(f.path, f.bytes, 50 * 1024 * 1024, LOG_PREFIX));
          const hasJunk = files.some(f => /\.(iso|exe|zip|rar|7z)$/i.test(f.path));
          if (hasVideo && !hasJunk) {
        // file cache removed; rely on Mongo upsert (if used elsewhere)
        return true;
          }
        }
      } catch (e) {
        const status = e?.response?.status || e?.status;
        const message = e?.response?.data?.error || e?.message || 'unknown';

        // Check for permission denied (403) and abort the entire search
        if (status === 403 && message && message.toLowerCase().includes('permission')) {
          console.error(`[${LOG_PREFIX} CACHE-CHECK] ⛔ Permission denied (HTTP 403) - stopping all searches for this user. Please check your RealDebrid API key and account status.`);
          permissionDenied = true;
          return false;
        }

        console.log(`[${LOG_PREFIX} CACHE-CHECK] Exception during live check for ${hash}: ${status ? `HTTP ${status}` : ''} ${message}`);
      }
      return false;
    },
    cleanup: async () => {
      await saveHashCache(); // no-op; file cache removed
      if (torrentIdsToDelete.size > 0) cleanupTemporaryTorrents(RD, Array.from(torrentIdsToDelete), apiKey);
    }
  };
  let cachedResults = await processAndFilterTorrents(externalTorrents, rdHandler, null, {}, false);
  if (externalTorrents.length > 0) {
      const nonCached = externalTorrents.filter(t => !cachedResults.some(c => c.InfoHash === t.InfoHash));
      const verifiedNonCached = await inspectAndFilterNonCached(nonCached, rdHandler);
      cachedResults.push(...verifiedNonCached.map(t => ({...t, isCached: false})));
  }
  return cachedResults;
}


export default {
  listTorrents,
  searchTorrents,
  searchDownloads,
  getTorrentDetails,
  unrestrictUrl,
  searchRealDebridTorrents,
  buildPersonalHashCache,
  resolveStreamUrl,
  validatePersonalStreams,
  makeReleaseKey,
  searchPersonalFiles
};

function makeReleaseKey(type, imdbId, season = null, episode = null) {
  if (type === 'series' && season != null && episode != null) {
    return `${type}:${imdbId}:S${String(season).padStart(2,'0')}E${String(episode).padStart(2,'0')}`;
  }
  return `${type}:${imdbId}`;
}

async function validatePersonalStreams(apiKey, streams) {
    if (!apiKey || !Array.isArray(streams) || streams.length === 0) {
        return streams;
    }

    // Helper to extract hash from a Stremio stream object
    const getHash = (stream) => {
        if (stream.url && stream.url.includes('btih:')) {
            const match = stream.url.match(/btih:([a-fA-F0-9]{40})/i);
            if (match) return match[1].toLowerCase();
        }
        if (stream.behaviorHints && stream.behaviorHints.bingeGroup) {
            const parts = stream.behaviorHints.bingeGroup.split('|');
            if (parts.length > 1 && parts[1].length === 40) {
                return parts[1].toLowerCase();
            }
        }
        return null;
    };

    const streamsToValidate = streams.filter(s => s.title && s.title.includes('| Personal'));
    if (streamsToValidate.length === 0) {
        return streams;
    }

    console.log(`[RD VALIDATE] Validating ${streamsToValidate.length} personal streams...`);

    try {
        const RD = createRealDebridClient(apiKey);

        // Use cached torrents if available
        let userTorrents;
        const cached = personalFilesCache.get(apiKey);
        if (cached) {
            userTorrents = cached.torrents;
        } else {
            userTorrents = await getAllTorrents(RD, apiKey).catch(() => []);
            const downloads = await getAllDownloads(RD, apiKey).catch(() => []);
            personalFilesCache.set(apiKey, userTorrents, downloads);
        }

        const userHashes = new Set(userTorrents.map(t => t.hash.toLowerCase()));

        let validatedCount = 0;
        const updatedStreams = streams.map(stream => {
            if (stream.title && stream.title.includes('| Personal')) {
                const streamHash = getHash(stream);

                // We can only validate torrents with a hash.
                if (streamHash && !userHashes.has(streamHash)) {
                    validatedCount++;

                    // Re-format the title from "Personal" to "Cached"
                    let newTitle = stream.title.replace('[Cloud]', '').trim();
                    newTitle = newTitle.replace(/☁️/g, '💾');
                    newTitle = newTitle.replace('| Personal', '| Cached');

                    return { ...stream, title: newTitle };
                }
            }
            return stream;
        });

        if (validatedCount > 0) {
            console.log(`[RD VALIDATE] ${validatedCount} streams updated from Personal to Cached.`);
        }

        return updatedStreams;
    } catch (error) {
        console.error(`[RD VALIDATE] Error validating personal streams: ${error.message}`);
        return streams;
    }
}
