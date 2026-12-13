/**
 * Internet Archive Search Module
 * Talks to archive.org's two public, unauthenticated JSON APIs:
 *   - GET /advancedsearch.php?q=...&output=json  -> Solr item search
 *   - GET /metadata/:identifier                  -> item manifest (files[] + metadata{})
 * A file inside an item is served from the stable, Range-capable
 * `https://archive.org/download/:identifier/:path` (302s to an iaXXXXXX node,
 * which answers 206) — no hoster extraction, no cookies, no signing.
 * Reference: https://archive.org/developers/md-read.html
 */

import PTT from '../../../util/parse-torrent-title.js';
import { getSortedMatches, normalizeTitle, containsWords, removeYear } from '../../utils/parsing.js';
import { makeRequest } from '../../utils/http.js';
import { isValidVideo, isSamplePath } from '../../../common/torrent-utils.js';

const PROVIDER_LOG = 'InternetArchive';

export const BASE_URL = (process.env.HTTP_INTERNETARCHIVE_BASE_URL || 'https://archive.org').replace(/\/+$/, '');

const REQUEST_TIMEOUT = parseInt(process.env.HTTP_INTERNETARCHIVE_TIMEOUT, 10) || 10000;
const SEARCH_ROWS = parseInt(process.env.HTTP_INTERNETARCHIVE_SEARCH_ROWS, 10) || 40;
// Item manifests are dominated by per-frame thumbnail entries, so a 1000-file item
// is ~400KB of JSON. The shared makeRequest cap is 2MB — raise it here only, since a
// truncated manifest silently loses the exact files we came for.
const METADATA_MAX_BYTES = parseInt(process.env.HTTP_INTERNETARCHIVE_METADATA_MAX_BYTES, 10) || 12 * 1024 * 1024;

const SEARCH_CACHE_TTL = parseInt(process.env.HTTP_INTERNETARCHIVE_SEARCH_CACHE_TTL, 10) || 15 * 60 * 1000;
const METADATA_CACHE_TTL = parseInt(process.env.HTTP_INTERNETARCHIVE_METADATA_CACHE_TTL, 10) || 30 * 60 * 1000;
const searchCache = new Map();
const metadataCache = new Map();

// archive.org indexes far more than video. Excluding by mediatype is cheaper than
// downloading a manifest just to find no playable file — but `data` MUST stay in:
// plenty of full-series rips are uploaded under it (the item this provider was built
// against, star-trek-voyager-laserdisc-720p-24, is mediatype:data).
const EXCLUDED_MEDIATYPES = ['audio', 'texts', 'image', 'software', 'collection', 'account', 'web', 'etree'];
// `tvarchive` items are 1-hour off-air news captures that only serve 60s clips.
const EXCLUDED_COLLECTIONS = ['tvarchive', 'tvnews'];
// Auto-mirrored uploads: never the film/episode itself, always a clip about it.
const JUNK_IDENTIFIER_PREFIXES = ['youtube-', 'twitch-vod-', 'twitch-'];

function pruneCache(cache, ttl) {
    const now = Date.now();
    for (const [key, entry] of cache) {
        if (now - entry.ts >= ttl) cache.delete(key);
    }
}

/**
 * Solr treats `:` `(` `)` `"` and friends as syntax, so a raw title like
 * "Star Trek: Voyager" would be parsed as a field query. Strip to word characters.
 */
function sanitizeForSolr(title) {
    return String(title || '')
        .replace(/[^\p{L}\p{N}\s'&-]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Two query shapes, because neither alone is sufficient.
 *
 * `phrase` requires the title words CONTIGUOUS, which is precise but misses any
 * upload that wedges a word into the middle of the name — "Star Trek DS9 Deep Space
 * Nine Complete v2 Laserdisc" never matches the phrase "star trek deep space nine",
 * so the best DS9 rip on the site was invisible.
 *
 * `terms` requires every word to be present in any position, which finds it (rank 2)
 * at the cost of far wider recall ("the matrix" goes from ~130 to ~1015 hits). That
 * recall is affordable only because containsWords, the extra-word penalty and the
 * file-level gates downstream still have to agree.
 *
 * So both run and the results are merged.
 */
function buildSearchUrl(query, mode = 'phrase') {
    const cleaned = sanitizeForSolr(query);
    if (!cleaned) return null;

    const words = cleaned.split(' ').filter(Boolean);
    const titleClause = mode === 'terms'
        ? words.join(' AND ')
        : `"${cleaned}"`;
    if (!titleClause) return null;

    const clauses = [
        `title:(${titleClause})`,
        `NOT mediatype:(${EXCLUDED_MEDIATYPES.join(' OR ')})`,
        `NOT collection:(${EXCLUDED_COLLECTIONS.join(' OR ')})`
    ];

    const params = new URLSearchParams();
    params.set('q', clauses.join(' AND '));
    for (const field of ['identifier', 'title', 'year', 'date', 'downloads']) {
        params.append('fl[]', field);
    }
    params.append('sort[]', 'downloads desc');
    params.set('rows', String(SEARCH_ROWS));
    params.set('page', '1');
    params.set('output', 'json');

    return `${BASE_URL}/advancedsearch.php?${params.toString()}`;
}

async function fetchJson(url, { signal = null, maxBodySize = undefined } = {}) {
    const response = await makeRequest(url, {
        signal,
        timeout: REQUEST_TIMEOUT,
        maxRetries: 0,
        maxBodySize,
        headers: { Accept: 'application/json' }
    });

    if (!response?.body) return null;
    if (response.statusCode && response.statusCode >= 400) {
        console.log(`[${PROVIDER_LOG}] HTTP ${response.statusCode} for ${url.substring(0, 120)}`);
        return null;
    }

    try {
        return JSON.parse(response.body);
    } catch {
        console.log(`[${PROVIDER_LOG}] Unparseable JSON from ${url.substring(0, 120)}`);
        return null;
    }
}

function itemYear(doc) {
    const year = parseInt(doc?.year, 10);
    if (Number.isFinite(year)) return year;
    const dateMatch = String(doc?.date || '').match(/(19|20)\d{2}/);
    return dateMatch ? parseInt(dateMatch[0], 10) : null;
}

function isJunkIdentifier(identifier) {
    const lower = String(identifier || '').toLowerCase();
    return JUNK_IDENTIFIER_PREFIXES.some(prefix => lower.startsWith(prefix));
}

async function searchItems(query, mode = 'phrase', signal = null) {
    const url = buildSearchUrl(query, mode);
    if (!url) return [];

    pruneCache(searchCache, SEARCH_CACHE_TTL);
    const cached = searchCache.get(url);
    if (cached) return cached.data;

    const json = await fetchJson(url, { signal });
    const docs = Array.isArray(json?.response?.docs) ? json.response.docs : [];
    const items = docs
        .filter(doc => doc?.identifier && !isJunkIdentifier(doc.identifier))
        .map(doc => ({
            identifier: doc.identifier,
            // Solr returns `title` as an array when the item declares it more than once.
            title: Array.isArray(doc.title) ? doc.title[0] : (doc.title || doc.identifier),
            downloads: parseInt(doc.downloads, 10) || 0,
            year: itemYear(doc)
        }));

    searchCache.set(url, { ts: Date.now(), data: items });
    return items;
}

// Uploader-written item titles carry a lot of release cruft ("... Complete from
// Laserdisc 720p24 x265 6ch"). Words like these must not count against a candidate
// when measuring how far its title strays from the requested work.
const TITLE_NOISE = new Set([
    'complete', 'collection', 'series', 'season', 'seasons', 'episode', 'episodes',
    'full', 'movie', 'film', 'restored', 'remaster', 'remastered', 'remux', 'edition',
    'cut', 'version', 'ver', 'from', 'the', 'a', 'an', 'and', 'of', 'in', 'on',
    'dvd', 'bluray', 'blu', 'ray', 'laserdisc', 'ld', 'vhs', 'hd', 'sd', 'uhd', 'web',
    'webrip', 'bdrip', 'dvdrip', 'hdtv', 'x264', 'x265', 'h264', 'h265', 'hevc', 'avc',
    'aac', 'ac3', 'dts', 'ddp', 'mp4', 'mkv', 'avi', 'ia', 'archive', 'org',
    'ch', 'bit', 'fps', 'p24', 'public', 'domain', 'free', 'hq'
]);

function significantTokens(text) {
    return normalizeTitle(String(text || ''))
        .split(' ')
        .filter(word => word.length > 0)
        .filter(word => !TITLE_NOISE.has(word))
        .filter(word => !/^\d+$/.test(word))
        .filter(word => !/^\d{3,4}p\d*$/.test(word))
        .filter(word => !/^\d+k$/.test(word));
}

/**
 * Cinemeta hands series a RANGE string ("1995-2001"), not a number, so an unguarded
 * `item.year === expectedYear` is always false and `Math.abs(item.year - expectedYear)`
 * is NaN — silently killing the year signal for every series. Take the first year.
 */
export function toComparableYear(value) {
    if (value == null) return null;
    const match = String(value).match(/(19|20)\d{2}/);
    return match ? parseInt(match[0], 10) : null;
}

function rankItems(items, query, expectedYear = null) {
    if (!items.length) return [];

    const wantedYear = toComparableYear(expectedYear);
    const queryTokens = new Set(significantTokens(query));

    // The shared strict title gate rejects titles that add real words beyond the query,
    // which is exactly what an archive.org upload title always does — so it is skipped
    // here and replaced by containsWords (every query word must be present) plus an
    // extra-word penalty. The real precision gate for this provider is at the FILE
    // level in loadInternetArchiveContent(), not the item level.
    return getSortedMatches(items, query, { minScore: 40, skipStrongGate: true })
        .filter(item => containsWords(item.title, query))
        .map(item => {
            let adjustedScore = item.score || 0;

            if (wantedYear && item.year === wantedYear) adjustedScore += 25;
            if (wantedYear && item.year && Math.abs(item.year - wantedYear) > 1) adjustedScore -= 15;

            // Each extra real word is a chance this is a different work ("The Matrix"
            // vs "The Matrix Reloaded"), so charge for it — but cheaply, since release
            // cruft that slipped past TITLE_NOISE would otherwise sink a good item.
            const extras = significantTokens(item.title).filter(word => !queryTokens.has(word));
            adjustedScore -= Math.min(30, extras.length * 6);

            // Downloads is the only popularity signal archive.org exposes, and it separates
            // a real rip from the dozen near-identical junk uploads that share its title.
            // Log-scaled so a 100k-download item can't outrank a better title match.
            adjustedScore += Math.min(15, Math.log10(Math.max(item.downloads, 1)) * 3);

            return { ...item, adjustedScore };
        })
        .sort((a, b) => (b.adjustedScore || 0) - (a.adjustedScore || 0));
}

/**
 * Search archive.org for a title and rank the item hits.
 * Tries the plain title first, then year-stripped/original-title variants — the
 * Solr `title:` field is exact-ish, so a near-miss returns nothing rather than noise.
 */
export async function scrapeInternetArchiveSearch(query, originalTitle = null, year = null, extraQueries = [], signal = null) {
    if (!query) return [];

    const variants = Array.from(new Set([
        removeYear(query),
        originalTitle,
        originalTitle ? removeYear(originalTitle) : null,
        ...extraQueries
    ].filter(Boolean).filter(v => v !== query)));

    // Both shapes of the primary title always run — the terms form is what finds an
    // upload whose name interleaves extra words, and it must not be skipped just
    // because the phrase form already returned a decent pile.
    const plan = [
        { q: query, mode: 'phrase' },
        { q: query, mode: 'terms' },
        ...variants.map(v => ({ q: v, mode: 'phrase' }))
    ];

    const merged = new Map();
    for (let i = 0; i < plan.length; i++) {
        const { q, mode } = plan[i];
        for (const item of await searchItems(q, mode, signal)) {
            if (!merged.has(item.identifier)) merged.set(item.identifier, item);
        }
        // Variants exist to rescue a thin search, not to widen an already-rich one —
        // but only start skipping once both primary forms have run.
        if (i >= 1 && merged.size >= 25) break;
    }

    return rankItems([...merged.values()], query, year);
}

async function getItemMetadata(identifier, signal = null) {
    pruneCache(metadataCache, METADATA_CACHE_TTL);
    const cached = metadataCache.get(identifier);
    if (cached) return cached.data;

    const json = await fetchJson(`${BASE_URL}/metadata/${encodeURIComponent(identifier)}`, {
        signal,
        maxBodySize: METADATA_MAX_BYTES
    });

    metadataCache.set(identifier, { ts: Date.now(), data: json });
    return json;
}

/**
 * Build the public download URL for a file. `name` is a path inside the item and can
 * contain `/`, so encode per segment — encodeURIComponent on the whole thing would
 * escape the separators and 404.
 */
export function buildDownloadUrl(identifier, name) {
    const path = String(name || '')
        .split('/')
        .map(segment => encodeURIComponent(segment))
        .join('/');
    return `${BASE_URL}/download/${encodeURIComponent(identifier)}/${path}`;
}

function basename(path) {
    const parts = String(path || '').split('/');
    return parts[parts.length - 1] || '';
}

function seasonFromPath(path) {
    for (const segment of String(path || '').split('/').slice(0, -1)) {
        const match = segment.match(/\bseason\s*0*(\d{1,2})\b/i) || segment.match(/\bs0*(\d{1,2})\b/i);
        if (match) return parseInt(match[1], 10);
    }
    return null;
}

/**
 * Does this file path hold season/episode? Archive uploads are hand-named, so this
 * accepts the explicit forms (S01E03, 1x03, "Episode 3") on either the full path or
 * the basename, plus the common "Season 1/03 - Title.mkv" layout where the season
 * only exists as a parent directory.
 */
export function matchesEpisodeFile(path, season, episode) {
    const expectedSeason = Number(season);
    const expectedEpisode = Number(episode);
    const name = basename(path);

    for (const text of [name, path]) {
        const parsed = PTT.parse(text) || {};
        if (Number.isFinite(parsed?.season) && Number.isFinite(parsed?.episode)) {
            if (parsed.season === expectedSeason && parsed.episode === expectedEpisode) return true;
        }
        if (Number.isFinite(parsed?.season) && Array.isArray(parsed?.episodes) && parsed.episodes.includes(expectedEpisode)) {
            if (parsed.season === expectedSeason) return true;
        }
    }

    const explicit = [
        new RegExp(`\\bS0*${expectedSeason}\\s*[.\\-_ ]?\\s*E0*${expectedEpisode}\\b`, 'i'),
        new RegExp(`\\b${expectedSeason}\\s*x\\s*0*${expectedEpisode}\\b`, 'i')
    ];
    if (explicit.some(pattern => pattern.test(name))) return true;

    // Season lives in a parent directory: only then is a bare episode number trustworthy.
    if (seasonFromPath(path) === expectedSeason) {
        const bare = [
            new RegExp(`\\bE(?:p|pisode)?\\.?\\s*0*${expectedEpisode}\\b`, 'i'),
            new RegExp(`^0*${expectedEpisode}\\b`)
        ];
        if (bare.some(pattern => pattern.test(name))) return true;
    }

    return false;
}

/**
 * A multi-episode file ("S01E01E02 - The Caretaker.mkv") is the right result for both
 * episodes it contains, and PTT only reports the first one.
 */
export function matchesMultiEpisodeFile(path, season, episode) {
    const name = basename(path);
    const match = name.match(new RegExp(`\\bS0*${Number(season)}((?:\\s*[.\\-_ ]?E\\d{1,3})+)\\b`, 'i'));
    if (!match) return false;
    const episodes = [...match[1].matchAll(/E(\d{1,3})/gi)].map(m => parseInt(m[1], 10));
    return episodes.includes(Number(episode));
}

/**
 * Archive.org measures the real frame height of every file it holds, and uploaders
 * routinely mislabel: `NightOfTheLivingDead_1080p.mp4` is a height-480 derivative.
 * Trust the manifest over the filename.
 */
function resolutionFromHeight(file) {
    const height = parseInt(file?.height, 10);
    if (!Number.isFinite(height) || height <= 0) return null;
    for (const tier of [2160, 1080, 720, 540, 480]) {
        if (height >= tier * 0.95) return `${tier}p`;
    }
    return 'other';
}

/** `length` is seconds ("5752.82") on video and mm:ss ("95:51") on audio derivatives. */
function durationSeconds(file) {
    const raw = file?.length;
    if (raw == null) return null;
    const text = String(raw).trim();
    if (/^\d+(\.\d+)?$/.test(text)) return parseFloat(text);
    const parts = text.split(':').map(Number);
    if (parts.some(Number.isNaN)) return null;
    return parts.reduce((total, part) => total * 60 + part, 0);
}

// Derivatives IA generates for legacy devices. All are sub-360p re-encodes of a source
// file that is already in the same item, so they only ever add noise to the stream list.
const JUNK_FORMATS = new Set(['ogg video', '512kb mpeg4', 'animated gif', 'thumbnail']);
// DVD-image derivatives: VIDEO_TS is the 10-second menu loop and VTS_nn_n are the
// per-title chunks of a film that is also present whole.
const DVD_ARTIFACT_RE = /^(VIDEO_TS|VTS_\d+_\d+)/i;
const MIN_HEIGHT = parseInt(process.env.HTTP_INTERNETARCHIVE_MIN_HEIGHT, 10) || 360;

function isPlayableFile(file, entry) {
    // IA keeps superseded uploads under history/files/ — same name, stale bytes.
    if (entry.name.startsWith('history/files/')) return false;
    if (JUNK_FORMATS.has(String(file?.format || '').toLowerCase())) return false;
    if (DVD_ARTIFACT_RE.test(entry.displayName)) return false;

    const height = parseInt(file?.height, 10);
    if (Number.isFinite(height) && height > 0 && height < MIN_HEIGHT) return false;

    return true;
}

function toFileEntry(identifier, file) {
    const name = file?.name || '';
    return {
        identifier,
        name,
        displayName: basename(name),
        label: basename(name),
        size: parseInt(file?.size, 10) || 0,
        format: file?.format || '',
        resolution: resolutionFromHeight(file),
        duration: durationSeconds(file),
        // Derivatives (a re-encode IA generated from the uploaded original) carry the
        // source filename in `original`; they're playable but never higher quality.
        isDerivative: file?.source === 'derivative',
        url: buildDownloadUrl(identifier, name)
    };
}

/**
 * Loose "is this file the work we asked for" test. Archive filenames are as often
 * `NightOfTheLivingDead.m2ts` as `Night of the Living Dead.mp4`, and the word-based
 * containsWords cannot see inside a run-together name — so compare the punctuation-
 * and space-stripped forms too.
 */
export function fileNamesWork(fileName, title) {
    if (!title) return false;
    if (containsWords(fileName, title)) return true;
    const compactTitle = normalizeTitle(title).replace(/\s+/g, '');
    if (compactTitle.length < 4) return false;
    return normalizeTitle(fileName).replace(/\s+/g, '').includes(compactTitle);
}

/**
 * Two entries with an identical byte count inside one item are the same encode filed
 * twice (IA's `.ia.mp4` alias of an original). Keep the original.
 */
function dedupeBySize(entries) {
    const bySize = new Map();
    const unsized = [];
    for (const entry of entries) {
        if (!entry.size) {
            unsized.push(entry);
            continue;
        }
        const existing = bySize.get(entry.size);
        if (!existing || (existing.isDerivative && !entry.isDerivative)) {
            bySize.set(entry.size, entry);
        }
    }
    return [...bySize.values(), ...unsized];
}

/**
 * Resolve a matched item down to a flat list of playable file entries.
 * For series this filters to the requested episode; for movies it drops files whose
 * names look unrelated to the title whenever the item holds a whole shelf of videos.
 */
export async function loadInternetArchiveContent(item, type = 'movie', season = null, episode = null, title = '', signal = null) {
    if (!item?.identifier) return { title: '', fileEntries: [] };

    const metadata = await getItemMetadata(item.identifier, signal);
    const files = Array.isArray(metadata?.files) ? metadata.files : [];
    if (files.length === 0) return { title: item.title || '', fileEntries: [] };

    // A trailer, a menu loop or a news clip is never the feature. Series episodes go as
    // short as ~11 minutes (animation), so they get a much lower floor than films.
    const minDuration = type === 'series'
        ? parseInt(process.env.HTTP_INTERNETARCHIVE_MIN_EPISODE_SECONDS, 10) || 300
        : parseInt(process.env.HTTP_INTERNETARCHIVE_MIN_MOVIE_SECONDS, 10) || 1200;
    const minFileSize = parseInt(process.env.HTTP_INTERNETARCHIVE_MIN_FILE_SIZE, 10) || 50 * 1024 * 1024;

    const videos = dedupeBySize(files
        .filter(file => file?.name && !isSamplePath(file.name))
        .map(file => ({ file, entry: toFileEntry(item.identifier, file) }))
        .filter(({ file, entry }) => isPlayableFile(file, entry))
        .map(({ entry }) => entry)
        .filter(entry => isValidVideo(entry.displayName, entry.size, minFileSize, PROVIDER_LOG))
        .filter(entry => entry.duration == null || entry.duration >= minDuration));

    if (type === 'series' && season != null && episode != null) {
        const matched = videos.filter(entry =>
            matchesEpisodeFile(entry.name, season, episode) || matchesMultiEpisodeFile(entry.name, season, episode)
        );
        return { title: item.title || '', fileEntries: matched };
    }

    if (videos.length <= 3) {
        return { title: item.title || '', fileEntries: videos };
    }

    // A big item is either one film in many encodes (fine) or a shelf of unrelated films
    // ("100 Public Domain Classics"), where returning everything would serve the wrong
    // movie. Keeping only files that name the title handles both.
    const wanted = removeYear(title || item.title || '');
    const titled = videos.filter(entry => fileNamesWork(entry.displayName, wanted));
    return { title: item.title || '', fileEntries: titled };
}
