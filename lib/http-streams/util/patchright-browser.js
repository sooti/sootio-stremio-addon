/**
 * Singleton patchright browser per cluster worker.
 *
 * Keeps one Chrome persistent context alive across all patchright consumers.
 * Avoids per-call Chrome launch, xvfb spawn, SOCKS handshake, and re-issued
 * CF challenges — cookies and TCP session are warm between calls.
 *
 * Usage:
 *   const ctx = await getPatchrightContext();
 *   const page = await ctx.newPage();
 *   try { ... } finally { await page.close(); }
 *
 * Requires DISPLAY set by Xvfb (Dockerfile CMD uses `xvfb-run -a node ...`).
 */

import { chromium } from 'patchright';
import path from 'path';
import fs from 'fs';
import os from 'os';
import cluster from 'cluster';

const IDLE_MS = parseInt(process.env.PATCHRIGHT_IDLE_MS || `${10 * 60 * 1000}`, 10);
const CHROME_PATH = process.env.PATCHRIGHT_CHROME_PATH
    || process.env.VIEWCRATE_PW_CHROME_PATH
    || '/usr/bin/google-chrome';

let _ctx = null;
let _ctxPromise = null;
let _lastUsed = 0;
let _idleTimer = null;
let _currentProxyKey = null;

function profileDir(proxyKey) {
    const id = cluster.worker?.id || process.pid;
    const base = process.env.PATCHRIGHT_PROFILE_DIR
        || path.join(os.tmpdir(), `patchright-profile-${id}`);
    return proxyKey ? `${base}-${proxyKey.replace(/[^a-z0-9]/gi, '_')}` : base;
}

function parseProxy(raw) {
    if (!raw) return undefined;
    try {
        const u = new URL(raw.replace(/^socks5h:\/\//, 'socks5://'));
        const proxy = { server: `${u.protocol}//${u.hostname}:${u.port}` };
        if (u.username) proxy.username = decodeURIComponent(u.username);
        if (u.password) proxy.password = decodeURIComponent(u.password);
        return proxy;
    } catch { return undefined; }
}

function scheduleIdleClose() {
    if (_idleTimer) return;
    _idleTimer = setInterval(async () => {
        if (!_ctx) { clearInterval(_idleTimer); _idleTimer = null; return; }
        if (Date.now() - _lastUsed > IDLE_MS) {
            try { await _ctx.close(); } catch {}
            _ctx = null;
            _currentProxyKey = null;
            clearInterval(_idleTimer);
            _idleTimer = null;
        }
    }, Math.max(30_000, Math.floor(IDLE_MS / 4))).unref();
}

// Persistent Chrome profiles live in /tmp and are ~60-100MB each. Worker recycling (and any
// one-off `docker exec node ...`) changes the pid, so a new profile is created and the old
// one was never removed: one container had 82 of them holding 8.2GB, which filled the host
// disk. Prune by AGE (not pid — container pids are reused, so /proc/N looks alive for stale
// dirs) once per launch. A profile idle for over an hour belongs to a dead worker: the
// context is torn down after PATCHRIGHT_IDLE_MS (10min) anyway.
//
// AGE ALONE DOES NOT BOUND COUNT. At ~489 worker recycles/day (~20/hour) a 90-minute age
// window leaves ~30 profiles resident at all times (~2GB), and a burst of short-lived
// one-off solver subprocesses can push hundreds of *young* profiles into the same window
// before the age rule can touch any of them (observed: 593 dirs / 2.0GB). So we also cap
// the COUNT: keep the newest PATCHRIGHT_PROFILE_MAX_COUNT (default 24) by directory mtime
// and delete everything older regardless of age.
//
// Safety vs. live workers: a live worker's Chrome keeps writing into its profile, so its
// directory mtime stays fresh; the cap keeps the 24 newest. With ~4 cluster workers that
// is a 6x margin — a live profile would have to be 20 places stale in the mtime ordering
// to be evicted, which cannot happen while its context is alive (closed after 10min idle).
// Deletion is skipped entirely for the directories retained by the cap.
const PROFILE_MAX_AGE_MS = parseInt(process.env.PATCHRIGHT_PROFILE_MAX_AGE_MS || String(90 * 60 * 1000), 10);
const PROFILE_MAX_COUNT = Math.max(1, parseInt(process.env.PATCHRIGHT_PROFILE_MAX_COUNT || '24', 10) || 24);
let lastProfilePrune = 0;

function pruneStaleProfiles() {
    if (Date.now() - lastProfilePrune < 10 * 60 * 1000) return;
    lastProfilePrune = Date.now();
    const tmp = os.tmpdir();
    let names;
    try { names = fs.readdirSync(tmp); } catch { return; }

    const now = Date.now();
    const entries = [];
    for (const name of names) {
        if (!name.startsWith('patchright-profile-')) continue;
        const target = path.join(tmp, name);
        try {
            const stat = fs.statSync(target);
            if (!stat.isDirectory()) continue;
            entries.push({ target, mtimeMs: stat.mtimeMs });
        } catch { /* raced with another worker */ }
    }

    // Newest first. Ties are harmless: only the ordering past index MAX_COUNT matters.
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const doomed = new Set();
    // 1) Age rule: anything idle longer than PROFILE_MAX_AGE_MS belongs to a dead worker.
    //    (A live worker's Chrome keeps touching the dir mtime, so this cannot hit a live one.)
    for (const entry of entries) {
        if (now - entry.mtimeMs >= PROFILE_MAX_AGE_MS) doomed.add(entry.target);
    }
    // 2) Count rule: keep the newest PROFILE_MAX_COUNT survivors, evict the rest by mtime.
    let kept = 0;
    for (const entry of entries) {
        if (doomed.has(entry.target)) continue;
        if (kept < PROFILE_MAX_COUNT) { kept += 1; continue; }
        doomed.add(entry.target);
    }

    let removed = 0;
    for (const target of doomed) {
        try {
            fs.rmSync(target, { recursive: true, force: true });
            removed += 1;
        } catch { /* another worker may have removed it */ }
    }
    if (removed > 0) {
        console.log(`[patchright] pruned ${removed} stale browser profile(s) from ${tmp} (kept newest ${PROFILE_MAX_COUNT})`);
    }
}

/**
 * Get a warm patchright context. Launches on first call, reuses thereafter.
 * If proxyUrl differs from the current context's proxy, tears down and relaunches.
 */
export async function getPatchrightContext({ proxyUrl } = {}) {
    _lastUsed = Date.now();
    const proxyKey = proxyUrl || '';

    if (_ctx && _currentProxyKey === proxyKey) return _ctx;
    if (_ctxPromise && _currentProxyKey === proxyKey) return _ctxPromise;

    // Different proxy: tear down and relaunch
    if (_ctx && _currentProxyKey !== proxyKey) {
        try { await _ctx.close(); } catch {}
        _ctx = null;
    }

    _currentProxyKey = proxyKey;
    _ctxPromise = (async () => {
        pruneStaleProfiles();
        const dir = profileDir(proxyKey);
        try { fs.mkdirSync(dir, { recursive: true }); } catch {}
        const ctx = await chromium.launchPersistentContext(dir, {
            executablePath: CHROME_PATH,
            headless: false,
            viewport: null,
            proxy: parseProxy(proxyUrl),
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--window-size=1280,900'
            ]
        });
        ctx.on('close', () => {
            if (_ctx === ctx) { _ctx = null; _currentProxyKey = null; }
        });
        // Hide visibility APIs so background tabs still tick
        await ctx.addInitScript(() => {
            Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
            Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
            document.hasFocus = () => true;
        });
        _ctx = ctx;
        _ctxPromise = null;
        scheduleIdleClose();
        return ctx;
    })();

    try {
        return await _ctxPromise;
    } catch (err) {
        _ctxPromise = null;
        _currentProxyKey = null;
        throw err;
    }
}

export async function closePatchrightBrowser() {
    if (_idleTimer) { clearInterval(_idleTimer); _idleTimer = null; }
    if (_ctx) {
        try { await _ctx.close(); } catch {}
        _ctx = null;
    }
    _ctxPromise = null;
    _currentProxyKey = null;
}

// Turnstile + CF interstitial helpers shared by all patchright consumers.

export async function clickTurnstileOnce(page) {
    for (const frame of page.frames()) {
        if (!/challenges\.cloudflare/i.test(frame.url())) continue;
        const el = await frame.frameElement().catch(() => null);
        if (!el) continue;
        const box = await el.boundingBox().catch(() => null);
        if (!box || box.width < 10) continue;
        try {
            await page.mouse.move(box.x + 15, box.y + box.height / 2, { steps: 8 });
            await new Promise(r => setTimeout(r, 200));
            await page.mouse.click(box.x + 15, box.y + box.height / 2);
            return true;
        } catch {}
    }
    return false;
}

export async function waitForCfPass(page, timeoutMs = 30000, { pollMs = 300, minBodyLen = 200 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let clickedAt = 0;
    while (Date.now() < deadline) {
        const s = await page.evaluate(() => ({
            title: document.title,
            hasChlMark: /Just a moment|Checking your browser|challenge-platform|cf-chl|_cf_chl_opt/i.test(document.documentElement.innerHTML),
            bodyLen: (document.body?.innerText || '').length
        })).catch(() => ({ hasChlMark: true, bodyLen: 0 }));
        if (!s.hasChlMark && !/Just a moment/i.test(s.title) && s.bodyLen > minBodyLen) return true;
        if (Date.now() - clickedAt > 6000) {
            await clickTurnstileOnce(page).catch(() => {});
            clickedAt = Date.now();
        }
        await new Promise(r => setTimeout(r, pollMs));
    }
    return false;
}

// Clean teardown on process exit
const onExit = async () => { await closePatchrightBrowser(); };
process.once('beforeExit', onExit);
process.once('SIGTERM', () => { onExit().finally(() => process.exit(0)); });
process.once('SIGINT', () => { onExit().finally(() => process.exit(0)); });
