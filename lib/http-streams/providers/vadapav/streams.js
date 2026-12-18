/**
 * Vadapav.mov Streams
 * Builds HTTP streams from vadapav.mov directory-API file entries. File URLs
 * (`${BASE_URL}/f/:id`) are already plain Range-capable direct links — no
 * hoster extraction needed, just fast 206 validation at resolve time (see
 * DIRECT_HOST_HINTS in lib/http-streams/resolvers/http-resolver.js).
 *
 * UPSTREAM DEAD since Nov 2026 (DNS: apex no A/AAAA, www/api NXDOMAIN) — disabled by
 * default via DISABLED_HTTP_PROVIDERS=vadapav; returns [] immediately when disabled.
 */

import Cinemeta from '../../../util/cinemeta.js';
import { detectLanguagesFromTitle, renderLanguageFlags } from '../../../util/language-mapping.js';
import { formatSize, getResolutionFromName, generateAlternativeQueries, removeYear } from '../../utils/parsing.js';
import { encodeUrlForStreaming } from '../../utils/encoding.js';
import { createPreviewStream, formatPreviewStreams } from '../../utils/preview-mode.js';
import { isValidVideo } from '../../../common/torrent-utils.js';
import { BASE_URL, scrapeVadapavSearch, loadVadapavContent } from './search.js';
import { isHttpProviderDisabled } from '../../../util/disabled-http-providers.js';

const PROVIDER = 'Vadapav';
const MAX_PREVIEW_STREAMS = parseInt(process.env.MAX_VADAPAV_PREVIEW_LINKS, 10) || 20;
const MAX_CANDIDATES = parseInt(process.env.VADAPAV_MAX_CANDIDATES, 10) || 3;

function buildFileUrl(fileId) {
    return `${BASE_URL}/f/${fileId}`;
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
        const resolutionDiff = (resolutionOrder[getResolutionFromName(b.name)] || 0) - (resolutionOrder[getResolutionFromName(a.name)] || 0);
        if (resolutionDiff !== 0) return resolutionDiff;
        return (b.size || 0) - (a.size || 0);
    });
}

function toPreviewEntries(entries = []) {
    return rankFileEntries(entries)
        .filter(entry => entry?.id && isValidVideo(entry.name, entry.size || 0, 50 * 1024 * 1024, PROVIDER))
        .map(entry => {
            const label = entry.name;
            return createPreviewStream({
                url: buildFileUrl(entry.id),
                label,
                provider: PROVIDER,
                size: entry.size ? formatSize(entry.size) : null,
                languages: detectLanguagesFromTitle(label)
            });
        })
        .filter(Boolean)
        .slice(0, MAX_PREVIEW_STREAMS);
}

export async function getVadapavStreams(tmdbId, type, season = null, episode = null, config = {}, prefetchedMeta = null) {
    if (isHttpProviderDisabled('vadapav')) {
        console.log('[Vadapav] Skipped: provider disabled via DISABLED_HTTP_PROVIDERS (upstream DNS dead since Nov 2026)');
        return [];
    }
    try {
        let meta = prefetchedMeta;
        if (!meta) {
            meta = await Cinemeta.getMeta(type, tmdbId);
        }

        if (!meta?.name) {
            console.log(`[${PROVIDER}] No metadata for ${tmdbId}, skipping`);
            return [];
        }

        const queries = Array.from(new Set([
            meta.name,
            removeYear(meta.name),
            ...generateAlternativeQueries(meta.name, meta.original_title || '')
        ])).filter(Boolean);

        let searchResults = [];
        for (const query of queries) {
            searchResults = await scrapeVadapavSearch(query, meta.original_title || null, meta.year || null);
            if (searchResults.length > 0) break;
        }

        if (searchResults.length === 0) {
            console.log(`[${PROVIDER}] No search results for "${meta.name}"`);
            return [];
        }

        const candidatesToTry = searchResults.slice(0, MAX_CANDIDATES);

        let selectedFileEntries = [];
        let selectedTitle = '';
        for (const candidate of candidatesToTry) {
            const content = await loadVadapavContent(candidate, type, season, episode);
            if (content.fileEntries?.length) {
                selectedFileEntries = content.fileEntries;
                selectedTitle = content.title;
                break;
            }
        }

        if (selectedFileEntries.length === 0) {
            console.log(`[${PROVIDER}] No file entries found for "${meta.name}"`);
            return [];
        }

        const previews = toPreviewEntries(selectedFileEntries);
        if (previews.length === 0) {
            console.log(`[${PROVIDER}] No valid preview streams found for "${selectedTitle || meta.name}"`);
            return [];
        }

        const streams = formatPreviewStreams(previews, encodeUrlForStreaming, renderLanguageFlags)
            .map((stream, index) => ({
                ...stream,
                httpProvider: PROVIDER,
                behaviorHints: {
                    ...stream.behaviorHints,
                    fileName: previews[index]?.label || stream.behaviorHints?.fileName,
                    bingeGroup: 'vadapav-streams'
                }
            }));

        console.log(`[${PROVIDER}] Returning ${streams.length} preview stream(s)`);
        return streams;
    } catch (error) {
        console.log(`[${PROVIDER}] Error getting streams: ${error.message}`);
        return [];
    }
}
