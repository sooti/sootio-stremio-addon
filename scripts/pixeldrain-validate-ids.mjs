#!/usr/bin/env node
// Validate a list of pixeldrain IDs by hitting /api/file/{id}/info.
// Usage:
//   node scripts/pixeldrain-validate-ids.mjs --input=/tmp/pd-ids.txt [--concurrency=60] [--proxy=http://127.0.0.1:3128] [--out=data/pixeldrain-validated.jsonl] [--videos-only]

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { isVideo } from '../lib/util/extension-util.js';

const args = Object.fromEntries(
    process.argv.slice(2).map(a => {
        const [k, v] = a.replace(/^--/, '').split('=');
        return [k, v ?? true];
    })
);

const INPUT = args.input || '/tmp/pd-ids.txt';
const OUT = args.out || 'data/pixeldrain-validated.jsonl';
const ALIVE_IDS_OUT = args['alive-ids'] || 'data/pixeldrain-alive-ids.txt';
const CONCURRENCY = Number(args.concurrency ?? 60);
const PROXY_URL = args.proxy === true ? 'http://127.0.0.1:3128' : (args.proxy || process.env.PD_POC_PROXY || '');
const VIDEOS_ONLY = !!args['videos-only'];
const RESUME = !!args.resume;
const dispatcher = PROXY_URL ? new ProxyAgent(PROXY_URL) : undefined;
const API = 'https://pixeldrain.com/api/file';

if (!fs.existsSync(INPUT)) {
    console.error(`input file not found: ${INPUT}`);
    process.exit(1);
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });

const stats = {
    started_at: new Date().toISOString(),
    total_input: 0,
    checked: 0,
    alive: 0,
    dead: 0,
    videos: 0,
    errors: 0,
    proxy_fails: 0,
    rate_limited: 0,
    total_video_bytes: 0,
};

const STATS_FILE = OUT.replace(/\.jsonl$/, '') + '.stats.json';

const alreadyChecked = new Set();
if (RESUME && fs.existsSync(OUT)) {
    const prev = fs.readFileSync(OUT, 'utf8').split('\n').filter(Boolean);
    for (const line of prev) {
        try {
            const j = JSON.parse(line);
            if (j.id) alreadyChecked.add(j.id);
        } catch {}
    }
    console.log(`[resume] already checked: ${alreadyChecked.size}`);
}

let stopping = false;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });
process.on('uncaughtException', () => { stats.proxy_fails++; });
process.on('unhandledRejection', () => { stats.proxy_fails++; });

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function probe(id) {
    const MAX_RETRIES = 5;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        try {
            const res = await undiciFetch(`${API}/${id}/info`, {
                headers: { 'Accept': 'application/json', 'User-Agent': 'sootio-pd-validator/0.1' },
                dispatcher,
                signal: AbortSignal.timeout(15000),
            });
            if (res.status === 503 || res.status === 502 || res.status === 504) {
                stats.proxy_fails++;
                await sleep(200 + Math.random() * 500);
                continue;
            }
            if (res.status === 429) {
                stats.rate_limited++;
                await sleep(2000);
                continue;
            }
            if (res.status === 404) return { dead: true };
            if (!res.ok) return { error: true, status: res.status };
            const j = await res.json();
            if (!j || j.success === false) return { dead: true };
            return { info: j };
        } catch (e) {
            stats.proxy_fails++;
            await sleep(200 + Math.random() * 500);
        }
    }
    return { error: true };
}

function isVideoHit(info) {
    if (!info) return false;
    if (typeof info.mime_type === 'string' && info.mime_type.startsWith('video/')) return true;
    return isVideo(info.name || '');
}

const outStream = fs.createWriteStream(OUT, { flags: RESUME ? 'a' : 'w' });
const aliveStream = fs.createWriteStream(ALIVE_IDS_OUT, { flags: RESUME ? 'a' : 'w' });

function logResult(id, info) {
    const isVid = isVideoHit(info);
    if (VIDEOS_ONLY && !isVid) return;
    const rec = {
        id: info.id || id,
        name: info.name,
        size: info.size,
        mime_type: info.mime_type,
        date_upload: info.date_upload,
        views: info.views,
        downloads: info.downloads,
        is_video: isVid,
        url: `https://pixeldrain.com/u/${info.id || id}`,
    };
    outStream.write(JSON.stringify(rec) + '\n');
    aliveStream.write((info.id || id) + '\n');
    if (isVid) {
        stats.videos++;
        if (typeof info.size === 'number') stats.total_video_bytes += info.size;
    }
}

const queue = [];
const rl = readline.createInterface({ input: fs.createReadStream(INPUT), crlfDelay: Infinity });
for await (const line of rl) {
    const id = line.trim();
    if (!id || !/^[A-Za-z0-9]{8}$/.test(id)) continue;
    if (alreadyChecked.has(id)) continue;
    queue.push(id);
}
stats.total_input = queue.length;
console.log(`[start] queued=${queue.length} concurrency=${CONCURRENCY} proxy=${PROXY_URL || 'none'} videos_only=${VIDEOS_ONLY}`);
console.log(`[start] -> ${OUT}`);

let cursor = 0;
async function worker() {
    while (!stopping && cursor < queue.length) {
        const id = queue[cursor++];
        const r = await probe(id);
        stats.checked++;
        if (r?.info) {
            stats.alive++;
            logResult(id, r.info);
        } else if (r?.dead) {
            stats.dead++;
        } else {
            stats.errors++;
        }
    }
}

const startTs = Date.now();
const reporter = setInterval(() => {
    const elapsed = (Date.now() - startTs) / 1000;
    const rps = (stats.checked / elapsed).toFixed(1);
    const pct = ((stats.checked / Math.max(1, stats.total_input)) * 100).toFixed(2);
    const aliveRate = stats.checked ? ((stats.alive / stats.checked) * 100).toFixed(2) : '0';
    console.log(`[stats] ${pct}% checked=${stats.checked}/${stats.total_input} alive=${stats.alive} (${aliveRate}%) videos=${stats.videos} dead=${stats.dead} errors=${stats.errors} 429s=${stats.rate_limited} proxy_fails=${stats.proxy_fails} rps=${rps}`);
    fs.writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2));
}, 5000);

await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

clearInterval(reporter);
outStream.end();
aliveStream.end();
stats.ended_at = new Date().toISOString();
fs.writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2));
console.log(`[done] checked=${stats.checked} alive=${stats.alive} videos=${stats.videos} dead=${stats.dead} errors=${stats.errors}`);
