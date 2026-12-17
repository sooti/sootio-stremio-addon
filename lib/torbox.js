import Fuse from 'fuse.js';
import { fuzzyMatchCached } from './util/cpu-pool.js';
import PTT from './util/parse-torrent-title.js';
import axios from 'axios';
import Cinemeta from './util/cinemeta.js';
import * as config from './config.js';
import * as scrapers from './common/scrapers.js';
import * as torrentUtils from './common/torrent-utils.js';
import { buildSeriesContext, matchesCandidateTitle } from './util/episodeMatcher.js';
import { getCachedHashes as sqliteGetCachedHashes, upsertCachedMagnet as sqliteUpsert, getCachedScraperResults, default as sqliteCache } from './util/cache-store.js';
import { obfuscateSensitive } from './common/torrent-utils.js';
import searchCoordinator from './util/search-coordinator.js';
import { orchestrateScrapers } from './util/scraper-selector.js';
import * as debridHelpers from './util/debrid-helpers.js';
import debridProxyManager from './util/debrid-proxy.js';
import { isStrongTitleMatch } from './http-streams/utils/parsing.js';
import logger from './util/logger.js';

const { getHashFromMagnet, filterByYear, delay, isValidVideo, isValidTorrentTitle } = torrentUtils;
const LOG_PREFIX = 'TB';

// Strict series title gate: episodeMatcher.matchesCandidateTitle treats "in"/"the" as
// stopwords and tolerates up to 8 extra tokens, so unrelated shows that share the requested
// SxxExx (e.g. "Bright Eyes In The Dark" / "In The Dark" for "Dark") slip through. Require
// the PTT-parsed release title to actually BE the requested show as a final AND condition.
function passesStrongSeriesTitle(t, name) {
    const full = String(name || '').trim();
    if (!full) return true;
    const raw = t?.Title || t?.name || '';
    let parsedTitle = raw;
    try { parsedTitle = PTT.parse(raw).title || raw; } catch {}
    const shortT = full.includes(':') ? full.split(':')[0].trim() : '';
    return isStrongTitleMatch(parsedTitle, full) || (!!shortT && isStrongTitleMatch(parsedTitle, shortT));
}
const TB_BASE_URL = 'https://api.torbox.app/v1';
const TIMEOUT = 15000;
const TB_MAX_RETRIES = parseInt(process.env.TB_MAX_RETRIES || '2', 10);
const TB_RETRY_DELAY_MS = parseInt(process.env.TB_RETRY_DELAY_MS || '800', 10);

// Use debrid-helpers functions
const norm = debridHelpers.norm;
const getQualityCategory = debridHelpers.getQualityCategory;
const addHashToSqlite = (hash, fileName = null, size = null, data = null) => debridHelpers.addHashToSqlite(hash, fileName, size, data, 'torbox');
const deferSqliteUpserts = debridHelpers.deferSqliteUpserts;
const uniqueUpserts = debridHelpers.uniqueUpserts;

function isCanceledTorboxError(error) {
    if (!error) return false;
    if (axios.isCancel?.(error)) return true;

    const code = error?.code || error?.cause?.code;
    if (code === 'ERR_CANCELED' || code === 'ERR_ABORTED') return true;
    if (error?.name === 'AbortError') return true;

    const message = String(error?.message || '').toLowerCase();
    return message === 'canceled' || message === 'cancelled' || message.includes('request aborted');
}

function isRetryableTorboxError(error) {
    if (isCanceledTorboxError(error)) return false;

    const status = error?.response?.status;
    if (status && status >= 500 && status < 600) return true;
    if (status && status >= 400 && status < 500) return false;

    const code = error?.code || error?.cause?.code;
    const message = String(error?.message || '').toLowerCase();
    const retryableCodes = new Set([
        'ECONNRESET',
        'ETIMEDOUT',
        'EAI_AGAIN',
        'ENOTFOUND',
        'ECONNABORTED',
        'EPIPE',
        'UND_ERR_CONNECT_TIMEOUT'
    ]);
    if (code && retryableCodes.has(code)) return true;
    if (message.includes('socket hang up')) return true;
    if (message === 'aborted' || message.includes('stream has been aborted')) return true;
    if (code === 'ERR_BAD_RESPONSE' && message.includes('aborted')) return true;
    return false;
}

async function torboxRequest(requestFn, label) {
    let lastError;
    for (let attempt = 0; attempt <= TB_MAX_RETRIES; attempt++) {
        try {
            return await requestFn();
        } catch (error) {
            lastError = error;
            if (attempt < TB_MAX_RETRIES && isRetryableTorboxError(error)) {
                const delayMs = Math.min(TB_RETRY_DELAY_MS * (attempt + 1), 5000);
                console.warn(`[${LOG_PREFIX}] ${label} failed, retrying in ${delayMs}ms... (${attempt + 1}/${TB_MAX_RETRIES})`);
                await delay(delayMs);
                continue;
            }
            throw error;
        }
    }
    throw lastError;
}


// ===================================================================================
// --- 1. CORE SEARCH ORCHESTRATOR ---
// ===================================================================================
async function searchTorboxTorrents(apiKey, type, id, userConfig = {}) {
    const imdbId = id.split(':')[0];
    const [season, episode] = id.split(':').slice(1);
    const cinemetaDetails = await Cinemeta.getMeta(type, imdbId);

    if (!cinemetaDetails) {
        console.error(`[${LOG_PREFIX}] Could not get metadata for ${id}. Aborting search.`);
        return [];
    }

    const searchKey = cinemetaDetails.name;
    const selectedLanguages = Array.isArray(userConfig.Languages) ? userConfig.Languages : [];
    const baseSearchKey = type === 'series'
        ? `${searchKey} s${String(season).padStart(2, '0')}e${String(episode).padStart(2, '0')}`
        : `${searchKey} ${cinemetaDetails.year || ''}`.trim();

    const specificSearchKey = type === 'series'
        ? `${searchKey} s${String(season).padStart(2, '0')}e${String(episode).padStart(2, '0')}`
        : `${searchKey} ${cinemetaDetails.year || ''}`.trim();

    let episodeInfo = null;
    if (type === 'series' && season && episode) {
        episodeInfo = {
            season: parseInt(season, 10),
            episode: parseInt(episode, 10)
        };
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
    const matchesSeriesCandidate = (t) => {
        if (!seriesCtx) return true;
        const passEp = matchesCandidateTitle(t, seriesCtx) || (seriesCtxShort && matchesCandidateTitle(t, seriesCtxShort));
        if (!passEp) return false;
        return passesStrongSeriesTitle(t, cinemetaDetails?.name);
    };

    console.log(`[${LOG_PREFIX}] Starting unified search for: "${specificSearchKey}"`);

    // Create abort controller with 30s timeout to prevent runaway requests
    const SEARCH_TIMEOUT_MS = parseInt(process.env.SEARCH_TIMEOUT_MS || '30000', 10);
    const { signal, cleanup: cleanupAbort } = debridHelpers.createAbortControllerWithTimeout(SEARCH_TIMEOUT_MS, 'TB');

    try {
        const totalSearchTimer = `[${LOG_PREFIX}] Total search time ${Date.now()}`;
        console.time(totalSearchTimer);
        // Only fetch personal files if enablePersonalCloud is not explicitly disabled
        const personalFilesPromise = userConfig.enablePersonalCloud !== false
            ? searchPersonalFiles(apiKey, searchKey)
            : Promise.resolve([]);

        if (userConfig.enablePersonalCloud === false) {
            console.log(`[${LOG_PREFIX}] Personal cloud disabled for this service, skipping personal files`);
        }

        // Fetch cached scraper results in parallel with live scrapers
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

        let [personalFiles, scraperResults, cachedScraperResults] = await Promise.all([
            personalFilesPromise,
            orchestrateScrapers({
                type,
                imdbId,
                searchKey,
                baseSearchKey,
                season,
                episode,
                signal,
                logPrefix: LOG_PREFIX,
                userConfig,
                selectedLanguages
            }),
            cachedScraperResultsPromise
        ]);
        console.timeEnd(totalSearchTimer);

        // Combine live and cached scraper results
        // Reconstruct episodeFileHint from postgres data spread (filePath/fileBytes are stored
        // flat in the data column but formatExternalResult expects nested episodeFileHint)
        const fixedCachedResults = cachedScraperResults.map(r => {
            if (r.filePath && !r.episodeFileHint) {
                return { ...r, episodeFileHint: { filePath: r.filePath, fileBytes: r.fileBytes } };
            }
            return r;
        });
        scraperResults = [...scraperResults, ...fixedCachedResults];
        
        if (type === 'series' && episodeInfo) {
            const originalCount = personalFiles.length;
            personalFiles = personalFiles.filter(file => {
                const parsed = PTT.parse(file.name || '');
                return parsed.season === episodeInfo.season && parsed.episode === episodeInfo.episode;
            });
            if (personalFiles.length < originalCount) {
                console.log(`[${LOG_PREFIX}] Filtered personal files for S${episodeInfo.season}E${episodeInfo.episode}: ${originalCount} -> ${personalFiles.length}`);
            }
        }
        
        // Wrap scraperResults in array to match the expected structure
        // scraperResults may be [[t1...tN], c1, c2] (array-of-arrays mixed with flat cached items)
        // flatMap normalises everything into a single flat array before filtering
        const flatScraperResults = scraperResults.flatMap(item => Array.isArray(item) ? item : [item]);
        let scraperResultsArray = [flatScraperResults];

        if (seriesCtx) {
            scraperResultsArray = scraperResultsArray.map(list => list.filter(t => matchesSeriesCandidate(t)));
            const s = seriesCtx.season, e = seriesCtx.episode;
            if (Number.isFinite(s) && Number.isFinite(e)) {
                scraperResultsArray = scraperResultsArray.map(list => list.filter(t => {
                    try {
                        const p = PTT.parse(t.Title || t.name || '');
                        if (p && p.season != null && p.episode != null) {
                            return Number(p.season) === Number(s) && Number(p.episode) === Number(e);
                        }
                        if (p && p.season != null && (p.episode === undefined || Array.isArray(p.episode))) {
                            return Number(p.season) === Number(s);
                        }
                    } catch {}
                    return matchesSeriesCandidate(t);
                }));
            }
        }
        const combinedResults = await combineAndMarkResults(apiKey, personalFiles, scraperResultsArray, episodeInfo, cinemetaDetails, seriesCtx);
	if (logger.isLevelEnabled('log')) console.log('combined results: ', obfuscateSensitive(JSON.stringify(combinedResults), apiKey))

        // Match RD/AD movie filtering: drop series-like titles, then apply year sanity
        if (type === 'movie') {
            const beforeSeriesFilter = combinedResults.length;
            let filtered = combinedResults.filter(item => {
                try {
                    const title = item?.Title || item?.name || '';
                    if (torrentUtils.isSeriesLikeTitle(title)) return false;
                    const parsed = PTT.parse(title) || {};
                    if (parsed.season != null || parsed.seasons) return false;
                } catch {}
                return true;
            });
            if (beforeSeriesFilter !== filtered.length) {
                console.log(`[${LOG_PREFIX}] Removed ${beforeSeriesFilter - filtered.length} series-like results for movie request.`);
            }
            if (cinemetaDetails.year) {
                const beforeYear = filtered.length;
                filtered = filtered.filter(torrent => filterByYear(torrent, cinemetaDetails, LOG_PREFIX));
                if (beforeYear !== filtered.length) {
                    console.log(`[${LOG_PREFIX}] Filtered by year (${cinemetaDetails.year}). Removed ${beforeYear - filtered.length} mismatched results.`);
                }
            }
            // Apply title matching to filter out unrelated movies
            if (cinemetaDetails.name) {
                const beforeTitleFilter = filtered.length;
                const normalizeTitle = (s) => String(s || '').toLowerCase().replace(/[''`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
                const expectedTitle = normalizeTitle(cinemetaDetails.name);
                filtered = filtered.filter(torrent => {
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
                if (beforeTitleFilter !== filtered.length) {
                    console.log(`[${LOG_PREFIX}] Filtered by title matching "${cinemetaDetails.name}". Removed ${beforeTitleFilter - filtered.length} unrelated results.`);
                }
            }
            return filtered;
        }

        console.log(`[${LOG_PREFIX}] Returning a combined total of ${combinedResults.length} unique streams.`);
        return combinedResults;
    } catch (error) {
        console.error(`[${LOG_PREFIX}] Error occurred, returning personal files if available: ${error.message}`);
        // Don't abort other scrapers - let them continue
        // We can still attempt to get personal files to return at least those
        const personalFiles = userConfig.enablePersonalCloud !== false
            ? await searchPersonalFiles(apiKey, searchKey)
            : [];
        // Since scraperResults failed, we return only personal files
        const combined = await combineAndMarkResults(apiKey, personalFiles, [], episodeInfo, cinemetaDetails);
        if (type === 'movie') {
            let filtered = combined.filter(item => {
                try {
                    const title = item?.Title || item?.name || '';
                    if (torrentUtils.isSeriesLikeTitle(title)) return false;
                    const parsed = PTT.parse(title) || {};
                    if (parsed.season != null || parsed.seasons) return false;
                } catch {}
                return true;
            });
            if (cinemetaDetails.year) filtered = filtered.filter(t => filterByYear(t, cinemetaDetails, LOG_PREFIX));
            // Apply title matching to filter out unrelated movies
            if (cinemetaDetails.name) {
                const beforeTitleFilter = filtered.length;
                const normalizeTitle = (s) => String(s || '').toLowerCase().replace(/[''`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
                const expectedTitle = normalizeTitle(cinemetaDetails.name);
                filtered = filtered.filter(torrent => {
                    try {
                        const title = torrent.Title || torrent.name || '';
                        const normalizedFullTitle = normalizeTitle(title);
                        const expectedWords = expectedTitle.split(/\s+/).filter(w => w.length > 2);
                        const wordsToMatch = expectedWords.length > 0 ? expectedWords : expectedTitle.split(/\s+/).filter(w => w.length > 0);
                        const matchingWords = wordsToMatch.filter(word => normalizedFullTitle.includes(word));
                        const requiredMatches = wordsToMatch.length <= 2 ? wordsToMatch.length : Math.ceil(wordsToMatch.length * 0.5);
                        return matchingWords.length >= requiredMatches;
                    } catch {
                        return true;
                    }
                });
                if (beforeTitleFilter !== filtered.length) {
                    console.log(`[${LOG_PREFIX}] Filtered by title matching "${cinemetaDetails.name}". Removed ${beforeTitleFilter - filtered.length} unrelated results.`);
                }
            }
            return filtered;
        }
        return combined;
    } finally {
        cleanupAbort(); // Clear the abort timeout
    }
}

// ===================================================================================
// --- 2. SEARCH & COMBINE LOGIC ---
// ===================================================================================
function isPack(torrent) {
    try {
        const parsed = PTT.parse(torrent.Title || torrent.name || '');
        const hasSeason = parsed.season !== undefined || (parsed.seasons && parsed.seasons.length > 0);
        return hasSeason && (parsed.episode === undefined || Array.isArray(parsed.episode));
    } catch {
        return false;
    }
}

// Cache Fuse indexes over the personal file list. The list is stable per apiKey
// within its cache window, but new Fuse(allFiles) rebuilds an O(n) index over the
// whole library on every search — the top CPU cost in profiling. Reuse the index
// while the file count and TTL hold. Size-capped to avoid an unbounded-Map leak.
const _personalFuseCache = new Map(); // key -> { fuse, count, ts }
const PERSONAL_FUSE_TTL_MS = parseInt(process.env.TB_PERSONAL_FUSE_TTL_MS, 10) || 5 * 60 * 1000;

function getPersonalFuse(apiKey, allFiles, options) {
    const key = `${apiKey}|${options.threshold}|${options.minMatchCharLength}`;
    const now = Date.now();
    const cached = _personalFuseCache.get(key);
    if (cached && cached.count === allFiles.length && (now - cached.ts) < PERSONAL_FUSE_TTL_MS) {
        return cached.fuse;
    }
    const fuse = new Fuse(allFiles, options);
    _personalFuseCache.set(key, { fuse, count: allFiles.length, ts: now });
    if (_personalFuseCache.size > 1000) {
        _personalFuseCache.delete(_personalFuseCache.keys().next().value);
    }
    return fuse;
}

async function searchPersonalFiles(apiKey, searchKey) {
    const personalCloudTimer = `[${LOG_PREFIX} TIMER] Personal Cloud ${Date.now()}`;
    console.time(personalCloudTimer);
    try {
        const allFiles = await listPersonalFiles(apiKey);
        if (allFiles.length === 0) return [];

        const fuzzyOpts = { keys: ['name'], threshold: 0.3, minMatchCharLength: 3 };
        const fuzzyResults = await fuzzyMatchCached(`${apiKey}|0.3|3`, allFiles, searchKey, fuzzyOpts);

        const normalize = (str) => str.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const normalizedSearchWords = normalize(searchKey).split(' ');

        const strictResults = fuzzyResults.filter(item => {
            const normalizedItemName = normalize(item.name);
            return normalizedSearchWords.every(word => normalizedItemName.includes(word));
        });
        console.log(`[${LOG_PREFIX}] Personal files search found ${strictResults.length} results for "${searchKey}".`);
        return strictResults;
    } catch (error) {
        console.error(`[${LOG_PREFIX}] Personal files search error: ${error.message}`);
        return [];
    } finally {
        console.timeEnd(personalCloudTimer);
    }
}

async function combineAndMarkResults(apiKey, personalFiles, externalSources, episodeInfo = null, cinemetaDetails, seriesCtx = null) {
    // Build local matchesSeriesCandidate using seriesCtx (and short-title variant)
    const seriesCtxShort = (() => {
        if (!seriesCtx || !cinemetaDetails?.name) return null;
        const fullTitle = String(cinemetaDetails.name).trim();
        if (!fullTitle.includes(':')) return null;
        const shortTitle = fullTitle.split(':')[0].trim();
        if (!shortTitle || shortTitle === fullTitle) return null;
        // Reconstruct search string from seriesCtx season/episode for parseSeriesQuery
        const s = seriesCtx.season, e = seriesCtx.episode;
        const searchStr = (Number.isFinite(s) && Number.isFinite(e))
            ? `${shortTitle} s${String(s).padStart(2, '0')}e${String(e).padStart(2, '0')}`
            : shortTitle;
        return buildSeriesContext({ search: searchStr, cinemetaTitle: shortTitle });
    })();
    const matchesSeriesCandidate = (t) => {
        if (!seriesCtx) return true;
        const passEp = matchesCandidateTitle(t, seriesCtx) || (seriesCtxShort && matchesCandidateTitle(t, seriesCtxShort));
        if (!passEp) return false;
        return passesStrongSeriesTitle(t, cinemetaDetails?.name);
    };

    // --- Initial Setup and Merging ---
    // Flatten external sources: it's an array of arrays from different scrapers
    const externalTorrentsRaw = [].concat(...externalSources);
    console.log(`[TB DEBUG] externalSources structure check:`, {
        isArray: Array.isArray(externalSources),
        length: externalSources.length,
        firstItemIsArray: Array.isArray(externalSources[0]),
        firstItemSample: externalSources[0]?.slice?.(0, 1),
        rawLength: externalTorrentsRaw.length,
        rawFirstIsArray: Array.isArray(externalTorrentsRaw[0]),
        rawFirstSample: JSON.stringify(externalTorrentsRaw[0])?.slice(0, 200)
    });

    // If we still have nested arrays, flatten one more level
    const flattened = Array.isArray(externalTorrentsRaw[0]) && externalTorrentsRaw[0].Title === undefined
        ? [].concat(...externalTorrentsRaw)
        : externalTorrentsRaw;

    const personalHashes = new Set(personalFiles.map(f => f.hash).filter(Boolean));
    const markedPersonal = personalFiles.map(file => ({ ...file, isPersonal: true, tracker: 'Personal' }));

    const uniqueExternalTorrents = [...new Map(flattened.map(t => [
        (t.InfoHash || t.infoHash || t.hash || '').toString().toLowerCase(),
        t
    ])).values()];
    console.log(`[TB DEBUG] Started with ${uniqueExternalTorrents.length} unique external torrents from ${flattened.length} total.`);

    // --- Filter 1: Title/Episode Matching (generic + strict)
    let episodeFiltered = uniqueExternalTorrents;
    if (seriesCtx) {
        episodeFiltered = uniqueExternalTorrents.filter(t => matchesSeriesCandidate(t));
        const beforeStrict = episodeFiltered.length;
        const s = seriesCtx.season, e = seriesCtx.episode;
        if (Number.isFinite(s) && Number.isFinite(e)) {
            episodeFiltered = episodeFiltered.filter(t => {
                try {
                    const p = PTT.parse(t.Title || t.name || '');
                    if (p && p.season != null && p.episode != null) {
                        return Number(p.season) === Number(s) && Number(p.episode) === Number(e);
                    }
                    if (p && p.season != null && (p.episode === undefined || Array.isArray(p.episode))) {
                        return Number(p.season) === Number(s);
                    }
                } catch {}
                return matchesSeriesCandidate(t);
            });
        }
        console.log(`[${LOG_PREFIX}] ${episodeFiltered.length} torrents remain after title/episode prefilter (strict cut from ${beforeStrict}).`);
    }

    // --- Filter 2: Basic Title Validity ---
    const validTitleTorrents = episodeFiltered.filter(t => isValidTorrentTitle(t.Title, LOG_PREFIX));
    console.log(`[TB DEBUG] ${validTitleTorrents.length} torrents remain after basic title validation.`);

    // --- Filter 3: (use generic matcher again; remove bespoke franchise filter)
    let franchiseFiltered = validTitleTorrents;
    if (seriesCtx) {
        franchiseFiltered = validTitleTorrents.filter(t => matchesSeriesCandidate(t));
    }
    console.log(`[TB DEBUG] ${franchiseFiltered.length} torrents remain after generic matching.`);
    
    // --- Filter 4: Check TorBox Cache ---
    const hashesToCheck = franchiseFiltered
        .map(t => (t.InfoHash || t.infoHash || t.hash || '').toString().toLowerCase())
        .filter(Boolean);
    // Prefer local SQLite cache to save API calls
    let cachedHashes = new Set();
    let cachedFiles = new Map();
    try {
        if (sqliteCache?.isEnabled()) {
            console.log(`[TB SQLCACHE] Checking ${hashesToCheck.length} hashes against SQLite cache`);
            const local = await sqliteGetCachedHashes('torbox', hashesToCheck);
            local.forEach(h => cachedHashes.add(h));
            console.log(`[TB SQLCACHE] Found ${local.size} cached hashes from SQLite for TorBox`);
        }
    } catch (error) {
        console.error(`[TB SQLCACHE] Error checking SQLite cache: ${error.message}`);
    }
    // Packs always need file listings from the API (SQLite only stores the hash, not files).
    // If we skip packs here, inspectCachedPacks gets an empty cachedFiles map and returns 0 results.
    const packHashes = new Set(
        franchiseFiltered
            .filter(isPack)
            .map(t => (t.InfoHash || t.infoHash || t.hash || "").toString().toLowerCase())
    );
    const remaining = hashesToCheck.filter(h => !cachedHashes.has(h) || packHashes.has(h));
    if (remaining.length > 0) {
        const remote = await checkTorboxCache(apiKey, remaining);
        remote.cachedHashes.forEach(h => cachedHashes.add(h));
        if (remote.cachedFiles) {
            remote.cachedFiles.forEach((files, h) => cachedFiles.set(h, files));
        }
    }
    console.log(`[TB] Found ${cachedHashes.size} cached torrents from ${hashesToCheck.length} unique candidates.`);

        const cachedTorrents = franchiseFiltered.filter(t => {
            const ih = (t.InfoHash || t.infoHash || t.hash || '').toString().toLowerCase();
            return ih && cachedHashes.has(ih);
        });
    
    // --- Process Cached Torrents with Safety Check ---
    const cachedSingleFiles = [];
    const cachedPacks = [];
    const JUNK_EXTENSIONS = ['.exe', '.iso', '.rar', '.zip', '.img', '.scr'];

    for (const torrent of cachedTorrents) {
        const titleLower = (torrent.Title || torrent.name || '').toLowerCase();
        // New safety check for junk extensions.
        if (JUNK_EXTENSIONS.some(ext => titleLower.endsWith(ext))) {
            console.log(`[TB DEBUG] REJECTED (junk extension): ${torrent.Title}`);
            continue; // Skip this torrent entirely
        }

        if (isPack(torrent)) {
            cachedPacks.push(torrent);
        } else {
            cachedSingleFiles.push(torrent);
        }
    }
    console.log(`[TB DEBUG] Divided cached torrents into ${cachedSingleFiles.length} single files and ${cachedPacks.length} packs.`);
    
    const packResults = await inspectCachedPacks(apiKey, cachedPacks, episodeInfo, cachedFiles);
    console.log(`[TB DEBUG] Pack inspection found ${packResults.length} matching episode files.`);

    // --- Final Combination ---
    const finalExternalResults = [...cachedSingleFiles, ...packResults].map(formatExternalResult);
    const combined = [...markedPersonal, ...finalExternalResults];
    
    const finalUniqueResults = [...new Map(combined.map(item => [item.hash, item])).values()];
    console.log(`[TB DEBUG] Final combined list has ${finalUniqueResults.length} unique items before returning.`);
    
    // Persist to SQLite cache
    try {
        if (sqliteCache?.isEnabled()) {
            console.log(`[TB SQLCACHE] Preparing to cache ${finalExternalResults.length} results to SQLite`);
            const upserts = [];
            for (const r of finalExternalResults) {
                if (r?.hash) {
                    upserts.push({
                        service: 'torbox',
                        hash: r.hash.toLowerCase(),
                        fileName: r.name || null,
                        size: r.size || null,
                        category: getQualityCategory(r.name || ''),
                        resolution: torrentUtils.getResolutionFromName(r.name || ''),
                        data: r.episodeFileHint || null
                    });
                }
            }
            console.log(`[TB SQLCACHE] About to defer ${upserts.length} upserts to SQLite`);
            deferSqliteUpserts(uniqueUpserts(upserts));
        }
    } catch (error) {
        console.error(`[TB SQLCACHE] Error persisting to SQLite cache: ${error.message}`);
    }

    if (episodeInfo) {
        return finalUniqueResults.filter(item => {
            // Allow personal files and items from pack inspection
            if (item.isPersonal || item.episodeFileHint) {
                return true;
            }
            // For external files, if it's a pack, it must have come from inspection.
            // Since we are filtering items without episodeFileHint, we check if it's a pack. If so, reject.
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

    return finalUniqueResults;
}

async function inspectCachedPacks(apiKey, packs, episodeInfo, cachedFiles = new Map()) {
    if (!episodeInfo || packs.length === 0) {
        return [];
    }
    const { season, episode } = episodeInfo;
    const results = [];
    console.log(`[${LOG_PREFIX} PACK INSPECT] Starting inspection for ${packs.length} cached packs (${cachedFiles.size} have pre-fetched file listings).`);

    for (const pack of packs) {
        try {
            const packHash = (pack.InfoHash || pack.infoHash || pack.hash || '').toString().toLowerCase();
            console.log(`[${LOG_PREFIX} PACK INSPECT] Inspecting pack: ${pack.Title}`);

            // Use file listings from checkcached?list_files=true when available
            let files = cachedFiles.get(packHash) || null;
            if (files) {
                console.log(`[${LOG_PREFIX} PACK INSPECT] Got ${files.length} files from checkcached (list_files=true)`);
            } else {
                // No file listing available from checkcached — skip this pack
                // rather than adding it to the user's account uninvited
                console.log(`[${LOG_PREFIX} PACK INSPECT] No file listing from checkcached for ${packHash}, skipping`);
                continue;
            }

            if (!files) {
                console.log(`[${LOG_PREFIX} PACK INSPECT] Could not retrieve file list for pack ${packHash}`);
                continue;
            }

            const matchingFiles = files.filter(file => {
                const fileName = file.short_name || file.name;
                if (torrentUtils.isSamplePath(file.name || fileName)) return false; // Never return samples from packs
                if (!isValidVideo(fileName, file.size, undefined, LOG_PREFIX)) return false;
                const parsed = PTT.parse(fileName) || {};
                return parsed.season === season && parsed.episode === episode;
            });

            if (matchingFiles.length > 0) {
                matchingFiles.sort((a, b) => b.size - a.size);
                const bestFile = matchingFiles[0];
                const bestFileName = bestFile.short_name || bestFile.name;
                console.log(`[${LOG_PREFIX} PACK INSPECT] Found matching file: ${bestFileName}`);
                results.push({
                    ...pack,
                    Title: bestFileName,
                    Size: bestFile.size,
                    Tracker: 'Pack Inspection',
                    episodeFileHint: {
                        filePath: bestFile.name,
                        fileBytes: bestFile.size
                    }
                });
            }
        } catch (error) {
            console.error(`[${LOG_PREFIX} PACK INSPECT] Error inspecting pack ${pack.InfoHash}: ${error.message}`);
        }
    }
    return results;
}

async function checkTorboxCache(apiKey, hashes) {
    const empty = { cachedHashes: new Set(), cachedFiles: new Map() };
    if (!hashes || hashes.length === 0) return empty;
    const url = `${TB_BASE_URL}/api/torrents/checkcached`;
    const headers = getHeaders(apiKey);
    try {
        console.log(`[${LOG_PREFIX}] Checking cache for ${hashes.length} hashes (hex format).`);

        // TorBox API expects hex hashes directly - no conversion needed
        const hexHashes = hashes.map(h => h.toLowerCase()).filter(h => /^[a-f0-9]{40}$/.test(h));

        if (hexHashes.length === 0) {
            console.log(`[${LOG_PREFIX}] No valid hex hashes to check.`);
            return empty;
        }

        console.log(`[${LOG_PREFIX}] Sending ${hexHashes.length} hex hashes to TorBox API.`);
        // Use GET with format=list&list_files=true -- the POST/object format does not return files
        // even when list_files=true is set. GET/list does return full file listings.
        //
        // Chunk the hashes: all hashes in one GET param builds a URL of 41 bytes/hash,
        // which for popular titles (hundreds of candidates) exceeds nginx's ~8KB URI
        // limit and fails the whole check with 414. 50/batch (~2KB) stays well under.
        const TB_CACHE_BATCH = parseInt(process.env.TB_CACHE_CHECK_BATCH, 10) || 50;
        const TB_CACHE_CONCURRENCY = Math.max(1, Math.min(8, parseInt(process.env.TB_CACHE_CHECK_CONCURRENCY || '4', 10) || 4));
        const cachedHashes = new Set();
        const cachedFiles = new Map();

        const batches = [];
        for (let i = 0; i < hexHashes.length; i += TB_CACHE_BATCH) {
            batches.push({ index: i / TB_CACHE_BATCH, batch: hexHashes.slice(i, i + TB_CACHE_BATCH) });
        }

        // Batches are independent — fetch a few in parallel instead of serially, which
        // made a popular title with hundreds of hashes exceed the 12s response budget.
        // Auth failures abort all remaining batches immediately.
        let abortBatches = false;
        let nextBatch = 0;
        const runBatchWorker = async () => {
            while (!abortBatches) {
                const item = batches[nextBatch++];
                if (!item) return;
                const hashParam = item.batch.join(',');
                try {
                    const response = await torboxRequest(
                        () => axios.get(url, debridProxyManager.getAxiosConfig('torbox', {
                            headers,
                            params: { hash: hashParam, format: 'list', list_files: true }
                        })),
                        'cache check'
                    );

                    if (response.data?.success && Array.isArray(response.data.data)) {
                        for (const entry of response.data.data) {
                            if (!entry?.hash) continue;
                            const h = entry.hash.toLowerCase();
                            cachedHashes.add(h);
                            if (Array.isArray(entry.files) && entry.files.length > 0) {
                                cachedFiles.set(h, entry.files);
                            }
                        }
                    }
                } catch (batchErr) {
                    // One bad batch (transient/proxy) shouldn't discard the rest, but an auth
                    // failure (401/403) will fail every remaining batch — abort immediately
                    // instead of hammering the API for hundreds of hashes / tens of seconds.
                    const status = batchErr?.response?.status || batchErr?.status;
                    console.error(`[${LOG_PREFIX}] cache check batch ${item.index} failed: ${batchErr.message}`);
                    if (status === 401 || status === 403) {
                        console.error(`[${LOG_PREFIX}] cache check aborted: TorBox auth failed (HTTP ${status})`);
                        abortBatches = true;
                        return;
                    }
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(TB_CACHE_CONCURRENCY, batches.length) }, runBatchWorker));

        console.log(`[${LOG_PREFIX}] TorBox API returned ${cachedHashes.size} cached hashes (${cachedFiles.size} with file listings)`);
        return { cachedHashes, cachedFiles };
    } catch (error) {
        console.error(`[${LOG_PREFIX}] !! FATAL: TorBox cache check failed: ${error.message}`);
        console.error(`[${LOG_PREFIX}] Error details:`, error.response?.data || error.code);
        return empty;
    }
}

function formatExternalResult(result) {
    const ih = (result.InfoHash || result.infoHash || result.hash || '').toString().toLowerCase();
    let finalUrl = ih ? `magnet:?xt=urn:btih:${ih}` : (result.url || '');
    const trackerLabel = [result.tracker, result.Tracker, result.originalSource]
        .find(value => typeof value === 'string' && value.trim())?.trim() || 'Cached';

    if (ih && result.episodeFileHint) {
        try {
            const hintPayload = { hash: ih, ...result.episodeFileHint };
            const encodedHint = Buffer.from(JSON.stringify(hintPayload)).toString('base64');
            finalUrl = `${finalUrl}||HINT||${encodedHint}`;
        } catch {}
    }

    const name = result.Title || result.name || 'Unknown Title';
    return {
        name,
        info: PTT.parse(name) || { title: name },
        size: result.Size || result.size || result.filesize || 0,
        seeders: result.Seeders,
        url: finalUrl,
        source: 'torbox',
        hash: ih,
        tracker: trackerLabel,
        languages: Array.isArray(result.Langs) ? result.Langs : [],
        isPersonal: false,
        isCached: true,
        ...(result.episodeFileHint && { episodeFileHint: result.episodeFileHint })
    };
}


// ===================================================================================
// --- 3. STREAM RESOLVER & HELPERS ---
// ===================================================================================
async function unrestrictUrl(apiKey, itemId, hostUrl, clientIp) {
    console.log(`[${LOG_PREFIX} RESOLVER] Starting resolution for: ${hostUrl.substring(0, 150)}`);
    // Reject URLs that belong to other providers
    if (hostUrl.startsWith('realdebrid:') || hostUrl.startsWith('rd:') || hostUrl.startsWith('ad:') || hostUrl.startsWith('pm:')) {
        console.error(`[${LOG_PREFIX} RESOLVER] Rejecting non-TorBox URL: ${hostUrl}`);
        return null;
    }
    if (hostUrl.startsWith('magnet:')) {
        try {
            let torrentId, fileId, targetFilePath;
            if (hostUrl.includes('||HINT||')) {
                const parts = hostUrl.split('||HINT||');
                hostUrl = parts[0]; // The magnet part
                const hintPayload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
                targetFilePath = hintPayload.filePath;
                torrentId = hintPayload.torrentId;
                fileId = hintPayload.fileId;
                console.log(`[${LOG_PREFIX} RESOLVER] Pack hint found. Target: "${targetFilePath}"`, { torrentId, fileId });
            }

            if (torrentId && fileId) {
                console.log(`[${LOG_PREFIX} RESOLVER] Using torrentId/fileId from hint to get download link directly.`);
                return await requestDownloadLink(apiKey, torrentId, fileId, clientIp);
            }

            const infoHash = getHashFromMagnet(hostUrl);
            console.log(`[${LOG_PREFIX} RESOLVER] Adding magnet with hash: ${infoHash}`);

            const addResponse = await addToTorbox(apiKey, hostUrl);
            if (!addResponse.torrent_id && !addResponse.queued_id) {
                console.error(`[${LOG_PREFIX} RESOLVER] Failed to add magnet to Torbox. Response:`, addResponse);
                throw new Error('Failed to add magnet to Torbox. Response: ' + JSON.stringify(addResponse));
            }
            console.log(`[${LOG_PREFIX} RESOLVER] Magnet added. Waiting for download to complete...`, addResponse);

            const readyTorrent = await waitForTorrentReady(apiKey, infoHash);
            if (!readyTorrent) {
                console.error(`[${LOG_PREFIX} RESOLVER] Torrent did not become ready in time for hash ${infoHash}.`);
                throw new Error('Torrent did not become ready in time.');
            }
            console.log(`[${LOG_PREFIX} RESOLVER] Torrent is ready: "${readyTorrent.name}"`, `Files: ${readyTorrent.files?.length || 0}`);

            let targetFile;
            if (targetFilePath) {
                console.log(`[${LOG_PREFIX} RESOLVER] Searching for file path: "${targetFilePath}"`);
                targetFile = readyTorrent.files.find(f => f.name.toLowerCase().endsWith(targetFilePath.toLowerCase()));
                if (!targetFile) {
                    console.warn(`[${LOG_PREFIX} RESOLVER] Could not find hinted file. Available files:`, readyTorrent.files?.map(f => f.name));
                }
            }

            if (!targetFile) {
                console.log(`[${LOG_PREFIX} RESOLVER] Hinted file not found or no hint. Falling back to largest video file.`);
                targetFile = readyTorrent.files
                    .filter(f => torrentUtils.isValidVideo(f.name, f.size, undefined, LOG_PREFIX))
                    .sort((a, b) => b.size - a.size)[0];
            }

            if (!targetFile) {
                console.error(`[${LOG_PREFIX} RESOLVER] No valid video file found in the ready torrent.`);
                throw new Error('No valid video file found in the ready torrent.');
            }
            console.log(`[${LOG_PREFIX} RESOLVER] Target file is "${targetFile.name}" (${targetFile.size} bytes). Getting link...`);

            return await requestDownloadLink(apiKey, readyTorrent.id, targetFile.id, clientIp);
        } catch (error) {
            console.error(`[${LOG_PREFIX} RESOLVER] Error handling magnet link: ${error.message}`);
            return null;
        }
    } else if (hostUrl.startsWith('/torbox/')) {
        // Handle personal file URLs in format: /torbox/torrentId/fileId
        try {
            console.log(`[${LOG_PREFIX} RESOLVER] Handling personal file URL: ${hostUrl}`);
            const urlParts = hostUrl.split('/').filter(Boolean); // Remove empty strings from split
            // urlParts should be: ['torbox', 'torrentId', 'fileId']
            if (urlParts.length !== 3) {
                throw new Error(`Invalid personal file URL format: ${hostUrl}`);
            }
            const torrentId = urlParts[1];
            const fileId = urlParts[2];
            console.log(`[${LOG_PREFIX} RESOLVER] Extracted torrentId: ${torrentId}, fileId: ${fileId}`);
            return await requestDownloadLink(apiKey, torrentId, fileId, clientIp);
        } catch (error) {
            console.error(`[${LOG_PREFIX} RESOLVER] Error handling personal file link: ${error.message}`);
            return null;
        }
    } else {
        // Legacy fallback for old format (torrentId/fileId)
        try {
            const urlParts = hostUrl.split('/');
            const fileId = urlParts.pop();
            const torrentId = urlParts.pop();
            return await requestDownloadLink(apiKey, torrentId, fileId, clientIp);
        } catch (error) {
            console.error(`[${LOG_PREFIX} RESOLVER] Error handling personal file link: ${error.message}`);
            return null;
        }
    }
}

// Circuit breaker for TorBox personal-file listing. When the user's TorBox key/endpoint is
// broken (invalid key, repeated 'Invalid data format' / socket read EINVAL), EVERY search and
// EVERY background cache refresh re-hammers the API — flooding logs, burning CPU on stack
// captures, and leaking keepAlive sockets that later emit uncaught 'read EINVAL' exceptions.
// After a few consecutive failures, short-circuit for a cooldown window.
const TB_LIST_BREAKER = { fails: 0, openUntil: 0 };
const TB_LIST_BREAKER_THRESHOLD = parseInt(process.env.TB_LIST_BREAKER_THRESHOLD || '3', 10);
const TB_LIST_BREAKER_COOLDOWN_MS = parseInt(process.env.TB_LIST_BREAKER_COOLDOWN_MS || '120000', 10);

// Short-lived per-user cache of the processed TorBox personal library. Without this every
// search (and every provider cache miss) re-fetched the full library and re-parsed every
// file title with parse-torrent-title, a single synchronous burst of hundreds of ms on
// the event loop for users with large libraries.
const TB_PERSONAL_CACHE_TTL_MS = parseInt(process.env.TB_PERSONAL_FILES_CACHE_TTL_MS || '300000', 10);
const TB_PERSONAL_CACHE_MAX = 100;
const personalListCache = new Map();
const personalListInFlight = new Map();

async function listPersonalFiles(apiKey) {
    const cacheKey = String(apiKey || '');
    const now = Date.now();
    const cached = personalListCache.get(cacheKey);
    if (cached && now < cached.expires) {
        return cached.value.slice();
    }
    if (cached) personalListCache.delete(cacheKey);
    if (personalListInFlight.has(cacheKey)) {
        const shared = await personalListInFlight.get(cacheKey);
        return shared.slice();
    }

    const fetchPromise = (async () => {
        if (Date.now() < TB_LIST_BREAKER.openUntil) {
            return []; // breaker open — skip the known-broken endpoint to stop the request/error storm
        }
        try {
            const torrentsFromApi = await getTorrentList(apiKey);
            TB_LIST_BREAKER.fails = 0; // success closes the breaker
            return await processPersonalHistory(torrentsFromApi, apiKey);
        } catch (error) {
            if (isCanceledTorboxError(error)) {
                console.log(`[${LOG_PREFIX}] listPersonalFiles canceled: ${error.message}`);
                return [];
            }
            // Count toward the breaker; trip it after consecutive failures.
            TB_LIST_BREAKER.fails += 1;
            if (TB_LIST_BREAKER.fails >= TB_LIST_BREAKER_THRESHOLD) {
                TB_LIST_BREAKER.openUntil = Date.now() + TB_LIST_BREAKER_COOLDOWN_MS;
                TB_LIST_BREAKER.fails = 0;
                console.warn(`[${LOG_PREFIX}] personal-file listing failing repeatedly — pausing TorBox list calls for ${Math.round(TB_LIST_BREAKER_COOLDOWN_MS / 1000)}s (last: ${error.message})`);
            } else if (isRetryableTorboxError(error)) {
                console.warn(`[${LOG_PREFIX}] Failed to list personal files after retries: ${error.message}`);
            } else {
                // message only — full stack on every failure is expensive under a storm
                console.error(`[${LOG_PREFIX}] Failed to list personal files: ${error.message}`);
            }
            return [];
        }
    })();

    personalListInFlight.set(cacheKey, fetchPromise);
    try {
        const result = await fetchPromise;
        if (TB_PERSONAL_CACHE_TTL_MS > 0 && Array.isArray(result) && result.length > 0) {
            personalListCache.set(cacheKey, { value: result, expires: Date.now() + TB_PERSONAL_CACHE_TTL_MS });
            if (personalListCache.size > TB_PERSONAL_CACHE_MAX) {
                personalListCache.delete(personalListCache.keys().next().value);
            }
        }
        return result;
    } finally {
        personalListInFlight.delete(cacheKey);
    }
}

async function getTorrentList(apiKey, bypassCache = false) {
    const url = `${TB_BASE_URL}/api/torrents/mylist`;
    const headers = getHeaders(apiKey);
    const params = {};
    if (bypassCache) {
        params.bypass_cache = true;
    }
    try {
        const response = await torboxRequest(
            () => axios.get(url, debridProxyManager.getAxiosConfig('torbox', { headers, params, timeout: TIMEOUT })),
            'torrent list'
        );
        if (response.data?.success && Array.isArray(response.data.data)) {
            return response.data.data;
        }
        throw new Error(response.data?.error || 'Invalid data format from Torbox API.');
    } catch (error) {
        // Handle TorBox API errors gracefully
        if (error.response?.status === 403) {
            console.error(`[${LOG_PREFIX}] TorBox API returned 403 Forbidden. Check your API key.`);
            return [];
        }
        if (error.response?.status === 500) {
            console.error(`[${LOG_PREFIX}] TorBox API returned 500 error. Returning empty list.`);
            return [];
        }
        throw error;
    }
}


async function processPersonalHistory(torrentsFromApi, apiKey) {
    const processed = [];
    let parsedCount = 0;
    for (const torrent of torrentsFromApi) {
        if (!torrent.files || torrent.download_present !== true) continue;
        for (const file of torrent.files) {
            if (!torrentUtils.isValidVideo(file.name, file.size, undefined, LOG_PREFIX)) continue;
            processed.push({
                source: 'torbox',
                id: `${torrent.id}-${file.id}`,
                name: file.name,
                size: file.size,
                hash: torrent.hash?.toLowerCase(),
                // Pass a lightweight identifier that the resolver can parse (torrentId/fileId)
                // Prefix with /torbox/ to pass URL validation
                url: `/torbox/${torrent.id}/${file.id}`,
            });
            parsedCount++;
            // Yield periodically so a large personal library doesn't block the event loop
            // for hundreds of ms in a single synchronous burst.
            if (parsedCount % 500 === 0) {
                await new Promise(resolve => setImmediate(resolve));
            }
        }
    }
    return processed;
}

async function addToTorbox(apiKey, magnetLink) {
    const url = `${TB_BASE_URL}/api/torrents/createtorrent`;
    const headers = getHeaders(apiKey);
    const data = new URLSearchParams();
    data.append('magnet', magnetLink);
    data.append('allow_zip', 'false');

    const response = await torboxRequest(
        () => axios.post(url, data, debridProxyManager.getAxiosConfig('torbox', { headers, timeout: TIMEOUT })),
        'add magnet'
    );
    if (response.data?.success) {
        return response.data.data;
    }
    throw new Error(response.data?.error || 'Failed to create torrent on Torbox.');
}

async function waitForTorrentReady(apiKey, infoHash, timeout = 120000, interval = 3000) {
    const startTime = Date.now();
    while (Date.now() - startTime < timeout) {
        const torrentList = await getTorrentList(apiKey, true);
        const target = torrentList.find(t => t.hash?.toLowerCase() === infoHash.toLowerCase());
        
        if (target && target.download_present === true) {
            return target;
        }
        await delay(interval);
    }
    return null;
}

async function requestDownloadLink(apiKey, torrentId, fileId, clientIp) {
    const url = `${TB_BASE_URL}/api/torrents/requestdl`;
    const headers = getHeaders(apiKey);
    const params = { token: apiKey, torrent_id: torrentId, file_id: fileId, user_ip: clientIp };
    
    const response = await torboxRequest(
        () => axios.get(url, debridProxyManager.getAxiosConfig('torbox', { params, headers, timeout: TIMEOUT })),
        'request download link'
    );
    if (response.data?.success && response.data.data) {
        return response.data.data;
    }
    throw new Error(response.data?.error || 'Failed to request download link.');
}

function getHeaders(apiKey) {
    return {
        'Authorization': `Bearer ${apiKey}`,
        'User-Agent': 'StremioAddon/1.0.0',
    };
}

async function searchDownloads(apiKey, searchKey = null, threshold = 0.3) {
    try {
        console.log(`[${LOG_PREFIX}] searchDownloads called with searchKey: "${searchKey}"`);
        const allFiles = await listPersonalFiles(apiKey);
        console.log(`[${LOG_PREFIX}] searchDownloads: listPersonalFiles returned ${allFiles.length} files`);

        if (allFiles.length === 0) {
            console.log(`[${LOG_PREFIX}] searchDownloads: No files found, returning empty array`);
            return [];
        }

        // If no search key, return all files
        if (!searchKey || searchKey === '') {
            console.log(`[${LOG_PREFIX}] searchDownloads: No search key, returning all ${allFiles.length} files`);
            return allFiles;
        }

        // Fuzzy search with the index cached thread-side (see fuzzyMatchCached) so the
        // large personal-file list is not re-serialized onto the event loop per call.
        const results = await fuzzyMatchCached(
            `${apiKey}|${threshold}|2`,
            allFiles,
            searchKey,
            { keys: ['info.title', 'name'], threshold, minMatchCharLength: 2 }
        );
        console.log(`[${LOG_PREFIX}] searchDownloads: Fuzzy search found ${results.length} matches`);
        return results;
    } catch (error) {
        console.error(`[${LOG_PREFIX}] Downloads search error: ${error.message}`);
        console.error(`[${LOG_PREFIX}] Stack:`, error.stack);
        return [];
    }
}

export const __testables = { checkTorboxCache };
export default { searchTorboxTorrents, unrestrictUrl, searchDownloads, searchPersonalFiles };
