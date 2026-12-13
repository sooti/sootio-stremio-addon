#!/usr/bin/env bash
# stremthru runs as a standalone container (not in docker-compose.yml) providing
# the Torz indexer API the addon calls at http://localhost:8080.
#
# STORAGE: as of 2026-09-07 stremthru uses Postgres (dedicated container
# `stremthru-postgres` on the `stremthru-net` docker network), NOT its built-in
# SQLite. The old /app/data/stremthru.db had grown to 12.6G with a 1.1G WAL that
# stopped checkpointing, causing chronic "database is locked" (~5k/3h), 30s
# context-deadline timeouts, RealDebrid "unexpected EOF", and ~21G RSS from the
# db-file mmap. Postgres removed all of that. The /app/data volume is still
# mounted — stremthru keeps hashlists/imdb/cache dirs there — but stremthru.db*
# is now dead weight (delete with: docker exec stremthru rm -f /app/data/stremthru.db*).
#
# ROOT CAUSE of the 2026-09..11 crash loop (37,875 restarts; diagnosed 2026-11-15
# from a SIGQUIT goroutine dump + /debug/pprof/heap): NOT a leak — a metastable
# thundering herd in stremthru's peer pull (internal/buddy/torrent.go). Every
# Torznab/Torz request for a title calls PullTorrentsByStremId, which (1) has no
# in-flight de-duplication — ShouldPull stays true until MarkPulled runs AFTER the
# multi-thousand-row torrent_info/torrent_stream Upsert, so N concurrent requests
# for one title do N identical pulls (measured: 986 pulls for 295 distinct titles in
# 15min, one title 79x), and (2) has no concurrency cap. The upserts are Postgres-
# write-bound (host disk ~80% util; WALWrite/WALInsert + row-lock waits on the
# duplicate upserts), so pulls queue on the pgx pool (default 8 conns) while each
# holds its decoded peer response + upsert args in heap: the dump had 2,591
# goroutines, ~1,450 parked on the pool, 982 Torznab searches in flight; heap profile
# top = Upsert <- PullTorrentsByStremId. Nothing finishes -> nothing is marked
# pulled -> every retry pulls again -> heap grows linearly until the OOM kill, which
# throws all in-flight work away, so the loop never converges.
# FIX: a patched build of the pinned upstream tag (scripts/stremthru-pullfix/) that
# singleflights pulls per strem id and caps concurrent pulls (extra ones are skipped
# — the request is served from the local DB and the next request retries), plus a
# bigger pgx pool (max_conns), and synchronous_commit=off + shared_buffers=2GB on the
# cache-only Postgres (the herd is what OOMs; the slow disk is what feeds the herd).
#
# MEMORY HISTORY: on 2026-09-03 it grew to ~15G anon-rss and triggered a host-wide
# OOM (took journald down); on 2026-09-07 an unbounded ~13G stremthru pushed the 31G
# host to 97% RAM and the hypervisor watchdog power-cycled the box. Both were this
# same herd. The --memory cap below stays as a backstop so any future regression is
# a stremthru-only OOM-kill instead of a whole-host outage.
#
# A running container's cap can be adjusted live with:
#   docker update --memory 4g --memory-swap 4g --memory-reservation 1g stremthru
# but that does NOT survive `docker rm` + re-run — use this script to recreate it.
#
# SECRETS: STREMTHRU_AUTH and the Postgres URI live in an env file OUTSIDE the
# repo (default ~/.stremthru.env), sourced below. Override the path with
# STREMTHRU_ENV_FILE, or export the vars directly.

set -euo pipefail

ENV_FILE="${STREMTHRU_ENV_FILE:-$HOME/.stremthru.env}"
if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  set -a; source "$ENV_FILE"; set +a
fi

MEM="${STREMTHRU_MEM:-6g}"          # hard cap: backstop only once the pull patch is in (see ROOT CAUSE)
# GOMEMLIMIT is what makes the cap survivable rather than merely fatal. A Go process
# cannot see its cgroup limit: with GOGC=100 and nothing else set, the heap simply
# doubles between collections until the kernel OOM-kills it — measured 2026-09-07 at a
# steady ~50MB/s climb from 2.0G to 4.7G in 55s with no GC pushback at all, killing the
# container every ~3min in an endless restart loop that never let the post-migration
# backfill finish. GOMEMLIMIT is a soft ceiling the GC actively targets, so the runtime
# collects harder as it approaches instead of sailing past the cgroup limit. Keep it
# ~70-80% of MEM: the remainder is non-heap (goroutine stacks, runtime metadata, the
# Postgres driver's buffers), which the limit does not cover.
#
# WHAT GOMEMLIMIT DOES AND DOES NOT FIX (measured 2026-09-07): it roughly halved the
# kill rate — OOM interval went from ~3min to ~5-6min — but did NOT stop the kills.
# At 4GiB the heap visibly plateaued for ~30s (GC fighting the ceiling) and then
# breached it anyway, because GOMEMLIMIT is a SOFT limit: the runtime exceeds it
# rather than stall when the LIVE heap genuinely needs the memory.
#
# Raising the ceiling was then tried and REJECTED: at --memory 10g / GOMEMLIMIT=8GiB
# the heap climbed straight through to 9.2G and was OOM-killed at ~6min. That was the
# live heap of the queued pulls (see ROOT CAUSE): more headroom only lets the queue
# grow longer. Do not raise the cap. STREMTHRU_PEER_FLAG=lazy was ruled out by reading
# the source: it only moves the same un-deduplicated pulls into unbounded background
# goroutines. Upgrading alone (0.105.4 + pool 32 + synchronous_commit=off, unpatched)
# was measured 2026-11-15: still climbed to the 6g cap in ~15min and livelocked there.
MEM_RES="${STREMTHRU_MEM_RES:-1g}"  # soft reservation
GOMEMLIMIT="${STREMTHRU_GOMEMLIMIT:-4GiB}"  # soft heap ceiling, ~70% of MEM (see above)
GOGC="${STREMTHRU_GOGC:-50}"        # collect at +50% heap growth instead of +100%
CPUS="${STREMTHRU_CPUS:-1.0}"       # capped 2026-11-15: host disk (~93% util) cannot absorb a busier stremthru
# Pinned upstream tag, never :latest. 0.100.4 (the old :latest, kept locally as
# stremthru-prev:0.100.4 for rollback) -> 0.105.4 brings mimalloc, the "OOM when parsing
# bad titles" fix (0.101.7) and timeout-cancellation for torz searches. On top of it we
# run a locally built image with ONE patched file (scripts/stremthru-pullfix/) — THE
# ROOT-CAUSE FIX, see ROOT CAUSE in the header. Built automatically if missing.
STREMTHRU_TAG="${STREMTHRU_TAG:-0.105.4}"
IMAGE="${STREMTHRU_IMAGE:-stremthru-local:${STREMTHRU_TAG}-pullfix}"
PULL_CONCURRENCY="${STREMTHRU_PEER_PULL_CONCURRENCY:-1}"  # capped 2026-11-15 (was 4): at 4, resumed backlog drove load 20->75 and WAL +3.5MB/s
# Postgres pool size. stremthru passes the `max_conns` URI param through to pgxpool as
# pool_max_conns (internal/db/util.go); without it pgxpool defaults to max(4, NumCPU)=8,
# which is what ~1450 goroutines were queued on. stremthru-postgres has
# max_connections=100, so 32 leaves ample headroom.
PG_MAX_CONNS="${STREMTHRU_PG_MAX_CONNS:-8}"
DATA_VOLUME="${STREMTHRU_DATA_VOLUME:-948e127d4262f109489a04a21fff9fc8ddd7def378f15ba69f8e4c681368a846}"
NET="${STREMTHRU_NET:-stremthru-net}"
PG_VOLUME="${STREMTHRU_PG_VOLUME:-stremthru-pgdata}"
PG_IMAGE="${STREMTHRU_PG_IMAGE:-postgres:16-alpine}"
PG_PORT="${STREMTHRU_PG_PORT:-127.0.0.1:5433}"  # host-side, for debugging only

: "${STREMTHRU_AUTH:?set STREMTHRU_AUTH=user:pass (in $ENV_FILE or env)}"
: "${STREMTHRU_DATABASE_URI:?set STREMTHRU_DATABASE_URI=postgresql://... (in $ENV_FILE or env)}"
: "${STREMTHRU_PG_PASSWORD:?set STREMTHRU_PG_PASSWORD (in $ENV_FILE or env)}"

# --- network -------------------------------------------------------------------
docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET"

# --- postgres (create once; leave running data intact on re-runs) -------------
if ! docker inspect stremthru-postgres >/dev/null 2>&1; then
  docker volume create "$PG_VOLUME" >/dev/null
  docker run -d \
    --name stremthru-postgres \
    --restart unless-stopped \
    --network "$NET" \
    --memory 1g --memory-swap 1g \
    -e POSTGRES_USER=stremthru \
    -e POSTGRES_PASSWORD="$STREMTHRU_PG_PASSWORD" \
    -e POSTGRES_DB=stremthru \
    -p "${PG_PORT}:5432" \
    -v "${PG_VOLUME}:/var/lib/postgresql/data" \
    --health-cmd="pg_isready -U stremthru -d stremthru" \
    --health-interval=5s --health-timeout=3s --health-retries=10 \
    "$PG_IMAGE"
  echo "stremthru-postgres created; waiting for healthy..."
  for _ in $(seq 1 30); do
    [[ "$(docker inspect stremthru-postgres --format '{{.State.Health.Status}}')" == "healthy" ]] && break
    sleep 2
  done
else
  docker start stremthru-postgres >/dev/null 2>&1 || true
fi

# --- postgres tuning (idempotent; persisted in the volume's postgresql.auto.conf) --
# stremthru's Postgres is a re-derivable cache, and the host disk is saturated, so
# don't make every upsert wait for its own WAL fsync. A crash can lose the last
# fraction of a second of commits, never corrupt the db. shared_buffers was the 128MB
# default against a 14G torrent_stream table, so every read dirtied/evicted pages and
# backends did their own buffer writes; 2GB only takes effect on a PG restart (done
# 2026-11-15). Restart PG with a LONG stop timeout — `docker restart -t 30` killed it
# mid shutdown-checkpoint and cost ~7min of crash recovery on this disk:
#   docker restart -t 600 stremthru-postgres
docker exec stremthru-postgres psql -U stremthru -d stremthru -qAtc \
  "ALTER SYSTEM SET synchronous_commit = 'off'" -c "ALTER SYSTEM SET shared_buffers = '2GB'" \
  -c "SELECT pg_reload_conf()" >/dev/null || true

# --- stremthru image (patched build) -------------------------------------------
if [[ "$IMAGE" == stremthru-local:* ]] && ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "building $IMAGE (one-off, several minutes)..."
  docker build -t "$IMAGE" --build-arg STREMTHRU_TAG="$STREMTHRU_TAG" \
    "$(dirname "$(readlink -f "$0")")/stremthru-pullfix"
fi

# --- stremthru ---------------------------------------------------------------
# Append max_conns to the URI unless the env file already sets it.
DB_URI="$STREMTHRU_DATABASE_URI"
if [[ "$DB_URI" != *max_conns=* ]]; then
  [[ "$DB_URI" == *\?* ]] && DB_URI+="&max_conns=$PG_MAX_CONNS" || DB_URI+="?max_conns=$PG_MAX_CONNS"
fi

# NAME is overridable because dockerd can keep a stale "/stremthru" name reservation after a
# racy `docker rm -f` on a heavily I/O-loaded host (2026-11-15: `docker run` kept failing with
# "name already in use" for a container that no longer existed on disk or in `docker ps -a`).
# Clearing that needs a dockerd restart; STREMTHRU_NAME=<other> restores service without one.
NAME="${STREMTHRU_NAME:-stremthru}"
docker rm -f "$NAME" 2>/dev/null || true

docker run -d \
  --name "$NAME" \
  --restart unless-stopped \
  --network "$NET" \
  --memory "$MEM" \
  --memory-swap "$MEM" \
  --memory-reservation "$MEM_RES" \
  --cpus "$CPUS" \
  -p 8080:8080 \
  -v "${DATA_VOLUME}:/app/data" \
  -e GOMEMLIMIT="$GOMEMLIMIT" \
  -e GOGC="$GOGC" \
  -e STREMTHRU_ENV=prod \
  -e STREMTHRU_PEER_PULL_CONCURRENCY="$PULL_CONCURRENCY" \
  -e STREMTHRU_AUTH="$STREMTHRU_AUTH" \
  -e STREMTHRU_DATABASE_URI="$DB_URI" \
  "$IMAGE"

docker update --memory "$MEM" --memory-swap "$MEM" --memory-reservation "$MEM_RES" "$NAME" >/dev/null
echo "stremthru recreated: image=$IMAGE pull_concurrency=$PULL_CONCURRENCY net=$NET db=postgres pg_max_conns=$PG_MAX_CONNS memory=$MEM reservation=$MEM_RES cpus=$CPUS gomemlimit=$GOMEMLIMIT gogc=$GOGC"
