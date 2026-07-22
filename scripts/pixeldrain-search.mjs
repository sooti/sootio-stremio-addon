#!/usr/bin/env node
// Search the pixeldrain FTS5 index.
// Usage:
//   node scripts/pixeldrain-search.mjs "phantom lawyer"
//   node scripts/pixeldrain-search.mjs --videos-only --limit=10 "interstellar 1080p"

import Database from 'better-sqlite3';

const args = process.argv.slice(2);
const flags = {};
const positional = [];
for (const a of args) {
    if (a.startsWith('--')) {
        const [k, v] = a.replace(/^--/, '').split('=');
        flags[k] = v ?? true;
    } else {
        positional.push(a);
    }
}

const DB_PATH = flags.db || 'data/pixeldrain-index.db';
const LIMIT = Number(flags.limit ?? 25);
const VIDEOS_ONLY = !!flags['videos-only'];
const query = positional.join(' ').trim();

if (!query) {
    console.error('usage: pixeldrain-search.mjs [--videos-only] [--limit=N] "<query>"');
    process.exit(1);
}

const db = new Database(DB_PATH, { readonly: true });

// FTS5 query: tokenize, escape, join with AND. Quote tokens to disable FTS operators.
const tokens = query.match(/[A-Za-z0-9]+/g) || [];
if (tokens.length === 0) {
    console.error('no searchable tokens in query');
    process.exit(1);
}
const ftsQuery = tokens.map(t => `"${t.replace(/"/g, '""')}"`).join(' ');

const sql = `
    SELECT f.id, f.name, f.size, f.mime_type, f.is_video, f.date_upload, f.views, f.downloads,
           bm25(files_fts) AS rank
    FROM files_fts
    JOIN files f ON f.rowid = files_fts.rowid
    WHERE files_fts MATCH ?
    ${VIDEOS_ONLY ? 'AND f.is_video = 1' : ''}
    ORDER BY rank
    LIMIT ?
`;

const rows = db.prepare(sql).all(ftsQuery, LIMIT);

if (rows.length === 0) {
    console.log(`no matches for: ${query}`);
    process.exit(0);
}

console.log(`# ${rows.length} matches for: ${query}`);
for (const r of rows) {
    const sizeGb = r.size ? `${(r.size / 1e9).toFixed(2)} GB` : '-';
    const vid = r.is_video ? 'VID' : '   ';
    const url = `https://pixeldrain.com/u/${r.id}`;
    console.log(`[${vid}] ${sizeGb.padStart(8)}  ${(r.mime_type || '').padEnd(22)}  ${r.name}`);
    console.log(`        ${url}  views=${r.views ?? 0} downloads=${r.downloads ?? 0}`);
}
