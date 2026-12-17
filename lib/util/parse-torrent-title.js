import PTT from 'parse-torrent-title'

const DomainNameRegex = /^www\.[a-zA-Z0-9]+\.[a-zA-Z]{2,}[ \-]+/i
const SourcePrefixRegex = /^\[[a-zA-Z0-9 ._]+\][ \-]*/

// Memoization layer to avoid repeatedly parsing same titles under load. A single
// search parses thousands of titles and popular releases recur across users, so at
// ~90 searches/min a 2000-entry FIFO thrashed before titles could repeat. LRU
// (re-insert on hit) + a limit sized to hold several searches' worth of titles;
// parsed objects are small so 20k entries is only a few MB.
const CACHE_LIMIT = parseInt(process.env.PTT_CACHE_LIMIT || '20000', 10);
const cache = new Map();
// Exact-title fast path: avoids running the two normalization regexes + Map churn on
// every repeated parse (PTT parsing/filtering is a top CPU consumer under load).
const rawCache = new Map();

function remember(map, key, value) {
    map.set(key, value);
    if (map.size > CACHE_LIMIT) {
        const firstKey = map.keys().next().value;
        if (firstKey) map.delete(firstKey);
    }
}

function parse(title) {
    if (!title) return {};
    const rawKey = String(title);
    const rawHit = rawCache.get(rawKey);
    if (rawHit !== undefined) return rawHit;
    // normalize key minimally to increase hit rates
    const key = rawKey.replace(DomainNameRegex, '').replace(SourcePrefixRegex, '');
    let hit = cache.get(key);
    if (hit === undefined) {
        hit = PTT.parse(key);
        remember(cache, key, hit);
    }
    remember(rawCache, rawKey, hit);
    return hit;
}

export default { parse }
