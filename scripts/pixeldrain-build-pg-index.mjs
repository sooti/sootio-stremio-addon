#!/usr/bin/env node
// Build/refresh a Postgres index of validated pixeldrain files.
// Uses tsvector('simple') for filename full-text search (no stemming/stopwords).
// Reads JSONL files produced by pixeldrain-validate-ids.mjs.
//
// Usage:
//   node scripts/pixeldrain-build-pg-index.mjs
//   node scripts/pixeldrain-build-pg-index.mjs --inputs=data/a.jsonl,data/b.jsonl --videos-only --truncate

import fs from 'node:fs';
import readline from 'node:readline';
import { initPool, getPool } from '../lib/util/postgres-client.js';

const args = Object.fromEntries(
    process.argv.slice(2).map(a => {
        const [k, v] = a.replace(/^--/, '').split('=');
        return [k, v ?? true];
    })
);

const VIDEOS_ONLY = !!args['videos-only'];
const TRUNCATE = !!args.truncate;
const INPUTS = (args.inputs || 'data/pixeldrain-validated.jsonl,data/pixeldrain-validated-cc.jsonl,data/pixeldrain-validated-pp.jsonl')
    .split(',').filter(p => fs.existsSync(p));

if (INPUTS.length === 0) {
    console.error('no input files found');
    process.exit(1);
}

const pool = await initPool();
if (!pool) {
    console.error('Postgres not available — set POSTGRES_URL or POSTGRES_HOST/USER/PASSWORD/DB');
    process.exit(2);
}

const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS pixeldrain_files (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        size BIGINT,
        mime_type TEXT,
        is_video BOOLEAN NOT NULL DEFAULT FALSE,
        date_upload TIMESTAMPTZ,
        views INTEGER,
        downloads INTEGER,
        name_tsv TSVECTOR
    );
    CREATE INDEX IF NOT EXISTS idx_pixeldrain_name_tsv ON pixeldrain_files USING GIN (name_tsv);
    CREATE INDEX IF NOT EXISTS idx_pixeldrain_video ON pixeldrain_files (is_video);
    CREATE INDEX IF NOT EXISTS idx_pixeldrain_size ON pixeldrain_files (size);
`;

await pool.query(SCHEMA_SQL);
console.log('[pg] schema ensured');

if (TRUNCATE) {
    await pool.query('TRUNCATE pixeldrain_files');
    console.log('[pg] table truncated');
}

// Filenames use . _ - [ ] ( ) as separators that Postgres' tsvector default tokenizer
// treats as part of a single token. Pre-split on those before tsvector.
const TSV_EXPR = `to_tsvector('simple', regexp_replace($2, '[^A-Za-z0-9]+', ' ', 'g'))`;

const UPSERT_SQL = `
    INSERT INTO pixeldrain_files (id, name, size, mime_type, is_video, date_upload, views, downloads, name_tsv)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${TSV_EXPR})
    ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        size = EXCLUDED.size,
        mime_type = EXCLUDED.mime_type,
        is_video = EXCLUDED.is_video,
        date_upload = EXCLUDED.date_upload,
        views = EXCLUDED.views,
        downloads = EXCLUDED.downloads,
        name_tsv = EXCLUDED.name_tsv
`;

let total = 0;
let inserted = 0;

async function flushBatch(batch) {
    if (batch.length === 0) return;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        for (const r of batch) {
            await client.query(UPSERT_SQL, [
                r.id, r.name, r.size ?? null, r.mime_type ?? null,
                r.is_video ? true : false,
                r.date_upload ? new Date(r.date_upload) : null,
                r.views ?? null, r.downloads ?? null,
            ]);
        }
        await client.query('COMMIT');
        inserted += batch.length;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(`[pg] batch error: ${err.message}`);
    } finally {
        client.release();
    }
}

let batch = [];
for (const file of INPUTS) {
    console.log(`[pg] ingesting ${file}`);
    const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    for await (const line of rl) {
        if (!line.trim()) continue;
        let r;
        try { r = JSON.parse(line); } catch { continue; }
        if (!r.id || !r.name) continue;
        if (VIDEOS_ONLY && !r.is_video) continue;
        batch.push(r);
        total++;
        if (batch.length >= 500) {
            await flushBatch(batch);
            batch = [];
            if (inserted % 5000 < 500) console.log(`[pg] inserted ~${inserted}`);
        }
    }
}
await flushBatch(batch);

const counts = await pool.query(`
    SELECT COUNT(*) AS rows,
           SUM(CASE WHEN is_video THEN 1 ELSE 0 END)::bigint AS videos,
           SUM(size) AS bytes
    FROM pixeldrain_files
`);
console.log(`[pg] processed: ${total}, upserted: ${inserted}`);
console.log(`[pg] rows: ${counts.rows[0].rows}, videos: ${counts.rows[0].videos}, total: ${(Number(counts.rows[0].bytes || 0) / 1e12).toFixed(2)} TB`);

await pool.end();
