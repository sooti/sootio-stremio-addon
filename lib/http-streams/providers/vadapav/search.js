/**
 * Vadapav.mov Search Module
 * Talks to the vadapav.mov JSON directory API — an open GDrive-index-style file
 * tree (GET /api/d[/:id] for directory listings, GET /api/s/:query for search).
 * Every entry has a UUID `id`; direct playable file URLs are `${BASE_URL}/f/:id`
 * (plain Range-capable GET, no cookies/signing — see lib/http-streams/providers/vadapav/streams.js).
 * Reference: https://github.com/vadapavmov/api
 *
 * UPSTREAM DEAD (since Nov 2026, verified 2026-12-18): vadapav.mov is still
 * registered (NS: cortney/trace.ns.cloudflare.com) but the apex has no A/AAAA
 * record (NOERROR, empty answer) and www/api.vadapav.mov are NXDOMAIN. dns.google,
 * 8.8.8.8, 1.1.1.1, WARP and Tor all agree. Kept dormant; the provider is disabled
 * by default via DISABLED_HTTP_PROVIDERS=vadapav (see .env.example).
 */

import { HttpsProxyAgent } from 'https-proxy-agent';
import PTT from '../../../util/parse-torrent-title.js';
import { getSortedMatches, removeYear } from '../../utils/parsing.js';
import { makeRequest } from '../../utils/http.js';
import { fetchWithFlaresolverr } from '../../../util/flaresolverr-manager.js';

export const BASE_URL = (process.env.HTTP_VADAPAV_BASE_URL || 'https://vadapav.mov').replace(/\/+$/, '');
const API_BASE = `${BASE_URL}/api`;

const FLARESOLVERR_TIMEOUT = parseInt(process.env.VADAPAV_FLARESOLVERR_TIMEOUT, 10) || 45000;

// Cheap bypass tried before FlareSolverr (see 4khdhub/extraction.js for rationale) —
// vadapav.mov's Cloudflare managed challenge is IP-reputation driven for a lot of
// traffic; a clean Tor exit frequently sails through without ever seeing a JS challenge.
const HTTP_STREAMS_TOR_PROXY_URL = process.env.HTTP_STREAMS_TOR_PROXY_URL || '';
let torAgent = null;
function getTorAgent() {
    if (!HTTP_STREAMS_TOR_PROXY_URL) return null;
    if (!torAgent) {
        torAgent = new HttpsProxyAgent(HTTP_STREAMS_TOR_PROXY_URL, { timeout: 15000 });
    }
    return torAgent;
}

const DIRECTORY_CACHE_TTL = parseInt(process.env.HTTP_VADAPAV_DIRECTORY_CACHE_TTL, 10) || 30 * 60 * 1000;
const SEARCH_CACHE_TTL = parseInt(process.env.HTTP_VADAPAV_SEARCH_CACHE_TTL, 10) || 15 * 60 * 1000;
const directoryCache = new Map();
const searchCache = new Map();

function isCloudflareChallenge(body = '', statusCode = null) {
    const lower = (body || '').toLowerCase();
    return lower.includes('cf-mitigated') ||
        lower.includes('just a moment') ||
        lower.includes('cf_chl') ||
        lower.includes('cf-turnstile') ||
        lower.includes('challenge-platform') ||
        (statusCode === 403 && lower.includes('cloudflare'));
}

/**
 * FlareSolverr renders a JSON endpoint through Chrome's own JSON viewer, so the
 * payload usually comes back wrapped in `<pre>...</pre>` rather than as bare JSON.
 * Try a straight parse first, then fall back to unwrapping the <pre>.
 */
function extractJson(body) {
    if (!body) return null;
    try {
        return JSON.parse(body);
    } catch {
        const match = String(body).match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
        if (!match) return null;
        try {
            return JSON.parse(
                match[1]
                    .replace(/&quot;/g, '"')
                    .replace(/&lt;/g, '<')
                    .replace(/&gt;/g, '>')
                    .replace(/&amp;/g, '&')
            );
        } catch {
            return null;
        }
    }
}

async function fetchWithFlareSolverr(url) {
    console.log(`[Vadapav] Using FlareSolverr for ${url}`);
    const flareResult = await fetchWithFlaresolverr(url, { timeout: Math.max(FLARESOLVERR_TIMEOUT, 30000) });
    if (!flareResult?.body) {
        console.log(`[Vadapav] FlareSolverr failed for ${url}`);
        return null;
    }

    const json = extractJson(flareResult.body);
    if (!json) {
        console.log(`[Vadapav] FlareSolverr response unparseable for ${url}`);
        return null;
    }
    return json;
}

/**
 * Direct -> Tor -> FlareSolverr, same escalation order as the other CF-gated
 * providers. A 429 is honored via Retry-After (capped) before falling through,
 * since the API's 60-calls/30s limit is generous and usually a one-shot retry.
 */
async function fetchJson(url, { signal = null, allowRetry = true } = {}) {
    try {
        const direct = await makeRequest(url, {
            signal,
            timeout: 12000,
            maxRetries: 0,
            headers: { Accept: 'application/json' }
        });

        if (direct?.statusCode === 429 && allowRetry) {
            const retryAfter = Math.min(parseInt(direct.headers?.['retry-after'], 10) || 3, 8);
            console.log(`[Vadapav] Rate limited on ${url}, retrying in ${retryAfter}s`);
            await new Promise(resolve => setTimeout(resolve, retryAfter * 1000));
            return fetchJson(url, { signal, allowRetry: false });
        }

        if (direct?.body && !isCloudflareChallenge(direct.body, direct.statusCode)) {
            const json = extractJson(direct.body);
            if (json) return json;
        }
    } catch (err) {
        console.log(`[Vadapav] Direct fetch failed for ${url}: ${err.message}`);
    }

    const torAgentForRequest = getTorAgent();
    if (torAgentForRequest) {
        try {
            const torResponse = await makeRequest(url, {
                signal,
                timeout: 15000,
                maxRetries: 0,
                agent: torAgentForRequest,
                headers: { Accept: 'application/json' }
            });
            if (torResponse?.body && !isCloudflareChallenge(torResponse.body, torResponse.statusCode)) {
                const json = extractJson(torResponse.body);
                if (json) {
                    console.log(`[Vadapav] Tor proxy bypass successful for ${url}`);
                    return json;
                }
            }
        } catch (err) {
            console.log(`[Vadapav] Tor proxy attempt failed for ${url}: ${err.message}`);
        }
    }

    console.log(`[Vadapav] Direct/Tor blocked, trying FlareSolverr for ${url}`);
    return fetchWithFlareSolverr(url);
}

// The live API (verified 2026-07-22) does NOT match the vadapavmov/api GitHub docs —
// it's evolved past them. Real shape: `{ items: [{id, name, type: 'file'|'folder',
// mimeType, parentId, size}], meta: {count, currentPage, totalPages} }`. No `data`
// envelope, no `dir` boolean, and a directory response doesn't echo its own name —
// only its children. Pagination exists in `meta` but a 490-item folder still came
// back as a single page in testing, so page-following is defensive, not confirmed-needed.
const MAX_LISTING_PAGES = parseInt(process.env.HTTP_VADAPAV_MAX_PAGES, 10) || 5;

async function fetchAllPages(url, signal) {
    const items = [];
    let page = 1;
    for (;;) {
        const pageUrl = page === 1 ? url : `${url}${url.includes('?') ? '&' : '?'}page=${page}`;
        const json = await fetchJson(pageUrl, { signal });
        const pageItems = Array.isArray(json?.items) ? json.items : [];
        items.push(...pageItems);

        const totalPages = json?.meta?.totalPages || 1;
        if (page >= totalPages || page >= MAX_LISTING_PAGES || pageItems.length === 0) break;
        page += 1;
    }
    return items;
}

async function getDirectory(dirId = null, signal = null) {
    const url = dirId ? `${API_BASE}/d/${dirId}` : `${API_BASE}/d`;
    const cached = directoryCache.get(url);
    if (cached && Date.now() - cached.ts < DIRECTORY_CACHE_TTL) {
        return cached.data;
    }

    const items = await fetchAllPages(url, signal);
    directoryCache.set(url, { ts: Date.now(), data: items });
    return items;
}

async function searchVadapav(query, signal = null) {
    const trimmed = String(query || '').trim();
    if (!trimmed) return [];

    const url = `${API_BASE}/s/${encodeURIComponent(trimmed)}`;
    const cached = searchCache.get(url);
    if (cached && Date.now() - cached.ts < SEARCH_CACHE_TTL) {
        return cached.data;
    }

    const results = await fetchAllPages(url, signal);
    searchCache.set(url, { ts: Date.now(), data: results });
    return results;
}

function parseYearFromName(name = '') {
    const match = String(name || '').match(/\((19|20)\d{2}\)/);
    return match ? parseInt(match[0].slice(1, -1), 10) : null;
}

function parseSeasonNumber(name = '') {
    if (!name) return null;
    const match = String(name).match(/\bSeason\s*0*(\d{1,2})\b/i) || String(name).match(/\bS0*(\d{1,2})\b/i);
    if (!match) return null;
    const season = parseInt(match[1], 10);
    return Number.isFinite(season) ? season : null;
}

function matchesEpisodeFile(name, season, episode) {
    const expectedSeason = Number(season);
    const expectedEpisode = Number(episode);
    const parsed = PTT.parse(name) || {};

    if (Number.isFinite(parsed?.season) && Number.isFinite(parsed?.episode)) {
        return parsed.season === expectedSeason && parsed.episode === expectedEpisode;
    }

    if (Number.isFinite(parsed?.season) && Array.isArray(parsed?.episodes) && parsed.episodes.includes(expectedEpisode)) {
        return parsed.season === expectedSeason;
    }

    const text = String(name || '');
    const patterns = [
        new RegExp(`\\bS0*${expectedSeason}E0*${expectedEpisode}\\b`, 'i'),
        new RegExp(`\\b${expectedSeason}x0*${expectedEpisode}\\b`, 'i'),
        new RegExp(`\\bEp(?:isode)?\\.?\\s*0*${expectedEpisode}\\b`, 'i')
    ];
    return patterns.some(pattern => pattern.test(text));
}

function rankMatches(entries, query, expectedYear = null) {
    if (!entries.length) return [];

    // getSortedMatches scores off `result.title`; the API only gives us `.name`.
    const titled = entries.map(entry => ({ ...entry, title: entry.name }));

    const sorted = getSortedMatches(titled, query, { minScore: 20 }).map(entry => {
        let adjustedScore = entry.score || 0;
        const entryYear = parseYearFromName(entry.name);

        if (expectedYear && entryYear === expectedYear) adjustedScore += 20;
        if (expectedYear && entryYear && entryYear !== expectedYear) adjustedScore -= 10;
        if (entry.type === 'folder') adjustedScore += 5;

        return { ...entry, adjustedScore };
    });

    return sorted.sort((a, b) => (b.adjustedScore || 0) - (a.adjustedScore || 0));
}

/**
 * Search vadapav.mov for a title and rank the (mostly folder-level) hits.
 * Unlike autoindex-style providers, vadapav has a real search endpoint, so
 * there's no need for a deterministic-path guess or a cached full-index fallback.
 */
export async function scrapeVadapavSearch(query, originalTitle = null, year = null, signal = null) {
    if (!query) return [];

    const queries = Array.from(new Set([
        query,
        removeYear(query),
        originalTitle,
        originalTitle ? removeYear(originalTitle) : null
    ].filter(Boolean)));

    let results = [];
    for (const q of queries) {
        results = await searchVadapav(q, signal);
        if (results.length > 0) break;
    }

    if (results.length === 0) return [];

    return rankMatches(results, query, year);
}

/**
 * Resolve a matched search entry down to a flat list of playable file entries.
 * Handles: a direct file hit, a movie folder (optionally one quality-subfolder
 * level deep), and a series folder (season subfolders or a flat episode dump).
 */
export async function loadVadapavContent(entry, type = 'movie', season = null, episode = null, signal = null) {
    if (!entry?.id) return { title: '', fileEntries: [] };

    if (entry.type !== 'folder') {
        return { title: entry.name || '', fileEntries: [entry] };
    }

    const items = await getDirectory(entry.id, signal);
    const topLevelFiles = items.filter(f => f.type !== 'folder');
    const subDirs = items.filter(f => f.type === 'folder');

    if (type !== 'series') {
        if (topLevelFiles.length > 0) {
            return { title: entry.name || '', fileEntries: topLevelFiles };
        }
        // Quality-variant subfolders (e.g. "1080p/", "4K HDR/") — pull files from all of them.
        const subListings = await Promise.all(subDirs.map(d => getDirectory(d.id, signal)));
        const fileEntries = subListings.flatMap(listing => listing.filter(f => f.type !== 'folder'));
        return { title: entry.name || '', fileEntries };
    }

    const seasonDirs = subDirs.filter(d => parseSeasonNumber(d.name) !== null);

    let fileEntries = topLevelFiles;
    if (seasonDirs.length > 0 && season != null) {
        const matchingSeasons = seasonDirs.filter(d => parseSeasonNumber(d.name) === Number(season));
        if (matchingSeasons.length === 0) {
            return { title: entry.name || '', fileEntries: [] };
        }
        const seasonListings = await Promise.all(matchingSeasons.map(d => getDirectory(d.id, signal)));
        fileEntries = seasonListings.flatMap(listing => listing.filter(f => f.type !== 'folder'));
    }

    if (season != null && episode != null) {
        fileEntries = fileEntries.filter(f => matchesEpisodeFile(f.name, season, episode));
    }

    return { title: entry.name || '', fileEntries };
}
