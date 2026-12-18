import test from 'node:test';
import assert from 'node:assert/strict';
import {
    SOURCE_HOST,
    BULK_HOST,
    normalizeSourceUrl,
    extractSourceUrl,
    isRelayable111477Url,
    buildBulkUrl,
    buildRelayPath,
    decodeRelayToken,
    isAllowedWorkerUrl,
    contentTypeFor,
    isChallengeResponse,
    computeBulkBackoffMs
} from '../lib/http-streams/providers/111477/relay.js';

const FILE = 'https://a.111477.xyz/movies/Inception%20(2010)/Inception.2010.1080p.AMZN.WEB-DL.DDP5.1.H.264-ViSTA.mkv';

function bulkFor(source) {
    const url = new URL('https://p.111477.xyz/bulk');
    url.searchParams.set('u', source);
    return url.toString();
}

test('default hosts are the 111477 listing and bulk hosts', () => {
    assert.equal(SOURCE_HOST, 'a.111477.xyz');
    assert.equal(BULK_HOST, 'p.111477.xyz');
});

test('accepts bulk wrapper and bare source file URLs', () => {
    assert.equal(extractSourceUrl(bulkFor(FILE)), FILE);
    assert.equal(extractSourceUrl(FILE), FILE);
    assert.ok(isRelayable111477Url(bulkFor(FILE)));
    // Files with `&` in the name survive the nested ?u= encoding.
    const amp = 'https://a.111477.xyz/tvs/Tom%20%26%20Jerry/S01E01.mkv';
    assert.equal(extractSourceUrl(bulkFor(amp)), amp);
});

test('host allowlist: refuses look-alike, other and nested foreign hosts (no open proxy)', () => {
    const refused = [
        'https://evil.example/movies/x.mkv',
        'https://a.111477.xyz.evil.example/movies/x.mkv',
        'https://xa.111477.xyz/movies/x.mkv',
        'https://111477.xyz/movies/x.mkv',
        'http://a.111477.xyz/movies/x.mkv',             // plain http
        'https://user:pw@a.111477.xyz/movies/x.mkv',    // credentials
        'https://a.111477.xyz:8443/movies/x.mkv',       // port
        'https://a.111477.xyz/movies/',                 // directory
        'https://a.111477.xyz/',
        bulkFor('https://169.254.169.254/latest/meta-data/x'),
        bulkFor('https://evil.example/x.mkv'),
        'https://p.111477.xyz/other?u=' + encodeURIComponent(FILE), // wrong bulk path
        'https://p.111477.xyz/bulk',                    // no u
        'not a url',
        null
    ];
    for (const value of refused) {
        assert.equal(extractSourceUrl(value), null, `should refuse ${value}`);
        assert.equal(buildRelayPath(value), null, `should not build relay path for ${value}`);
    }
});

test('relay path round-trips to the same validated source URL', () => {
    const relayPath = buildRelayPath(bulkFor(FILE));
    assert.match(relayPath, /^\/111477-relay\/[A-Za-z0-9_-]+\/Inception\.2010\.1080p\.AMZN\.WEB-DL\.DDP5\.1\.H\.264-ViSTA\.mkv$/);
    const token = relayPath.split('/')[2];
    assert.equal(decodeRelayToken(token), FILE);
    assert.equal(buildBulkUrl(decodeRelayToken(token)), bulkFor(FILE));
});

test('decodeRelayToken refuses tokens that would escape the source host', () => {
    const enc = s => Buffer.from(s, 'utf8').toString('base64url');
    assert.equal(decodeRelayToken(enc('//evil.example/x.mkv')), null);
    assert.equal(decodeRelayToken(enc('@evil.example/x.mkv')), null);
    assert.equal(decodeRelayToken(enc('movies/x.mkv')), null);
    assert.equal(decodeRelayToken(enc('/movies/')), null);
    assert.equal(decodeRelayToken('not+base64/url'), null);
    assert.equal(decodeRelayToken(''), null);
    assert.equal(decodeRelayToken('A'.repeat(5000)), null);
    // Traversal is normalized by the URL parser and stays on the source host.
    const traversed = decodeRelayToken(enc('/movies/../../etc/passwd.mkv'));
    assert.equal(new URL(traversed).hostname, 'a.111477.xyz');
});

test('normalizeSourceUrl drops fragments', () => {
    assert.equal(normalizeSourceUrl(`${FILE}#frag`), FILE);
});

test('only https workers.dev links are followed from the bulk redirect', () => {
    assert.ok(isAllowedWorkerUrl('https://dark-moon-cd30.wstnjewyeaykmdg.workers.dev/d/3a46314fdc930e56c29e0a04670dca12/x.mkv'));
    assert.ok(!isAllowedWorkerUrl('http://dark-moon-cd30.wstnjewyeaykmdg.workers.dev/d/x.mkv'));
    assert.ok(!isAllowedWorkerUrl('https://workers.dev/d/x.mkv'));
    assert.ok(!isAllowedWorkerUrl('https://evil.example/?h=a.b.workers.dev'));
    assert.ok(!isAllowedWorkerUrl('https://a.b.workers.dev.evil.example/d/x.mkv'));
    assert.ok(!isAllowedWorkerUrl('https://u:p@a.b.workers.dev/d/x.mkv'));
    assert.ok(!isAllowedWorkerUrl('https://a.b.workers.dev:8443/d/x.mkv'));
    assert.ok(!isAllowedWorkerUrl('https://127.0.0.1/d/x.mkv'));
    assert.ok(!isAllowedWorkerUrl(null));
});

test('octet-stream upstream type is replaced by the container type from the extension', () => {
    assert.equal(contentTypeFor(FILE, 'application/octet-stream'), 'video/x-matroska');
    assert.equal(contentTypeFor('https://a.111477.xyz/m/x.mp4', undefined), 'video/mp4');
    assert.equal(contentTypeFor(FILE, 'video/webm'), 'video/webm');
    assert.equal(contentTypeFor('https://a.111477.xyz/m/x.iso', 'application/octet-stream'), 'application/octet-stream');
});

test('challenge detection matches CF managed challenge and block pages only', () => {
    assert.ok(isChallengeResponse(403, { 'cf-mitigated': 'challenge' }));
    assert.ok(isChallengeResponse(403, { server: 'cloudflare', 'content-type': 'text/html; charset=UTF-8' }));
    assert.ok(!isChallengeResponse(206, { 'cf-mitigated': 'challenge' }));
    assert.ok(!isChallengeResponse(404, { server: 'cloudflare', 'content-type': 'text/html' }));
    assert.ok(!isChallengeResponse(403, { server: 'nginx', 'content-type': 'video/x-matroska' }));
});

test('bulk 429 backoff honours Retry-After, has a 2s floor, exponential fallback and 60s cap', () => {
    const now = 1_000_000;
    assert.deepEqual(computeBulkBackoffMs('5', 0, now), { delayMs: 5000, until: now + 5000 });
    // Retry-After: 0 (or missing) must not cause a hot retry loop.
    assert.deepEqual(computeBulkBackoffMs('0', 0, now), { delayMs: 2000, until: now + 2000 });
    assert.deepEqual(computeBulkBackoffMs(undefined, 4000, now), { delayMs: 8000, until: now + 8000 });
    assert.deepEqual(computeBulkBackoffMs('120', 0, now), { delayMs: 60000, until: now + 60000 });
});
