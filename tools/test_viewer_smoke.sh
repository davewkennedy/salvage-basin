#!/bin/bash
# CTest entry viewer_smoke: drives the browser viewer in headless chromium
# (tests/viewer/*_smoke.js): first the replay viewer from file://, then
# playable mode against a live server on a scratch port, then the
# "cannot recover" message and Concede on a small test map (round 3).
# Skips (and passes) when chromium or node is missing.
#   bash tools/test_viewer_smoke.sh <source dir> <build dir>
# Ports (round 4, Peggy R3-N5): RTS_SMOKE_PORT for the live server
# (default 8374), RTS_SMOKE_DEVTOOLS for headless chromium (default 8378;
# the replay stage uses it + 1). Defaults stay outside 8340-8349. Pick
# other values to run two at once. A port already answering fails the
# test rather than drive someone else's server.
src="$1"
bin="$2"
cd "$src" || exit 1
command -v node > /dev/null || { echo "node not found: skipped"; exit 0; }
command -v chromium > /dev/null || { echo "chromium not found: skipped"; exit 0; }
shots="$bin/smoke-shots"
mkdir -p "$shots"
fail=0
port="${RTS_SMOKE_PORT:-8374}"
export RTS_SMOKE_DEVTOOLS="${RTS_SMOKE_DEVTOOLS:-8378}"
busy() { curl -s -m 1 -o /dev/null "http://127.0.0.1:$1/"; }
for p in $port $RTS_SMOKE_DEVTOOLS $((RTS_SMOKE_DEVTOOLS + 1)); do
    if busy $p; then
        echo "port $p is in use: set RTS_SMOKE_PORT / RTS_SMOKE_DEVTOOLS"
        exit 1
    fi
done
timeout 120 node tests/viewer/replay_smoke.js "$shots" || fail=1

node tools/live_server.js --port $port --seed 3 --sim "$bin/rts_live" --out-dir "$bin/smoke-live" > "$bin/smoke-server.log" 2>&1 &
srv=$!
for i in $(seq 1 50); do
    curl -s -m 1 -o /dev/null "http://127.0.0.1:$port/samples.js" && break
    sleep 0.2
done
timeout 120 node tests/viewer/live_smoke.js $port "$shots" || fail=1
kill -INT $srv
wait $srv

# "Cannot recover" message and Concede (round 3), on a small test map.
node tools/live_server.js --port $port --seed 3 --map tests/viewer/hopeless_map.txt --sim "$bin/rts_live" --out-dir "$bin/smoke-live" >> "$bin/smoke-server.log" 2>&1 &
srv=$!
for i in $(seq 1 50); do
    curl -s -m 1 -o /dev/null "http://127.0.0.1:$port/samples.js" && break
    sleep 0.2
done
timeout 60 node tests/viewer/stuck_smoke.js $port "$shots" || fail=1
kill -INT $srv
wait $srv

# Skill, plan and mop-up reach rts_live (Bill CHECK 6-6): the stream's
# meta and pstyle lines say so. A bad --ai is refused before a match.
node tools/live_server.js --port $port --seed 3 --sim "$bin/rts_live" --out-dir "$bin/smoke-live" --ai hard --style turtle --mopup >> "$bin/smoke-server.log" 2>&1 &
srv=$!
for i in $(seq 1 50); do
    curl -s -m 1 -o /dev/null "http://127.0.0.1:$port/samples.js" && break
    sleep 0.2
done
head=$(curl -s -m 2 "http://127.0.0.1:$port/events" | head -c 4000)
kill -INT $srv
wait $srv
echo "$head" | grep -q "mode=live ai=3 style=turtle mopup=1" || { echo "FAIL live_server --ai/--style/--mopup meta"; fail=1; }
echo "$head" | grep -q "pstyle 2 turtle Wall-keepers" || { echo "FAIL live_server --style pstyle"; fail=1; }
if node tools/live_server.js --port $port --sim "$bin/rts_live" --ai super > /dev/null 2>&1; then
    echo "FAIL live_server took --ai super"; fail=1
fi
rm -rf "$bin/smoke-live"
[ $fail = 0 ] || cat "$bin/smoke-server.log"
exit $fail
