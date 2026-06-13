// Worker-thread side of the CPU pool. Runs the CPU-bound primitives that would
// otherwise block a cluster worker's event loop (fuse.js fuzzy matching today;
// HTML extraction can be added as new ops). Pure data in/out over postMessage.
import { parentPort } from 'worker_threads';
import Fuse from 'fuse.js';

// Fuse indexes kept thread-side so a large, stable library (e.g. a TorBox personal
// file list) is indexed once and reused across searches WITHOUT re-sending the whole
// array over postMessage each call — the serialization would run on the caller's
// event loop and re-introduce the blocking we are trying to remove. Size-capped.
const fuseCache = new Map(); // cacheKey -> { fuse, count }
// Each entry holds a fuse index over a (possibly multi-thousand-item) library. The
// thread heap is capped (CPU_POOL_WORKER_HEAP_MB), so keep this modest — 1000 big
// indexes OOMs the thread, which then crash-loops. LRU-ish: oldest key evicted first.
const FUSE_CACHE_MAX = parseInt(process.env.CPU_POOL_FUSE_CACHE_MAX, 10) || 200;

function rememberFuse(cacheKey, fuse, count) {
  fuseCache.set(cacheKey, { fuse, count });
  if (fuseCache.size > FUSE_CACHE_MAX) {
    fuseCache.delete(fuseCache.keys().next().value);
  }
}

parentPort.on('message', ({ id, op, payload }) => {
  try {
    let result;
    switch (op) {
      case 'fuzzyMatch': {
        const { items, key, opts } = payload;
        const fuse = new Fuse(items, opts);
        result = fuse.search(key).map(r => r.item);
        break;
      }
      case 'fuzzyCached': {
        // Two-phase: phase 1 sends no items and asks the cache; on a miss the caller
        // resends with items so we can build. count guards against a stale index.
        const { cacheKey, count, items, key, opts } = payload;
        const cached = fuseCache.get(cacheKey);
        let fuse;
        if (cached && cached.count === count) {
          fuse = cached.fuse;
        } else if (Array.isArray(items)) {
          fuse = new Fuse(items, opts);
          rememberFuse(cacheKey, fuse, count);
        } else {
          result = { miss: true };
          break;
        }
        result = { matched: fuse.search(key).map(r => r.item) };
        break;
      }
      case 'fuzzyCachedScored': {
        // Like fuzzyCached, but returns {item, score} pairs and honours per-search
        // options (e.g. fuse's { limit }). Used where the caller needs the score.
        const { cacheKey, count, items, key, opts, searchOpts } = payload;
        const cached = fuseCache.get(cacheKey);
        let fuse;
        if (cached && cached.count === count) {
          fuse = cached.fuse;
        } else if (Array.isArray(items)) {
          fuse = new Fuse(items, opts);
          rememberFuse(cacheKey, fuse, count);
        } else {
          result = { miss: true };
          break;
        }
        result = { matched: fuse.search(key, searchOpts || undefined).map(r => ({ item: r.item, score: r.score })) };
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
