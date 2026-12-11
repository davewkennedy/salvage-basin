#!/bin/bash
# Smoke test of the static web build: builds build-web/site
# (tools/build_web.sh, with the real engine if build-wasm/ has it, else
# the stand-in), serves it under /rts/ with tests/viewer/static_server.js
# and drives it in headless chromium (tests/viewer/local_smoke.js).
#   bash tools/test_web_smoke.sh [--standin] [shot dir]
# Ports: RTS_WEB_PORT (static server, default 8370) and RTS_WEB_DEVTOOLS
# (chromium, default 8371). A port already answering fails the test
# rather than drive someone else's server. Skips (and passes) when node
# or chromium is missing.
cd "$(dirname "$0")/.." || exit 1
command -v node > /dev/null || { echo "node not found: skipped"; exit 0; }
command -v chromium > /dev/null || { echo "chromium not found: skipped"; exit 0; }
mode=""
if [ "$1" = "--standin" ]; then mode=--standin; shift; fi
if [ -z "$mode" ] && [ ! -f build-wasm/rts.wasm ]; then
    echo "build-wasm/rts.wasm not found: testing the stand-in engine"
    mode=--standin
fi
shots="${1:-build-web/smoke-shots}"
mkdir -p "$shots"
port="${RTS_WEB_PORT:-8370}"
export RTS_WEB_DEVTOOLS="${RTS_WEB_DEVTOOLS:-8371}"
for p in $port $RTS_WEB_DEVTOOLS; do
    if curl -s -m 1 -o /dev/null "http://127.0.0.1:$p/"; then
        echo "port $p is in use: set RTS_WEB_PORT / RTS_WEB_DEVTOOLS"
        exit 1
    fi
done
bash tools/build_web.sh $mode || exit 1
node tests/viewer/static_server.js build-web/site $port /rts/ > build-web/smoke-server.log 2>&1 &
srv=$!
for i in $(seq 1 50); do
    curl -s -m 1 -o /dev/null "http://127.0.0.1:$port/rts/" && break
    sleep 0.2
done
timeout 180 node tests/viewer/local_smoke.js $port "$shots"
rc=$?
# Game modes: random maps (the Map menu, ?map= links), and missions. The
# mission 1 plan (campaign_1_winnable's commands) lets it win mission 1
# in the page and check the carry-over into mission 2.
if [ -x build/rts_tests ]; then
    export RTS_M1_SCRIPT=build-web/m1-plan.txt
    rm -f "$RTS_M1_SCRIPT"
    build/rts_tests campaign_1_winnable > /dev/null 2>&1 || echo "campaign_1_winnable failed: no plan"
fi
timeout 300 node tests/viewer/modes_smoke.js $port "$shots" || rc=1
kill $srv
wait $srv 2> /dev/null
exit $rc
