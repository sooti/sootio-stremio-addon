// CPU offload pool. Moves CPU-bound work (fuse.js fuzzy matching) off the cluster
// worker's event loop into worker_threads so that synchronous crunching no longer
// blocks I/O and HTTP responses. The win is latency/responsiveness under load, not
// lower total CPU — the same work runs, just not on the thread that serves requests.
//
// Sizing: default 1 thread per cluster worker (CPU_POOL_SIZE). With 4 cluster
// workers that is 4 crunch threads + 4 event loops; the threads only burn CPU that
// the event loops would have burned, so net CPU is unchanged. Keep it small so the
// pool doesn't oversubscribe the shared host (see docker-compose MAX_WORKERS notes).
//
// Small inputs run inline: a thread round-trip (structured-clone in + out) costs more
// than fuzzy-matching a few dozen items, so only arrays >= CPU_POOL_INLINE_BELOW are
// dispatched. Everything degrades gracefully to inline if a worker fails to spawn.
import { Worker } from 'worker_threads';
import { fileURLToPath } from 'url';
import path from 'path';
import Fuse from 'fuse.js';

const POOL_SIZE = parseInt(process.env.CPU_POOL_SIZE, 10) || 1;
const ENABLED = process.env.CPU_POOL_DISABLED !== '1' && POOL_SIZE > 0;
const INLINE_BELOW = parseInt(process.env.CPU_POOL_INLINE_BELOW, 10) || 64;
// Bound each crunch thread's heap so a runaway library can't blow the whole cluster
// worker; an over-limit thread exits cleanly and is respawned (or, if it keeps dying,
// the crash-storm cooldown below falls back to inline). 0 = inherit parent default.
const WORKER_MAX_HEAP_MB = parseInt(process.env.CPU_POOL_WORKER_HEAP_MB, 10) || 384;
// Self-healing: a single transient worker death must NOT permanently disable offload
// and dump all fuzzy matching back onto the event loop (the regression this fixes).
// We respawn dead workers up to POOL_SIZE; only a genuine crash STORM (many deaths in
// a short window) pauses offload for a cooldown, after which we retry. Never dead-forever.
const MAX_CRASHES = parseInt(process.env.CPU_POOL_MAX_CRASHES, 10) || 5;
const CRASH_WINDOW_MS = parseInt(process.env.CPU_POOL_CRASH_WINDOW_MS, 10) || 60_000;
const COOLDOWN_MS = parseInt(process.env.CPU_POOL_COOLDOWN_MS, 10) || 30_000;

const WORKER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cpu-pool.worker.js');

let workers = [];        // { worker, busy }
const queue = [];        // { op, payload, resolve, reject }
const pending = new Map(); // id -> { resolve, reject, rec }
let nextId = 1;
let crashTimes = [];     // recent crash timestamps (sliding CRASH_WINDOW_MS window)
let coolUntil = 0;       // inline-only until this time after a crash storm

function spawn() {
  let worker;
  try {
    worker = new Worker(WORKER_PATH, WORKER_MAX_HEAP_MB > 0
      ? { resourceLimits: { maxOldGenerationSizeMb: WORKER_MAX_HEAP_MB } }
      : undefined);
  } catch (e) {
    console.error(`[CPU-POOL] failed to spawn worker thread: ${e.message}`);
    return null;
  }
  const rec = { worker, busy: false };
  let failed = false; // 'error' and a non-zero 'exit' can both fire — fail once.

  worker.on('message', (msg) => {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    rec.busy = false;
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg.result);
    drain();
  });

  // On crash/exit: reject this worker's in-flight task, drop the rec, then self-heal.
  const fail = (err) => {
    if (failed) return;
    failed = true;
    for (const [id, p] of pending) {
      if (p.rec === rec) {
        pending.delete(id);
        p.reject(err || new Error('cpu-pool worker exited'));
      }
    }
    workers = workers.filter((x) => x !== rec);
    onCrash(err);
  };
  worker.on('error', fail);
  worker.on('exit', (code) => { if (code !== 0) fail(new Error(`cpu-pool worker exit ${code}`)); });
  worker.unref(); // don't keep the process alive for the pool

  workers.push(rec);
  return rec;
}

// A worker died. Respawn to keep the pool at POOL_SIZE, unless deaths are coming so
// fast (crash storm) that respawning would just burn CPU — then pause for a cooldown
// and serve inline. After the cooldown, poolUsable()/maintainPool() revive the pool.
function onCrash(err) {
  const now = Date.now();
  crashTimes = crashTimes.filter((t) => now - t < CRASH_WINDOW_MS);
  crashTimes.push(now);
  console.error(`[CPU-POOL] worker thread died (${err?.message || 'unknown'}) — ${workers.length} live, ${crashTimes.length} crash(es)/${CRASH_WINDOW_MS / 1000}s`);
  if (crashTimes.length >= MAX_CRASHES) {
    coolUntil = now + COOLDOWN_MS;
    console.error(`[CPU-POOL] crash storm — offload paused ${COOLDOWN_MS / 1000}s, running inline`);
    flushQueueInline();
    return;
  }
  maintainPool();
  drain(); // resume any queued work on the replacement(s)
}

// Bring the pool back up to POOL_SIZE (no-op when already full or in cooldown).
function maintainPool() {
  if (!ENABLED || Date.now() < coolUntil) return;
  while (workers.length < POOL_SIZE) {
    if (!spawn()) break; // spawn failed — stop, try again on the next call
  }
}

function drain() {
  if (queue.length === 0) return;
  const free = workers.find((w) => !w.busy);
  if (!free) return;
  const job = queue.shift();
  const id = nextId++;
  free.busy = true;
  pending.set(id, { resolve: job.resolve, reject: job.reject, rec: free });
  free.worker.postMessage({ id, op: job.op, payload: job.payload });
  drain(); // keep filling while threads are free
}

function flushQueueInline() {
  while (queue.length) {
    const job = queue.shift();
    try { job.resolve(runInlineFuzzy(job.payload)); }
    catch (e) { job.reject(e); }
  }
}

function runInlineFuzzy({ items, key, opts }) {
  const fuse = new Fuse(items, opts);
  return fuse.search(key).map((r) => r.item);
}

function dispatch(op, payload) {
  return new Promise((resolve, reject) => {
    queue.push({ op, payload, resolve, reject });
    drain();
  });
}

function poolUsable(items) {
  if (!ENABLED || !Array.isArray(items) || items.length < INLINE_BELOW) return false;
  if (Date.now() < coolUntil) return false; // crash-storm cooldown — serve inline
  maintainPool(); // lazily spawn on first use and revive after a death/cooldown
  return workers.length > 0;
}

/**
 * Fuzzy-match `items` against `key` using fuse.js, off the event loop when the input
 * is large enough to be worth a thread hop. Returns the matched items (same shape as
 * `new Fuse(items, opts).search(key).map(r => r.item)`), so it is a drop-in for that.
 */
export async function fuzzyMatch(items, key, opts) {
  if (!poolUsable(items)) return runInlineFuzzy({ items, key, opts });
  return dispatch('fuzzyMatch', { items, key, opts });
}

/**
 * Like fuzzyMatch, but the fuse index is built once thread-side and reused across
 * calls keyed by `cacheKey` (+ item count). On a cache hit only the query crosses the
 * thread boundary — the (potentially large) `items` array is NOT re-serialized on the
 * event loop. Use for stable per-user libraries (e.g. TorBox personal files).
 */
export async function fuzzyMatchCached(cacheKey, items, key, opts) {
  if (!poolUsable(items)) return runInlineFuzzy({ items, key, opts });
  const count = items.length;
  // Phase 1: try the thread-side cache without shipping the array.
  const first = await dispatch('fuzzyCached', { cacheKey, count, items: null, key, opts });
  if (first && !first.miss) return first.matched;
  // Phase 2: cache miss — ship the array once so the thread can build + remember it.
  const second = await dispatch('fuzzyCached', { cacheKey, count, items, key, opts });
  return second?.matched ?? runInlineFuzzy({ items, key, opts });
}

/**
 * Like fuzzyMatchCached, but returns `[{ item, score }]` and forwards per-search
 * options (e.g. fuse's `{ limit }`). For callers that need the match score and run a
 * large, stable catalog through fuse on every query (e.g. the HDHub4u sitemap index).
 */
export async function fuzzyMatchCachedScored(cacheKey, items, key, opts, searchOpts) {
  const inline = () => {
    const fuse = new Fuse(items, opts);
    return fuse.search(key, searchOpts || undefined).map((r) => ({ item: r.item, score: r.score }));
  };
  if (!poolUsable(items)) return inline();
  const count = items.length;
  const first = await dispatch('fuzzyCachedScored', { cacheKey, count, items: null, key, opts, searchOpts });
  if (first && !first.miss) return first.matched;
  const second = await dispatch('fuzzyCachedScored', { cacheKey, count, items, key, opts, searchOpts });
  return second?.matched ?? inline();
}

export default { fuzzyMatch, fuzzyMatchCached, fuzzyMatchCachedScored };
