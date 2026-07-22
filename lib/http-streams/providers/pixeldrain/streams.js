/**
 * Pixeldrain HTTP Streams
 * Searches a Postgres (preferred) or SQLite FTS5 index of validated pixeldrain.com
 * video files and returns direct API stream URLs (Range-capable, no extraction).
 *
 * Postgres index: scripts/pixeldrain-build-pg-index.mjs
 * SQLite index:   scripts/pixeldrain-build-index.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import PTT from '../../../util/parse-torrent-title.js';
import { renderLanguageFlags, detectLanguagesFromTitle } from '../../../util/language-mapping.js';
import { formatSize, getResolutionFromName, isStrongTitleMatch } from '../../utils/parsing.js';
import { initPool, isPostgresAvailable } from '../../../util/postgres-client.js';

const PROVIDER = 'Pixeldrain';
const SQLITE_DB_PATH = process.env.PIXELDRAIN_DB_PATH
    || path.resolve(process.cwd(), 'data/pixeldrain-index.db');
const MAX_CANDIDATES = parseInt(process.env.PIXELDRAIN_MAX_CANDIDATES, 10) || 200;
const MAX_RESULTS = parseInt(process.env.PIXELDRAIN_MAX_RESULTS, 10) || 25;
const PG_QUERY_TIMEOUT_MS = parseInt(process.env.PIXELDRAIN_PG_QUERY_TIMEOUT_MS, 10) || 1500;

let _sqliteDb = null;
let _sqliteMissingLogged = false;
let _pgChecked = false;
let _pgUsable = false;
let _pgTableMissingLogged = false;

async function ensurePostgres() {
    if (_pgChecked) return _pgUsable;
    _pgChecked = true;
    try {
        const pool = await initPool();
        if (!pool) return false;
        const r = await pool.query(`SELECT to_regclass('public.pixeldrain_files') AS t`);
        if (r.rows[0]?.t) {
            _pgUsable = true;
        } else if (!_pgTableMissingLogged) {
            console.log(`[${PROVIDER}] Postgres reachable but pixeldrain_files table missing — run scripts/pixeldrain-build-pg-index.mjs`);
            _pgTableMissingLogged = true;
        }
    } catch (err) {
        console.warn(`[${PROVIDER}] Postgres init check failed: ${err.message}`);
    }
    return _pgUsable;
}

function getSqliteDb() {
    if (_sqliteDb) return _sqliteDb;
    if (!fs.existsSync(SQLITE_DB_PATH)) {
        if (!_sqliteMissingLogged) {
            console.log(`[${PROVIDER}] SQLite index not found at ${SQLITE_DB_PATH}`);
            _sqliteMissingLogged = true;
        }
        return null;
    }
    _sqliteDb = new Database(SQLITE_DB_PATH, { readonly: true, fileMustExist: true });
    _sqliteDb.pragma('query_only = ON');
    return _sqliteDb;
}

const STOPWORDS = new Set([
    'the', 'a', 'an', 'of', 'and', 'or', 'in', 'on', 'at', 'to', 'for',
    'with', 'by', 'from', 'is', 'it', 'as', 'be', 'this', 'that',
]);

function tokenize(text) {
    return (text || '').match(/[A-Za-z0-9]+/g) || [];
}

function meaningfulTokens(name) {
    return tokenize(name)
        .map(t => t.toLowerCase())
        .filter(t => t.length >= 2 && !STOPWORDS.has(t));
}

function buildTokenStrategies(name) {
    const tokens = meaningfulTokens(name);
    if (tokens.length === 0) return [];
    const strategies = [];
    strategies.push({ tokens, op: 'AND' });
    if (tokens.length > 3) {
        const longest = [...tokens].sort((a, b) => b.length - a.length).slice(0, 3);
        strategies.push({ tokens: longest, op: 'AND' });
    }
    if (tokens.length > 1) {
        strategies.push({ tokens, op: 'OR' });
    }
    return strategies;
}

function ftsSqliteLiteral(t) {
    return `"${t.replace(/"/g, '""')}"`;
}
function pgTsToken(t) {
    return t.replace(/[^A-Za-z0-9]/g, '');
}

function matchesEpisode(parsed, season, episode) {
    if (parsed.season == null && parsed.seasons == null) return false;
    const seasons = parsed.seasons || (parsed.season != null ? [parsed.season] : []);
    if (!seasons.includes(season)) return false;
    if (parsed.episode == null && parsed.episodes == null) return true;
    const episodes = parsed.episodes || (parsed.episode != null ? [parsed.episode] : []);
    return episodes.includes(episode);
}

function tokenOverlap(targetTokens, candidateText) {
    if (!candidateText) return 0;
    const candTokens = new Set(meaningfulTokens(candidateText));
    let hits = 0;
    for (const t of targetTokens) if (candTokens.has(t)) hits++;
    return hits;
}

function scoreCandidate(parsed, info, target, targetTokens) {
    if (target.type === 'series') {
        if (!matchesEpisode(parsed, target.season, target.episode)) return -1;
    }
    const overlapRatio = target.type === 'movie' ? 0.7 : 0.5;
    const required = Math.max(1, Math.ceil(targetTokens.length * overlapRatio));
    const titleOverlap = tokenOverlap(targetTokens, parsed.title || info.name);
    if (titleOverlap < required) return -1;
    // Strict title gate: the parsed work-name must actually be the requested title, not
    // merely share a word (e.g. reject "Bright Eyes In The Dark" for query "Dark").
    if (!isStrongTitleMatch(parsed.title || info.name, target.name)) return -1;
    // Movies: require exact year match when both sides have a year. If candidate
    // filename has no year we keep it (some uploads omit year).
    if (target.type === 'movie' && target.year && parsed.year && parsed.year !== target.year) {
        return -1;
    }
    let score = titleOverlap * 100;
    if (target.type === 'series') score += 500;
    if (target.year && parsed.year && parsed.year === target.year) score += 200;
    const res = parsed.resolution || getResolutionFromName(info.name);
    if (res === '2160p' || res === '4k') score += 80;
    else if (res === '1080p') score += 60;
    else if (res === '720p') score += 30;
    else if (res === '480p') score += 5;
    if (info.size && info.size > 5e8) score += 10;
    if (info.downloads) score += Math.min(20, Math.log10(info.downloads + 1) * 5);
    return score;
}

function buildStream(info, parsed) {
    const sizeStr = formatSize(info.size);
    const resolution = parsed.resolution || getResolutionFromName(info.name);
    const codec = parsed.codec ? ` • ${parsed.codec.toUpperCase()}` : '';
    const langs = detectLanguagesFromTitle(info.name);
    const flags = renderLanguageFlags(langs);
    const qualityLabel = resolution && resolution !== 'other' ? resolution : 'HTTP';
    const titleLines = [
        info.name,
        `💾 ${sizeStr} • 🎞 ${qualityLabel}${codec}${flags ? ` • ${flags}` : ''}`,
        `🔗 Pixeldrain`,
    ];
    return {
        name: `[HS+] Pixeldrain`,
        title: titleLines.join('\n'),
        url: `https://pixeldrain.com/api/file/${info.id}`,
        resolution: resolution && resolution !== 'other' ? resolution : undefined,
        languages: langs,
        behaviorHints: { bingeGroup: `pixeldrain-${qualityLabel}` },
    };
}

function resolveTarget(type, season, episode, cinemetaDetails) {
    const name = cinemetaDetails?.name;
    if (!name) return null;
    const year = cinemetaDetails?.year ? parseInt(String(cinemetaDetails.year).slice(0, 4), 10) : null;
    return {
        type,
        name,
        year: Number.isFinite(year) ? year : null,
        season: type === 'series' ? Number(season) : null,
        episode: type === 'series' ? Number(episode) : null,
    };
}

async function queryPostgres(strategies) {
    const pool = await initPool();
    if (!pool) return null;
    for (const { tokens, op } of strategies) {
        const cleaned = tokens.map(pgTsToken).filter(Boolean);
        if (cleaned.length === 0) continue;
        const ts = cleaned.join(op === 'OR' ? ' | ' : ' & ');
        try {
            const sql = `
                SELECT id, name, size, mime_type, is_video, downloads,
                       ts_rank_cd(name_tsv, q) AS rank
                FROM pixeldrain_files,
                     to_tsquery('simple', $1) q
                WHERE name_tsv @@ q AND is_video = TRUE
                ORDER BY rank DESC
                LIMIT $2
            `;
            const start = Date.now();
            const r = await pool.query({ text: sql, values: [ts, MAX_CANDIDATES] });
            if (r.rows.length > 0) {
                console.log(`[${PROVIDER}] pg ${op} match: ${r.rows.length} rows in ${Date.now() - start}ms`);
                return r.rows.map(row => ({
                    id: row.id,
                    name: row.name,
                    size: row.size != null ? Number(row.size) : null,
                    mime_type: row.mime_type,
                    is_video: row.is_video ? 1 : 0,
                    downloads: row.downloads,
                }));
            }
        } catch (err) {
            console.warn(`[${PROVIDER}] pg query failed (${op}): ${err.message}`);
            return null;
        }
    }
    return [];
}

function querySqlite(strategies) {
    const db = getSqliteDb();
    if (!db) return null;
    for (const { tokens, op } of strategies) {
        const ftsQuery = tokens.map(ftsSqliteLiteral).join(op === 'OR' ? ' OR ' : ' ');
        try {
            const rows = db.prepare(`
                SELECT f.id, f.name, f.size, f.mime_type, f.is_video, f.downloads
                FROM files_fts
                JOIN files f ON f.rowid = files_fts.rowid
                WHERE files_fts MATCH ? AND f.is_video = 1
                ORDER BY bm25(files_fts)
                LIMIT ?
            `).all(ftsQuery, MAX_CANDIDATES);
            if (rows.length > 0) {
                console.log(`[${PROVIDER}] sqlite ${op} match: ${rows.length} rows`);
                return rows;
            }
        } catch (err) {
            console.warn(`[${PROVIDER}] sqlite query failed (${op}): ${err.message}`);
            return null;
        }
    }
    return [];
}

export async function getPixeldrainStreams(id, type, season = null, episode = null, config = {}, cinemetaDetails = null) {
    const target = resolveTarget(type, season, episode, cinemetaDetails);
    if (!target) {
        console.log(`[${PROVIDER}] No metadata for ${id}`);
        return [];
    }
    const strategies = buildTokenStrategies(target.name);
    if (strategies.length === 0) return [];

    let rows = null;
    if (await ensurePostgres()) {
        rows = await queryPostgres(strategies);
    }
    if (rows == null || rows.length === 0) {
        rows = querySqlite(strategies) ?? [];
    }
    if (rows.length === 0) {
        console.log(`[${PROVIDER}] No match for "${target.name}"`);
        return [];
    }

    const targetTokens = meaningfulTokens(target.name);
    const scored = [];
    for (const r of rows) {
        const parsed = PTT.parse(r.name) || {};
        const score = scoreCandidate(parsed, r, target, targetTokens);
        if (score < 0) continue;
        scored.push({ info: r, parsed, score });
    }
    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, MAX_RESULTS);

    if (top.length === 0) {
        console.log(`[${PROVIDER}] ${rows.length} candidates but none passed year/episode filter for "${target.name}"`);
        return [];
    }

    console.log(`[${PROVIDER}] "${target.name}" -> ${top.length} streams (from ${rows.length} candidates)`);
    return top.map(({ info, parsed }) => buildStream(info, parsed));
}
