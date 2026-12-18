/**
 * Small patchright helpers for pages that only render or issue their real
 * download URL in a real browser (Cloudflare interstitials, Turnstile-gated
 * hosters, linkpilot-style JS chains).
 *
 * The shared browser context in ../util/patchright-browser.js is reused so a
 * warm Chrome (and its Cloudflare cookies) survives across requests.
 */

import * as config from '../../config.js';
import { getPatchrightContext, clickTurnstileOnce } from '../util/patchright-browser.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export function getPatchrightProxyUrl() {
    return process.env.HTTP_RESOLVER_BROWSER_PROXY_URL
        || config.FLARESOLVERR_PROXY_URL
        || process.env.FLARESOLVERR_PROXY_URL
        || '';
}

export function looksLikeBrowserChallenge(title = '', text = '', html = '') {
    const t = String(title || '');
    const body = String(text || '');
    const raw = String(html || '');
    if (/just a moment|attention required|performing security verification|checking your browser|verify you are human|please wait\.\.\./i.test(t)) {
        return true;
    }
    if (/performing security verification|checking your browser before accessing|enable javascript and cookies to continue|verify you are human/i.test(body)) {
        return true;
    }
    if (body.trim().length < 80 && /cf-chl|challenge-platform|cf-turnstile|verify_turnstile/i.test(raw)) {
        return true;
    }
    return false;
}

/**
 * Navigate to `url` in patchright and return the settled HTML. When a
 * Cloudflare/Turnstile interstitial is shown, click the widget periodically
 * until the real page appears (or `timeout` expires).
 */
export async function fetchPageWithPatchright(url, options = {}) {
    const {
        proxyUrl = getPatchrightProxyUrl(),
        timeout = 45000,
        readySelector = null,
        clickTurnstile = true,
        settleMs = 800
    } = options;

    const ctx = await getPatchrightContext({ proxyUrl });
    const page = await ctx.newPage();
    const startedAt = Date.now();
    // One wall-clock budget covers navigation + challenge polling so a slow
    // goto cannot extend the caller's timeout to ~2x.
    const deadline = startedAt + timeout;
    let response = null;
    let lastState = null;

    try {
        try {
            response = await page.goto(url, {
                waitUntil: 'domcontentloaded',
                timeout: Math.max(1, deadline - Date.now())
            });
        } catch (err) {
            // A redirect during a Cloudflare challenge can abort the first
            // navigation; the page may still finish settling below.
            if (!/interrupted|ERR_ABORTED|navigation/i.test(String(err?.message || ''))) {
                throw err;
            }
        }

        while (Date.now() < deadline) {
            await sleep(600);
            const state = await page.evaluate((selector) => {
                const title = document.title || '';
                const body = document.body?.innerText || '';
                const html = document.documentElement?.outerHTML || '';
                const hasSelector = selector ? Boolean(document.querySelector(selector)) : true;
                return {
                    title,
                    url: location.href,
                    bodyLen: body.trim().length,
                    bodyStart: body.slice(0, 300),
                    htmlStart: html.slice(0, 4000),
                    hasSelector
                };
            }, readySelector).catch(() => null);
            if (!state) continue; // navigation in progress
            lastState = state;
            const challenge = looksLikeBrowserChallenge(state.title, state.bodyStart, state.htmlStart);
            const hasContent = state.bodyLen > 100 || state.hasSelector;
            if (!challenge && hasContent && state.hasSelector) break;
            if (clickTurnstile) {
                await clickTurnstileOnce(page).catch(() => {});
            }
        }

        if (settleMs > 0) await sleep(settleMs);
        const body = await page.content().catch(() => '');
        const finalUrl = page.url();
        const cookies = await ctx.cookies().catch(() => []);
        const userAgent = await page.evaluate(() => navigator.userAgent).catch(() => undefined);
        return {
            body,
            url: finalUrl,
            statusCode: response?.status?.() || null,
            headers: response?.headers?.() || {},
            cookies,
            userAgent,
            elapsedMs: Date.now() - startedAt,
            state: lastState
        };
    } finally {
        await page.close().catch(() => {});
    }
}

/**
 * Vik1ngfile / vikingfile file pages mint the real signed CDN URL only after
 * the page's Turnstile callback POSTs `cf-turnstile-response` back to the
 * file URL. Patchright can complete that widget; capture the JSON response.
 */
export async function resolveVik1ngWithPatchright(url, options = {}) {
    const {
        proxyUrl = getPatchrightProxyUrl(),
        timeout = 45000
    } = options;

    const ctx = await getPatchrightContext({ proxyUrl });
    const page = await ctx.newPage();
    const deadline = Date.now() + timeout;
    let payload = null;
    const target = String(url || '').replace(/\/+$/, '').toLowerCase();

    page.on('response', async (res) => {
        if (res.request().method() !== 'POST') return;
        if (String(res.url() || '').replace(/\/+$/, '').toLowerCase() !== target) return;
        try {
            const json = await res.json();
            if (json && (json['direct-link'] || json.link)) payload = json;
        } catch {
            // ignore non-JSON responses
        }
    });

    try {
        await page.goto(url, {
            waitUntil: 'domcontentloaded',
            timeout: Math.max(1, deadline - Date.now())
        }).catch(() => {});
        let lastClick = 0;
        while (Date.now() < deadline && !payload) {
            if (Date.now() - lastClick > 1500) {
                await clickTurnstileOnce(page).catch(() => {});
                lastClick = Date.now();
            }
            await sleep(500);
        }
        if (!payload) return null;
        return payload['direct-link'] || payload.link || null;
    } finally {
        await page.close().catch(() => {});
    }
}

/**
 * Resolve a linkpilot-style `en.thenaukriadda.in/?sid=...` wrapper to the
 * driveseed URL it redirects to. The chain is server-rendered forms plus a
 * small client-side timer; the real browser handles the CF challenge on the
 * wrapper host and the JS redirect at the end.
 */
export async function resolveLinkpilotWithPatchright(url, options = {}) {
    const {
        proxyUrl = getPatchrightProxyUrl(),
        // LinkPilot's gateway page can take ~2 minutes under load (CF challenge +
        // lazy WordPress ads + the server's own form round-trips). The old 70s cap
        // cut off otherwise successful chains.
        timeout = 180000
    } = options;

    const ctx = await getPatchrightContext({ proxyUrl });
    const page = await ctx.newPage();
    const deadline = Date.now() + timeout;
    let submittedLanding = false;
    let submittedStage1 = false;
    let clickedGenerate = false;
    let clickedContinue = false;
    let clickedGo = false;
    let finalTarget = null;

    const evaluateState = () => page.evaluate(() => ({
        title: document.title || '',
        url: location.href,
        bodyStart: (document.body?.innerText || '').slice(0, 300),
        hasLand: Boolean(document.querySelector('#lp-land')),
        hasS1: Boolean(document.querySelector('#lp-s1-form')),
        hasGenerate: Boolean(document.querySelector('#lp-btn-generate')),
        hasContinue: Boolean(document.querySelector('#lp-btn-continue')),
        hasGo: Boolean(document.querySelector('#lp-btn-go')),
        goHref: document.querySelector('#lp-btn-go')?.getAttribute('href') || null,
        replaceTarget: (() => {
            const scripts = [...document.scripts].map(s => s.textContent || '').join('\n');
            const m = scripts.match(/location\.replace\(\s*["']([^"']+)["']/i)
                || scripts.match(/location\.href\s*=\s*["']([^"']+)["']/i);
            return m ? m[1].replace(/\\\//g, '/') : null;
        })()
    })).catch(() => null);

    try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});

        while (Date.now() < deadline) {
            await sleep(700);
            const state = await evaluateState();
            if (!state) continue;

            if (state.replaceTarget) {
                finalTarget = state.replaceTarget;
                break;
            }
            if (state.url && /^https?:\/\/(?:[a-z0-9-]+\.)*(?:driveseed|driveleech)\./i.test(state.url)) {
                finalTarget = state.url;
                break;
            }

            const challenge = looksLikeBrowserChallenge(state.title, state.bodyStart, '');
            if (challenge) {
                await clickTurnstileOnce(page).catch(() => {});
                continue;
            }

            if (state.hasLand && !submittedLanding) {
                submittedLanding = true;
                await page.evaluate(() => document.querySelector('#lp-land')?.submit()).catch(() => {});
                await sleep(1200);
                continue;
            }

            if (state.hasS1 && !submittedStage1) {
                submittedStage1 = true;
                await page.evaluate(() => document.querySelector('#lp-s1-form')?.submit()).catch(() => {});
                await sleep(1500);
                continue;
            }

            if (state.hasGenerate && !clickedGenerate) {
                clickedGenerate = true;
                await page.evaluate(() => document.querySelector('#lp-btn-generate')?.click()).catch(() => {});
                await sleep(7500);
                continue;
            }

            if (state.hasContinue && !clickedContinue) {
                clickedContinue = true;
                await page.evaluate(() => document.querySelector('#lp-btn-continue')?.click()).catch(() => {});
                await sleep(1000);
                continue;
            }

            if (state.hasGo && !clickedGo) {
                clickedGo = true;
                const href = state.goHref && state.goHref !== '#'
                    ? new URL(state.goHref, state.url).toString()
                    : null;
                if (href) {
                    await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
                } else {
                    await page.evaluate(() => document.querySelector('#lp-btn-go')?.click()).catch(() => {});
                }
                await sleep(1500);
                continue;
            }

            // Some gateway pages directly carry a redirect link.
            if (!state.hasGenerate && !state.hasS1 && !state.hasLand) {
                const direct = await page.evaluate(() => {
                    const a = document.querySelector('a#lp-btn-go[href], a[href*="driveseed."], a[href*="driveleech."]');
                    return a?.href || null;
                }).catch(() => null);
                if (direct) {
                    finalTarget = direct;
                    break;
                }
            }
        }

        return finalTarget;
    } finally {
        await page.close().catch(() => {});
    }
}

/**
 * Run a same-origin fetch inside a patchright page that already holds a solved
 * Cloudflare clearance for `originUrl`. Used for endpoints that reject plain
 * HTTP even with copied cookies because of Cloudflare's TLS/JS fingerprinting.
 */
export async function fetchInPatchrightPage(originUrl, requestUrl, options = {}) {
    const {
        proxyUrl = getPatchrightProxyUrl(),
        timeout = 45000,
        method = 'GET',
        headers = {},
        body = null
    } = options;
    const ctx = await getPatchrightContext({ proxyUrl });
    const page = await ctx.newPage();
    const deadline = Date.now() + timeout;
    try {
        await page.goto(originUrl, { waitUntil: 'domcontentloaded', timeout }).catch(() => {});
        while (Date.now() < deadline) {
            await sleep(600);
            const state = await page.evaluate(() => ({
                title: document.title || '',
                bodyStart: (document.body?.innerText || '').slice(0, 200),
                htmlStart: (document.documentElement?.outerHTML || '').slice(0, 3000)
            })).catch(() => null);
            if (!state) continue;
            if (!looksLikeBrowserChallenge(state.title, state.bodyStart, state.htmlStart)) break;
            await clickTurnstileOnce(page).catch(() => {});
        }
        const result = await page.evaluate(async ({ url, method, headers, body }) => {
            try {
                const resp = await fetch(url, {
                    method,
                    headers,
                    body: body == null ? undefined : body,
                    credentials: 'include'
                });
                return { status: resp.status, text: await resp.text() };
            } catch (err) {
                return { error: err?.message || String(err) };
            }
        }, { url: requestUrl, method, headers, body }).catch(err => ({ error: err?.message || String(err) }));
        return result;
    } finally {
        await page.close().catch(() => {});
    }
}

/**
 * Follow a server-side redirect (e.g. mkvcloud /m.php?id=...) in the browser
 * and return its Location target without downloading the file itself.
 */
export async function resolveRedirectWithPatchright(url, options = {}) {
    const { proxyUrl = getPatchrightProxyUrl(), timeout = 30000 } = options;
    const ctx = await getPatchrightContext({ proxyUrl });
    const page = await ctx.newPage();
    const deadline = Date.now() + timeout;
    let location = null;
    page.on('response', (res) => {
        const status = res.status();
        if (status >= 300 && status < 400) {
            const loc = res.headers()?.location;
            if (loc) location = new URL(loc, res.url()).toString();
        }
    });
    try {
        await page.goto(url, {
            waitUntil: 'commit',
            timeout: Math.max(1, deadline - Date.now())
        }).catch(() => {});
        while (Date.now() < deadline && !location) {
            await sleep(300);
        }
        return location;
    } finally {
        await page.close().catch(() => {});
    }
}
