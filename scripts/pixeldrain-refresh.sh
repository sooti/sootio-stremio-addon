#!/usr/bin/env bash
# Weekly refresh of the pixeldrain index.
# Wayback CDX (top-up) → pullpush comments (recent only) → dedupe → validate → reingest PG.
#
# Cron: 0 4 * * 1   /path/to/sootio-stremio-addon/scripts/pixeldrain-refresh.sh

set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
LOG_DIR="${ROOT}/data/pixeldrain-logs"
mkdir -p "$LOG_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
LOG="${LOG_DIR}/refresh-${STAMP}.log"
exec > >(tee -a "$LOG") 2>&1

export POSTGRES_HOST="${POSTGRES_HOST:-127.0.0.1}"
export POSTGRES_PORT="${POSTGRES_PORT:-5432}"
export POSTGRES_USER="${POSTGRES_USER:-sootio}"
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-sootio}"
export POSTGRES_DB="${POSTGRES_DB:-sootio}"
PROXY="${PIXELDRAIN_PROXY:-http://127.0.0.1:3128}"

CDX_RAW="${ROOT}/data/pixeldrain-cdx-raw.json"
CDX_IDS="${ROOT}/data/pixeldrain-cdx-ids.txt"
CC_IDS="${ROOT}/data/pixeldrain-cc-ids.txt"
PP_IDS="${ROOT}/data/pixeldrain-pullpush-ids.txt"
ALIVE_ALL="${ROOT}/data/pixeldrain-alive-ids-all.txt"

WAYBACK_LIMIT="${WAYBACK_LIMIT:-500000}"
PP_PAGES="${PP_PAGES:-50}"

echo "=== [refresh] start: $STAMP ==="

echo "--- Wayback CDX ---"
curl -s --max-time 600 "https://web.archive.org/cdx/search/cdx?url=pixeldrain.com/u/*&output=json&fl=original&collapse=urlkey&limit=${WAYBACK_LIMIT}" -o "$CDX_RAW"
grep -oE 'pixeldrain\.com/u/[A-Za-z0-9]{8}(["/]|$)' "$CDX_RAW" | grep -oE '[A-Za-z0-9]{8}' | sort -u > "$CDX_IDS"
echo "wayback total IDs: $(wc -l < "$CDX_IDS")"

echo "--- Pullpush comments (recent ${PP_PAGES} pages) ---"
node scripts/pixeldrain-mine-pullpush.mjs \
    --endpoints=comment \
    --max-pages="$PP_PAGES" \
    --page-size=100 \
    --sleep=600 \
    --out="$PP_IDS" \
    --meta=data/pixeldrain-pullpush-meta.jsonl

echo "--- Dedupe vs validated alive set ---"
sort -u "$CDX_IDS" "$CC_IDS" "$PP_IDS" > /tmp/pd-union.txt
[ -f "$ALIVE_ALL" ] || cat data/pixeldrain-alive-ids.txt data/pixeldrain-alive-ids-cc.txt data/pixeldrain-alive-ids-pp.txt 2>/dev/null | sort -u > "$ALIVE_ALL"
sort -u "$ALIVE_ALL" > /tmp/pd-alive.txt
# also exclude already-validated dead via the per-source dead lists if present (skip for now)
comm -23 /tmp/pd-union.txt /tmp/pd-alive.txt > /tmp/pd-unknown.txt
echo "unknown (not yet validated): $(wc -l < /tmp/pd-unknown.txt)"

echo "--- Validate ---"
node scripts/pixeldrain-validate-ids.mjs \
    --input=/tmp/pd-unknown.txt \
    --concurrency=60 \
    --proxy="$PROXY" \
    --out=data/pixeldrain-validated-refresh.jsonl \
    --alive-ids=data/pixeldrain-alive-ids-refresh.txt \
    --resume

echo "--- Merge alive lists ---"
cat data/pixeldrain-alive-ids.txt data/pixeldrain-alive-ids-cc.txt data/pixeldrain-alive-ids-pp.txt data/pixeldrain-alive-ids-refresh.txt 2>/dev/null | sort -u > "$ALIVE_ALL"

echo "--- Reingest Postgres (videos-only, truncate) ---"
node scripts/pixeldrain-build-pg-index.mjs \
    --truncate --videos-only \
    --inputs=data/pixeldrain-validated.jsonl,data/pixeldrain-validated-cc.jsonl,data/pixeldrain-validated-pp.jsonl,data/pixeldrain-validated-refresh.jsonl

echo "=== [refresh] done: $(date -u +%Y%m%dT%H%M%SZ) ==="

# Trim old logs (keep last 8)
ls -1t "$LOG_DIR"/refresh-*.log 2>/dev/null | tail -n +9 | xargs -r rm -f --
