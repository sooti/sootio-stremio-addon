#!/usr/bin/env node
// Pixeldrain random-hash scraper POC.
// Usage: node scripts/pixeldrain-scraper-poc.mjs [--concurrency=20] [--total=100000] [--delay=0] [--proxy=http://127.0.0.1:3128]

import fs from 'node:fs';
import path from 'node:path';
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { isVideo } from '../lib/util/extension-util.js';

const args = Object.fromEntries(
    process.argv.slice(2).map(a => {
        const [k, v] = a.replace(/^--/, '').split('=');
        return [k, v ?? true];
    })
);

const CONCURRENCY = Number(args.concurrency ?? 20);
const TOTAL = Number(args.total ?? 100_000);
const DELAY_MS = Number(args.delay ?? 0);
const PROXY_URL = args.proxy === true ? 'http://127.0.0.1:3128' : (args.proxy || process.env.PD_POC_PROXY || '');
const dispatcher = PROXY_URL ? new ProxyAgent(PROXY_URL) : undefined;
const ID_LEN = 8;
const CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const API = 'https://pixeldrain.com/api/file';
const OUT_DIR = path.resolve('data');
const FINDS_FILE = path.join(OUT_DIR, 'pixeldrain-finds.jsonl');
const STATS_FILE = path.join(OUT_DIR, 'pixeldrain-poc-stats.json');

fs.mkdirSync(OUT_DIR, { recursive: true });

function randomId() {
    let s = '';
    for (let i = 0; i < ID_LEN; i++) {
        s += CHARSET[(Math.random() * CHARSET.length) | 0];
    }
    return s;
}

const stats = {
    started_at: new Date().toISOString(),
    attempts: 0,
    hits: 0,
    videos: 0,
    errors: 0,
    rate_limited: 0,
    proxy_fails: 0,
    last_finds: [],
};

let stopping = false;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });
process.on('uncaughtException', (err) => {
    stats.proxy_fails++;
    if (!stats._first_uncaught) {
        stats._first_uncaught = String(err && err.message || err);
    }
});
process.on('unhandledRejection', (err) => {
    stats.proxy_fails++;
});

async function probe(id) {
    const MAX_RETRIES = 5;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        try {
            const ctrl = AbortSignal.timeout(15000);
            const res = await undiciFetch(`${API}/${id}/info`, {
                headers: { 'Accept': 'application/json', 'User-Agent': 'sootio-pd-poc/0.1' },
                dispatcher,
                signal: ctrl,
            });
            if (res.status === 503 || res.status === 504 || res.status === 502) {
                stats.proxy_fails++;
                await sleep(200 + Math.random() * 500);
                continue;
            }
            if (res.status === 429) {
                stats.rate_limited++;
                await sleep(2000);
                continue;
            }
            if (res.status === 404) return null;
            if (!res.ok) {
                stats.errors++;
                return null;
            }
            const j = await res.json();
            if (!j || j.success === false) return null;
            return j;
        } catch (e) {
            stats.proxy_fails++;
            await sleep(200 + Math.random() * 500);
        }
    }
    stats.errors++;
    return null;
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function isVideoHit(info) {
    if (!info) return false;
    if (typeof info.mime_type === 'string' && info.mime_type.startsWith('video/')) return true;
    return isVideo(info.name || '');
}

function logFind(info) {
    const rec = {
        id: info.id,
        name: info.name,
        size: info.size,
        mime_type: info.mime_type,
        date_upload: info.date_upload,
        views: info.views,
        downloads: info.downloads,
        url: `https://pixeldrain.com/u/${info.id}`,
    };
    fs.appendFileSync(FINDS_FILE, JSON.stringify(rec) + '\n');
    stats.last_finds.unshift(rec);
    if (stats.last_finds.length > 10) stats.last_finds.length = 10;
}

function persistStats() {
    fs.writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2));
}

async function worker() {
    while (!stopping && stats.attempts < TOTAL) {
        const id = randomId();
        stats.attempts++;
        const info = await probe(id);
        if (info) {
            stats.hits++;
            const isVid = isVideoHit(info);
            if (isVid) {
                stats.videos++;
                logFind(info);
                console.log(`[VIDEO] ${id} ${info.name} (${(info.size / 1e9).toFixed(2)} GB) mime=${info.mime_type}`);
            } else {
                console.log(`[hit ] ${id} ${info.name} mime=${info.mime_type}`);
            }
        }
        if (DELAY_MS) await sleep(DELAY_MS);
    }
}

function fmtPct(n, d) {
    if (!d) return '0';
    return ((n / d) * 100).toFixed(4) + '%';
}

const startTs = Date.now();
const reporter = setInterval(() => {
    const elapsed = (Date.now() - startTs) / 1000;
    const rps = (stats.attempts / elapsed).toFixed(1);
    console.log(`[stats] attempts=${stats.attempts} hits=${stats.hits} videos=${stats.videos} errors=${stats.errors} proxy_fails=${stats.proxy_fails} 429s=${stats.rate_limited} hit_rate=${fmtPct(stats.hits, stats.attempts)} rps=${rps}`);
    persistStats();
}, 5000);

console.log(`[start] concurrency=${CONCURRENCY} total=${TOTAL} delay_ms=${DELAY_MS} proxy=${PROXY_URL || 'none'}`);
console.log(`[start] finds -> ${FINDS_FILE}`);

await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

clearInterval(reporter);
stats.ended_at = new Date().toISOString();
persistStats();
console.log(`[done] attempts=${stats.attempts} hits=${stats.hits} videos=${stats.videos}`);
