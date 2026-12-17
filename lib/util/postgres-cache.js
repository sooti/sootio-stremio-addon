/**
 * @fileoverview
 * PostgreSQL-backed cache implementation.
 */
import * as config from '../config.js';
import { closePool, getPool, initPool, isPostgresAvailable } from './postgres-client.js';

let initPromise = null;
let cleanupIntervalId = null;
const debug = process.env.SQLITE_DEBUG_LOGS === 'true' || process.env.DEBUG_SQLITE === 'true';

// Rate limiting for upserts to prevent pool exhaustion
const UPSERT_CONCURRENCY = Number(process.env.POSTGRES_UPSERT_CONCURRENCY) || 5;
const UPSERT_QUEUE_MAX = Number(process.env.POSTGRES_UPSERT_QUEUE_MAX) || 200;
let upsertQueue = [];
let activeUpserts = 0;
let upsertProcessing = false;
let consecutiveUpsertFailures = 0;
const MAX_CONSECUTIVE_FAILURES = 5;
let upsertCircuitOpen = false;
let circuitResetTimeout = null;

function normalizeSize(value) {
  if (value == null) return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.round(num);
}

export function isEnabled() {
  return Boolean(config.SQLITE_CACHE_ENABLED);
}

function ttlDate(customTtlMs) {
  if (typeof customTtlMs === 'number' && customTtlMs > 0) {
    return new Date(Date.now() + customTtlMs).toISOString();
  }

  const days = Number(config.SQLITE_CACHE_TTL_DAYS || 30);
  const ms = Date.now() + days * 24 * 60 * 60 * 1000;
  return new Date(ms).toISOString();
}

async function createTables(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cache (
      service TEXT NOT NULL,
      hash TEXT NOT NULL,
      file_name TEXT,
      size BIGINT,
      data TEXT,
      release_key TEXT,
      category TEXT,
      resolution TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ,
      PRIMARY KEY (service, hash)
    )
  `);

  // Only create the indexes that are actually missing.
  //
  // `CREATE INDEX IF NOT EXISTS` is NOT a cheap no-op: it takes a ShareLock on the table
  // before the existence check, and ShareLock conflicts with the ShareUpdateExclusive lock
  // autovacuum holds. On 2026-12-10 every worker ran these at startup, each statement sat in
  // `wait_event=Lock/relation` behind the cache autovacuum for minutes, and the blocked pool
  // connections surfaced as "Query read timeout" for every cache read/write. Checking
  // pg_indexes first is a catalog read: no table lock, no convoy.
  const REQUIRED_INDEXES = [
    ['idx_cache_release_key', 'CREATE INDEX IF NOT EXISTS idx_cache_release_key ON cache(service, release_key)'],
    ['idx_cache_expires_at', 'CREATE INDEX IF NOT EXISTS idx_cache_expires_at ON cache(expires_at)'],
    ['idx_cache_hash_service', 'CREATE INDEX IF NOT EXISTS idx_cache_hash_service ON cache(hash, service)'],
    ['idx_cache_release_key_prefix', 'CREATE INDEX IF NOT EXISTS idx_cache_release_key_prefix ON cache(release_key text_pattern_ops)']
  ];
  let existing = new Set();
  try {
    const res = await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'cache'");
    existing = new Set(res.rows.map(row => row.indexname));
  } catch (err) {
    console.warn(`[POSTGRES CACHE] Could not read existing indexes: ${err.message}`);
  }

  for (const [name, ddl] of REQUIRED_INDEXES) {
    if (existing.has(name)) continue;
    try {
      await pool.query(ddl);
    } catch (err) {
      // Another worker may have created it, or a lock wait cancelled us. Never fatal.
      console.warn(`[POSTGRES CACHE] Index ${name} not created: ${err.message}`);
    }
  }

  // Every re-upsert bumps expires_at/updated_at, so updates are never HOT and each
  // one adds dead entries to every index. Postgres' default autovacuum threshold
  // (20% of a 13M-row table) let idx_cache_expires_at bloat to 9GB+ before a single
  // vacuum ran. Vacuum at ~2% instead so dead index entries are recycled continuously.
  // Check reloptions first: ALTER TABLE takes a ShareUpdateExclusive lock that conflicts
  // with autovacuum, and every worker (including ~12min recycled ones) used to run it.
  try {
    const relRes = await pool.query(
      "SELECT reloptions FROM pg_class WHERE relname = 'cache' AND relnamespace = 'public'::regnamespace"
    );
    const reloptions = relRes.rows[0]?.reloptions || [];
    const hasTunedVacuum = reloptions.some(o => o.startsWith('autovacuum_vacuum_scale_factor='))
      && reloptions.some(o => o.startsWith('autovacuum_analyze_scale_factor='));
    if (!hasTunedVacuum) {
      await pool.query(`
        ALTER TABLE cache SET (
          autovacuum_vacuum_scale_factor = 0.02,
          autovacuum_analyze_scale_factor = 0.02
        )
      `);
    }
  } catch (err) {
    console.warn(`[POSTGRES CACHE] Could not tune autovacuum reloptions: ${err.message}`);
  }
}

export async function initSqlite() {
  if (!isEnabled()) {
    if (debug) console.log('[POSTGRES CACHE] Cache is disabled by configuration');
    return null;
  }
  if (initPromise) {
    if (debug) console.log('[POSTGRES CACHE] Using existing initialization promise');
    return initPromise;
  }

  initPromise = (async () => {
    try {
      const pool = await initPool();
      await createTables(pool);
      setupCleanupJob();
      console.log('[POSTGRES CACHE] Cache initialized successfully');
      return pool;
    } catch (error) {
      console.warn(`[POSTGRES CACHE] Failed to initialize: ${error.message}`);
      console.warn('[POSTGRES CACHE] Falling back to no-cache mode');
      initPromise = null;
      return null;
    }
  })();

  return initPromise;
}

export async function getDatabase() {
  if (!isEnabled()) {
    if (debug) console.log('[POSTGRES CACHE] getDatabase: cache is not enabled');
    return null;
  }
  const pool = await initSqlite();
  if (!pool) return null;
  return getPool();
}

const CLEANUP_INTERVAL_MS = Number(process.env.POSTGRES_CACHE_CLEANUP_INTERVAL_MS) || 5 * 60 * 1000;
const CLEANUP_INITIAL_DELAY_MS = Number(process.env.POSTGRES_CACHE_CLEANUP_INITIAL_DELAY_MS) || 60 * 1000;
// Session-level advisory lock shared by every worker in the cluster. Only the worker that
// holds it runs the DELETE, so N workers do not all scan/lock the same millions of expired
// rows at once. Chosen arbitrarily but must stay stable across deploys.
const CLEANUP_ADVISORY_LOCK_KEY = 7_240_013_37;

// Expired-row purge batching. WHY batching is required: postgres-client.js configures the
// pool with BOTH `statement_timeout` and `query_timeout` = POSTGRES_QUERY_TIMEOUT_MS (10s
// default). `query_timeout` is enforced client-side by node-postgres: when it fires the
// promise rejects and the caller can only queue a ROLLBACK, while the server-side statement
// keeps running until its own statement_timeout. A single unbounded `DELETE ... WHERE
// expires_at <= NOW()` therefore could never commit through this pool — it was abandoned at
// 10s, rolled back server-side at 300s, purged 0 rows, and rescanned millions of dead rows
// every tick. Small autocommitted batches each fit inside a server-side timeout that is
// strictly below the client-side one, so every batch finishes (commit or rollback) before
// node-postgres gives up on the connection.
// Batch size. 100 rather than 10000: on 2026-12-12 the live cache table was 30GB with 17M
// dead tuples, 128MB shared_buffers and a disk doing ~3ms cold random reads. Each deleted row
// dirties the heap plus four indexes, i.e. ~5 random pages; 10k/2k/500-row batches all
// exceeded the 8s server timeout (verified: min(expires_at) never advanced, so nothing
// committed), while 100-row batches need ~500 page reads (~1.5s) and fit comfortably.
// This trades throughput for actually committing; raise via CLEANUP_BATCH_SIZE once the
// table has been vacuumed or on faster storage.
const CLEANUP_BATCH_SIZE = Math.max(1, Number(process.env.CLEANUP_BATCH_SIZE) || 100);
const CLEANUP_MAX_BATCHES = Math.max(1, Number(process.env.CLEANUP_MAX_BATCHES) || 60);
const CLEANUP_TICK_BUDGET_MS = Math.max(1000, Number(process.env.CLEANUP_TICK_BUDGET_MS) || 120000);
// Hard-capped below the 10s client `query_timeout`: a batch killed by the driver mid-commit
// is exactly the failure mode this fix removes, so the server must always time out first.
const CLEANUP_STATEMENT_TIMEOUT_MS = Math.max(1000, Math.min(
  Number(process.env.CLEANUP_STATEMENT_TIMEOUT_MS) || 8000,
  8000
));
// ctid-based LIMIT keeps the write itself cheap; a stale ctid (row updated concurrently)
// simply matches nothing.
//
// ORDER BY expires_at is load-bearing: without it the planner seq-scans `cache` for every
// batch (verified 2026-12-12 on the live 30GB table with 17M dead tuples), so each batch
// re-reads from the physical start.
//
// The cursor (`expires_at >= $2`) is equally load-bearing: re-starting the index scan at
// -infinity every batch makes batch k re-fetch the k*batchSize dead index entries the
// previous batches just created. Measured on 2026-12-12, a tick died at the 8s statement
// timeout around batch ~20, so it never reached its summary log and the purge looked stuck.
// Advancing the lower bound to the last deleted row keeps every batch O(batchSize) instead
// of O(k). `>=` (not `>`) is deliberate: a bulk upsert can give thousands of rows the exact
// same expires_at, and `>` would skip the rest of that timestamp group; re-including them
// is harmless because the deleted rows are already gone.
const CLEANUP_DELETE_SQL_FIRST = `
  DELETE FROM cache
  WHERE ctid IN (
    SELECT ctid FROM cache
    WHERE expires_at <= NOW()
    ORDER BY expires_at
    LIMIT $1
  )
  RETURNING expires_at
`;
const CLEANUP_DELETE_SQL_AFTER = `
  DELETE FROM cache
  WHERE ctid IN (
    SELECT ctid FROM cache
    WHERE expires_at <= NOW()
      AND expires_at >= $2
    ORDER BY expires_at
    LIMIT $1
  )
  RETURNING expires_at
`;

let cleanupTimeoutId = null;
let cleanupInFlight = false;
// Last expires_at this process deleted, persisted across ticks. Valid forever: it is always
// <= the time it was set, and any row inserted/refreshed afterwards gets expires_at =
// insertion time + TTL > cursor, so nothing newly expired can sort below it. Reset only by a
// process restart, which just re-walks the (vacuumed) index front once.
let cleanupExpiresCursor = null;

async function runCleanupTick() {
  if (cleanupInFlight) return; // a multi-batch purge must not overlap itself in-process
  cleanupInFlight = true;
  const pool = await getDatabase().catch(() => null);
  if (!pool) { cleanupInFlight = false; return; }
  const client = await pool.connect().catch(() => null);
  if (!client) { cleanupInFlight = false; return; }
  const startTime = Date.now();
  let lockHeld = false;
  let totalDeleted = 0;
  let batches = 0;
  try {
    // Session advisory lock: exactly one worker purges per tick across the whole cluster.
    // It stays held across every batch below and is released in `finally`.
    const lockRes = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [CLEANUP_ADVISORY_LOCK_KEY]);
    if (!lockRes.rows[0]?.locked) return; // another worker is purging this tick
    lockHeld = true;

    // Session-level (not SET LOCAL) so it covers each autocommitted batch. RESET in `finally`
    // restores the pool's 10s startup value, so nothing leaks to later queries on this
    // pooled connection.
    await client.query(`SET statement_timeout = ${CLEANUP_STATEMENT_TIMEOUT_MS}`);
    await client.query("SET lock_timeout = '30s'");
    // A TTL purge does not need crash-durable commits: if a crash loses the last batches the
    // rows are simply still expired and the next tick deletes them. Without this, each batch
    // pays a COMMIT fsync on a disk where fsyncs intermittently stall for >8s (observed
    // 2026-12-12: autovacuum itself waited 277s in WALWrite on this table), killing ticks
    // that had already committed hundreds of batches. Async commit makes batch commits skip
    // the fsync wait.
    await client.query('SET synchronous_commit = off');

    while (batches < CLEANUP_MAX_BATCHES) {
      if (Date.now() - startTime >= CLEANUP_TICK_BUDGET_MS) {
        if (debug) {
          console.log(`[POSTGRES CACHE] Cleanup tick budget (${CLEANUP_TICK_BUDGET_MS}ms) reached after ${batches} batches`);
        }
        break;
      }
      // Autocommitted: one statement = one transaction, so rows are durably purged batch by
      // batch even if the tick is stopped by the budget/backlog check afterwards.
      const sql = cleanupExpiresCursor ? CLEANUP_DELETE_SQL_AFTER : CLEANUP_DELETE_SQL_FIRST;
      const params = cleanupExpiresCursor ? [CLEANUP_BATCH_SIZE, cleanupExpiresCursor] : [CLEANUP_BATCH_SIZE];
      const result = await client.query(sql, params);
      batches += 1;
      const deleted = result.rowCount || 0;
      totalDeleted += deleted;
      for (const row of result.rows) {
        if (!row.expires_at) continue;
        const ts = new Date(row.expires_at).toISOString();
        if (!cleanupExpiresCursor || ts > cleanupExpiresCursor) cleanupExpiresCursor = ts;
      }
      if (deleted < CLEANUP_BATCH_SIZE) break; // fewer than a full batch -> backlog drained
    }

    const duration = Date.now() - startTime;
    if (totalDeleted > 0) {
      console.log(`[POSTGRES CACHE] Cleaned up ${totalDeleted} expired cache entries in ${duration}ms (${batches} batches)`);
    } else if (debug) {
      console.log(`[POSTGRES CACHE] No expired cache entries to clean up (checked in ${duration}ms)`);
    }
  } catch (error) {
    // Fail-open: a batch error (server-side timeout, lock timeout, lost connection) ends this
    // tick cleanly; already-committed batches stay purged and the next tick resumes.
    if (totalDeleted > 0) {
      console.log(`[POSTGRES CACHE] Cleaned up ${totalDeleted} expired cache entries in ${Date.now() - startTime}ms (${batches} batches, stopped early)`);
    }
    console.error(`[POSTGRES CACHE] Error cleaning up expired entries: ${error.message}`);
  } finally {
    if (lockHeld) {
      await client.query('SELECT pg_advisory_unlock($1)', [CLEANUP_ADVISORY_LOCK_KEY]).catch(() => {});
    }
    // Restore pool session defaults (verified: RESET returns to the startup-packet value).
    await client.query('RESET statement_timeout').catch(() => {});
    await client.query('RESET lock_timeout').catch(() => {});
    await client.query('RESET synchronous_commit').catch(() => {});
    cleanupInFlight = false;
    client.release();
  }
}

function setupCleanupJob() {
  if (cleanupIntervalId) {
    clearInterval(cleanupIntervalId);
    cleanupIntervalId = null;
  }
  if (cleanupTimeoutId) {
    clearTimeout(cleanupTimeoutId);
    cleanupTimeoutId = null;
  }

  if (debug) {
    console.log('[POSTGRES CACHE] Setting up periodic cleanup job for expired cache entries');
  }

  // Run once shortly after startup: workers recycle every ~12min (489/day), so a 30-minute
  // interval literally never fired and the table grew to ~1.9M expired rows (2026-12-12 audit).
  cleanupTimeoutId = setTimeout(() => {
    cleanupTimeoutId = null;
    runCleanupTick().catch(() => {});
  }, CLEANUP_INITIAL_DELAY_MS).unref();

  // 5min cadence comfortably beats the ~12min worker lifetime, so at least a few ticks run
  // per worker; across the cluster only one worker actually purges per tick (advisory lock).
  cleanupIntervalId = setInterval(() => {
    runCleanupTick().catch(() => {});
  }, CLEANUP_INTERVAL_MS);
}

/**
 * Process queued upserts with concurrency limiting
 */
async function processUpsertQueue() {
  if (upsertProcessing || upsertQueue.length === 0) return;
  upsertProcessing = true;

  while (upsertQueue.length > 0 && activeUpserts < UPSERT_CONCURRENCY) {
    // Check circuit breaker
    if (upsertCircuitOpen) {
      if (debug) console.log('[POSTGRES CACHE] Circuit breaker open, dropping queued upserts');
      upsertQueue = [];
      break;
    }

    const { record, options, resolve } = upsertQueue.shift();
    activeUpserts++;

    executeUpsert(record, options)
      .then(result => {
        consecutiveUpsertFailures = 0; // Reset on success
        resolve(result);
      })
      .catch(err => {
        consecutiveUpsertFailures++;
        if (consecutiveUpsertFailures >= MAX_CONSECUTIVE_FAILURES && !upsertCircuitOpen) {
          console.warn(`[POSTGRES CACHE] Circuit breaker OPEN after ${MAX_CONSECUTIVE_FAILURES} consecutive failures`);
          upsertCircuitOpen = true;
          // Reset circuit after 30 seconds
          circuitResetTimeout = setTimeout(() => {
            console.log('[POSTGRES CACHE] Circuit breaker RESET');
            upsertCircuitOpen = false;
            consecutiveUpsertFailures = 0;
          }, 30000);
        }
        resolve(false);
      })
      .finally(() => {
        activeUpserts--;
        // Continue processing queue
        if (upsertQueue.length > 0 && !upsertCircuitOpen) {
          setImmediate(processUpsertQueue);
        }
      });
  }

  upsertProcessing = false;
}

/**
 * Execute a single upsert operation
 */
async function executeUpsert(record, options = {}) {
  const pool = getPool();
  if (!pool || !isPostgresAvailable()) return false;

  const service = String(record.service || '').toLowerCase();
  const hash = String(record.hash || '').toLowerCase();
  if (!service || !hash) return false;

  const now = new Date().toISOString();
  const expiresAt = ttlDate(options?.ttlMs);

  const sql = `
    INSERT INTO cache
      (service, hash, file_name, size, data, release_key, category, resolution, created_at, updated_at, expires_at)
    VALUES
      ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    ON CONFLICT (service, hash)
    DO UPDATE SET
      file_name = EXCLUDED.file_name,
      size = EXCLUDED.size,
      data = EXCLUDED.data,
      release_key = EXCLUDED.release_key,
      category = EXCLUDED.category,
      resolution = EXCLUDED.resolution,
      updated_at = EXCLUDED.updated_at,
      expires_at = EXCLUDED.expires_at
    WHERE cache.data IS DISTINCT FROM EXCLUDED.data
       OR cache.file_name IS DISTINCT FROM EXCLUDED.file_name
       OR cache.size IS DISTINCT FROM EXCLUDED.size
       OR cache.release_key IS DISTINCT FROM EXCLUDED.release_key
       OR cache.category IS DISTINCT FROM EXCLUDED.category
       OR cache.resolution IS DISTINCT FROM EXCLUDED.resolution
       OR cache.expires_at IS NULL
       OR cache.expires_at < NOW() + interval '1 day'
  `;

  const startTime = Date.now();
  await pool.query(sql, [
    service,
    hash,
    record.fileName || null,
    normalizeSize(record.size),
    record.data ? JSON.stringify(record.data) : null,
    record.releaseKey || null,
    record.category || null,
    record.resolution || null,
    now,
    now,
    expiresAt
  ]);

  if (debug) {
    const duration = Date.now() - startTime;
    console.log(`[POSTGRES CACHE] Upsert completed in ${duration}ms: service=${service}, hash=${hash}`);
  }

  return true;
}

export async function upsertCachedMagnet(record, options = {}) {
  if (!isEnabled()) {
    if (debug) console.log(`[POSTGRES CACHE] Cache is not enabled, skipping upsert for hash ${record.hash}`);
    return false;
  }

  // Circuit breaker check
  if (upsertCircuitOpen) {
    return false;
  }

  // Queue overflow protection
  if (upsertQueue.length >= UPSERT_QUEUE_MAX) {
    if (debug) console.warn(`[POSTGRES CACHE] Upsert queue full (${UPSERT_QUEUE_MAX}), dropping oldest entries`);
    // Drop oldest 10% of queue
    upsertQueue = upsertQueue.slice(Math.floor(UPSERT_QUEUE_MAX * 0.1));
  }

  const service = String(record.service || '').toLowerCase();
  const hash = String(record.hash || '').toLowerCase();
  if (!service || !hash) {
    if (debug) console.log(`[POSTGRES CACHE] Invalid service (${service}) or hash (${hash}) for upsert`);
    return false;
  }

  // Queue the upsert and process asynchronously
  return new Promise(resolve => {
    upsertQueue.push({ record, options, resolve });
    setImmediate(processUpsertQueue);
  });
}

export async function upsertCachedMagnets(records, options = {}) {
  if (!isEnabled() || !Array.isArray(records) || records.length === 0) {
    if (debug) {
      console.log(`[POSTGRES CACHE] Bulk upsert skipped: enabled=${isEnabled()}, records length=${Array.isArray(records) ? records.length : 'N/A'}`);
    }
    return false;
  }

  // Circuit breaker check
  if (upsertCircuitOpen) {
    return false;
  }

  const pool = await getDatabase();
  if (!pool) return false;

  const now = new Date().toISOString();
  const expiresAt = ttlDate(options?.ttlMs);

  // Filter, prepare, and deduplicate valid records upfront
  // Dedup by (service, hash) to avoid "ON CONFLICT DO UPDATE cannot affect row a second time"
  const seen = new Set();
  const validRecords = [];
  for (const record of records) {
    const service = String(record.service || '').toLowerCase();
    const hash = String(record.hash || '').toLowerCase();
    if (!service || !hash) continue;
    const key = `${service}:${hash}`;
    if (seen.has(key)) continue;
    seen.add(key);
    validRecords.push({
      service,
      hash,
      fileName: record.fileName || null,
      size: normalizeSize(record.size),
      data: record.data ? JSON.stringify(record.data) : null,
      releaseKey: record.releaseKey || null,
      category: record.category || null,
      resolution: record.resolution || null,
    });
  }

  if (validRecords.length === 0) return false;

  // Concurrent workers upsert overlapping (service, hash) sets; if two multi-row
  // INSERT .. ON CONFLICT statements lock the same rows in different orders they
  // deadlock ("deadlock detected"). A canonical sort makes every batch acquire row
  // locks in the same order, so writers queue instead of deadlocking.
  validRecords.sort((a, b) =>
    a.service < b.service ? -1 : a.service > b.service ? 1
      : a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0);

  const BATCH_SIZE = 50; // Multi-row INSERT batch size
  let successCount = 0;
  const startTime = Date.now();

  try {
    // Process in batches using multi-row INSERT (no transaction needed per batch)
    for (let i = 0; i < validRecords.length; i += BATCH_SIZE) {
      const batch = validRecords.slice(i, i + BATCH_SIZE);
      const values = [];
      const params = [];

      for (let j = 0; j < batch.length; j++) {
        const r = batch[j];
        const offset = j * 11;
        values.push(`($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, $${offset + 11})`);
        params.push(r.service, r.hash, r.fileName, r.size, r.data, r.releaseKey, r.category, r.resolution, now, now, expiresAt);
      }

      const sql = `
        INSERT INTO cache
          (service, hash, file_name, size, data, release_key, category, resolution, created_at, updated_at, expires_at)
        VALUES ${values.join(', ')}
        ON CONFLICT (service, hash)
        DO UPDATE SET
          file_name = EXCLUDED.file_name,
          size = EXCLUDED.size,
          data = EXCLUDED.data,
          release_key = EXCLUDED.release_key,
          category = EXCLUDED.category,
          resolution = EXCLUDED.resolution,
          updated_at = EXCLUDED.updated_at,
          expires_at = EXCLUDED.expires_at
        WHERE cache.data IS DISTINCT FROM EXCLUDED.data
           OR cache.file_name IS DISTINCT FROM EXCLUDED.file_name
           OR cache.size IS DISTINCT FROM EXCLUDED.size
           OR cache.release_key IS DISTINCT FROM EXCLUDED.release_key
           OR cache.category IS DISTINCT FROM EXCLUDED.category
           OR cache.resolution IS DISTINCT FROM EXCLUDED.resolution
           OR cache.expires_at IS NULL
           OR cache.expires_at < NOW() + interval '1 day'
      `;

      await pool.query(sql, params);
      successCount += batch.length;
    }

    consecutiveUpsertFailures = 0;
  } catch (error) {
    consecutiveUpsertFailures++;
    if (consecutiveUpsertFailures >= MAX_CONSECUTIVE_FAILURES && !upsertCircuitOpen) {
      console.warn(`[POSTGRES CACHE] Circuit breaker OPEN after ${MAX_CONSECUTIVE_FAILURES} consecutive bulk failures`);
      upsertCircuitOpen = true;
      circuitResetTimeout = setTimeout(() => {
        console.log('[POSTGRES CACHE] Circuit breaker RESET');
        upsertCircuitOpen = false;
        consecutiveUpsertFailures = 0;
      }, 30000);
    }
    console.error(`[POSTGRES CACHE] Error upserting magnet records: ${error.message}`);
    return false;
  }

  const duration = Date.now() - startTime;
  if (debug || duration > 2000) {
    console.log(`[POSTGRES CACHE] Batch upsert completed in ${duration}ms for ${successCount}/${records.length} records`);
  }

  return successCount > 0;
}

export async function getCachedHashes(service, hashes) {
  if (!isEnabled()) {
    console.log(`[POSTGRES CACHE] Cache is not enabled, skipping check for ${hashes?.length || 0} hashes`);
    return new Set();
  }

  try {
    const pool = await getDatabase();
    if (!pool || !Array.isArray(hashes) || hashes.length === 0) return new Set();

    const lower = hashes.map((hash) => String(hash || '').toLowerCase()).filter(Boolean);
    if (lower.length === 0) return new Set();

    const serviceKey = String(service || '').toLowerCase();
    const sql = `
      SELECT DISTINCT hash
      FROM cache
      WHERE service = $1
        AND hash = ANY($2)
        AND (expires_at IS NULL OR expires_at > NOW())
    `;

    const startTime = Date.now();
    const result = await pool.query(sql, [serviceKey, lower]);
    const duration = Date.now() - startTime;

    const foundHashes = result.rows.map((row) => row.hash);
    const foundSet = new Set(foundHashes);

    console.log(`[POSTGRES CACHE] Found ${foundHashes.length} cached hashes for service ${serviceKey} in ${duration}ms`);

    if (debug) {
      console.log(`[POSTGRES CACHE] Cache hit rate: ${foundHashes.length}/${lower.length} (${(foundHashes.length / lower.length) * 100}%)`);
    }

    return foundSet;
  } catch (error) {
    console.warn(`[POSTGRES CACHE] Error checking cached hashes: ${error.message}`);
    return new Set();
  }
}

export async function deleteCachedHash(service, hash) {
  if (!isEnabled()) {
    console.log(`[POSTGRES CACHE] Cache is not enabled, skipping delete for ${hash}`);
    return { success: false, message: 'Cache not enabled' };
  }

  try {
    const pool = await getDatabase();
    if (!pool) return { success: false, message: 'Database not available' };

    const serviceKey = String(service || '').toLowerCase();
    const hashKey = String(hash || '').toLowerCase();
    if (!serviceKey || !hashKey) {
      return { success: false, message: 'Invalid service or hash' };
    }

    const startTime = Date.now();
    const result = await pool.query(
      'DELETE FROM cache WHERE service = $1 AND hash = $2',
      [serviceKey, hashKey]
    );
    const duration = Date.now() - startTime;

    if (result.rowCount > 0) {
      console.log(`[POSTGRES CACHE] Deleted cached hash ${hashKey} for ${serviceKey} in ${duration}ms`);
    }
    return { success: true, deletedCount: result.rowCount || 0 };
  } catch (error) {
    console.error(`[POSTGRES CACHE] Error deleting cached hash: ${error.message}`);
    return { success: false, message: error.message };
  }
}

export async function getCachedRecord(service, hash, options = {}) {
  if (!isEnabled()) {
    console.log(`[POSTGRES CACHE] Cache is not enabled, skipping single hash check for ${hash}`);
    return null;
  }

  try {
    const pool = await getDatabase();
    if (!pool) return null;

    const serviceKey = String(service || '').toLowerCase();
    const hashKey = String(hash || '').toLowerCase();

    const releaseKeyFilter = options?.releaseKey ? ' AND release_key = $3' : '';
    const sql = `
      SELECT
        file_name AS "fileName",
        size,
        data,
        release_key AS "releaseKey",
        category,
        resolution,
        updated_at AS "updatedAt",
        expires_at AS "expiresAt"
      FROM cache
      WHERE service = $1
        AND hash = $2
        ${releaseKeyFilter}
        AND (expires_at IS NULL OR expires_at > NOW())
      LIMIT 1
    `;

    const startTime = Date.now();
    const params = options?.releaseKey
      ? [serviceKey, hashKey, String(options.releaseKey)]
      : [serviceKey, hashKey];
    const result = await pool.query(sql, params);
    const duration = Date.now() - startTime;
    const record = result.rows[0] || null;

    if (record?.data) {
      try {
        record.data = JSON.parse(record.data);
      } catch (e) {
        console.warn(`[POSTGRES CACHE] Error parsing cached data for hash ${hash}: ${e.message}`);
      }
    }

    if (debug) {
      console.log(`[POSTGRES CACHE] Single hash lookup took ${duration}ms`);
    }

    return record;
  } catch (error) {
    console.warn(`[POSTGRES CACHE] Error checking cached record: ${error.message}`);
    return null;
  }
}

export async function getReleaseCounts(service, releaseKey) {
  const empty = { byCategory: {}, byCategoryResolution: {}, total: 0 };
  if (!isEnabled()) return empty;

  try {
    const pool = await getDatabase();
    if (!pool || !service || !releaseKey) return empty;

    const svc = String(service || '').toLowerCase();
    const rel = String(releaseKey);
    const sql = `
      SELECT category, resolution
      FROM cache
      WHERE service = $1
        AND release_key = $2
        AND (expires_at IS NULL OR expires_at > NOW())
    `;

    const startTime = Date.now();
    const result = await pool.query(sql, [svc, rel]);
    const duration = Date.now() - startTime;

    const byCategory = {};
    const byCategoryResolution = {};
    let total = 0;

    for (const row of result.rows) {
      const cat = row.category || 'Other';
      const res = row.resolution || 'unknown';
      byCategory[cat] = (byCategory[cat] || 0) + 1;
      byCategoryResolution[cat] = byCategoryResolution[cat] || {};
      byCategoryResolution[cat][res] = (byCategoryResolution[cat][res] || 0) + 1;
      total += 1;
    }

    if (debug) {
      console.log(`[POSTGRES CACHE] Release count aggregation completed in ${duration}ms for ${result.rows.length} records`);
    }

    return { byCategory, byCategoryResolution, total };
  } catch (error) {
    console.error(`[POSTGRES CACHE] Error aggregating release counts for ${service}/${releaseKey}: ${error.message}`);
    return empty;
  }
}

export async function clearSearchCache() {
  if (!isEnabled()) {
    return { success: false, message: 'Cache not enabled' };
  }

  try {
    const pool = await getDatabase();
    if (!pool) return { success: false, message: 'Database not available' };

    const startTime = Date.now();
    const result = await pool.query(
      'DELETE FROM cache WHERE release_key LIKE $1 AND release_key IS NOT NULL',
      ['%-search:%']
    );
    const duration = Date.now() - startTime;

    console.log(`[POSTGRES CACHE] Cleared ${result.rowCount} search cache entries in ${duration}ms`);
    return { success: true, deletedCount: result.rowCount };
  } catch (error) {
    console.error(`[POSTGRES CACHE] Error clearing search cache: ${error.message}`);
    return { success: false, message: error.message };
  }
}

export async function clearTorrentCache(service = null) {
  if (!isEnabled()) {
    return { success: false, message: 'Cache not enabled' };
  }

  try {
    const pool = await getDatabase();
    if (!pool) return { success: false, message: 'Database not available' };

    const startTime = Date.now();
    let result;
    if (service) {
      result = await pool.query(
        'DELETE FROM cache WHERE hash IS NOT NULL AND service = $1',
        [service.toLowerCase()]
      );
    } else {
      result = await pool.query('DELETE FROM cache WHERE hash IS NOT NULL');
    }
    const duration = Date.now() - startTime;

    const msg = service
      ? `Cleared ${result.rowCount} torrent cache entries for ${service} in ${duration}ms`
      : `Cleared ${result.rowCount} torrent cache entries for all services in ${duration}ms`;
    console.log(`[POSTGRES CACHE] ${msg}`);
    return { success: true, deletedCount: result.rowCount, message: msg };
  } catch (error) {
    console.error(`[POSTGRES CACHE] Error clearing torrent cache: ${error.message}`);
    return { success: false, message: error.message };
  }
}

export async function clearAllCache() {
  if (!isEnabled()) {
    return { success: false, message: 'Cache not enabled' };
  }

  try {
    const pool = await getDatabase();
    if (!pool) return { success: false, message: 'Database not available' };

    const startTime = Date.now();
    const result = await pool.query('DELETE FROM cache');
    const duration = Date.now() - startTime;

    console.log(`[POSTGRES CACHE] Cleared ${result.rowCount} total cache entries in ${duration}ms`);
    return { success: true, deletedCount: result.rowCount };
  } catch (error) {
    console.error(`[POSTGRES CACHE] Error clearing all cache: ${error.message}`);
    return { success: false, message: error.message };
  }
}

/**
 * Clear all cache entries for a specific debrid service (including search cache)
 * This clears both:
 * - Entries with service = '<provider>' (torrent cache)
 * - Entries with service = 'search' AND hash LIKE '<provider>-%' (search result cache)
 * @param {string} service - Service name (e.g., 'offcloud', 'realdebrid')
 * @returns {Promise<{success: boolean, deletedCount: number, torrentCount: number, searchCount: number}>}
 */
export async function clearServiceCache(service) {
  if (!isEnabled()) {
    return { success: false, message: 'Cache not enabled' };
  }

  if (!service) {
    return { success: false, message: 'Service name required' };
  }

  try {
    const pool = await getDatabase();
    if (!pool) return { success: false, message: 'Database not available' };

    const serviceKey = String(service).toLowerCase();
    const startTime = Date.now();

    // Clear torrent cache entries (service = '<provider>')
    const torrentResult = await pool.query(
      'DELETE FROM cache WHERE service = $1',
      [serviceKey]
    );

    // Clear search cache entries (service = 'search' AND hash LIKE '<provider>-%')
    const searchResult = await pool.query(
      'DELETE FROM cache WHERE service = $1 AND hash LIKE $2',
      ['search', `${serviceKey}-%`]
    );

    const duration = Date.now() - startTime;
    const torrentCount = torrentResult.rowCount || 0;
    const searchCount = searchResult.rowCount || 0;
    const totalCount = torrentCount + searchCount;

    console.log(`[POSTGRES CACHE] Cleared ${totalCount} cache entries for ${serviceKey} in ${duration}ms (${torrentCount} torrent, ${searchCount} search)`);
    return { success: true, deletedCount: totalCount, torrentCount, searchCount };
  } catch (error) {
    console.error(`[POSTGRES CACHE] Error clearing service cache: ${error.message}`);
    return { success: false, message: error.message };
  }
}

export async function closeSqlite() {
  console.log('[POSTGRES CACHE] Closing Postgres connection and cleaning up resources...');

  if (cleanupIntervalId) {
    clearInterval(cleanupIntervalId);
    cleanupIntervalId = null;
  }
  if (cleanupTimeoutId) {
    clearTimeout(cleanupTimeoutId);
    cleanupTimeoutId = null;
  }

  // Clear circuit breaker timeout
  if (circuitResetTimeout) {
    clearTimeout(circuitResetTimeout);
    circuitResetTimeout = null;
  }

  // Clear upsert queue
  upsertQueue = [];
  upsertCircuitOpen = false;
  consecutiveUpsertFailures = 0;

  try {
    const debridHelpers = await import('./debrid-helpers.js');
    if (debridHelpers.stopUpsertsFlush) {
      debridHelpers.stopUpsertsFlush();
    }
  } catch (err) {
    console.error(`[POSTGRES CACHE] Error stopping upserts flush: ${err.message}`);
  }

  try {
    await closePool();
  } catch (error) {
    console.error(`[POSTGRES CACHE] Error closing Postgres pool: ${error.message}`);
  }

  initPromise = null;
}

export async function getCachedSearchResults(service, type, id, config) {
  if (!isEnabled()) return null;

  try {
    const pool = await getDatabase();
    if (!pool) return null;

    const langKey = (config.Languages || []).join(',');
    const providerKey = String(service).toLowerCase().replace(/[^a-z0-9]/g, '');
    const normalizedId = type === 'series' ? id.replace(/:/g, '_') : id;
    const cacheKey = `${providerKey}-search-${'v2'}:${type}:${normalizedId}:${langKey}`;

    const sql = `
      SELECT
        file_name AS "fileName",
        size,
        data,
        release_key AS "releaseKey",
        category,
        resolution,
        updated_at AS "updatedAt",
        expires_at AS "expiresAt"
      FROM cache
      WHERE service = $1
        AND hash = $2
        AND (expires_at IS NULL OR expires_at > NOW())
      LIMIT 1
    `;

    const result = await pool.query(sql, [String(service || '').toLowerCase(), String(cacheKey || '').toLowerCase()]);
    const record = result.rows[0] || null;

    if (record?.data) {
      try {
        record.data = JSON.parse(record.data);
      } catch (e) {
        console.warn(`[POSTGRES CACHE] Error parsing cached data for hash ${cacheKey}: ${e.message}`);
      }
    }

    return record;
  } catch (error) {
    console.warn(`[POSTGRES CACHE] Error checking cached search results: ${error.message}`);
    return null;
  }
}

/**
 * Get all cached scraper results for a specific release (movie or series episode).
 * @param {string} type - Content type ('movie' or 'series')
 * @param {string} imdbId - IMDB ID
 * @param {number|string} season - Season number (for series, optional)
 * @param {number|string} episode - Episode number (for series, optional)
 * @returns {Promise<Array>} Array of cached torrent objects
 */
// Short-lived per-worker memo for the broad scraper-results query. Multi-service configs
// call getCachedScraperResults once per debrid service with identical arguments, and
// Stremio repeats the same title request within seconds; without this each call runs
// the ~250ms prefix scan + parses up to 1000 JSON blobs again. The underlying rows are
// immutable cache snapshots, so a 30s TTL is safe and only delays seeing brand-new rows.
const SCRAPER_RESULTS_MEM_TTL_MS = parseInt(process.env.SCRAPER_RESULTS_MEM_TTL_MS || '30000', 10);
const SCRAPER_RESULTS_MEM_MAX = parseInt(process.env.SCRAPER_RESULTS_MEM_MAX || '500', 10);
const scraperResultsMemCache = new Map();
const scraperResultsInFlight = new Map();

function buildScraperResultsCacheKey(type, imdbId, season, episode) {
  return `${type}:${imdbId}:${season ?? ''}:${episode ?? ''}`;
}

export async function getCachedScraperResults(type, imdbId, season = null, episode = null) {
  if (!isEnabled()) return [];

  if (SCRAPER_RESULTS_MEM_TTL_MS > 0) {
    const cacheKey = buildScraperResultsCacheKey(type, imdbId, season, episode);
    const hit = scraperResultsMemCache.get(cacheKey);
    if (hit && Date.now() < hit.expires) {
      // Refresh recency for FIFO eviction.
      scraperResultsMemCache.delete(cacheKey);
      scraperResultsMemCache.set(cacheKey, hit);
      return hit.value.slice();
    }
    if (hit) scraperResultsMemCache.delete(cacheKey);

    if (scraperResultsInFlight.has(cacheKey)) {
      const shared = await scraperResultsInFlight.get(cacheKey);
      return shared.slice();
    }

    const promise = getCachedScraperResultsFromDb(type, imdbId, season, episode)
      .then((results) => {
        if (SCRAPER_RESULTS_MEM_TTL_MS > 0 && Array.isArray(results)) {
          scraperResultsMemCache.set(cacheKey, {
            value: results.slice(),
            expires: Date.now() + SCRAPER_RESULTS_MEM_TTL_MS
          });
          if (scraperResultsMemCache.size > SCRAPER_RESULTS_MEM_MAX) {
            scraperResultsMemCache.delete(scraperResultsMemCache.keys().next().value);
          }
        }
        return results;
      })
      .finally(() => {
        scraperResultsInFlight.delete(cacheKey);
      });
    scraperResultsInFlight.set(cacheKey, promise);
    const results = await promise;
    return Array.isArray(results) ? results.slice() : results;
  }

  return getCachedScraperResultsFromDb(type, imdbId, season, episode);
}

async function getCachedScraperResultsFromDb(type, imdbId, season = null, episode = null) {
  if (!isEnabled()) {
    return [];
  }
  try {
    const pool = await getDatabase();
    if (!pool) return [];

    const releaseKey = (type === 'series' && season != null && episode != null)
      ? `${type}:${imdbId}:S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
      : `${type}:${imdbId}`;

    if (debug) {
      console.log(`[POSTGRES CACHE] Getting cached scraper results for ${releaseKey}`);
    }

    const startTime = Date.now();
    const services = ['scraper-results', 'realdebrid', 'alldebrid', 'torbox', 'premiumize', 'offcloud', 'debridlink', 'debrider'];
    // Exact key lookup: the old `release_key LIKE 'series:tt...%'` matched every episode's
    // scraper rows for a show (up to ~21k rows for long series), forcing a bitmap scan +
    // sort of the whole show and 1000 JSON parses on every episode/service request. New
    // scraper-results rows use the same episode-specific key as debrid rows.
    const result = await pool.query(`
      SELECT hash, file_name, size, data, release_key, category, resolution, updated_at
      FROM cache
      WHERE service = ANY($1)
        AND release_key = $2
        AND (expires_at IS NULL OR expires_at > NOW())
      ORDER BY updated_at DESC
      LIMIT $3
    `, [services, releaseKey, Math.max(1, parseInt(process.env.SCRAPER_RESULTS_QUERY_LIMIT || '250', 10) || 250)]);

    const duration = Date.now() - startTime;

    // Deserializing up to 1000 rows (JSON.parse of each row's data blob) was a top
    // synchronous block on the event loop — under load it queued other requests (a
    // static manifest measured multi-second). Process in chunks and yield between
    // them so the loop can service pending I/O while the cache result is built.
    const parsed = [];
    const YIELD_EVERY = 200;
    for (let i = 0; i < result.rows.length; i++) {
      const row = result.rows[i];
      let data = {};
      if (row.data) {
        try {
          data = JSON.parse(row.data);
        } catch {}
      }
      parsed.push({
        hash: row.hash,
        InfoHash: row.hash,
        fileName: row.file_name,
        Title: row.file_name || data.Title,
        name: row.file_name || data.Title,
        size: row.size,
        Size: row.size || data.Size,
        category: row.category,
        resolution: row.resolution,
        source: 'cache',
        isCached: true,
        ...data
      });
      if (i > 0 && i % YIELD_EVERY === 0) {
        await new Promise(resolve => setImmediate(resolve));
      }
    }

    console.log(`[POSTGRES CACHE] Found ${parsed.length} cached scraper results for ${releaseKey} in ${duration}ms`);
    return parsed;
  } catch (error) {
    console.warn(`[POSTGRES CACHE] Error getting cached scraper results: ${error.message}`);
    return [];
  }
}

/**
 * Get all cached hashes for a release (across all services).
 * @param {string} type - Content type ('movie' or 'series')
 * @param {string} imdbId - IMDB ID
 * @returns {Promise<Set>} Set of cached info hashes
 */
export async function getCachedHashesForRelease(type, imdbId) {
  if (!isEnabled()) {
    return new Set();
  }
  try {
    const pool = await getDatabase();
    if (!pool) return new Set();

    const releaseKey = `${type}:${imdbId}`;

    const startTime = Date.now();
    const result = await pool.query(`
      SELECT DISTINCT hash
      FROM cache
      WHERE release_key LIKE $1
        AND hash IS NOT NULL
        AND hash != ''
        AND (expires_at IS NULL OR expires_at > NOW())
    `, [`${releaseKey}%`]);

    const duration = Date.now() - startTime;

    const hashes = new Set(result.rows.map(row => row.hash.toLowerCase()));
    console.log(`[POSTGRES CACHE] Found ${hashes.size} cached hashes for ${releaseKey} in ${duration}ms`);
    return hashes;
  } catch (error) {
    console.warn(`[POSTGRES CACHE] Error getting cached hashes for release: ${error.message}`);
    return new Set();
  }
}

/**
 * Clean up HTTP streams cache entries older than the specified number of days
 * @param {number} days - Number of days to keep (default from HTTP_STREAMS_CACHE_TTL_DAYS config)
 * @returns {Promise<{success: boolean, deletedCount: number}>}
 */
export async function cleanupHttpStreamsCache(days = null) {
  if (!isEnabled()) {
    console.log('[POSTGRES CACHE] Cache is not enabled, skipping HTTP streams cleanup');
    return { success: false, deletedCount: 0 };
  }

  const ttlDays = days ?? Number(config.HTTP_STREAMS_CACHE_TTL_DAYS || 30);
  const cutoffDate = new Date(Date.now() - ttlDays * 24 * 60 * 60 * 1000).toISOString();

  try {
    const pool = getPool();
    if (!pool) {
      return { success: false, deletedCount: 0 };
    }

    const startTime = Date.now();

    // Delete HTTP streams cache entries older than the cutoff
    // HTTP streams entries have hash patterns like: httpstreaming-search-*
    const result = await pool.query(
      `DELETE FROM cache
       WHERE hash LIKE 'httpstreaming-search-%'
         AND updated_at < $1`,
      [cutoffDate]
    );

    const duration = Date.now() - startTime;
    const deletedCount = result.rowCount || 0;

    console.log(`[POSTGRES CACHE] Cleaned up ${deletedCount} HTTP streams cache entries older than ${ttlDays} days in ${duration}ms`);
    return { success: true, deletedCount };
  } catch (error) {
    console.error(`[POSTGRES CACHE] Error cleaning up HTTP streams cache: ${error.message}`);
    return { success: false, deletedCount: 0 };
  }
}

export default {
  upsertCachedMagnet,
  upsertCachedMagnets,
  getCachedHashes,
  deleteCachedHash,
  getCachedRecord,
  getReleaseCounts,
  clearSearchCache,
  clearTorrentCache,
  clearAllCache,
  closeSqlite,
  isEnabled,
  getCachedSearchResults,
  initSqlite,
  getDatabase,
  getCachedScraperResults,
  getCachedHashesForRelease,
  cleanupHttpStreamsCache
};
