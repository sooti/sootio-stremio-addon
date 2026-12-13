import test from 'node:test';
import assert from 'node:assert/strict';
import { getWithTransientRetry } from '../lib/scrapers/utils/http-retry.js';
import { normalizeTorrentsCsvQuery } from '../lib/scrapers/utils/torrents-csv-query.js';

const failure = status => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

test('removes PostgreSQL tsquery operators without losing title words', () => {
    assert.equal(normalizeTorrentsCsvQuery('Law & Order'), 'Law Order');
    assert.equal(normalizeTorrentsCsvQuery('Spider-Man: No Way Home (2021)'), 'Spider-Man No Way Home 2021');
    assert.equal(normalizeTorrentsCsvQuery('A | B ! C:* <-> D'), 'A B C - D');
    assert.equal(normalizeTorrentsCsvQuery("Grey's Anatomy"), "Grey's Anatomy");
    assert.equal(normalizeTorrentsCsvQuery('& | ! ()'), '');
    assert.equal(normalizeTorrentsCsvQuery('映画 & 日本語'), '映画 日本語');
});

test('recovers from a transient 503 and preserves request options', async () => {
    let calls = 0;
    const options = { signal: new AbortController().signal, timeout: 5000 };
    const client = { async get(url, actual) {
        assert.equal(url, '/search'); assert.equal(actual, options);
        if (++calls === 1) throw failure(503);
        return { status: 200, data: 'results' };
    } };
    assert.equal((await getWithTransientRetry(client, '/search', options)).data, 'results');
    assert.equal(calls, 2);
});

test('persistent 500 remains visible after one retry', async () => {
    let calls = 0;
    const error = failure(500);
    await assert.rejects(getWithTransientRetry({ get: async () => { calls++; throw error; } }, '/', {}), e => e === error);
    assert.equal(calls, 2);
});

test('does not retry authentication errors or rate limits', async () => {
    for (const status of [401, 403, 429]) {
        let calls = 0;
        await assert.rejects(getWithTransientRetry({ get: async () => { calls++; throw failure(status); } }, '/', {}));
        assert.equal(calls, 1);
    }
});

test('cancellation during retry delay prevents another request', async () => {
    const controller = new AbortController();
    let calls = 0;
    const result = getWithTransientRetry({ get: async () => {
        calls++; setTimeout(() => controller.abort(), 20); throw failure(503);
    } }, '/', { signal: controller.signal });
    await assert.rejects(result, { name: 'AbortError' });
    assert.equal(calls, 1);
});

test('successful requests are not repeated', async () => {
    let calls = 0;
    await getWithTransientRetry({ get: async () => { calls++; return { status: 200 }; } }, '/', {});
    assert.equal(calls, 1);
});
