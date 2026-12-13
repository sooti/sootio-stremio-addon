/**
 * Internet Archive Streams
 * Builds HTTP streams from archive.org item file manifests. `archive.org/download/...`
 * URLs are already plain Range-capable direct links (302 -> iaXXXXXX node, 206 on the
 * node), so there is no hoster extraction — just fast validation at resolve time
 * (see the archive.org branch in lib/http-streams/resolvers/http-resolver.js).
 */

import Cinemeta from '../../../util/cinemeta.js';
import { detectLanguagesFromTitle, renderLanguageFlags } from '../../../util/language-mapping.js';
import { formatSize, getResolutionFromName, generateAlternativeQueries, removeYear } from '../../utils/parsing.js';
import { encodeUrlForStreaming } from '../../utils/encoding.js';
import { createPreviewStream, formatPreviewStreams } from '../../utils/preview-mode.js';
import { scrapeInternetArchiveSearch, loadInternetArchiveContent } from './search.js';

const PROVIDER = 'InternetArchive';
const MAX_PREVIEW_STREAMS = parseInt(process.env.MAX_INTERNETARCHIVE_PREVIEW_LINKS, 10) || 20;
// Ranked item order is only a heuristic — the run-of-the-show upload that actually
// holds the episode routinely sits behind a handful of trailers and promos that score
// higher on title alone. These are parallel GETs against a CDN, so depth is cheap.
const MAX_CANDIDATES = parseInt(process.env.INTERNETARCHIVE_MAX_CANDIDATES, 10) || 8;

// The manifest height, when IA recorded one, beats whatever the uploader typed
// in the filename (`*_1080p.mp4` is routinely a 480-high derivative).
function entryResolution(entry) {
    return entry?.resolution || getResolutionFromName(entry?.label || '');
}

function rankFileEntries(entries = []) {
    const resolutionOrder = {
        '2160p': 5,
        '1080p': 4,
        '720p': 3,
        '540p': 2,
        '480p': 1,
        'other': 0
    };

    return [...entries].sort((a, b) => {
        // An IA derivative is always a downscale of an original sitting in the same item;
        // never let one outrank the source it was generated from.
        if (a.isDerivative !== b.isDerivative) return a.isDerivative ? 1 : -1;
        const resolutionDiff = (resolutionOrder[entryResolution(b)] || 0) - (resolutionOrder[entryResolution(a)] || 0);
        if (resolutionDiff !== 0) return resolutionDiff;
        return (b.size || 0) - (a.size || 0);
    });
}

function toPreviewEntries(entries = []) {
    return rankFileEntries(entries)
        .filter(entry => entry?.url)
        .map(entry => {
            const preview = createPreviewStream({
                url: entry.url,
                label: entry.label,
                provider: PROVIDER,
                size: entry.size ? formatSize(entry.size) : null,
                languages: detectLanguagesFromTitle(entry.label)
            });
            // createPreviewStream reads quality out of the label; override it whenever the
            // manifest told us the true frame height.
            if (entry.resolution && entry.resolution !== 'other') {
                preview.quality = entry.resolution === '2160p' ? '4k' : entry.resolution;
            }
            return preview;
        })
        .filter(Boolean)
        .slice(0, MAX_PREVIEW_STREAMS);
}

export async function getInternetArchiveStreams(imdbId, type, season = null, episode = null, config = {}, prefetchedMeta = null) {
    try {
        let meta = prefetchedMeta;
        if (!meta) {
            meta = await Cinemeta.getMeta(type, imdbId);
        }

        if (!meta?.name) {
            console.log(`[${PROVIDER}] No metadata for ${imdbId}, skipping`);
            return [];
        }

        // Series rips are just as often uploaded per-season ("Star Trek Voyager Season 2")
        // as whole-show, so offer the season-qualified title as an extra search variant.
        const extraQueries = type === 'series' && season != null
            ? [`${removeYear(meta.name)} season ${season}`]
            : generateAlternativeQueries(meta.name, meta.original_title || '');

        const searchResults = await scrapeInternetArchiveSearch(
            meta.name,
            meta.original_title || null,
            meta.year || null,
            extraQueries
        );

        if (searchResults.length === 0) {
            console.log(`[${PROVIDER}] No search results for "${meta.name}"`);
            return [];
        }

        // Candidates are independent GETs against a CDN-fronted JSON API; fetching them
        // in parallel keeps the provider inside its timeout on a miss-heavy title.
        const candidates = searchResults.slice(0, MAX_CANDIDATES);
        const loaded = await Promise.all(candidates.map(candidate =>
            loadInternetArchiveContent(candidate, type, season, episode, meta.name)
                .catch(err => {
                    console.log(`[${PROVIDER}] Failed to load ${candidate.identifier}: ${err.message}`);
                    return { title: '', fileEntries: [] };
                })
        ));

        // Merge across every item that produced a file rather than stopping at the first.
        // Ranking is a title heuristic and the best upload frequently is not the top hit —
        // a whole-run rip ("Star Trek Voyager Complete from Laserdisc") loses on title score
        // to a single-episode upload, so first-hit-wins silently threw away the better
        // source. Each item's files already passed the same episode/title gates.
        const hits = loaded.filter(content => content.fileEntries?.length > 0);
        if (hits.length === 0) {
            console.log(`[${PROVIDER}] No matching files in ${candidates.length} item(s) for "${meta.name}"`);
            return [];
        }

        // Same file can sit in several items (re-uploads); the URL is the identity.
        const seenUrls = new Set();
        const allEntries = hits
            .flatMap(content => content.fileEntries)
            .filter(entry => {
                if (seenUrls.has(entry.url)) return false;
                seenUrls.add(entry.url);
                return true;
            });

        const previews = toPreviewEntries(allEntries);
        if (previews.length === 0) {
            console.log(`[${PROVIDER}] No valid preview streams found for "${meta.name}"`);
            return [];
        }

        const streams = formatPreviewStreams(previews, encodeUrlForStreaming, renderLanguageFlags)
            .map((stream, index) => ({
                ...stream,
                httpProvider: PROVIDER,
                behaviorHints: {
                    ...stream.behaviorHints,
                    fileName: previews[index]?.label || stream.behaviorHints?.fileName,
                    bingeGroup: 'internetarchive-streams'
                }
            }));

        console.log(`[${PROVIDER}] Returning ${streams.length} preview stream(s) from ${hits.length} item(s): ${hits.map(h => h.title).join(' | ')}`);
        return streams;
    } catch (error) {
        console.log(`[${PROVIDER}] Error getting streams: ${error.message}`);
        return [];
    }
}
