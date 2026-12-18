import Cinemeta from '../../../util/cinemeta.js';
import { makeRequest } from '../../utils/http.js';
import { createStickyTorClient } from '../../utils/sticky-tor.js';

const DEFAULT_BASE_URL = (process.env.VIXSRC_BASE_URL || 'https://vixsrc.to').replace(/\/+$/, '');
const REQUEST_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    'Accept': '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'X-Requested-With': 'XMLHttpRequest'
};
const TOR_PROXY_URL = process.env.HTTP_STREAMS_TOR_PROXY_URL || '';

function parseHeightFromPlaylist(playlistText) {
    let maxHeight = 0;
    const regex = /RESOLUTION=\d+x(\d+)/gi;
    let m;
    while ((m = regex.exec(playlistText)) !== null) {
        const h = parseInt(m[1], 10);
        if (!Number.isNaN(h) && h > maxHeight) maxHeight = h;
    }
    return maxHeight || undefined;
}

function parseLanguagesFromPlaylist(playlistText) {
    const langs = new Set();
    const regex = /LANGUAGE="([a-z]{2,3})"/gi;
    let m;
    while ((m = regex.exec(playlistText)) !== null) langs.add(m[1].toLowerCase());
    return Array.from(langs);
}

function extractTitle(html) {
    const match = html.match(/<title>([^<]+)<\/title>/i);
    if (!match) return '';
    return match[1].replace(/\s*\|\s*vixsrc[^|]*$/i, '').trim();
}

async function resolveTmdbId(id, type) {
    const value = String(id || '').trim();
    if (!value) return null;
    if (!value.startsWith('tt')) return value;
    try {
        const meta = await Cinemeta.getMeta(type === 'series' ? 'series' : 'movie', value);
        const candidate = meta?.moviedb_id || meta?.tmdb_id || meta?.tmdbId;
        if (candidate) return String(candidate);
    } catch (err) {
        console.log(`[VixSrc] Cinemeta lookup failed for ${value}: ${err.message}`);
    }
    return null;
}

function buildApiUrl(tmdbId, type, season, episode) {
    if (type === 'series' || type === 'tv' || season != null || episode != null) {
        const s = season || 1;
        const e = episode || 1;
        return `${DEFAULT_BASE_URL}/api/tv/${tmdbId}/${s}/${e}?lang=en`;
    }
    return `${DEFAULT_BASE_URL}/api/movie/${tmdbId}?lang=en`;
}

function buildPlaylistUrl(html, embedUrl) {
    const tokenMatch = html.match(/['"]token['"]\s*:\s*['"]([^'"]+)['"]/i);
    const expiresMatch = html.match(/['"]expires['"]\s*:\s*['"]([^'"]+)['"]/i);
    if (!tokenMatch || !expiresMatch) return null;

    let basePlaylist = null;
    const streamsMatch = html.match(/window\.streams\s*=\s*(\[[\s\S]*?\]);/i);
    if (streamsMatch) {
        try {
            const streams = JSON.parse(streamsMatch[1]);
            const active = streams.find(s => s?.active) || streams[0];
            if (active?.url) basePlaylist = active.url;
        } catch { /* fall through */ }
    }
    if (!basePlaylist) {
        const urlMatch = html.match(/url\s*:\s*['"]([^'"]*\/playlist\/[^'"]*)['"]/i);
        if (urlMatch) basePlaylist = urlMatch[1];
    }
    if (!basePlaylist) return null;
    try {
        const parsed = new URL(basePlaylist.replace(/\\\//g, '/'), embedUrl);
        parsed.searchParams.set('token', tokenMatch[1]);
        parsed.searchParams.set('expires', expiresMatch[1]);
        parsed.searchParams.set('lang', 'en');
        return parsed.toString();
    } catch {
        return null;
    }
}

async function fetchViaStickyTor(url, headers = {}) {
    const target = new URL(url);
    const client = createStickyTorClient(TOR_PROXY_URL, target.hostname);
    try {
        return await client.get(url, headers);
    } finally {
        client.destroy();
    }
}

export async function getVixSrcStreams(tmdbId, type, season = null, episode = null) {
    const resolvedId = await resolveTmdbId(tmdbId, type);
    if (!resolvedId) {
        console.warn(`[VixSrc] Could not resolve TMDB id for ${tmdbId}`);
        return [];
    }
    const apiUrl = buildApiUrl(resolvedId, type, season, episode);
    let apiResponse = null;
    let embedUrl = null;
    let embedResponse = null;
    let playlistResponse = null;

    try {
        if (TOR_PROXY_URL) {
            const target = new URL(apiUrl);
            for (let attempt = 1; attempt <= 3; attempt++) {
                const client = createStickyTorClient(TOR_PROXY_URL, target.hostname);
                try {
                    const apiRes = await client.get(apiUrl, { ...REQUEST_HEADERS, Referer: `${DEFAULT_BASE_URL}/` });
                    if (apiRes.statusCode < 200 || apiRes.statusCode >= 300) {
                        console.warn(`[VixSrc] API failed (${apiRes.statusCode}) for ${apiUrl} (attempt ${attempt}/3)`);
                        continue;
                    }
                    let parsed;
                    try { parsed = JSON.parse(apiRes.body); } catch {
                        console.warn('[VixSrc] API returned non-JSON response');
                        continue;
                    }
                    if (!parsed?.src) continue;
                    embedUrl = new URL(parsed.src, DEFAULT_BASE_URL).toString();
                    const embedRes = await client.get(embedUrl, { ...REQUEST_HEADERS, Referer: `${DEFAULT_BASE_URL}/` });
                    if (embedRes.statusCode < 200 || embedRes.statusCode >= 300) {
                        console.warn(`[VixSrc] Embed failed (${embedRes.statusCode}) for ${embedUrl} (attempt ${attempt}/3)`);
                        continue;
                    }
                    const playlistUrl = buildPlaylistUrl(embedRes.body, embedUrl);
                    if (!playlistUrl) {
                        console.warn('[VixSrc] Could not extract playlist URL from embed page');
                        continue;
                    }
                    playlistResponse = await client.get(playlistUrl, { ...REQUEST_HEADERS, Referer: embedUrl });
                    if (playlistResponse.statusCode < 200 || playlistResponse.statusCode >= 300) {
                        console.warn(`[VixSrc] Playlist failed (${playlistResponse.statusCode}) for ${playlistUrl} (attempt ${attempt}/3)`);
                        continue;
                    }
                    const playlistText = playlistResponse.body || '';
                    const height = parseHeightFromPlaylist(playlistText);
                    const languages = parseLanguagesFromPlaylist(playlistText);
                    const title = extractTitle(embedRes.body) || `VixSrc ${resolvedId}`;
                    return [{
                        name: '[HS+] VixSrc',
                        title: height ? `${title}\n🔗 VixSrc ${height}p` : `${title}\n🔗 VixSrc`,
                        url: playlistUrl,
                        resolution: height ? `${height}p` : undefined,
                        languages,
                        behaviorHints: {
                            bingeGroup: 'vixsrc-streams',
                            notWebReady: true,
                            proxyHeaders: {
                                request: {
                                    Referer: embedUrl,
                                    'User-Agent': REQUEST_HEADERS['User-Agent']
                                }
                            }
                        }
                    }];
                } catch (err) {
                    console.warn(`[VixSrc] Tor attempt ${attempt}/3 failed: ${err.message}`);
                } finally {
                    client.destroy();
                }
            }
            return [];
        }

        const apiRes = await makeRequest(apiUrl, { headers: { ...REQUEST_HEADERS, Referer: `${DEFAULT_BASE_URL}/` }, timeout: 12000 });
        if (apiRes.statusCode < 200 || apiRes.statusCode >= 300) {
            console.warn(`[VixSrc] Failed to load API ${apiUrl} (${apiRes.statusCode})`);
            return [];
        }
        let parsed;
        try { parsed = JSON.parse(apiRes.body || '{}'); } catch { return []; }
        if (!parsed?.src) return [];
        embedUrl = new URL(parsed.src, DEFAULT_BASE_URL).toString();
        embedResponse = await makeRequest(embedUrl, { headers: { ...REQUEST_HEADERS, Referer: `${DEFAULT_BASE_URL}/` }, timeout: 12000 });
        if (embedResponse.statusCode < 200 || embedResponse.statusCode >= 300) return [];
        const playlistUrl = buildPlaylistUrl(embedResponse.body, embedUrl);
        if (!playlistUrl) return [];
        playlistResponse = await makeRequest(playlistUrl, { headers: { ...REQUEST_HEADERS, Referer: embedUrl }, timeout: 12000 });
        if (playlistResponse.statusCode < 200 || playlistResponse.statusCode >= 300) return [];
        const playlistText = playlistResponse.body || '';
        const height = parseHeightFromPlaylist(playlistText);
        const languages = parseLanguagesFromPlaylist(playlistText);
        const title = extractTitle(embedResponse.body) || `VixSrc ${resolvedId}`;
        return [{
            name: '[HS+] VixSrc',
            title: height ? `${title}\n🔗 VixSrc ${height}p` : `${title}\n🔗 VixSrc`,
            url: playlistUrl,
            resolution: height ? `${height}p` : undefined,
            languages,
            behaviorHints: {
                bingeGroup: 'vixsrc-streams',
                notWebReady: true,
                proxyHeaders: { request: { Referer: embedUrl, 'User-Agent': REQUEST_HEADERS['User-Agent'] } }
            }
        }];
    } catch (error) {
        console.error('[VixSrc] Error fetching streams:', error.message);
        return [];
    }
}
