#!/usr/bin/env node
// Mine pixeldrain URLs from Reddit via pullpush.io (Pushshift mirror).
// Pages backward in time across both submissions and comments.
// Usage:
//   node scripts/pixeldrain-mine-pullpush.mjs [--out=data/pixeldrain-pullpush-ids.txt] [--max-pages=200] [--page-size=100]

import fs from 'node:fs';
import path from 'node:path';
import { fetch as undiciFetch } from 'undici';

const args = Object.fromEntries(
    process.argv.slice(2).map(a => {
        const [k, v] = a.replace(/^--/, '').split('=');
        return [k, v ?? true];
    })
);

const ENDPOINTS = (args.endpoints || 'submission,comment').split(',');

const OUT = args.out || 'data/pixeldrain-pullpush-ids.txt';
const META_OUT = args.meta || 'data/pixeldrain-pullpush-meta.jsonl';
const MAX_PAGES = Number(args['max-pages'] ?? 200);
const PAGE_SIZE = Number(args['page-size'] ?? 100);
const SLEEP_MS = Number(args.sleep ?? 800);

fs.mkdirSync(path.dirname(OUT), { recursive: true });

const ID_RE = /pixeldrain\.com\/u\/([A-Za-z0-9]{8})/g;
const seen = new Set();
const ids = new Set();

if (fs.existsSync(OUT)) {
    for (const line of fs.readFileSync(OUT, 'utf8').split('\n')) {
        const id = line.trim();
        if (id) ids.add(id);
    }
    console.log(`[resume] loaded ${ids.size} existing ids`);
}

const idStream = fs.createWriteStream(OUT, { flags: 'a' });
const metaStream = fs.createWriteStream(META_OUT, { flags: 'a' });

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function extractIds(text, source) {
    if (!text) return [];
    const found = [];
    let m;
    ID_RE.lastIndex = 0;
    while ((m = ID_RE.exec(text)) !== null) {
        const id = m[1];
        if (!ids.has(id)) {
            ids.add(id);
            idStream.write(id + '\n');
            metaStream.write(JSON.stringify({ id, source, ts: new Date().toISOString() }) + '\n');
            found.push(id);
        }
    }
    return found;
}

async function pageEndpoint(endpoint, fieldFn) {
    const beforeArg = args[`before-${endpoint}`] || args.before;
    let before = beforeArg ? Number(beforeArg) : Math.floor(Date.now() / 1000);
    let pages = 0;
    let totalNew = 0;
    while (pages < MAX_PAGES) {
        const url = `https://api.pullpush.io/reddit/search/${endpoint}/?q=pixeldrain.com&size=${PAGE_SIZE}&before=${before}`;
        let json;
        try {
            const res = await undiciFetch(url, {
                headers: { 'Accept': 'application/json', 'User-Agent': 'sootio-pd-pullpush/0.1' },
                signal: AbortSignal.timeout(30000),
            });
            if (!res.ok) {
                console.log(`[${endpoint}] http ${res.status}, sleeping 5s`);
                await sleep(5000);
                continue;
            }
            json = await res.json();
        } catch (e) {
            console.log(`[${endpoint}] err ${e.message}, sleeping 5s`);
            await sleep(5000);
            continue;
        }
        const items = json?.data || [];
        if (items.length === 0) {
            console.log(`[${endpoint}] empty page, stopping (pages=${pages}, new ids=${totalNew})`);
            break;
        }
        let pageNew = 0;
        let oldest = before;
        for (const it of items) {
            const text = fieldFn(it);
            const newIds = extractIds(text, `${endpoint}/${it.id || ''}`);
            pageNew += newIds.length;
            if (it.created_utc && it.created_utc < oldest) oldest = it.created_utc;
        }
        totalNew += pageNew;
        pages++;
        const oldestDate = new Date(oldest * 1000).toISOString().slice(0, 10);
        console.log(`[${endpoint}] page=${pages} items=${items.length} new_ids=${pageNew} total_new=${totalNew} total_ids=${ids.size} oldest=${oldestDate}`);
        if (oldest >= before) {
            console.log(`[${endpoint}] cursor stuck at ${before}, stopping`);
            break;
        }
        before = oldest;
        await sleep(SLEEP_MS);
    }
    return { pages, totalNew };
}

console.log(`[start] endpoints=${ENDPOINTS.join(',')} max_pages=${MAX_PAGES} page_size=${PAGE_SIZE} sleep_ms=${SLEEP_MS}`);

if (ENDPOINTS.includes('submission')) {
    const subResult = await pageEndpoint('submission', it =>
        [it.selftext, it.url, it.title].filter(Boolean).join(' ')
    );
    console.log(`\n=== submissions done: pages=${subResult.pages} new_ids=${subResult.totalNew} ===\n`);
}

if (ENDPOINTS.includes('comment')) {
    const cmtResult = await pageEndpoint('comment', it => it.body || '');
    console.log(`\n=== comments done: pages=${cmtResult.pages} new_ids=${cmtResult.totalNew} ===\n`);
}

idStream.end();
metaStream.end();
console.log(`[done] total unique ids: ${ids.size} -> ${OUT}`);
