#!/bin/sh
# Starts N independent Tor circuits (each with its own SocksPort + privoxy
# HTTP-proxy frontend), load-balances them behind a single haproxy port, and
# rotates every circuit's identity on a timer so repeated requests present
# different exit IPs over time.
set -e

TORS=${tors:-4}
ROTATE_INTERVAL_SECS=${rotate_interval:-60}
BASE_SOCKS_PORT=10000
BASE_CONTROL_PORT=30000
BASE_PRIVOXY_PORT=20000
HAPROXY_PORT=4444

mkdir -p /var/log/tor /var/log/privoxy /run/tor /run/privoxy

echo "[start.sh] launching $TORS tor circuits"

i=0
while [ "$i" -lt "$TORS" ]; do
    socks_port=$((BASE_SOCKS_PORT + i))
    control_port=$((BASE_CONTROL_PORT + i))
    privoxy_port=$((BASE_PRIVOXY_PORT + i))
    data_dir="/var/lib/tor-instance-$i"

    mkdir -p "$data_dir"
    chown -R debian-tor:debian-tor "$data_dir"

    # PidFile/Log both live inside data_dir — it's the one path already chowned
    # to debian-tor, unlike /run or /var/log which stay root-owned and made Tor
    # die instantly on startup ("Unable to open PIDFile: Permission denied").
    su -s /bin/sh debian-tor -c "tor \
        --SocksPort 127.0.0.1:$socks_port \
        --ControlPort 127.0.0.1:$control_port \
        --CookieAuthentication 0 \
        --DataDirectory $data_dir \
        --PidFile $data_dir/tor.pid \
        --RunAsDaemon 1 \
        --Log 'notice file $data_dir/tor.log' \
        --ClientOnly 1 \
        --NewCircuitPeriod 30 \
        --MaxCircuitDirtiness 60"

    cat > "/etc/privoxy/instance-$i.conf" <<EOF
listen-address 127.0.0.1:$privoxy_port
forward-socks5 / 127.0.0.1:$socks_port .
toggle 1
enable-remote-toggle 0
enable-edit-actions 0
enable-proxy-authentication-forwarding 1
EOF
    privoxy --pidfile "/run/privoxy/$i.pid" --no-daemon "/etc/privoxy/instance-$i.conf" \
        > "/var/log/privoxy/$i.log" 2>&1 &

    i=$((i + 1))
done

echo "[start.sh] waiting for circuits to bootstrap"
i=0
while [ "$i" -lt "$TORS" ]; do
    control_port=$((BASE_CONTROL_PORT + i))
    tries=0
    until printf 'AUTHENTICATE ""\r\nGETINFO status/circuit-established\r\nQUIT\r\n' \
            | nc -w 3 127.0.0.1 "$control_port" 2>/dev/null | grep -q '250-status/circuit-established=1'; do
        tries=$((tries + 1))
        if [ "$tries" -ge 40 ]; then
            echo "[start.sh] tor instance $i did not establish a circuit in time, continuing anyway"
            break
        fi
        sleep 3
    done
    echo "[start.sh] tor instance $i ready (or timed out) after $((tries * 3))s"
    i=$((i + 1))
done

echo "[start.sh] writing haproxy config"
{
    echo "global"
    echo "    daemon"
    echo "    maxconn 512"
    echo "defaults"
    echo "    mode http"
    echo "    timeout connect 10s"
    echo "    timeout client 60s"
    echo "    timeout server 60s"
    echo "    retries 2"
    echo "frontend rotating_proxies"
    echo "    bind *:$HAPROXY_PORT"
    echo "    default_backend tor_backends"
    echo "backend tor_backends"
    echo "    balance roundrobin"
    i=0
    while [ "$i" -lt "$TORS" ]; do
        privoxy_port=$((BASE_PRIVOXY_PORT + i))
        echo "    server tor$i 127.0.0.1:$privoxy_port check inter 10s"
        i=$((i + 1))
    done
} > /etc/haproxy/haproxy.cfg

haproxy -f /etc/haproxy/haproxy.cfg &

echo "[start.sh] up — rotating circuits every ${ROTATE_INTERVAL_SECS}s"
while true; do
    sleep "$ROTATE_INTERVAL_SECS"
    i=0
    while [ "$i" -lt "$TORS" ]; do
        control_port=$((BASE_CONTROL_PORT + i))
        printf 'AUTHENTICATE ""\r\nSIGNAL NEWNYM\r\nQUIT\r\n' | nc -w 3 127.0.0.1 "$control_port" > /dev/null 2>&1 || true
        i=$((i + 1))
    done
done
