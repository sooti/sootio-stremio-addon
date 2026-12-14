/**
 * MKVDrama HTTP Streams
 *
 * Scrapes mkvdrama.top (WordPress) for a title, reads its `.soraddlx` download blocks,
 * and emits preview streams whose links (OUO short links) are resolved on click by the
 * shared HTTP resolver. The resolver already knows the OUO -> viewcrate -> pixeldrain
 * chain, so this provider only has to find and label the shortlinks.
 */

import Cinemeta from '../../../util/cinemeta.js';
import { detectLanguagesFromTitle, renderLanguageFlags } from '../../../util/language-mapping.js';
import {
    removeYear,
    generateAlternativeQueries,
    getSortedMatches,
    getResolutionFromName
} from '../../utils/parsing.js';
import { encodeUrlForStreaming } from '../../utils/encoding.js';
import { createPreviewStream, formatPreviewStreams } from '../../utils/preview-mode.js';
import { scrapeMkvDramaSearch, loadMkvDramaContent } from './search.js';

const PROVIDER = 'MkvDrama';
const MAX_QUERY_VARIANTS = Math.max(1, parseInt(process.env.MKVDRAMA_MAX_QUERY_VARIANTS || '3', 10) || 3);
const MAX_CONTENT_CANDIDATES = Math.max(1, parseInt(process.env.MKVDRAMA_MAX_CONTENT_CANDIDATES || '2', 10) || 2);
const MAX_PREVIEW_STREAMS = Math.max(1, parseInt(process.env.MAX_MKVDRAMA_PREVIEW_LINKS || '20', 10) || 20);
const ASIAN_ONLY = process.env.MKVDRAMA_ASIAN_ONLY !== 'false';

// The catalog is Asian dramas/movies only, so searching it for a Western title always
// burns a proxied request and returns nothing. When the metadata tells us the title is
// non-Asian, skip; when it tells us nothing, run and let the site decide.
function looksAsian(meta = {}) {
    const haystack = [
        meta.original_language,
        meta.originalLanguage,
        meta.language,
        meta.primaryCountry,
        meta.country,
        Array.isArray(meta.countries) ? meta.countries.join(' ') : meta.countries,
        Array.isArray(meta.original_countries) ? meta.original_countries.join(' ') : meta.original_countries
    ].filter(Boolean).join(' ').toLowerCase();
    if (!haystack.trim()) return true;
    return /\b(ko|ja|zh|th|tl|hi|ta|te|ml|kn|bn|id|vi|ph|kr|jp|cn|hk|tw|korea|japan|china|thai|india|philippines|taiwan|indonesia|vietnam)\b/.test(haystack);
}

function buildQueries(meta = {}) {
    const title = String(meta.name || '').trim();
    const original = String(meta.original_title || meta.originalTitle || '').trim();
    const queries = [];

    const push = (value) => {
        const clean = String(value || '').replace(/\s+/g, ' ').trim();
        if (!clean) return;
        if (!queries.some(existing => existing.toLowerCase() === clean.toLowerCase())) {
            queries.push(clean);
        }
    };

    push(title);
    if (original) push(original);

    const withoutYear = removeYear(title);
    if (withoutYear && withoutYear !== title) push(withoutYear);

    try {
        for (const alt of generateAlternativeQueries(title, original || null)) push(alt);
    } catch {
        // generateAlternativeQueries is best-effort
    }

    return queries.slice(0, MAX_QUERY_VARIANTS);
}

function parseEpisodeRange(text = '') {
    const value = String(text || '').toUpperCase();

    // S01E01-S01E04 / S01E01-04
    let match = value.match(/S(\d{1,2})E(\d{1,3})\s*[-–]\s*(?:S\d{1,2})?E?(\d{1,3})/);
    if (match) {
        return { start: parseInt(match[2], 10), end: parseInt(match[3], 10) };
    }
    // E01-E04 / E01-04
    match = value.match(/\bE(\d{1,3})\s*[-–]\s*E?(\d{1,3})\b/);
    if (match) {
        return { start: parseInt(match[1], 10), end: parseInt(match[2], 10) };
    }
    // Single E01
    match = value.match(/\bE(\d{1,3})\b/);
    if (match) {
        const episode = parseInt(match[1], 10);
        return { start: episode, end: episode };
    }
    return null;
}

function selectEpisodeLinks(links, season, episode) {
    const episodeNumber = parseInt(episode, 10);
    if (!episodeNumber) return links;

    const annotated = links.map(entry => {
        const range = parseEpisodeRange(`${entry.label} ${entry.linkText}`);
        return { ...entry, episodeStart: range?.start ?? null, episodeEnd: range?.end ?? null };
    });

    const withEpisodeInfo = annotated.filter(entry => entry.episodeStart !== null);
    // Older/newer site layouts sometimes only expose one pack link per resolution with no
    // episode label. Returning nothing there is strictly worse for the user than returning
    // the pack for the requested episode, so fall back to the unfiltered list.
    if (withEpisodeInfo.length === 0) return annotated;

    const exact = withEpisodeInfo.filter(entry =>
        entry.episodeStart === episodeNumber && entry.episodeEnd === episodeNumber
    );
    if (exact.length) return exact;

    const ranged = withEpisodeInfo.filter(entry =>
        episodeNumber >= entry.episodeStart && episodeNumber <= entry.episodeEnd
    );
    if (ranged.length) return ranged;

    return [];
}

function hostLabel(host = '') {
    const lower = String(host || '').toLowerCase();
    if (lower.includes('ouo') || lower.includes('oii.la')) return 'OUO';
    if (lower.includes('pixeldrain')) return 'Pixeldrain';
    if (lower.includes('viewcrate')) return 'Viewcrate';
    if (lower.includes('filecrypt')) return 'Filecrypt';
    return host ? host.replace(/^www\./i, '') : 'Download';
}

function buildHintedUrl(link, episodeKey, password = null) {
    const params = new URLSearchParams();
    if (episodeKey) params.set('ep', episodeKey);
    const quality = normalizeQuality(link.quality);
    if (quality && quality !== 'other') params.set('res', quality);
    // link.host is the shortlink/container host (e.g. ouo.io), not the final file host.
    // Passing it as hints.host makes ViewCrate filtering look for an "ouo.io" candidate,
    // fail, and fall back to the first file in the container (S01E01). Only forward a
    // hint when the link already points at a real file host.
    const rawHost = String(link.host || '').toLowerCase();
    const isShortlinkOrContainer = /(ouo\.io|ouo\.press|oii\.la|exe\.io|exeygo\.com|viewcrate\.|filecrypt\.)/.test(rawHost);
    if (rawHost && !isShortlinkOrContainer) params.set('host', link.host);
    if (password) params.set('pwd', password);
    const suffix = params.toString();
    return suffix ? `${link.url}#${suffix}` : link.url;
}

// Honest synthesized filename from title/range/quality; never derived from the display
// label (which carries no file extension). Sanitize characters unsafe in paths.
function buildFileName(title, rangeLabel, quality) {
    const cleanTitle = String(title || '').replace(/[\/\\:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleanTitle) return null;
    const parts = [cleanTitle, rangeLabel, quality && quality !== 'other' ? quality : ''].filter(Boolean);
    return `${parts.join(' ').replace(/[\/\\:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim()}.mkv`;
}

function normalizeQuality(quality = '') {
    const raw = String(quality || '').trim();
    // .net labels one block "1080pHD" (and "2160p" for 4K) — strip the suffix before
    // asking the shared resolver so the stream lands in the right quality bucket.
    const cleaned = raw.replace(/\s*hd$/i, '');
    if (cleaned && cleaned !== 'other') {
        const direct = getResolutionFromName(cleaned);
        if (direct !== 'other') return direct;
    }
    const bare = cleaned.match(/\b(2160|1080|720|540|480)\b/);
    if (bare) return `${bare[1]}p`;
    return 'other';
}

export async function getMkvDramaStreams(tmdbId, type, season = null, episode = null, config = {}, prefetchedMeta = null) {
    try {
        let meta = prefetchedMeta;
        if (!meta) {
            meta = await Cinemeta.getMeta(type, tmdbId);
        }
        if (!meta?.name) {
            console.log(`[${PROVIDER}] No metadata for ${tmdbId}`);
            return [];
        }

        if (ASIAN_ONLY && !looksAsian(meta)) {
            console.log(`[${PROVIDER}] Skipping non-Asian title "${meta.name}" (MKVDRAMA_ASIAN_ONLY)`);
            return [];
        }

        const queries = buildQueries(meta);
        if (queries.length === 0) return [];

        console.log(`[${PROVIDER}] Searching ${queries.length} variant(s) for "${meta.name}"`);

        const collected = [];
        const seen = new Set();
        for (const query of queries) {
            const results = await scrapeMkvDramaSearch(query);
            for (const result of results) {
                if (!result?.url || seen.has(result.url)) continue;
                seen.add(result.url);
                collected.push(result);
            }
            // A high-confidence hit for one variant is enough; extra variants only add
            // search latency against a rate-limited host.
            if (results.length > 0) {
                const top = getSortedMatches(results, meta.name);
                if (top[0]?.score >= 50) break;
            }
        }

        if (collected.length === 0) {
            console.log(`[${PROVIDER}] No search results for "${meta.name}"`);
            return [];
        }

        const matches = getSortedMatches(collected, meta.name);
        const candidates = matches.filter(match => match?.url).slice(0, MAX_CONTENT_CANDIDATES);
        if (candidates.length === 0) {
            console.log(`[${PROVIDER}] No suitable match for "${meta.name}"`);
            return [];
        }

        const loaded = await Promise.all(candidates.map(candidate =>
            loadMkvDramaContent(candidate.url, { title: candidate.title || meta.name })
                .then(content => ({ candidate, content }))
                .catch(err => {
                    console.log(`[${PROVIDER}] Failed to load ${candidate.url}: ${err.message}`);
                    return null;
                })
        ));

        const hit = loaded.find(entry => entry?.content?.downloadLinks?.length > 0);
        if (!hit) {
            console.log(`[${PROVIDER}] No download links on ${candidates.length} candidate page(s)`);
            return [];
        }

        const isSeries = type === 'series' || type === 'tv';
        const episodeNumber = parseInt(episode, 10) || null;
        const range = hit.content.episodeRange || null;

        let links = hit.content.downloadLinks;
        if (isSeries && episodeNumber) {
            links = selectEpisodeLinks(links, season, episode);
        }
        if (links.length === 0) {
            console.log(`[${PROVIDER}] No usable links for ${type} S${season || '?'}E${episode || '?'}`);
            return [];
        }

        // mkvdrama.net publishes a cumulative range per title ("Episode 01 - 14"); it is the
        // only trustworthy statement about which episodes a link actually contains. Use it
        // (when present) instead of guessing from labels. A request outside the range would
        // be a lie, so drop the streams rather than claim an episode the pack cannot hold.
        if (isSeries && episodeNumber && range) {
            if (episodeNumber < range.start || episodeNumber > range.end) {
                console.log(`[${PROVIDER}] E${episodeNumber} outside available range E${range.start}-E${range.end} for "${hit.content.title || meta.name}"`);
                return [];
            }
        }

        const pad = value => String(value).padStart(2, '0');
        const rangeLabel = range
            ? (range.start === range.end ? ` E${pad(range.start)}` : ` E${pad(range.start)}-E${pad(range.end)}`)
            : (isSeries ? ' Pack' : '');

        // Claim an episode only when the page tells us it is in the pack (range) or the link
        // text itself names one; otherwise the label stays a pack and no `ep=` hint is sent.
        const hasEpisodeMarkers = links.some(link =>
            /\bS\d{1,2}E\d{1,3}\b|\bE\d{1,3}\b/i.test(`${link.label} ${link.linkText}`)
        );
        const episodeKey = isSeries && episodeNumber && season && (range || hasEpisodeMarkers)
            ? `S${pad(season)}E${pad(episodeNumber)}`
            : null;

        const languages = detectLanguagesFromTitle(hit.content.title || meta.name || '');
        const contentTitle = String(hit.content.title || '').trim();
        const titleForDisplay = String(contentTitle || meta.name || '').replace(/\s+/g, ' ').trim();
        const rangeLabelTrimmed = rangeLabel.trim();
        // Playback resolves to the requested episode inside the ViewCrate container, so the
        // row leads with the requested episode (or the pack range only when no episode hint
        // is available) instead of the page-wide range for every episode.
        const episodeLabel = episodeKey
            || rangeLabelTrimmed
            || (isSeries ? 'Pack' : '');
        const previews = [];
        const previewFileNames = [];
        const seenQualities = new Set();

        for (const link of links) {
            const quality = normalizeQuality(link.quality);
            // One row per normalized quality: "1080p" and "1080pHD" blocks both collapse to
            // 1080p and previously produced identical duplicate rows. Keep the first emitted
            // (already ranked by host priority in search.js).
            const dedupeKey = quality;
            if (seenQualities.has(dedupeKey)) continue;
            seenQualities.add(dedupeKey);

            const hintedUrl = buildHintedUrl(link, episodeKey, hit.content.password);
            const qualityLabel = quality && quality !== 'other' ? quality : 'Download';
            const label = [titleForDisplay, episodeLabel, qualityLabel, `[${hostLabel(link.host)}]`]
                .filter(Boolean)
                .join(' ');

            const preview = createPreviewStream({
                url: hintedUrl,
                label,
                provider: PROVIDER,
                languages
            });
            if (quality && quality !== 'other') {
                preview.quality = quality === '2160p' ? '4k' : quality;
            }
            previews.push(preview);
            previewFileNames.push(buildFileName(titleForDisplay, episodeLabel, quality));
            if (previews.length >= MAX_PREVIEW_STREAMS) break;
        }

        if (previews.length === 0) {
            console.log(`[${PROVIDER}] No preview streams built`);
            return [];
        }

        const streams = formatPreviewStreams(previews, encodeUrlForStreaming, renderLanguageFlags)
            .map((stream, index) => {
                const behaviorHints = {
                    ...stream.behaviorHints,
                    bingeGroup: 'mkvdrama-streams'
                };
                const fileName = previewFileNames[index];
                if (fileName) {
                    behaviorHints.fileName = fileName;
                } else {
                    delete behaviorHints.fileName;
                }
                return {
                    ...stream,
                    httpProvider: PROVIDER,
                    behaviorHints
                };
            });

        console.log(`[${PROVIDER}] Returning ${streams.length} stream(s) for "${hit.content.title || meta.name}"`);
        return streams;
    } catch (error) {
        console.log(`[${PROVIDER}] Error getting streams: ${error.message}`);
        return [];
    }
}
