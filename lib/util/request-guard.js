// Request guards for the stream-search entrypoint:
//   (1) a global per-worker concurrency limiter (semaphore) that bounds how many
//       CPU-heavy searches run at once, queueing — and ultimately shedding — excess; and
//   (2) a per-IP hourly request cap as an abuse backstop.
//
// Both are intentionally in-process (per cluster worker). Under the load-based autoscaler
// each worker carries a slice of traffic, so per-worker bounds compose into a global bound.
import os from 'os';

// ---------------------------------------------------------------------------
// (1) Global concurrency limiter — load-adaptive
// ---------------------------------------------------------------------------
// Per-worker bound. Searches are mostly I/O-wait, so the ceiling is set high enough that
// normal traffic never queues — it only engages to shed pathological pile-ups (the runaway
// state that pins the event loop).
//
// The ceiling is DYNAMIC: it sits at MAX when the host is idle and slides toward MIN as the
// 1-min load average climbs past the cores available, so a healthy box gets generous
// headroom while a saturated box still sheds. Set STREAM_SEARCH_CONCURRENCY to pin a static
// ceiling (back-compat); <= 0 disables the gate entirely.
const STATIC_OVERRIDE = parseInt(process.env.STREAM_SEARCH_CONCURRENCY || '0', 10); // 0 = use dynamic
const MAX_CONCURRENT = parseInt(process.env.STREAM_SEARCH_CONCURRENCY_MAX || '96', 10); // ceiling when idle
const MIN_CONCURRENT = parseInt(process.env.STREAM_SEARCH_CONCURRENCY_MIN || '24', 10); // floor when saturated
const MAX_QUEUE = parseInt(process.env.STREAM_SEARCH_MAX_QUEUE || '400', 10);
// Shed queued searches quickly: a client staring at a spinner for 40s before getting
// "Server busy" is strictly worse than an early busy response (Stremio retries on next open).
const ACQUIRE_TIMEOUT_MS = parseInt(process.env.STREAM_SEARCH_QUEUE_TIMEOUT_MS || '9000', 10);

// Load ratio (loadavg/cores) at/below which the full MAX is granted, and at/above which we
// clamp to MIN. Between them the ceiling scales linearly. Defaults: full headroom until the
// box is at ~0.9x cores, fully throttled by ~2.0x cores.
const LOAD_TARGET = parseFloat(process.env.STREAM_SEARCH_LOAD_TARGET || '0.9');
const LOAD_CEILING = parseFloat(process.env.STREAM_SEARCH_LOAD_CEILING || '2.0');
const CORES = Math.max(1, os.cpus()?.length || 1);

// Disabled gate: STATIC_OVERRIDE < 0. (0 means "use dynamic", not "disabled".)
const GATE_DISABLED = STATIC_OVERRIDE < 0;

// Cache the loadavg-derived ceiling briefly so we don't read /proc on every acquire.
let cachedMax = MAX_CONCURRENT;
let cachedAt = 0;
const LOAD_CACHE_MS = 1000;

function currentMax() {
  if (STATIC_OVERRIDE > 0) return STATIC_OVERRIDE; // pinned static ceiling
  const now = Date.now();
  if (now - cachedAt < LOAD_CACHE_MS) return cachedMax;
  cachedAt = now;
  const ratio = (os.loadavg()[0] || 0) / CORES;
  let max;
  if (ratio <= LOAD_TARGET) max = MAX_CONCURRENT;
  else if (ratio >= LOAD_CEILING) max = MIN_CONCURRENT;
  else {
    const t = (ratio - LOAD_TARGET) / (LOAD_CEILING - LOAD_TARGET); // 0..1
    max = Math.round(MAX_CONCURRENT - t * (MAX_CONCURRENT - MIN_CONCURRENT));
  }
  cachedMax = Math.max(MIN_CONCURRENT, max);
  return cachedMax;
}

let active = 0;
const waiters = [];

function drain() {
  while (active < currentMax() && waiters.length > 0) {
    const w = waiters.shift();
    if (w.timer) clearTimeout(w.timer);
    active += 1;
    w.resolve(releaseOnce(w));
  }
}

// Periodic drain: when load falls the ceiling rises again — pick up queued waiters even if
// no in-flight search has released a slot yet.
setInterval(drain, 2000).unref();

function releaseOnce() {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active = Math.max(0, active - 1);
    drain();
  };
}

/**
 * Acquire a search slot. Resolves with a release() function once a slot is free.
 * Rejects with code SEARCH_OVERLOADED if the queue is full, or SEARCH_QUEUE_TIMEOUT
 * if the wait exceeds ACQUIRE_TIMEOUT_MS. A non-positive MAX_CONCURRENT disables the gate.
 */
export function acquireSearchSlot() {
  if (GATE_DISABLED) return Promise.resolve(() => {});

  if (active < currentMax()) {
    active += 1;
    return Promise.resolve(releaseOnce());
  }
  if (waiters.length >= MAX_QUEUE) {
    return Promise.reject(Object.assign(new Error('search queue full'), { code: 'SEARCH_OVERLOADED' }));
  }
  return new Promise((resolve, reject) => {
    const w = { resolve, reject, timer: null };
    w.timer = setTimeout(() => {
      const i = waiters.indexOf(w);
      if (i >= 0) waiters.splice(i, 1);
      reject(Object.assign(new Error('search queue timeout'), { code: 'SEARCH_QUEUE_TIMEOUT' }));
    }, ACQUIRE_TIMEOUT_MS);
    waiters.push(w);
  });
}

export function getConcurrencyStats() {
  return {
    active,
    queued: waiters.length,
    max: currentMax(),
    maxCeiling: MAX_CONCURRENT,
    minFloor: MIN_CONCURRENT,
    loadRatio: Number(((os.loadavg()[0] || 0) / CORES).toFixed(2)),
  };
}

// ---------------------------------------------------------------------------
// (2) Per-IP concurrency cap
// ---------------------------------------------------------------------------
// One client bulk-prefetching a catalog can queue dozens of searches and starve
// everyone else long before the global limiter engages. Cap how many of an IP's
// searches run at once; excess is shed immediately (Stremio retries on next open).
// The de-dup layer already collapses identical requests, so this only bites when
// one IP fans out across many different titles. <= 0 disables.
const PER_IP_CONCURRENCY = parseInt(process.env.STREAM_SEARCH_PER_IP_CONCURRENCY || '4', 10);
const ipActive = new Map(); // ip -> active search count

/**
 * Try to claim a concurrency slot for clientIp. Returns a release() function, or
 * null when the IP is already at its cap. Missing IPs are never limited.
 */
export function tryAcquireIpSlot(clientIp) {
  if (PER_IP_CONCURRENCY <= 0 || !clientIp) return () => {};
  const current = ipActive.get(clientIp) || 0;
  if (current >= PER_IP_CONCURRENCY) return null;
  ipActive.set(clientIp, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (ipActive.get(clientIp) || 1) - 1;
    if (n <= 0) ipActive.delete(clientIp);
    else ipActive.set(clientIp, n);
  };
}

// ---------------------------------------------------------------------------
// (3) Per-IP hourly rate limit (abuse backstop; disabled when limit <= 0)
// ---------------------------------------------------------------------------
const HOURLY_LIMIT = parseInt(process.env.STREAM_SEARCH_HOURLY_LIMIT || '0', 10);
const WINDOW_MS = 60 * 60 * 1000;
const ipHits = new Map(); // ip -> { count, resetAt }

/**
 * Records a hit for clientIp and reports whether it is within the hourly limit.
 * @returns {{allowed: boolean, remaining: number, resetAt: number, limit: number}}
 */
export function checkHourlyRateLimit(clientIp) {
  if (!HOURLY_LIMIT || HOURLY_LIMIT <= 0 || !clientIp) {
    return { allowed: true, remaining: Infinity, resetAt: 0, limit: 0 };
  }
  const now = Date.now();
  let rec = ipHits.get(clientIp);
  if (!rec || now >= rec.resetAt) {
    rec = { count: 0, resetAt: now + WINDOW_MS };
    ipHits.set(clientIp, rec);
  }
  rec.count += 1;
  return {
    allowed: rec.count <= HOURLY_LIMIT,
    remaining: Math.max(0, HOURLY_LIMIT - rec.count),
    resetAt: rec.resetAt,
    limit: HOURLY_LIMIT,
  };
}

// Periodically evict expired windows so the map can't grow unbounded.
if (HOURLY_LIMIT > 0) {
  setInterval(() => {
    const now = Date.now();
    for (const [ip, rec] of ipHits) {
      if (now >= rec.resetAt) ipHits.delete(ip);
    }
  }, 10 * 60 * 1000).unref();
}
