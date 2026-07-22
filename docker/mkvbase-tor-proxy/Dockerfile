# Replacement for the abandoned mattes/rotating-proxy image, which ships Tor
# 0.2.9.9 (~2017) — the real Tor network now rejects it outright at bootstrap
# ("missing protocols: FlowCtrl=1"). Same rotating-circuit concept, built on a
# current Debian base so Tor actually connects to today's network.
FROM debian:bookworm-slim

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        tor \
        privoxy \
        haproxy \
        netcat-openbsd \
        curl && \
    rm -rf /var/lib/apt/lists/*

COPY start.sh /usr/local/bin/start.sh
RUN chmod +x /usr/local/bin/start.sh

# haproxy frontend — the single stable address callers use.
EXPOSE 4444

ENTRYPOINT ["/usr/local/bin/start.sh"]
