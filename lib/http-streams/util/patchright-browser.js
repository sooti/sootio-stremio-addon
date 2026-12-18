/**
 * Patchright browser contexts, one per proxy key, per cluster worker.
 *
 * Historically this was a single module-level context: any caller that asked for a
 * different proxy URL tore the existing context down, which killed a live OUO click-
 * through whenever the catalog crawler (or a differently-configured consumer) ran at
 * the same time. Contexts are now kept in a Map keyed by proxy URL, so callers with
 * distinct proxies coexist. Each key still gets a warm Chrome (cookies, SOCKS session,
 * CF challenge state) between calls.
 *
 * Usage:
 *   const ctx = await getPatchrightContext({ proxyUrl });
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

// One-off `docker exec node ...` processes (and tests) don't inherit the
// xvfb-run DISPLAY that the container entrypoint sets for the main worker.
// Reuse the already-running Xvfb display when present.
if (!process.env.DISPLAY) {
    try {
        if (fs.existsSync('/tmp/.X11-unix/X99')) process.env.DISPLAY = ':99';
    } catch { /* ignore */ }
}

const IDLE_MS = parseInt(process.env.PATCHRIGHT_IDLE_MS || `${10 * 60 * 1000}`, 10);
const MAX_CONTEXTS = Math.max(1, parseInt(process.env.PATCHRIGHT_MAX_CONTEXTS || '3', 10) || 3);
const CHROME_PATH = process.env.PATCHRIGHT_CHROME_PATH
    || process.env.VIEWCRATE_PW_CHROME_PATH
    || '/usr/bin/google-chrome';

// Headless-first trial switch. Default (unset/false) keeps the historical
// headless:false + Xvfb behaviour so existing CF/Turnstile solve rates are
// unaffected; set PATCHRIGHT_HEADLESS=1 to opt into headless:true for A/B tests.
const HEADLESS = /^(?:1|true|yes|on)$/i.test(String(process.env.PATCHRIGHT_HEADLESS || '').trim());

// Route-level blocking of non-essential subresources. Default ON; set
// PATCHRIGHT_BLOCK_NONESSENTIAL=0 (or false/off/no) to disable trivially.
// Only images/media/fonts and known ad/tracker hosts are aborted. Scripts,
// stylesheets, documents, XHR/fetch, websockets and everything on
// challenges.cloudflare.com are always allowed: consumers depend on computed
// styles for visibility checks and on Cloudflare/Turnstile scripts + frames.
const BLOCK_NONESSENTIAL = !/^(?:0|false|off|no)$/i.test(
    String(process.env.PATCHRIGHT_BLOCK_NONESSENTIAL ?? '1').trim()
);

const NONESSENTIAL_EXT_RE = /\.(?:png|jpe?g|gif|webp|svgz?|ico|mp4|mkv|webm|mp3|m3u8|woff2?|ttf)(?:$|[?#])/i;
const AD_HOST_RE = /(?:^|\.)(?:doubleclick\.net|googlesyndication\.com|rubiconproject\.com|vidverto\.io|adnxs\.com|taboola\.com|outbrain\.com)$/i;
const CF_CHALLENGE_HOST_RE = /(?:^|\.)challenges\.cloudflare\.com$/i;
const PROTECTED_RESOURCE_TYPES = new Set(['document', 'script', 'stylesheet', 'xhr', 'fetch', 'websocket', 'eventsource']);

function isNonEssentialRequestUrl(rawUrl) {
    try {
        const u = new URL(rawUrl);
        if (CF_CHALLENGE_HOST_RE.test(u.hostname)) return false;
        if (AD_HOST_RE.test(u.hostname)) return true;
        return NONESSENTIAL_EXT_RE.test(u.pathname);
    } catch {
        return false;
    }
}

async function installNonEssentialBlocking(ctx) {
    if (!BLOCK_NONESSENTIAL) return;
    const handler = (route) => {
        try {
            const req = route.request();
            const u = req.url();
            if (CF_CHALLENGE_HOST_RE.test(new URL(u).hostname)) return route.continue();
            const type = req.resourceType();
            if (PROTECTED_RESOURCE_TYPES.has(type)) {
                // Only ad hosts are blocked regardless of type; never block page
                // documents, scripts or styles from non-ad hosts.
                if (type === 'document' || !AD_HOST_RE.test(new URL(u).hostname)) return route.continue();
            }
            if (type === 'image' || type === 'media' || type === 'font') return route.abort('blockedbyclient');
            if (AD_HOST_RE.test(new URL(u).hostname)) return route.abort('blockedbyclient');
            if (!PROTECTED_RESOURCE_TYPES.has(type) && NONESSENTIAL_EXT_RE.test(new URL(u).pathname)) {
                return route.abort('blockedbyclient');
            }
            return route.continue();
        } catch {
            // Malformed URL, detached context, or aborted navigation: let it go.
            try { route.continue(); } catch {}
        }
    };
    try {
        // URL predicate keeps allowed requests (scripts/styles/XHR/docs) off the
        // interception path entirely, avoiding per-request protocol overhead.
        await ctx.route(isNonEssentialRequestUrl, handler);
    } catch {
        // Older patchright without URL-predicate routing: fall back to catch-all.
        await ctx.route('**/*', handler).catch(() => {});
    }
}

// proxyKey ('socks5://...' or '' for direct) -> { ctx, promise, lastUsed, proxyUrl }
const contexts = new Map();
let _sweepTimer = null;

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

async function closeEntry(entry) {
    if (!entry?.ctx) return;
    const ctx = entry.ctx;
    entry.ctx = null;
    try { await ctx.close(); } catch {}
}

function openPageCount(entry) {
    try { return entry?.ctx?.pages?.().length ?? 0; } catch { return 0; }
}

function isIdle(entry) {
    // A context with more than the initial blank page has work on it. Do not evict it.
    return !entry.promise && openPageCount(entry) <= 1;
}

async function evictLruIdle(exceptKey) {
    let victimKey = null;
    let victim = null;
    for (const [key, entry] of contexts) {
        if (key === exceptKey || !isIdle(entry)) continue;
        if (!victim || (entry.lastUsed || 0) < (victim.lastUsed || 0)) {
            victimKey = key;
            victim = entry;
        }
    }
    if (!victim) return false;
    contexts.delete(victimKey);
    await closeEntry(victim);
    console.log(`[patchright] evicted LRU idle context '${victimKey || '(direct)'}' (cap ${MAX_CONTEXTS})`);
    return true;
}

async function ensureCapacity(exceptKey) {
    if (contexts.size < MAX_CONTEXTS) return;
    if (await evictLruIdle(exceptKey)) return;
    // Every context is actively serving pages; closing one would abort in-flight work
    // (the original singleton bug). Overflow the cap temporarily instead.
    console.log(`[patchright] ${contexts.size} contexts alive, all busy; allowing temporary overflow past cap ${MAX_CONTEXTS}`);
}

function sweepIdleContexts() {
    const now = Date.now();
    for (const [key, entry] of [...contexts]) {
        if (!entry.ctx || entry.promise) continue;
        if (openPageCount(entry) > 1) { entry.lastUsed = now; continue; }
        if (now - (entry.lastUsed || 0) <= IDLE_MS) continue;
        contexts.delete(key);
        closeEntry(entry);
        console.log(`[patchright] closed idle context '${key || '(direct)'}' after ${Math.round(IDLE_MS / 1000)}s`);
    }
    if (contexts.size === 0 && _sweepTimer) {
        clearInterval(_sweepTimer);
        _sweepTimer = null;
    }
}

function scheduleIdleClose() {
    if (_sweepTimer) return;
    _sweepTimer = setInterval(sweepIdleContexts, Math.max(30_000, Math.floor(IDLE_MS / 4))).unref();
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

    // Playwright also leaves /tmp/playwright-artifacts-* dirs behind when a browser
    // crashes or a context is killed. Downloads are disabled above, but sweep stale
    // artifact dirs by age so a crash cannot strand multi-GB partial files.
    const ARTIFACT_MAX_AGE_MS = 2 * 60 * 60 * 1000;
    for (const name of names) {
        if (!name.startsWith("playwright-artifacts-")) continue;
        const target = path.join(tmp, name);
        try {
            const stat = fs.statSync(target);
            if (!stat.isDirectory() || now - stat.mtimeMs < ARTIFACT_MAX_AGE_MS) continue;
            fs.rmSync(target, { recursive: true, force: true });
        } catch { /* raced with another worker */ }
    }
}

/**
 * Get a warm patchright context for a proxy key. Launches on first use of that key and
 * reuses it thereafter. Contexts for other proxy keys are left untouched.
 */
export async function getPatchrightContext({ proxyUrl } = {}) {
    const proxyKey = proxyUrl || '';
    const now = Date.now();

    const existing = contexts.get(proxyKey);
    if (existing) {
        existing.lastUsed = now;
        if (existing.ctx) return existing.ctx;
        if (existing.promise) return existing.promise;
    }

    await ensureCapacity(proxyKey);

    // A concurrent call may have created the entry while we awaited eviction.
    const raced = contexts.get(proxyKey);
    if (raced) {
        raced.lastUsed = Date.now();
        if (raced.ctx) return raced.ctx;
        if (raced.promise) return raced.promise;
    }

    const entry = { ctx: null, promise: null, lastUsed: now, proxyUrl: proxyUrl || '' };
    contexts.set(proxyKey, entry);

    entry.promise = (async () => {
        pruneStaleProfiles();
        const dir = profileDir(proxyKey);
        try { fs.mkdirSync(dir, { recursive: true }); } catch {}
        const ctx = await chromium.launchPersistentContext(dir, {
            executablePath: CHROME_PATH,
            headless: HEADLESS,
            viewport: null,
            // Scraping a redirect/download link makes Chrome start downloading the full
            // MKV into Playwright's /tmp/playwright-artifacts-* dir. Several GB per
            // context filled the host disk. We never consume browser downloads.
            acceptDownloads: false,
            proxy: parseProxy(proxyUrl),
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--window-size=1280,900'
            ]
        });
        // closePatchrightBrowser may have run while we were launching.
        if (contexts.get(proxyKey) !== entry) {
            try { await ctx.close(); } catch {}
            throw new Error('patchright context closed during launch');
        }
        ctx.on('close', () => {
            if (contexts.get(proxyKey) === entry) contexts.delete(proxyKey);
        });
        await installNonEssentialBlocking(ctx);
        // Hide visibility APIs so background tabs still tick
        await ctx.addInitScript(() => {
            Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
            Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
            document.hasFocus = () => true;
        });
        entry.ctx = ctx;
        entry.promise = null;
        entry.lastUsed = Date.now();
        scheduleIdleClose();
        return ctx;
    })();

    try {
        return await entry.promise;
    } catch (err) {
        entry.promise = null;
        if (contexts.get(proxyKey) === entry) contexts.delete(proxyKey);
        throw err;
    }
}

export async function closePatchrightBrowser() {
    if (_sweepTimer) { clearInterval(_sweepTimer); _sweepTimer = null; }
    const entries = [...contexts.values()];
    contexts.clear();
    for (const entry of entries) {
        entry.promise = null;
        await closeEntry(entry);
    }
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
