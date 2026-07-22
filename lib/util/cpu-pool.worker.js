// Worker-thread side of the CPU pool. Runs the CPU-bound primitives that would
// otherwise block a cluster worker's event loop (fuse.js fuzzy matching today;
// HTML extraction can be added as new ops). Pure data in/out over postMessage.
import { parentPort } from 'worker_threads';
import Fuse from 'fuse.js';

// Fuse indexes kept thread-side so a large, stable library (e.g. a TorBox personal
// file list) is indexed once and reused across searches WITHOUT re-sending the whole
// array over postMessage each call — the serialization would run on the caller's
// event loop and re-introduce the blocking we are trying to remove. Size-capped.
const fuseCache = new Map(); // cacheKey -> { fuse, count, items, texts }
// Each entry holds a fuse index over a (possibly multi-thousand-item) library. The
// thread heap is capped (CPU_POOL_WORKER_HEAP_MB), so keep this modest — 1000 big
// indexes OOMs the thread, which then crash-loops. LRU-ish: oldest key evicted first.
const FUSE_CACHE_MAX = parseInt(process.env.CPU_POOL_FUSE_CACHE_MAX, 10) || 200;

// Bitap over the full library is O(items × pattern) and was pinning this thread at
// 100% under load. A cheap substring pre-filter over pre-lowercased field text cuts
// the candidate set 10-50× before fuse runs; fuse scores each item independently, so
// scoring/ordering of survivors is identical to a full-library search. Items whose
// fields contain NO query token are the ones fuse would have scored near-zero anyway;
// if the filter strands us with nothing (e.g. every token typo'd) we fall back to the
// full search, so recall only improves latency-side.
const PREFILTER_MIN_ITEMS = parseInt(process.env.CPU_POOL_PREFILTER_MIN, 10) || 200;
// Filter keeps ≥80% of the library → the query is too generic for the filter to help;
// skip straight to the cached full-library fuse instead of rebuilding a near-full index.
const PREFILTER_MAX_KEEP_RATIO = 0.8;
// Tokens shorter than this ("of", "s2") are too common to discriminate.
const PREFILTER_MIN_TOKEN_LEN = 3;
const PREFILTER_STOPWORDS = new Set(['the', 'and', 'season', 'part', 'movie', 'series']);

function rememberFuse(cacheKey, entry) {
  fuseCache.set(cacheKey, entry);
  if (fuseCache.size > FUSE_CACHE_MAX) {
    fuseCache.delete(fuseCache.keys().next().value);
  }
}

// fuse `keys` entries can be 'a.b', ['a','b'], or { name: 'a.b' | ['a','b'] }.
function keyPaths(opts) {
  const keys = opts?.keys || [];
  const paths = [];
  for (const k of keys) {
    const name = typeof k === 'string' || Array.isArray(k) ? k : k?.name;
    if (typeof name === 'string') paths.push(name.split('.'));
    else if (Array.isArray(name)) paths.push(name);
  }
  return paths;
}

function valueAt(item, path) {
  let v = item;
  for (const seg of path) {
    if (v == null) return '';
    v = v[seg];
  }
  if (v == null) return '';
  return Array.isArray(v) ? v.join(' ') : String(v);
}

// One lowercase haystack per item covering every indexed field, built once per
// library (cached alongside the fuse index) so each query is a plain .includes scan.
function buildTexts(items, opts) {
  const paths = keyPaths(opts);
  const texts = new Array(items.length);
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (paths.length === 0) {
      texts[i] = typeof item === 'string' ? item.toLowerCase() : '';
      continue;
    }
    let s = '';
    for (const p of paths) s += valueAt(item, p).toLowerCase() + ' ';
    texts[i] = s;
  }
  return texts;
}

function queryTokens(key) {
  return String(key)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= PREFILTER_MIN_TOKEN_LEN && !PREFILTER_STOPWORDS.has(t));
}

// Returns the candidate subset, or null when the filter can't/shouldn't help
// (small library, no usable tokens, nothing matched, or almost everything matched).
function prefilter(items, texts, key) {
  if (items.length < PREFILTER_MIN_ITEMS) return null;
  const tokens = queryTokens(key);
  if (tokens.length === 0) return null;
  const out = [];
  for (let i = 0; i < items.length; i++) {
    const t = texts[i];
    for (const tok of tokens) {
      if (t.includes(tok)) {
        out.push(items[i]);
        break;
      }
    }
  }
  if (out.length === 0 || out.length >= items.length * PREFILTER_MAX_KEEP_RATIO) return null;
  return out;
}

// Search via a pre-filtered throwaway index when the filter bites (indexing a few
// dozen survivors is far cheaper than bitap over the full library), else via the
// cached full index.
function searchWithPrefilter(cached, key, opts, searchOpts) {
  const subset = prefilter(cached.items, cached.texts, key);
  const fuse = subset ? new Fuse(subset, opts) : cached.fuse;
  return fuse.search(key, searchOpts || undefined);
}

parentPort.on('message', ({ id, op, payload }) => {
  try {
    let result;
    switch (op) {
      case 'fuzzyMatch': {
        const { items, key, opts } = payload;
        const subset = prefilter(items, buildTexts(items, opts), key);
        const fuse = new Fuse(subset || items, opts);
        result = fuse.search(key).map(r => r.item);
        break;
      }
      case 'fuzzyCached': {
        // Two-phase: phase 1 sends no items and asks the cache; on a miss the caller
        // resends with items so we can build. count guards against a stale index.
        const { cacheKey, count, items, key, opts } = payload;
        let cached = fuseCache.get(cacheKey);
        if (!cached || cached.count !== count) {
          if (!Array.isArray(items)) {
            result = { miss: true };
            break;
          }
          cached = { fuse: new Fuse(items, opts), count, items, texts: buildTexts(items, opts) };
          rememberFuse(cacheKey, cached);
        }
        result = { matched: searchWithPrefilter(cached, key, opts).map(r => r.item) };
        break;
      }
      case 'fuzzyCachedScored': {
        // Like fuzzyCached, but returns {item, score} pairs and honours per-search
        // options (e.g. fuse's { limit }). Used where the caller needs the score.
        const { cacheKey, count, items, key, opts, searchOpts } = payload;
        let cached = fuseCache.get(cacheKey);
        if (!cached || cached.count !== count) {
          if (!Array.isArray(items)) {
            result = { miss: true };
            break;
          }
          cached = { fuse: new Fuse(items, opts), count, items, texts: buildTexts(items, opts) };
          rememberFuse(cacheKey, cached);
        }
        result = { matched: searchWithPrefilter(cached, key, opts, searchOpts).map(r => ({ item: r.item, score: r.score })) };
        break;
      }
      default:
        throw new Error(`cpu-pool: unknown op "${op}"`);
    }
    parentPort.postMessage({ id, result });
  } catch (e) {
    parentPort.postMessage({ id, error: e?.message || String(e) });
  }
});
