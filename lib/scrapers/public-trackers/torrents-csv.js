import axios from 'axios';
import * as config from '../../config.js';
import { getHashFromMagnet } from '../../common/torrent-utils.js';
import debridProxyManager from '../../util/debrid-proxy.js';
import * as sqliteCache from '../../util/cache-store.js';
import * as stremThru from '../../util/stremthru.js';

// Import scraper utilities
import { createTimerLabel } from '../utils/timing.js';
import { detectSimpleLangs } from '../utils/filtering.js';
import { processAndDeduplicate } from '../utils/deduplication.js';
import { handleScraperError } from '../utils/error-handling.js';
import { getWithTransientRetry } from '../utils/http-retry.js';
import { normalizeTorrentsCsvQuery } from '../utils/torrents-csv-query.js';

// Keep a stable reference to env config for fallbacks when user config is partial
const ENV = config;

// Create axios instance with proxy support for this scraper (falls back to scrapers default)
const axiosWithProxy = axios.create(debridProxyManager.getScraperAxiosConfig('torrents-csv'));

// Placeholder for background cache checking (mirrors other public-tracker scrapers)
async function performBackgroundCacheCheck(results, config, logPrefix) {
    try {
        const hashesToCheck = results.map(r => r.InfoHash).filter(Boolean);
        if (hashesToCheck.length === 0) return;
        console.log(`[${logPrefix} BG] Background cache checking ${hashesToCheck.length} hashes from Torrents-CSV`);
    } catch (error) {
        console.error(`[${logPrefix} BG] Background cache check error: ${error.message}`);
    }
}

export async function searchTorrentsCsv(query, signal, logPrefix, config) {
    const scraperName = 'Torrents-CSV';
    const sfx = (config?.Languages && config.Languages.length) ? `:${config.Languages[0]}` : ':none';
    const timerLabel = createTimerLabel(logPrefix, scraperName, sfx);
    console.time(timerLabel);

    try {
        const searchQuery = normalizeTorrentsCsvQuery(query);
        if (!searchQuery) return [];
        const limit = config?.TORRENTS_CSV_LIMIT ?? ENV.TORRENTS_CSV_LIMIT ?? 100;
        const base = (config?.TORRENTS_CSV_URL || ENV.TORRENTS_CSV_URL || 'https://torrents-csv.com').replace(/\/$/, '');
        const baseTimeout = config?.SCRAPER_TIMEOUT ?? ENV.SCRAPER_TIMEOUT ?? 5000;
        const timeout = config?.TORRENTS_CSV_TIMEOUT ?? ENV.TORRENTS_CSV_TIMEOUT ?? Math.max(baseTimeout, 5000);
        // API hard-caps each request at 25 rows; paginate via the `next` cursor (?after=) to reach `limit`.
        const PAGE_SIZE = 25;
        const maxPages = config?.TORRENTS_CSV_MAX_PAGES ?? ENV.TORRENTS_CSV_MAX_PAGES ?? Math.ceil(limit / PAGE_SIZE);

        console.log(`[${logPrefix} SCRAPER] ${scraperName} searching with query: ${query}`);

        const headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'application/json'
        };

        const torrents = [];
        let after = 0;
        for (let page = 0; page < maxPages && torrents.length < limit; page++) {
            const params = { q: searchQuery, size: PAGE_SIZE };
            if (after) params.after = after;

            let response;
            try {
                response = await getWithTransientRetry(axiosWithProxy, `${base}/service/search`, { params, timeout, signal, headers });
            } catch (error) {
                // Keep useful earlier pages when a later page fails upstream.
                if (!torrents.length || signal?.aborted || axios.isCancel(error)) throw error;
                console.warn(`[${logPrefix} SCRAPER] ${scraperName} page ${page + 1} failed; retaining ${torrents.length} results: ${error.message}`);
                break;
            }

            const pageTorrents = response.data?.torrents;
            if (!Array.isArray(pageTorrents) || pageTorrents.length === 0) {
                if (page === 0) {
                    console.log(`[${logPrefix} SCRAPER] ${scraperName} returned invalid response structure.`);
                    return [];
                }
                break;
            }

            torrents.push(...pageTorrents);

            // `next` is the cursor for the following page; absent/zero means no more results.
            after = response.data?.next;
            if (!after) break;
        }

        const results = torrents.slice(0, limit).map(t => {
            const infoHash = (t.infohash || getHashFromMagnet(t.magnet) || '').toLowerCase();
            if (!infoHash) return null;

            return {
                Title: t.name,
                InfoHash: infoHash,
                Size: t.size_bytes || 0,
                Seeders: t.seeders || 0,
                Leechers: t.leechers || 0,
                Tracker: scraperName,
                Langs: detectSimpleLangs(t.name)
            };
        }).filter(Boolean);

        const processedResults = processAndDeduplicate(results, config);

        console.log(`[${logPrefix} SCRAPER] ${scraperName} found ${processedResults.length} results after processing.`);

        // If StremThru is enabled, return cached results first and perform background cache check
        if (stremThru.isEnabled() && config?.DEBRID_TOKEN && config?.DEBRID_SERVICE) {
            const allHashes = processedResults.map(r => r.InfoHash.toLowerCase()).filter(Boolean);

            if (allHashes.length > 0) {
                try {
                    console.log(`[${logPrefix} SQLCACHE] Checking ${allHashes.length} hashes in SQLite cache for ${config.DEBRID_SERVICE}`);
                    const cachedHashesFromSqlite = await sqliteCache.getCachedHashes(config.DEBRID_SERVICE, allHashes);
                    console.log(`[${logPrefix} SQLCACHE] Found ${cachedHashesFromSqlite.size} cached hashes from SQLite for ${config.DEBRID_SERVICE}`);

                    if (config.STREMTHRU_ENABLED) {
                        const stremthruCachedHashes = await stremThru.checkInstantAvailability(
                            allHashes,
                            config.DEBRID_SERVICE,
                            config.STREMTHRU_API_TOKEN || config.DEBRID_TOKEN
                        );

                        const allCachedHashes = new Set([...cachedHashesFromSqlite, ...stremthruCachedHashes]);
                        const immediateResults = processedResults.filter(r => allCachedHashes.has(r.InfoHash.toLowerCase()));
                        const nonCachedResults = processedResults.filter(r => !allCachedHashes.has(r.InfoHash.toLowerCase()));

                        if (immediateResults.length > 0) {
                            console.log(`[${logPrefix} SCRAPER] ${scraperName} returning ${immediateResults.length} cached results immediately via StremThru/SQLite.`);
                        }
                        if (nonCachedResults.length > 0) {
                            performBackgroundCacheCheck(nonCachedResults, config, logPrefix);
                        }

                        return immediateResults;
                    } else {
                        const immediateResults = processedResults.filter(r => cachedHashesFromSqlite.has(r.InfoHash.toLowerCase()));

                        if (immediateResults.length > 0) {
                            console.log(`[${logPrefix} SCRAPER] ${scraperName} returning ${immediateResults.length} cached results from SQLite immediately.`);
                        }
                        const nonCachedResults = processedResults.filter(r => !cachedHashesFromSqlite.has(r.InfoHash.toLowerCase()));
                        if (nonCachedResults.length > 0) {
                            performBackgroundCacheCheck(nonCachedResults, config, logPrefix);
                        }

                        return immediateResults;
                    }
                } catch (cacheError) {
                    console.error(`[${logPrefix} SCRAPER] ${scraperName} cache check failed: ${cacheError.message}, returning all results`);
                    return processedResults;
                }
            }
        }

        return processedResults;
    } catch (error) {
        handleScraperError(error, scraperName, logPrefix);
        return [];
    } finally {
        console.timeEnd(timerLabel);
    }
}
