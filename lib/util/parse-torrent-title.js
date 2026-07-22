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

function parse(title) {
    if (!title) return {};
    let key = String(title);
    // normalize key minimally to increase hit rates
    key = key.replace(DomainNameRegex, '').replace(SourcePrefixRegex, '');
    const hit = cache.get(key);
    if (hit !== undefined) {
        // Refresh recency so hot titles survive eviction (Map preserves insert order).
        cache.delete(key);
        cache.set(key, hit);
        return hit;
    }
    const parsed = PTT.parse(key);
    cache.set(key, parsed);
    if (cache.size > CACHE_LIMIT) {
        // drop least-recently-used entry
        const firstKey = cache.keys().next().value;
        if (firstKey) cache.delete(firstKey);
    }
    return parsed;
}

export default { parse }
