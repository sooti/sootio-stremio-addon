/**
 * 111477 Search Module
 * Resolves deterministic directory paths on a.111477.xyz and falls back to cached indexes.
 */

import { HttpsProxyAgent } from 'https-proxy-agent';
import PTT from '../../../util/parse-torrent-title.js';
import {
    containsWords,
    generateAlternativeQueries,
    getSortedMatches,
    removeYear
} from '../../utils/parsing.js';
import { makeRequest } from '../../utils/http.js';
import { getRelayEgressAgent } from './relay.js';

const BASE_URL = (process.env.HTTP_111477_BASE_URL || 'https://a.111477.xyz').replace(/\/+$/, '');

// Shared Tor rotating proxy (see 4khdhub/extraction.js for rationale). 111477's
// Cloudflare block on our server IP is a WAF "Sorry, you have been blocked" page,
// not a JS challenge or the 1015 rate-limit this file already retried around — no
// amount of backoff fixes an IP-level block, but a clean Tor exit sails through
// (verified: direct = 403 "you have been blocked", same request via Tor = 200).
const HTTP_STREAMS_TOR_PROXY_URL = process.env.HTTP_STREAMS_TOR_PROXY_URL || '';
let torAgent = null;
function getTorAgent() {
    if (!HTTP_STREAMS_TOR_PROXY_URL) return null;
    if (!torAgent) {
        torAgent = new HttpsProxyAgent(HTTP_STREAMS_TOR_PROXY_URL, { timeout: 15000 });
    }
    return torAgent;
}
// Cache TTLs lengthened: these directory/index pages change slowly, and parsing
// them is the dominant CPU cost. Longer TTL = far fewer synchronous re-parses.
const DIRECTORY_CACHE_TTL = parseInt(process.env.HTTP_111477_DIRECTORY_CACHE_TTL, 10) || 30 * 60 * 1000;
const INDEX_CACHE_TTL = parseInt(process.env.HTTP_111477_INDEX_CACHE_TTL, 10) || 2 * 60 * 60 * 1000;
// Body caps hard-lowered (was 8MB/20MB). parse5 on a 20MB page is 1-2s of
// synchronous CPU that freezes the worker's event loop. 2MB bounds the worst case.
const DIRECTORY_MAX_BODY_BYTES = parseInt(process.env.HTTP_111477_MAX_BODY_BYTES, 10) || 2 * 1024 * 1024;
const ROOT_INDEX_MAX_BODY_BYTES = parseInt(process.env.HTTP_111477_ROOT_MAX_BODY_BYTES, 10) || 2 * 1024 * 1024;

const directoryCache = new Map();
const indexCache = new Map();

const CF_1015_RETRIES = parseInt(process.env.HTTP_111477_CF1015_RETRIES, 10) || 2;
const CF_1015_BACKOFF_MS = parseInt(process.env.HTTP_111477_CF1015_BACKOFF_MS, 10) || 2500;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function compactText(value = '') {
    return String(value || '').replace(/\s+/g, ' ').trim();
}

function normalizeUrl(href, base = BASE_URL) {
    if (!href) return null;
    try {
        return new URL(href, base).toString();
    } catch {
        return null;
    }
}

function parseYearFromTitle(title = '') {
    const match = String(title || '').match(/\((19|20)\d{2}\)/);
    return match ? parseInt(match[0].slice(1, -1), 10) : null;
}

function parseSeasonNumber(name = '') {
    if (!name) return null;
    const match = String(name).match(/\bSeason\s*0*(\d{1,2})\b/i) || String(name).match(/\bS0*(\d{1,2})\b/i);
    if (!match) return null;
    const season = parseInt(match[1], 10);
    return Number.isFinite(season) ? season : null;
}

function buildTitleVariants(title = '') {
    const base = compactText(title)
        .replace(/[\/\\]/g, ' ')
        .replace(/\s+/g, ' ');

    if (!base) return [];

    const variants = new Set([base]);

    if (base.includes(':')) {
        variants.add(compactText(base.replace(/\s*:\s*/g, ' - ')));
        variants.add(compactText(base.replace(/\s*:\s*/g, ' ')));
    }

    if (/[–—]/.test(base)) {
        variants.add(compactText(base.replace(/[–—]/g, '-')));
        variants.add(compactText(base.replace(/[–—]/g, ' ')));
    }

    if (base.includes('&')) {
        variants.add(compactText(base.replace(/&/g, 'and')));
    }

    if (base.includes('\'')) {
        variants.add(compactText(base.replace(/'/g, '')));
    }

    return Array.from(variants).filter(Boolean);
}

/**
 * Cinemeta gives a series its full RUN as `year` ("2008-2013"), but 111477 names its
 * directories with the start year only ("Breaking Bad (2008)"). Passing the range
 * through built `Breaking Bad (2008-2013)` — a path that cannot exist — as the FIRST
 * candidate tried, so every series lookup spent the provider's whole Cloudflare
 * retry budget (2.5s + 5s of backoff) on a guaranteed 404 before falling back, and
 * the correct `Title (startYear)` candidate was never generated at all.
 */
function startYear(value) {
    if (value == null) return null;
    const match = String(value).match(/(19|20)\d{2}/);
    return match ? match[0] : null;
}

function buildSegmentCandidates(title, originalTitle = null, rawYear = null) {
    const year = startYear(rawYear);
    const titles = Array.from(new Set([
        title,
        removeYear(title),
        originalTitle,
        removeYear(originalTitle || ''),
        ...generateAlternativeQueries(title, originalTitle)
    ].filter(Boolean)));

    const candidates = [];
    const seen = new Set();

    const addCandidate = (value) => {
        const candidate = compactText(value);
        if (!candidate) return;
        const key = candidate.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        candidates.push(candidate);
    };

    for (const sourceTitle of titles) {
        for (const variant of buildTitleVariants(sourceTitle)) {
            if (year) addCandidate(`${variant} (${year})`);
            addCandidate(variant);
        }
    }

    return candidates;
}

function parseListingEntries($, pageUrl) {
    const entries = [];

    $('tr[data-entry="true"]').each((_, row) => {
        const $row = $(row);
        const anchor = $row.find('td a').first();
        const href = $row.attr('data-url') || anchor.attr('href') || '';
        const url = normalizeUrl(href, pageUrl);
        if (!url) return;

        const anchorText = compactText(anchor.text());
        const dataName = compactText($row.attr('data-name') || '');
        const sizeSort = parseInt($row.find('td.size').attr('data-sort') || '', 10);

        entries.push({
            title: anchorText || dataName,
            name: anchorText || dataName,
            url,
            isDirectory: href.endsWith('/'),
            sizeBytes: Number.isFinite(sizeSort) && sizeSort >= 0 ? sizeSort : null
        });
    });

    return entries;
}

async function fetchListing(url, {
    signal = null,
    maxBodySize = DIRECTORY_MAX_BODY_BYTES,
    cacheTtl = DIRECTORY_CACHE_TTL,
    cacheStore = directoryCache
} = {}) {
    const cacheKey = `${url}:${maxBodySize}`;
    const cached = cacheStore.get(cacheKey);
    if (cached && Date.now() - cached.ts < cacheTtl) {
        return cached.data;
    }

    let lastData = null;
    for (let attempt = 0; attempt <= CF_1015_RETRIES; attempt++) {
        try {
            const response = await makeRequest(url, {
                signal,
                parseHTML: true,
                timeout: 15000,
                maxBodySize,
                disableProxy: true,
                headers: {
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
                }
            });

            const data = {
                statusCode: response?.statusCode || null,
                title: compactText(response?.document?.('#pageTitle').text() || response?.document?.('h1').first().text() || ''),
                url,
                entries: response?.document ? parseListingEntries(response.document, url) : [],
                rateLimited: false
            };

            const body = response?.body || '';
            const isRateLimited = /error code:\s*1015/i.test(body);
            // Distinct from the 1015 rate-limit above: a WAF "you have been blocked"
            // page, seen when Cloudflare has flagged our server's IP outright. Backoff
            // retries against the same IP never clear this, only a different exit does.
            const isWafBlocked = !isRateLimited && (
                /sorry, you have been blocked/i.test(body) ||
                /attention required! \| cloudflare/i.test(body)
            );
            const isTransient = !data.statusCode || data.statusCode >= 500 || isRateLimited || isWafBlocked;
            data.rateLimited = isRateLimited || isWafBlocked;

            // Fallback exits on a WAF block, in order: Tor, then the relay's egress (WARP by
            // default — listings return 200 there, verified 2026-11-15 while direct was
            // WAF-blocked and the Tor proxy's haproxy was down).
            const fallbackEgress = isWafBlocked
                ? [['Tor', getTorAgent()], ['relay egress', getRelayEgressAgent()]].filter(([, agent]) => agent)
                : [];
            for (const [egressLabel, torAgentForRequest] of fallbackEgress) {
                try {
                    console.log(`[111477] WAF block detected for ${url}, trying ${egressLabel}`);
                    const torResponse = await makeRequest(url, {
                        signal,
                        parseHTML: true,
                        timeout: 15000,
                        maxBodySize,
                        agent: torAgentForRequest,
                        headers: {
                            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
                        }
                    });
                    const torBody = torResponse?.body || '';
                    const torStillBlocked = /error code:\s*1015/i.test(torBody) ||
                        /sorry, you have been blocked/i.test(torBody) ||
                        /attention required! \| cloudflare/i.test(torBody) ||
                        /just a moment\.\.\./i.test(torBody);
                    if (torResponse && !torStillBlocked) {
                        console.log(`[111477] ${egressLabel} bypass successful for ${url}`);
                        const torData = {
                            statusCode: torResponse.statusCode || null,
                            title: compactText(torResponse.document?.('#pageTitle').text() || torResponse.document?.('h1').first().text() || ''),
                            url,
                            entries: torResponse.document ? parseListingEntries(torResponse.document, url) : [],
                            rateLimited: false
                        };
                        cacheStore.set(cacheKey, { ts: Date.now(), data: torData });
                        return torData;
                    }
                    console.log(`[111477] ${egressLabel} still blocked for ${url}`);
                } catch (err) {
                    console.log(`[111477] ${egressLabel} attempt failed for ${url}: ${err.message}`);
                }
            }

            if ((isRateLimited || isWafBlocked) && attempt < CF_1015_RETRIES) {
                const delay = CF_1015_BACKOFF_MS * (attempt + 1);
                console.log(`[111477] CF block for ${url} — retry ${attempt + 1}/${CF_1015_RETRIES} in ${delay}ms`);
                await sleep(delay);
                lastData = data;
                continue;
            }

            if (isRateLimited || isWafBlocked) {
                console.log(`[111477] CF blocked for ${url} — giving up after ${CF_1015_RETRIES} retries`);
            }

            if (!isTransient) {
                cacheStore.set(cacheKey, { ts: Date.now(), data });
            }
            return data;
        } catch (error) {
            console.log(`[111477] Listing fetch failed for ${url}: ${error.message}`);
            return { statusCode: null, title: '', url, entries: [], rateLimited: false };
        }
    }
    return lastData || { statusCode: null, title: '', url, entries: [], rateLimited: true };
}

async function getSectionIndex(section, signal = null) {
    return fetchListing(`${BASE_URL}/${section}/`, {
        signal,
        maxBodySize: ROOT_INDEX_MAX_BODY_BYTES,
        cacheTtl: INDEX_CACHE_TTL,
        cacheStore: indexCache
    });
}

async function findDeterministicMatch(section, title, originalTitle = null, year = null, signal = null) {
    const candidates = buildSegmentCandidates(title, originalTitle, year);
    let rateLimited = false;

    for (const segment of candidates) {
        const url = `${BASE_URL}/${section}/${encodeURIComponent(segment)}/`;
        const listing = await fetchListing(url, { signal });
        if (listing.rateLimited) rateLimited = true;
        if (listing.statusCode === 200 && listing.entries.length > 0) {
            return {
                match: {
                    title: segment,
                    url,
                    isDirectory: true,
                    entries: listing.entries
                },
                rateLimited
            };
        }
    }

    return { match: null, rateLimited };
}

function rankIndexMatches(entries, primaryQuery, fallbackQueries = [], expectedYear = null) {
    const query = compactText(primaryQuery);
    if (!query || !entries.length) return [];

    const loweredFallbacks = Array.from(new Set(fallbackQueries.map(item => compactText(item)).filter(Boolean)));
    let candidates = entries.filter(entry =>
        containsWords(entry.title, query)
        || loweredFallbacks.some(fallback => containsWords(entry.title, fallback))
    );

    if (candidates.length === 0) {
        const tokens = query.toLowerCase().split(' ').filter(token => token.length >= 3);
        candidates = entries.filter(entry => {
            const lowerTitle = entry.title.toLowerCase();
            return tokens.every(token => lowerTitle.includes(token));
        });
    }

    if (candidates.length === 0) return [];

    const sorted = getSortedMatches(candidates, query, { minScore: 20 }).map(entry => {
        let adjustedScore = entry.score || 0;
        const entryYear = parseYearFromTitle(entry.title);

        if (expectedYear && entryYear === expectedYear) adjustedScore += 20;
        if (expectedYear && entryYear && entryYear !== expectedYear) adjustedScore -= 10;
        if (entry.isDirectory) adjustedScore += 5;

        return { ...entry, adjustedScore };
    });

    return sorted.sort((a, b) => (b.adjustedScore || 0) - (a.adjustedScore || 0));
}

async function fallbackIndexSearch(section, title, originalTitle = null, year = null, signal = null) {
    const index = await getSectionIndex(section, signal);
    if (index.statusCode !== 200 || index.entries.length === 0) {
        return { entries: [], rateLimited: !!index.rateLimited };
    }

    const ranked = rankIndexMatches(
        index.entries,
        title,
        [removeYear(title), originalTitle, removeYear(originalTitle || '')],
        year
    );

    return { entries: ranked.slice(0, 5), rateLimited: !!index.rateLimited };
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
        new RegExp(`\\bEpisode\\s*0*${expectedEpisode}\\b`, 'i'),
        new RegExp(`\\bEp(?:isode)?\\.?\\s*0*${expectedEpisode}\\b`, 'i')
    ];

    return patterns.some(pattern => pattern.test(text));
}

export async function scrape111477Search(query, type = 'movie', year = null, originalTitle = null, signal = null) {
    if (!query) return { entries: [], rateLimited: false };

    const section = type === 'series' ? 'tvs' : 'movies';
    const deterministic = await findDeterministicMatch(section, query, originalTitle, year, signal);
    if (deterministic.match) {
        return { entries: [deterministic.match], rateLimited: deterministic.rateLimited };
    }

    const fallback = await fallbackIndexSearch(section, query, originalTitle, year, signal);
    return { entries: fallback.entries, rateLimited: deterministic.rateLimited || fallback.rateLimited };
}

export async function load111477Content(result, type = 'movie', season = null, episode = null, signal = null) {
    if (!result?.url) {
        return { title: '', fileEntries: [], rateLimited: false };
    }

    let rateLimited = false;

    if (type !== 'series') {
        if (!result.isDirectory) {
            return {
                title: result.title || result.name || '',
                fileEntries: [result],
                rateLimited: false
            };
        }

        const listing = result.entries?.length
            ? { entries: result.entries, rateLimited: false }
            : await fetchListing(result.url, { signal });
        if (listing.rateLimited) rateLimited = true;

        return {
            title: result.title || '',
            fileEntries: (listing.entries || []).filter(entry => !entry.isDirectory),
            rateLimited
        };
    }

    const showListing = result.entries?.length
        ? { entries: result.entries, rateLimited: false }
        : await fetchListing(result.url, { signal });
    if (showListing.rateLimited) rateLimited = true;

    const topLevelFiles = (showListing.entries || []).filter(entry => !entry.isDirectory);
    const seasonDirectories = (showListing.entries || []).filter(entry =>
        entry.isDirectory && parseSeasonNumber(entry.name) !== null
    );

    let fileEntries = topLevelFiles;

    if (seasonDirectories.length > 0 && season != null) {
        const matchingSeasons = seasonDirectories.filter(entry => parseSeasonNumber(entry.name) === Number(season));
        if (matchingSeasons.length === 0) {
            return { title: result.title || '', fileEntries: [], rateLimited };
        }

        const seasonListings = await Promise.all(
            matchingSeasons.map(entry => fetchListing(entry.url, { signal }))
        );
        for (const l of seasonListings) {
            if (l.rateLimited) rateLimited = true;
        }

        fileEntries = seasonListings.flatMap(listing =>
            (listing.entries || []).filter(entry => !entry.isDirectory)
        );
    }

    if (season != null && episode != null) {
        fileEntries = fileEntries.filter(entry => matchesEpisodeFile(entry.name, season, episode));
    }

    return {
        title: result.title || '',
        fileEntries,
        rateLimited
    };
}
