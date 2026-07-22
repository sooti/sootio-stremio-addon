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

// Keep a stable reference to env config for fallbacks when user config is partial
const ENV = config;

// Create axios instance with proxy support for this scraper (falls back to scrapers default)
const axiosWithProxy = axios.create(debridProxyManager.getScraperAxiosConfig('rarbg'));

// Placeholder for background cache checking (mirrors other public-tracker scrapers)
async function performBackgroundCacheCheck(results, config, logPrefix) {
    try {
        const hashesToCheck = results.map(r => r.InfoHash).filter(Boolean);
        if (hashesToCheck.length === 0) return;
        console.log(`[${logPrefix} BG] Background cache checking ${hashesToCheck.length} hashes from RARBG`);
    } catch (error) {
        console.error(`[${logPrefix} BG] Background cache check error: ${error.message}`);
    }
}

// NOTE: rargb.to / therarbg.to gate magnets behind login and sit behind Cloudflare.
// therarbg.com exposes the same RARBG catalogue via a clean JSON API (with infohashes,
// no Cloudflare), so it is the functional default. Override with RARBG_URL if needed.
export async function searchRarbg(query, signal, logPrefix, config) {
    const scraperName = 'RARBG';
    const sfx = (config?.Languages && config.Languages.length) ? `:${config.Languages[0]}` : ':none';
    const timerLabel = createTimerLabel(logPrefix, scraperName, sfx);
    console.time(timerLabel);

    try {
        const limit = config?.RARBG_LIMIT ?? ENV.RARBG_LIMIT ?? 100;
        const base = (config?.RARBG_URL || ENV.RARBG_URL || 'https://therarbg.com').replace(/\/$/, '');
        const baseTimeout = config?.SCRAPER_TIMEOUT ?? ENV.SCRAPER_TIMEOUT ?? 5000;
        const timeout = config?.RARBG_TIMEOUT ?? ENV.RARBG_TIMEOUT ?? Math.max(baseTimeout, 5000);

        console.log(`[${logPrefix} SCRAPER] ${scraperName} searching with query: ${query}`);

        // Keyword goes in the path; ?format=json returns the API payload.
        const url = `${base}/get-posts/keywords:${encodeURIComponent(query)}/?format=json`;
        const response = await axiosWithProxy.get(url, {
            timeout,
            signal,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'application/json'
            }
        });

        const posts = response.data?.results;
        if (!Array.isArray(posts)) {
            console.log(`[${logPrefix} SCRAPER] ${scraperName} returned invalid response structure.`);
            return [];
        }

        const results = posts.slice(0, limit).map(p => {
            const infoHash = (p.h || getHashFromMagnet(p.magnet) || '').toLowerCase();
            if (!infoHash || infoHash.length !== 40) return null;

            return {
                Title: p.n,
                InfoHash: infoHash,
                Size: p.s || 0,
                Seeders: p.se || 0,
                Leechers: p.le || 0,
                Tracker: scraperName,
                Langs: detectSimpleLangs(p.n)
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
