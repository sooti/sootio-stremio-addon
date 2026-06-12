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

const WORKER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cpu-pool.worker.js');

let workers = [];        // { worker, busy }
const queue = [];        // { op, payload, resolve, reject }
const pending = new Map(); // id -> { resolve, reject, rec }
let nextId = 1;
let initialized = false;
let poolDead = false;

function spawn() {
  let worker;
  try {
    worker = new Worker(WORKER_PATH);
  } catch (e) {
    console.error(`[CPU-POOL] failed to spawn worker thread: ${e.message}`);
    return null;
  }
  const rec = { worker, busy: false };

  worker.on('message', (msg) => {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    rec.busy = false;
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg.result);
    drain();
  });

  // On crash/exit: reject this worker's in-flight task, drop the rec, respawn lazily.
  const fail = (err) => {
    for (const [id, p] of pending) {
      if (p.rec === rec) {
        pending.delete(id);
        p.reject(err || new Error('cpu-pool worker exited'));
      }
    }
    workers = workers.filter((x) => x !== rec);
    if (!poolDead && workers.length === 0 && queue.length > 0) {
      // try to bring one back so queued work can proceed
      const repl = spawn();
      if (repl) drain();
      else { poolDead = true; flushQueueInline(); }
    }
  };
  worker.on('error', fail);
  worker.on('exit', (code) => { if (code !== 0) fail(new Error(`cpu-pool worker exit ${code}`)); });
  worker.unref(); // don't keep the process alive for the pool

  workers.push(rec);
  return rec;
}

function initPool() {
  if (initialized) return;
  initialized = true;
  for (let i = 0; i < POOL_SIZE; i++) spawn();
  if (workers.length === 0) poolDead = true;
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

/**
 * Fuzzy-match `items` against `key` using fuse.js, off the event loop when the input
 * is large enough to be worth a thread hop. Returns the matched items (same shape as
 * `new Fuse(items, opts).search(key).map(r => r.item)`), so it is a drop-in for that.
 */
export async function fuzzyMatch(items, key, opts) {
  if (!ENABLED || poolDead || !Array.isArray(items) || items.length < INLINE_BELOW) {
    return runInlineFuzzy({ items, key, opts });
  }
  initPool();
  if (poolDead || workers.length === 0) {
    return runInlineFuzzy({ items, key, opts });
  }
  return new Promise((resolve, reject) => {
    queue.push({ op: 'fuzzyMatch', payload: { items, key, opts }, resolve, reject });
    drain();
  });
}

export default { fuzzyMatch };
