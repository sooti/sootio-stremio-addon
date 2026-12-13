import { addonBuilder } from "stremio-addon-sdk"
import StreamProvider from './lib/stream-provider.js'
import CatalogProvider from './lib/catalog-provider.js'
import { getManifest } from './lib/util/manifest.js'
import { obfuscateSensitive } from './lib/common/torrent-utils.js'

const CACHE_MAX_AGE = parseInt(process.env.CACHE_MAX_AGE) || 60 * 60 // 1 hour (like Torrentio)
const STALE_REVALIDATE_AGE = 4 * 60 * 60 // 4 hours (like Torrentio)
const STALE_ERROR_AGE = 7 * 24 * 60 * 60 // 7 days (like Torrentio)
// httpstreaming links are resolved lazily (the client hits /resolve at play time),
// so a short positive client cache is safe and avoids a full provider search on
// every Stremio open. Env value is milliseconds; Cache-Control max-age is seconds.
const STREAM_RESPONSE_CACHE_MAX_AGE_MS = parseInt(process.env.STREAM_RESPONSE_CACHE_MAX_AGE || '', 10)
const STREAM_RESPONSE_CACHE_MAX_AGE = Math.round(
    (Number.isFinite(STREAM_RESPONSE_CACHE_MAX_AGE_MS) && STREAM_RESPONSE_CACHE_MAX_AGE_MS > 0
        ? STREAM_RESPONSE_CACHE_MAX_AGE_MS
        : 60000) / 1000
)

const builder = new addonBuilder(getManifest())

builder.defineCatalogHandler((args) => {
    // Check if the catalog should be disabled
    if (args.id === 'SKIP_CATALOG') {
        console.log('[CATALOG-HANDLER] Catalog display is skipped.');
        return Promise.resolve({ metas: [] });
    }
    return new Promise((resolve, reject) => {
        const debugArgs = structuredClone(args)
        if (args.config?.DebridApiKey)
            debugArgs.config.DebridApiKey = '*'.repeat(args.config.DebridApiKey.length)
        if (args.config?.DebridServices && Array.isArray(args.config.DebridServices)) {
            debugArgs.config.DebridServices = args.config.DebridServices.map(s => ({
                provider: s.provider,
                apiKey: s.apiKey ? '*'.repeat(s.apiKey.length) : ''
            }))
        }
        console.log("[CATALOG-HANDLER] ========== CATALOG REQUEST START ==========")
        console.log("[CATALOG-HANDLER] Request for catalog with args: " + JSON.stringify(debugArgs))
        console.log("[CATALOG-HANDLER] Catalog ID:", args.id)
        console.log("[CATALOG-HANDLER] Catalog Type:", args.type)
        console.log("[CATALOG-HANDLER] Has config?", !!args.config)
        console.log("[CATALOG-HANDLER] Config has DebridServices?", !!(args.config?.DebridServices))
        console.log("[CATALOG-HANDLER] DebridServices:", args.config?.DebridServices?.map(s => s.provider))

        const hasValidConfig = (
            (args.config?.DebridServices && Array.isArray(args.config.DebridServices) && args.config.DebridServices.length > 0) ||
            (args.config?.DebridProvider && args.config?.DebridApiKey) ||
            args.config?.DebridLinkApiKey
        )

        if (!hasValidConfig) {
            reject(new Error('Invalid Debrid configuration: Missing configs'))
            return
        }

        // Check if this is a downloads catalog request
        const isDownloadsCatalog = args.id.endsWith('-downloads') || args.id === 'all-downloads';

        console.log('[CATALOG] Request received:', {
            catalogId: args.id,
            isDownloadsCatalog,
            type: args.type,
            hasExtra: !!args.extra
        });

        if (isDownloadsCatalog) {
            // Handle personal downloads catalog
            let serviceProvider = null;

            // Extract service name from catalog ID (e.g., "realdebrid-downloads" -> "realdebrid")
            if (args.id !== 'all-downloads') {
                serviceProvider = args.id.replace('-downloads', '');
            }

            console.log(`[CATALOG] Fetching personal downloads for service: ${serviceProvider || 'all'}`);

            CatalogProvider.listPersonalDownloads(args.config, serviceProvider, args.type)
                .then(metas => {
                    console.log(`[CATALOG-HANDLER] ========== CATALOG RESPONSE ==========`)
                    console.log(`[CATALOG-HANDLER] Response metas for ${args.id}: ${metas.length} items`)
                    if (metas.length > 0) {
                        console.log(`[CATALOG-HANDLER] Sample meta:`, JSON.stringify(metas[0]).substring(0, 200))
                    }
                    console.log(`[CATALOG-HANDLER] ========== CATALOG REQUEST END ==========`)
                    resolve({
                        metas,
                        ...enrichCacheParams(metas && metas.length > 0)
                    })
                })
                .catch(err => {
                    console.error(`[CATALOG-HANDLER] ========== CATALOG ERROR ==========`)
                    console.error(`[CATALOG-HANDLER] Error fetching personal downloads: ${err.message}`)
                    console.error(`[CATALOG-HANDLER] Stack trace:`, err.stack)
                    console.error(`[CATALOG-HANDLER] ========== CATALOG REQUEST END ==========`)
                    reject(err)
                })
        } else if (args.id == 'debridsearch') {
            // Request to Debrid Search
            // Search catalog request
            if (args.extra.search) {
                CatalogProvider.searchTorrents(args.config, args.extra.search)
                    .then(metas => {
                        console.log("Response metas: " + JSON.stringify(metas))
                        resolve({
                            metas,
                            ...enrichCacheParams(metas && metas.length > 0)
                        })
                    })
                    .catch(err => {
                        console.error(`[CATALOG-HANDLER] Error in searchTorrents: ${err.message}`)
                        reject(err)
                    })
            } else {
                // Standard catalog request
                CatalogProvider.listTorrents(args.config, args.extra.skip, args.type)
                    .then(metas => {
                        console.log("Response metas: " + JSON.stringify(metas))
                        resolve({
                            metas,
                            ...enrichCacheParams(metas && metas.length > 0)
                        })
                    })
                    .catch(err => {
                        console.error(`[CATALOG-HANDLER] Error in listTorrents: ${err.message}`)
                        reject(err)
                    })
            }
        } else {
            // For any other catalog requests, return an empty catalog instead of rejecting
            console.log(`[CATALOG-HANDLER] Unknown catalog ID: ${args.id}. Returning empty catalog.`);
            resolve({
                metas: [],
                ...enrichCacheParams(false)
            })
        }
    })
})


// Docs: https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/requests/defineStreamHandler.md
builder.defineStreamHandler(args => {
    return new Promise((resolve, reject) => {
        if (!args.id.match(/tt\d+/i)) {
            resolve({ streams: [], ...enrichCacheParams(false) })
            return
        }

        const debugArgs = structuredClone(args)
        if (args.config?.DebridApiKey)
            debugArgs.config.DebridApiKey = '*'.repeat(args.config.DebridApiKey.length)
        if (args.config?.DebridServices && Array.isArray(args.config.DebridServices)) {
            debugArgs.config.DebridServices = args.config.DebridServices.map(s => ({
                provider: s.provider,
                apiKey: s.apiKey ? '*'.repeat(s.apiKey.length) : ''
            }))
        }
        console.log("Request for streams with args: " + JSON.stringify(debugArgs))

        switch (args.type) {
            case 'movie':
                StreamProvider.getMovieStreams(args.config, args.type, args.id)
                    .then(async streams => {
                        const keysToObfuscate = [
                            args.config?.DebridApiKey,
                            ...(Array.isArray(args.config?.DebridServices) ? args.config.DebridServices.map(s => s.apiKey) : [])
                        ].filter(Boolean);
                        console.log("Response streams: " + obfuscateSensitive(JSON.stringify(streams), keysToObfuscate))
                        resolve(await buildStreamResponse(streams, args.config))
                    })
                    .catch(err => reject(err))
                break
            case 'series':
                StreamProvider.getSeriesStreams(args.config, args.type, args.id)
                    .then(async streams => {
                        const keysToObfuscate = [
                            args.config?.DebridApiKey,
                            ...(Array.isArray(args.config?.DebridServices) ? args.config.DebridServices.map(s => s.apiKey) : [])
                        ].filter(Boolean);
                        console.log("Response streams: " + obfuscateSensitive(JSON.stringify(streams), keysToObfuscate))
                        resolve(await buildStreamResponse(streams, args.config))
                    })
                    .catch(err => reject(err))
                break
            default:
                resolve({ streams: [], ...enrichCacheParams(false, args.config) })
                break
        }
    })
})

/**
 * Builds the stream response payload and matching cache headers.
 */
async function buildStreamResponse(streams, config = {}) {
    const hasResults = Array.isArray(streams) && streams.length > 0
    return {
        streams: streams || [],
        ...enrichCacheParams(hasResults, config)
    }
}

function isHttpStreamingConfig(config = {}) {
    if (String(config?.DebridProvider || '').toLowerCase() === 'httpstreaming') {
        return true;
    }

    if (!Array.isArray(config?.DebridServices)) {
        return false;
    }

    return config.DebridServices.some(service => String(service?.provider || '').toLowerCase() === 'httpstreaming');
}

function enrichCacheParams(hasResults = true, config = {}) {
    // Don't cache empty results - allows Cloudflare to fetch fresh data on next request
    if (!hasResults) {
        return {
            cacheMaxAge: 0,
            staleRevalidate: 0,
            staleError: 0
        }
    }
    const cacheMaxAge = isHttpStreamingConfig(config) ? STREAM_RESPONSE_CACHE_MAX_AGE : CACHE_MAX_AGE
    return {
        cacheMaxAge,
        staleRevalidate: STALE_REVALIDATE_AGE,
        staleError: STALE_ERROR_AGE
    }
}

export default builder.getInterface()
