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
