import test from 'node:test';
import assert from 'node:assert/strict';
import { isCloudflareChallenge } from '../lib/http-streams/utils/cloudflare.js';
import { rewriteDeadHubcloudUrl } from '../lib/http-streams/utils/hubcloud-hosts.js';
import { isLikelyPostPageUrl } from '../lib/http-streams/utils/parsing.js';
import { isMkvCinemasHost, isForeignSitePage } from '../lib/http-streams/providers/mkvcinemas/search.js';
import flaresolverrManager, { computeMaxConcurrent } from '../lib/util/flaresolverr-manager.js';

// Shape of the current CF interstitial served by moviesmod.army / moviesleech.bar:
// only the lowercase script host names Cloudflare.
const CF_PAGE = '<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title>'
    + '<meta http-equiv="refresh" content="360"></head><body><div class="main-wrapper">'
    + '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>'
    + '<script>(function(){window._cf_chl_opt={cvId:"3"};})();</script></body></html>';

test('detects the CF challenge page without a capitalised "Cloudflare"', () => {
    assert.equal(CF_PAGE.includes('Cloudflare'), false, 'fixture must not contain the literal the old guard needed');
    assert.equal(isCloudflareChallenge(CF_PAGE, 403), true);
    assert.equal(isCloudflareChallenge(CF_PAGE.replace('Just a moment...', 'Un instant...'), 403), true);
    assert.equal(isCloudflareChallenge('<html>403 Forbidden - cloudflare</html>', 403), true);
});

test('does not flag normal pages as challenges', () => {
    assert.equal(isCloudflareChallenge('<html><title>Interstellar 2014</title>cdn by cloudflare</html>', 200), false);
    assert.equal(isCloudflareChallenge('', 200), false);
    assert.equal(isCloudflareChallenge(null, null), false);
});

// Solving an interactive Turnstile page leaves every browser in trawl's pool busy forever
// (verified 2026-12: one vik1ngf1le.online solve ⇒ /health 5/5 busy until restart). These
// requests must be refused up front or one provider takes the solver down for all of them.
test('refuses solver requests to Turnstile trap hosts', () => {
    assert.equal(flaresolverrManager.isTurnstileTrapHost('https://driveseed.org/file/abc'), true);
    assert.equal(flaresolverrManager.isTurnstileTrapHost('https://driveseed.org/zfile/abc'), true);
    assert.equal(flaresolverrManager.isTurnstileTrapHost('https://cdn.video-plex.xyz/?url=xx'), true);
    assert.equal(flaresolverrManager.isTurnstileTrapHost('https://vik1ngf1le.online/f/tMAohzba53'), true);
    // subdomains of a trap host count too
    assert.equal(flaresolverrManager.isTurnstileTrapHost('https://cdn.driveseed.org/x'), true);
    // hosts the solver can actually clear must keep going through
    for (const url of [
        'https://ouo.io/zXHg5X',
        'https://viewcrate.cc/c/abc',
        'https://hubcloud.foo/drive/abc',
        'https://hdhub4u.fo/x',
        'https://episodes.animeflix.my/archives/1'
    ]) {
        assert.equal(flaresolverrManager.isTurnstileTrapHost(url), false, url);
    }
    assert.equal(flaresolverrManager.isTurnstileTrapHost('not a url'), false);
});

test('rewrites dead hubcloud mirrors to the live one, preserving path/query/hints', () => {
    assert.equal(rewriteDeadHubcloudUrl('https://hubcloud.foo/drive/abc123'), 'https://hubcloud.pw/drive/abc123');
    assert.equal(rewriteDeadHubcloudUrl('https://hubcloud.cx/video/o0jvn_7vjjukuv7?x=1#f'), 'https://hubcloud.pw/video/o0jvn_7vjjukuv7?x=1#f');
    assert.equal(rewriteDeadHubcloudUrl('https://www.hubcloud.fit/drive/z'), 'https://hubcloud.pw/drive/z');
    assert.equal(rewriteDeadHubcloudUrl('https://HUBCLOUD.CX/drive/Q'), 'https://hubcloud.pw/drive/Q');
    // anything appended after the URL (stream hints) survives byte-for-byte
    assert.equal(rewriteDeadHubcloudUrl('https://hubcloud.cx/drive/a||HINT||{"s":1}'), 'https://hubcloud.pw/drive/a||HINT||{"s":1}');
});

test('leaves live / unrelated hosts untouched', () => {
    for (const url of [
        'https://hubcloud.pw/drive/abc',
        'https://hubcloud.one/drive/abc',
        'https://hubcloud.foo.example.com/drive/abc',
        'https://gamerxyt.com/hubcloud.php?host=hubcloud.cx&id=1',
        'https://hubdrive.space/file/1',
        'not a url'
    ]) {
        assert.equal(rewriteDeadHubcloudUrl(url), url);
    }
    assert.equal(rewriteDeadHubcloudUrl(null), null);
});

test('isLikelyPostPageUrl skips uploads/attachments that reuse the post slug', () => {
    assert.equal(isLikelyPostPageUrl('https://animeflix.my/wp-content/uploads/2025/12/download-demon-slayer-kimetsu-no-yaiba-infinity-castle-2.jpg'), false);
    assert.equal(isLikelyPostPageUrl('https://animeflix.my/wp-content/uploads/2025/12/download-x-200x300.webp'), false);
    assert.equal(isLikelyPostPageUrl('https://animeflix.my/download-x/poster.PNG'), false);
    assert.equal(isLikelyPostPageUrl('https://animeflix.my/download-kimetsu-no-yaiba-demon-slayer-2019-dual-audio-english-japanese-480p-855p-1080p/'), true);
    assert.equal(isLikelyPostPageUrl('https://animeflix.my/download-some-show-2024-1080p'), true);
    assert.equal(isLikelyPostPageUrl('garbage'), false);
});

test('isMkvCinemasHost accepts mirrors and rejects off-site redirect targets', () => {
    for (const url of ['https://mkvcinemas.id/?s=a', 'https://mkvcinemas.hn/post/', 'https://new.mkvcinemas.diy/', 'https://mkvcinemas1.cyou/x']) {
        assert.equal(isMkvCinemasHost(url), true, url);
    }
    for (const url of ['https://filmyfly.gift/?s=a', 'https://www.alliance4creativity.com/watch-it-legally/', 'https://mkvcinemas.id.evil.example/', '', null]) {
        assert.equal(isMkvCinemasHost(url), false, String(url));
    }
});

test('solver concurrency is clamped to the per-worker share of the browser pool', () => {
    assert.equal(computeMaxConcurrent(2, 5, 4), 1);
    assert.equal(computeMaxConcurrent(2, 5, 1), 2);
    assert.equal(computeMaxConcurrent(3, 10, 3), 3);
    assert.equal(computeMaxConcurrent(2, 3, 8), 1, 'never below 1');
    assert.equal(computeMaxConcurrent(2, 0, 4), 2, 'pool size 0 disables the clamp');
});

test('a solver 429 negative-caches: slots are refused until the backoff expires', async () => {
    flaresolverrManager.reset();
    assert.equal(flaresolverrManager.isSolverBusyError({ response: { status: 429 } }), true);
    assert.equal(flaresolverrManager.isSolverBusyError(new Error('Browser pool exhausted after 15000ms')), true);
    assert.equal(flaresolverrManager.isSolverBusyError(new Error('timeout of 35000ms exceeded')), false);

    const first = flaresolverrManager.reportBusy();
    const second = flaresolverrManager.reportBusy();
    assert.ok(second > first, 'backoff grows on consecutive 429s');
    assert.equal(flaresolverrManager.isSolverBusy(), true);

    const slot = await flaresolverrManager.acquireSlot(10);
    assert.equal(slot.acquired, false);
    assert.equal(slot.reason, 'solver_busy');
    // capacity errors must not trip the circuit breaker
    assert.equal(flaresolverrManager.getStatus().circuitOpen, false);

    flaresolverrManager.reset();
    assert.equal(flaresolverrManager.isSolverBusy(), false);
    const ok = await flaresolverrManager.acquireSlot(10);
    assert.equal(ok.acquired, true);
    ok.release();
});

test('isForeignSitePage rejects another site served under an mkvcinemas URL', () => {
    assert.equal(isForeignSitePage('<html><head><title>Filmyfly The Official Site - South Hindi And Bollywood On Filmy4wap</title>'), true);
    assert.equal(isForeignSitePage('<title>You searched for interstellar - Mkvcinemas</title>'), false);
    assert.equal(isForeignSitePage('<title>Mkvcinemas.com | Mkvcinema | Hindi Dubbed Dual Audio Movies and Web Series</title>'), false);
    assert.equal(isForeignSitePage('<html><body>no title</body></html>'), false);
});
