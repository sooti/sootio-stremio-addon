#!/usr/bin/env node
// Build SQLite FTS5 index over validated pixeldrain records.
// Usage: node scripts/pixeldrain-build-index.mjs [--db=data/pixeldrain-index.db] [--videos-only]

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import Database from 'better-sqlite3';

const args = Object.fromEntries(
    process.argv.slice(2).map(a => {
        const [k, v] = a.replace(/^--/, '').split('=');
        return [k, v ?? true];
    })
);

const DB_PATH = args.db || 'data/pixeldrain-index.db';
const VIDEOS_ONLY = !!args['videos-only'];
const INPUTS = (args.inputs || 'data/pixeldrain-validated.jsonl,data/pixeldrain-validated-cc.jsonl')
    .split(',').filter(p => fs.existsSync(p));

if (INPUTS.length === 0) {
    console.error('no input files found');
    process.exit(1);
}

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
fs.rmSync(DB_PATH, { force: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

db.exec(`
    CREATE TABLE files (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        size INTEGER,
        mime_type TEXT,
        is_video INTEGER NOT NULL,
        date_upload TEXT,
        views INTEGER,
        downloads INTEGER
    );
    CREATE INDEX idx_files_video ON files(is_video);
    CREATE INDEX idx_files_size ON files(size);
    CREATE VIRTUAL TABLE files_fts USING fts5(name, content='files', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
    CREATE TRIGGER files_ai AFTER INSERT ON files BEGIN
        INSERT INTO files_fts(rowid, name) VALUES (new.rowid, new.name);
    END;
`);

const insert = db.prepare(`
    INSERT OR IGNORE INTO files (id, name, size, mime_type, is_video, date_upload, views, downloads)
    VALUES (@id, @name, @size, @mime_type, @is_video, @date_upload, @views, @downloads)
`);

let total = 0;
let inserted = 0;
let skipped = 0;
const insertMany = db.transaction((rows) => {
    for (const r of rows) {
        const info = insert.run({
            id: r.id,
            name: r.name || '',
            size: r.size ?? null,
            mime_type: r.mime_type ?? null,
            is_video: r.is_video ? 1 : 0,
            date_upload: r.date_upload ?? null,
            views: r.views ?? null,
            downloads: r.downloads ?? null,
        });
        if (info.changes) inserted++; else skipped++;
    }
});

let batch = [];
for (const file of INPUTS) {
    const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    for await (const line of rl) {
        if (!line.trim()) continue;
        let r;
        try { r = JSON.parse(line); } catch { continue; }
        if (!r.id || !r.name) continue;
        if (VIDEOS_ONLY && !r.is_video) continue;
        batch.push(r);
        total++;
        if (batch.length >= 5000) { insertMany(batch); batch = []; }
    }
}
if (batch.length) insertMany(batch);

const stats = db.prepare('SELECT COUNT(*) c, SUM(is_video) v, SUM(size) bytes FROM files').get();
db.exec('INSERT INTO files_fts(files_fts) VALUES (\'optimize\')');
db.close();

console.log(`indexed: ${inserted} (skipped duplicates: ${skipped}, processed: ${total})`);
console.log(`db rows: ${stats.c}, videos: ${stats.v}, total size: ${(stats.bytes / 1e12).toFixed(2)} TB`);
console.log(`-> ${DB_PATH}`);
