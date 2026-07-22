/**
 * MkvBase HTTP Streams
 * mkvbase.site is a link-search index (Next.js), not a hosting site: /api/links
 * returns a flat list of {title, url} pointing straight at third-party hosts
 * (hubcloud, gdflix, ...) — there's no separate "detail page" to crawl like the
 * WordPress-theme providers. Each search hit is already a distinct quality/release
 * candidate, so we go straight from search results to extraction.
 */

import crypto from 'crypto';
import Cinemeta from '../../../util/cinemeta.js';
import { renderLanguageFlags, detectLanguagesFromTitle } from '../../../util/language-mapping.js';
import {
    removeYear,
    generateAlternativeQueries,
    containsWords,
    getResolutionFromName,
    formatSize
} from '../../utils/parsing.js';
import { extractFileName, sizeToBytes } from '../../../common/torrent-utils.js';
import { encodeUrlForStreaming } from '../../utils/encoding.js';
import {
    isLazyLoadEnabled,
    createPreviewStream,
    formatPreviewStreams
} from '../../utils/preview-mode.js';
import { processExtractorLinkWithAwait } from '../4khdhub/extraction.js';
import { resolveHttpStreamUrl } from '../../resolvers/http-resolver.js';
import PostgresCache from '../../../util/postgres-cache.js';
import { searchMkvBase } from './search.js';

const PROVIDER = 'MkvBase';
const MAX_CANDIDATES = parseInt(process.env.MKVBASE_MAX_CANDIDATES, 10) || 10;
// The shared hubcloud/gdflix extractor (4khdhub/extraction.js) can wedge indefinitely
// against a Cloudflare-challenged host when its FlareSolverr session bookkeeping gets
// stuck (observed against hubcloud.foo) — its own internal timeouts don't always fire.
// Race each candidate against a hard local timeout so one stuck link can't stall the
// whole provider (or, when lazy-load is off, the request that's waiting on it).
const EXTRACTION_TIMEOUT_MS = parseInt(process.env.MKVBASE_EXTRACTION_TIMEOUT_MS, 10) || 20000;

function withTimeout(promise, ms, label) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms))
    ]);
}

// Lazy-load mode never extracts a candidate's page, so its preview stream has no
// size — but once ANY search (this provider's non-lazy mode, or a background
// enrichment pass below) does extract it, the result is stable (mkvbase entries are
// static uploads, not re-encoded), so persist it once and reuse it on every future
// search instead of re-extracting. Reuses the same Postgres-backed cache table other
// providers use for torrent metadata (service+hash keyed; size/fileName are generic
// columns, not torrent-specific despite the "magnet" naming).
const SIZE_CACHE_SERVICE = 'mkvbase-meta';
const SIZE_CACHE_TTL_MS = parseInt(process.env.MKVBASE_SIZE_CACHE_TTL_MS, 10) || 30 * 24 * 60 * 60 * 1000; // 30 days
// How many uncached candidates to enrich per search call. Since enrichment is now
// awaited (see enrichSizeNow) rather than fire-and-forget, this call only ever
// happens on a genuine cache miss — every candidate left un-enriched here stays
// size:null in the caller's 24h search-results cache, not just until the next
// search. Default to MAX_CANDIDATES (i.e. don't cap) since the enrichments run in
// parallel — the wall-clock cost is one slow candidate's timeout, not N of them.
const MAX_BACKGROUND_ENRICH = parseInt(process.env.MKVBASE_MAX_BACKGROUND_ENRICH, 10) || MAX_CANDIDATES;
// In-flight guard (per worker) so concurrent requests for the same title don't both
// kick off a background extraction for the same URL.
const enrichmentInFlight = new Set();

function hashUrl(url) {
    return crypto.createHash('sha256').update(url).digest('hex');
}

async function getCachedMeta(url) {
    try {
        const record = await PostgresCache.getCachedRecord(SIZE_CACHE_SERVICE, hashUrl(url));
        if (record?.size) {
            return { size: formatSize(record.size), fileName: record.fileName || null };
        }
    } catch {
        // Best-effort — a cache miss/error just means we show no size, same as before.
    }
    return null;
}

function cacheMeta(url, { size, fileName } = {}) {
    const bytes = typeof size === 'number' ? size : sizeToBytes(size || '');
    if (!bytes) return;
    PostgresCache.upsertCachedMagnet({
        service: SIZE_CACHE_SERVICE,
        hash: hashUrl(url),
        size: bytes,
        fileName: fileName || null
    }, { ttlMs: SIZE_CACHE_TTL_MS }).catch(() => {});
}

// This search's returned preview streams are exactly what gets frozen into the
// caller's 24h search-results cache (getCachedTorrents in stream-provider.js) —
// getMkvBaseStreams only ever runs on a cache MISS, so whatever size we return
// *this call* is what every user sees for this title for the next day, not just
// until the next search. A fire-and-forget background enrichment therefore never
// helps: it finishes a few seconds after the response — and the cache — is already
// written. So this is awaited, with a short bound (much tighter than the general
// extraction timeout) so a slow/stuck candidate can't drag out the whole search;
// candidates that don't make it back in time still return size: null for this
// round, same as before, but the cache write below means the count of those
// shrinks over time as titles get searched again.
const INLINE_ENRICH_TIMEOUT_MS = parseInt(process.env.MKVBASE_INLINE_ENRICH_TIMEOUT_MS, 10) || 4000;

async function enrichSizeNow(entry) {
    const key = hashUrl(entry.url);
    if (enrichmentInFlight.has(key)) return null;
    enrichmentInFlight.add(key);

    try {
        const extracted = await withTimeout(processExtractorLinkWithAwait(entry.url, 2), INLINE_ENRICH_TIMEOUT_MS, `Size enrichment for ${entry.url}`);
        const best = extracted?.find(r => r?.size) || null;
        if (!best) return null;
        cacheMeta(entry.url, { size: best.size, fileName: extractFileName(best.title || best.name || entry.title) });
        return { size: formatSize(sizeToBytes(best.size)), fileName: null };
    } catch (err) {
        console.log(`[${PROVIDER}] Size enrichment failed for ${entry.url}: ${err.message}`);
        return null;
    } finally {
        enrichmentInFlight.delete(key);
    }
}

// Hosts mkvbase results resolve through that the shared extractor/resolver pipeline
// (processExtractorLinkWithAwait / resolveHttpStreamUrl) already understands.
// gdflix/gdlink/vcloud excluded: gdflix.io now requires a login before showing any
// download button (verified directly — every file page redirects to new3.gdflix.io
// and shows only "Login" + a Telegram-bot link, no direct/hubcloud button at all),
// so the shared GDFlix/VCloud extractor 404s on every single one right now. Re-add
// once that extractor gains auth support; until then these just dead-end at play time.
const SUPPORTED_HOST_HINTS = ['hubcloud', 'hubdrive', 'hubcdn', 'pixeldrain', 'driveseed', 'driveleech'];

function isSupportedHostUrl(url = '') {
    const lower = url.toLowerCase();
    return SUPPORTED_HOST_HINTS.some(host => lower.includes(host));
}

function extractYearFromTitle(title = '') {
    const match = title.match(/\b(19|20)\d{2}\b/);
    return match ? parseInt(match[0], 10) : null;
}

// Archives (zip/rar/7z) show up regularly as "season pack" uploads — a single HTTP
// hoster link can only ever be one file, so a real multi-episode bundle is always an
// archive, never a playable video. Stremio can't stream a zip at all, so these must
// never be returned as a candidate, for movies or series alike — not filtered
// conditionally on season/episode match, filtered out unconditionally.
const ARCHIVE_EXTENSION_PATTERN = /\.(zip|rar|7z|tar|gz)\b/i;
function isArchiveFile(title = '') {
    return ARCHIVE_EXTENSION_PATTERN.test(title);
}

// mkvbase titles carry no separate season/episode metadata (unlike the WordPress
// providers' quality headings) — pull season/episode straight out of the raw title.
function classifySeriesEntry(title = '') {
    const seMatch = title.match(/\bS0*(\d{1,2})[.\s_-]*E0*(\d{1,3})\b/i);
    if (seMatch) {
        return { season: parseInt(seMatch[1], 10), episode: parseInt(seMatch[2], 10), isPack: false };
    }
    const seasonMatch = title.match(/\bSeason\s*0*(\d{1,2})\b/i) || title.match(/\bS0*(\d{1,2})\b/i);
    if (seasonMatch) {
        return { season: parseInt(seasonMatch[1], 10), episode: null, isPack: true };
    }
    return { season: null, episode: null, isPack: false };
}

function filterSeriesResults(results, season, episode) {
    const requestedSeason = season ? parseInt(season, 10) : null;
    const requestedEpisode = episode ? parseInt(episode, 10) : null;

    return results.filter(entry => {
        if (isArchiveFile(entry.title)) return false;

        const info = classifySeriesEntry(entry.title);
        // No season signal at all in the title — too risky to hand out for a series request.
        if (info.season === null) return false;
        if (requestedSeason && info.season !== requestedSeason) return false;
        // A single HTTP-hoster URL can only ever be one file, so a non-archive "pack"
        // (isPack, no explicit episode number) doesn't actually make sense as a claim
        // to contain a whole season — require an exact episode match, no exceptions.
        if (requestedEpisode && info.episode !== requestedEpisode) return false;
        return true;
    });
}

/**
 * Build a Stremio stream object from an extracted direct link.
 */
function buildStream(result, entry) {
    if (!result?.url) return null;

    const labelBase = entry.title || result.title || result.name || '';
    const qualityLabel = getResolutionFromName(labelBase) || 'HTTP';
    const resLabel = qualityLabel === '2160p' ? '4k' : qualityLabel;
    const languages = detectLanguagesFromTitle(labelBase);
    const languageFlags = renderLanguageFlags(languages);
    const title = `${labelBase}${languageFlags}\n${PROVIDER}`;
    const fileName = extractFileName(labelBase);
    const behaviorHints = { bingeGroup: 'mkvbase-http' };
    if (fileName) behaviorHints.fileName = fileName;

    return {
        name: `[HS+] Sootio\n${resLabel}`,
        title,
        url: encodeUrlForStreaming(result.url),
        resolution: resLabel,
        languages,
        behaviorHints,
        httpProvider: PROVIDER
    };
}

export async function getMkvBaseStreams(tmdbId, type, season = null, episode = null, config = {}, prefetchedMeta = null) {
    try {
        console.log(`[${PROVIDER}] Starting search for ${tmdbId} (${type}${season ? ` S${season}` : ''}${episode ? `E${episode}` : ''})`);

        let meta = prefetchedMeta;
        if (!meta) {
            meta = await Cinemeta.getMeta(type, tmdbId);
        }

        if (!meta?.name) {
            console.log(`[${PROVIDER}] Missing metadata for ${tmdbId}`);
            return [];
        }

        const queries = Array.from(new Set([
            meta.name,
            removeYear(meta.name),
            ...generateAlternativeQueries(meta.name, meta.original_title)
        ].filter(Boolean)));

        console.log(`[${PROVIDER}] Searching with ${queries.length} queries:`, queries);
        const searchResponses = await Promise.all(queries.map(q => searchMkvBase(q)));

        const byId = new Map();
        for (const results of searchResponses) {
            for (const result of results) {
                if (result?.id != null && !byId.has(result.id)) {
                    byId.set(result.id, result);
                }
            }
        }
        let candidates = Array.from(byId.values());
        console.log(`[${PROVIDER}] Found ${candidates.length} unique raw results for "${meta.name}"`);

        if (candidates.length === 0) {
            return [];
        }

        // Site search is already fuzzy-matched server-side, but guard against
        // unrelated hits (shared single word, etc.), obvious year mismatches, and
        // archive files (zip/rar — never playable by Stremio, movie packs included).
        candidates = candidates.filter(entry => {
            if (isArchiveFile(entry.title)) return false;
            if (!containsWords(entry.title, meta.name)) return false;
            const entryYear = extractYearFromTitle(entry.title);
            if (entryYear && meta.year && Math.abs(entryYear - meta.year) > 1) return false;
            return true;
        });

        // Only keep links the shared extraction/resolver pipeline actually knows how to
        // follow — mkvbase indexes a long tail of hosts, most of which we don't support.
        candidates = candidates.filter(entry => isSupportedHostUrl(entry.url));

        if (type === 'series') {
            const beforeCount = candidates.length;
            candidates = filterSeriesResults(candidates, season, episode);
            console.log(`[${PROVIDER}] Series filtering reduced entries ${beforeCount} -> ${candidates.length} for S${season ?? '?'}E${episode ?? '?'}`);
        }

        if (candidates.length === 0) {
            console.log(`[${PROVIDER}] No relevant results for ${meta.name}`);
            return [];
        }

        // Newest first, capped — avoid hammering extraction on a long tail of duplicate qualities.
        candidates.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
        candidates = candidates.slice(0, MAX_CANDIDATES);

        if (isLazyLoadEnabled()) {
            console.log(`[${PROVIDER}] Lazy-load: returning ${candidates.length} preview streams`);
            let inlineEnrichBudget = MAX_BACKGROUND_ENRICH;
            const previewStreams = await Promise.all(candidates.map(async entry => {
                let meta = await getCachedMeta(entry.url);
                if (!meta && inlineEnrichBudget > 0) {
                    inlineEnrichBudget -= 1;
                    meta = await enrichSizeNow(entry);
                }
                return createPreviewStream({
                    url: entry.url,
                    label: entry.title,
                    provider: PROVIDER,
                    size: meta?.size || null,
                    languages: detectLanguagesFromTitle(entry.title)
                });
            }));
            return formatPreviewStreams(previewStreams, encodeUrlForStreaming, renderLanguageFlags);
        }

        const streamPromises = candidates.map(async (entry) => {
            try {
                const extracted = await withTimeout(
                    processExtractorLinkWithAwait(entry.url, 2),
                    EXTRACTION_TIMEOUT_MS,
                    `Extraction of ${entry.url}`
                );
                if (extracted?.length) {
                    const best = extracted.find(r => r?.size);
                    if (best) cacheMeta(entry.url, { size: best.size, fileName: extractFileName(best.title || best.name || entry.title) });
                    return extracted.map(r => buildStream(r, entry)).filter(Boolean);
                }

                console.log(`[${PROVIDER}] No extractor match, trying resolver fallback: ${entry.url}`);
                const resolvedUrl = await withTimeout(
                    resolveHttpStreamUrl(entry.url),
                    EXTRACTION_TIMEOUT_MS,
                    `Resolver fallback for ${entry.url}`
                );
                if (!resolvedUrl) {
                    console.log(`[${PROVIDER}] Resolver fallback failed for ${entry.url}`);
                    return [];
                }
                return [buildStream({ url: resolvedUrl }, entry)].filter(Boolean);
            } catch (err) {
                console.log(`[${PROVIDER}] Extraction failed for ${entry.url}: ${err.message}`);
                return [];
            }
        });

        const resolved = (await Promise.all(streamPromises)).flat().filter(Boolean);

        const seen = new Set();
        const streams = [];
        for (const stream of resolved) {
            if (!stream.url || seen.has(stream.url)) continue;
            seen.add(stream.url);
            streams.push(stream);
        }

        console.log(`[${PROVIDER}] Returning ${streams.length} streams`);
        return streams;
    } catch (err) {
        console.error(`[${PROVIDER}] Unexpected error: ${err.message}`);
        return [];
    }
}
