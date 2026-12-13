#!/usr/bin/env bash
#
# Restart trawl when its browser pool is wedged.
#
# Why this exists (verified 2026-12):
#   A single solve against an interactive Cloudflare Turnstile page leaves every browser in
#   trawl's pool marked busy and never releases them. `/health` keeps answering
#   {"pool":{"total":5,"busy":5,"available":0}} indefinitely, so every later solve gets
#   HTTP 429 ("Browser pool exhausted") — which in sootio shows up as thousands of
#   "[FlareSolverr Manager] Solver busy" lines and every Cloudflare-gated provider returning
#   zero streams until someone restarts the container by hand.
#
#   trawl logs the pathology as a repeating "Turnstile coord-click / keyboard Tab+Space"
#   loop plus "TimeoutNegativeWarning: -NNNN is a negative number" (its solve loop runs past
#   its own maxTimeout). We cannot patch the image, so the watchdog turns a permanent outage
#   into a short blip.
#
# Install (every 2 minutes):
#   * * * * * /path/to/sootio-stremio-addon/scripts/trawl-watchdog.sh >> /var/log/trawl-watchdog.log 2>&1
#
# Env knobs:
#   TRAWL_CONTAINER     container name                (default trawl-trawl-1)
#   TRAWL_HEALTH_URL    health endpoint               (default http://127.0.0.1:8191/health)
#   TRAWL_WEDGED_CHECKS consecutive fully-busy checks (default 3 → ~6min at 2min cadence)
#   TRAWL_STATE_FILE    where the streak is persisted  (default /tmp/trawl-watchdog.state)
#   TRAWL_RESTART_CMD   how to restart                 (default: docker restart $TRAWL_CONTAINER)
#
# Exit codes: 0 healthy / restarted, 1 not wedged yet, 2 health unreachable (no action).

set -uo pipefail

TRAWL_CONTAINER="${TRAWL_CONTAINER:-trawl-trawl-1}"
TRAWL_HEALTH_URL="${TRAWL_HEALTH_URL:-http://127.0.0.1:8191/health}"
TRAWL_WEDGED_CHECKS="${TRAWL_WEDGED_CHECKS:-3}"
TRAWL_STATE_FILE="${TRAWL_STATE_FILE:-/tmp/trawl-watchdog.state}"

stamp() { date -u +%Y-%m-%dT%H:%M:%SZ; }

health="$(curl -sf -m 10 "$TRAWL_HEALTH_URL" 2>/dev/null)"
if [ -z "$health" ]; then
    # The container itself may be restarting or the port is briefly closed. Never restart
    # on an unreachable health endpoint: that is how you get a restart loop.
    echo "$(stamp) health unreachable, no action"
    exit 2
fi

# {"status":"ok","uptime":..,"pool":{"total":5,"busy":5,"available":0,...}}
total="$(printf '%s' "$health" | sed -n 's/.*"total":\([0-9]*\).*/\1/p')"
busy="$(printf '%s' "$health" | sed -n 's/.*"busy":\([0-9]*\).*/\1/p')"
available="$(printf '%s' "$health" | sed -n 's/.*"available":\([0-9]*\).*/\1/p')"

if [ -z "$total" ] || [ -z "$busy" ]; then
    echo "$(stamp) unexpected health payload: $health"
    exit 2
fi

# The failure we see is not always strictly "busy == total": trawl reports e.g.
# {"busy":4,"available":0} while a browser is stuck restarting, and every caller still gets
# 429. Treat "no available browser" as the wedge signal, not just full occupancy.
available="${available:-1}"
no_capacity=0
if [ "$total" -gt 0 ] && { [ "$busy" -ge "$total" ] || [ "${available:-1}" -eq 0 ]; }; then
    no_capacity=1
fi

if [ "$no_capacity" -eq 1 ]; then
    streak=0
    [ -f "$TRAWL_STATE_FILE" ] && streak="$(cat "$TRAWL_STATE_FILE" 2>/dev/null || echo 0)"
    case "$streak" in (*[!0-9]*|'') streak=0 ;; esac
    streak=$((streak + 1))
    echo "$streak" > "$TRAWL_STATE_FILE"

    if [ "$streak" -ge "$TRAWL_WEDGED_CHECKS" ]; then
        echo "$(stamp) solver wedged (busy ${busy}/${total}, available ${available}) for ${streak} checks — restarting ${TRAWL_CONTAINER}"
        # shellcheck disable=SC2086
        ${TRAWL_RESTART_CMD:-docker restart "$TRAWL_CONTAINER"} >/dev/null 2>&1
        : > "$TRAWL_STATE_FILE"
        exit 0
    fi

    echo "$(stamp) no solver capacity (busy ${busy}/${total}, available ${available}) streak ${streak}/${TRAWL_WEDGED_CHECKS}, watching"
    exit 1
fi

: > "$TRAWL_STATE_FILE"
echo "$(stamp) healthy: ${busy}/${total} busy, ${available:-?} available"
exit 0
