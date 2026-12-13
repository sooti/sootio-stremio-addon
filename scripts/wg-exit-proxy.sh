#!/usr/bin/env bash
# WireGuard exit-proxy: replaces the old Tailscale path to a SOCKS5 proxy on another machine.
#
# WHY: vixsrc / mkvdrama / mkvbase are Cloudflare-walled on this host's datacenter IP
# (direct, WARP and Tor all 403). They passed only via a SOCKS5 proxy running on a
# non-datacenter machine, reached over Tailscale (100.109.163.45:1080). Tailscale on this
# host is logged out; this replaces it with the WireGuard server that already runs here
# (container `wg-easy`, UDP 51820, subnet 10.8.0.0/24).
#
# TOPOLOGY:
#   sootio container --socks5--> wg-egress:1080 (gost, shares wg-easy's network namespace)
#                                   --wg0--> remote machine 10.8.0.N:1080 (its own SOCKS5 server)
#                                                 --> internet from the remote machine's IP
#
# Containers cannot reach wg0 directly (it lives inside wg-easy's netns), so a gost sidecar
# joins that netns (`--network container:wg-easy`) and forwards to the remote peer. wg-easy
# is also attached to `sootio-network`, so sootio reaches it as `wg-easy:1080`.
#
# REMOTE MACHINE (one-time, done by the user - this script cannot do it):
#   1. In the wg-easy UI (http://<this-host>:51820 over TCP, or via SSH tunnel) create a
#      client, download its config, note its address (e.g. 10.8.0.3).
#   2. On the remote machine: install wireguard-tools, import that config,
#      `wg-quick up <conf>`.
#   3. On the remote machine run a SOCKS5 server bound to the WG address, e.g.
#      `gost -L socks5://10.8.0.3:1080` (or `microsocks -i 10.8.0.3 -p 1080`), and make it
#      persistent (systemd unit). Allow UDP 51820 egress; no inbound port is needed there.
#   4. Check from here: `scripts/wg-exit-proxy.sh check`.
#
# USAGE:  WG_EXIT_PEER_IP=10.8.0.3 scripts/wg-exit-proxy.sh up|down|status|check
# The remote WG address is required for `up` - there is deliberately no default, so this
# never silently points at a dead peer (the pre-existing peer 10.8.0.2 does not answer).

set -euo pipefail

NAME="${WG_EXIT_NAME:-wg-egress}"
WG_CONTAINER="${WG_EXIT_WG_CONTAINER:-wg-easy}"
NET="${WG_EXIT_NET:-sootio-network}"
PEER_IP="${WG_EXIT_PEER_IP:-}"
PEER_PORT="${WG_EXIT_PEER_PORT:-1080}"
LISTEN_PORT="${WG_EXIT_LISTEN_PORT:-1080}"
IMAGE="${WG_EXIT_IMAGE:-gogost/gost:3.0.0}"

cmd="${1:-status}"

case "$cmd" in
  up)
    if [ -z "$PEER_IP" ]; then
      echo "set WG_EXIT_PEER_IP to the remote machine WireGuard address (e.g. 10.8.0.3)" >&2
      exit 1
    fi
    docker inspect "$WG_CONTAINER" >/dev/null 2>&1 || { echo "container $WG_CONTAINER not found" >&2; exit 1; }
    # make wg-easy reachable from the app network (idempotent)
    docker network connect "$NET" "$WG_CONTAINER" 2>/dev/null || true
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    docker run -d --name "$NAME" --restart unless-stopped \
      --network "container:${WG_CONTAINER}" \
      --memory 128m --memory-swap 128m \
      "$IMAGE" -L "socks5://:${LISTEN_PORT}" -F "socks5://${PEER_IP}:${PEER_PORT}" >/dev/null
    echo "up: sootio-side URL is socks5h://${WG_CONTAINER}:${LISTEN_PORT} -> ${PEER_IP}:${PEER_PORT} over wg0"
    echo "note: --network container:... ties $NAME to $WG_CONTAINER's lifetime; if wg-easy is"
    echo "      recreated, re-run this script."
    ;;
  down)
    docker rm -f "$NAME" 2>/dev/null && echo "removed $NAME" || echo "$NAME not running"
    ;;
  status)
    docker ps -a --filter "name=^${NAME}\$" --format '{{.Names}} {{.Status}}'
    docker exec "$WG_CONTAINER" wg show wg0 2>/dev/null | grep -E 'peer:|allowed ips|latest handshake' || true
    ;;
  check)
    echo "tunnel (handshake age, should be < 3 min once the remote is up):"
    docker exec "$WG_CONTAINER" wg show wg0 latest-handshakes 2>/dev/null || true
    echo "exit IP as seen through the proxy (from inside sootio-network):"
    docker run --rm --network "$NET" curlimages/curl:8.10.1 -s -m 20 \
      --proxy "socks5h://${WG_CONTAINER}:${LISTEN_PORT}" https://ifconfig.me || echo "FAILED"
    echo
    echo "Cloudflare reachability through the exit (vixsrc.to, expect 200, NOT 403):"
    docker run --rm --network "$NET" curlimages/curl:8.10.1 -s -m 25 -o /dev/null -w '%{http_code}\n' \
      -A 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36' \
      --proxy "socks5h://${WG_CONTAINER}:${LISTEN_PORT}" https://vixsrc.to/ || echo "FAILED"
    ;;
  *)
    echo "usage: WG_EXIT_PEER_IP=<ip> $0 up|down|status|check" >&2; exit 2 ;;
esac
