#!/bin/sh
set -e

# Stale lock from a prior run / image bake will keep Xvfb from starting.
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99

# Supervise Xvfb so a crash doesn't leave the display dead. The in-process
# patchright browser (shared across viewcrate) attaches to :99;
# a single Xvfb serves all forked cluster workers.
(
    while true; do
        Xvfb :99 -screen 0 1280x1024x24 -nolisten tcp -ac || true
        rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
        sleep 1
    done
) &

export DISPLAY=:99

# Wait for X socket to appear (usually < 1s)
for i in $(seq 1 40); do
    [ -e /tmp/.X11-unix/X99 ] && break
    sleep 0.25
done

exec "$@"
