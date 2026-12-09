#!/bin/bash
# Make a replay for the browser viewer and add it to the viewer's sample
# list (viewer/samples.js). One line from PowerShell:
#   wsl -e bash tools/make_replay.sh 7   (from the repo folder)
# Arguments: seed (default 1), max minutes (default 60), ticks between
# frames (default 20 = one per second; the viewer interpolates).
# Output: viewer/replays/seed-<seed>.rtsr. Needs a build (tools/build.sh)
# and node (WSL has it).
set -eo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
B="${BUILD_DIR:-build}"  # build directory (env BUILD_DIR overrides)
seed="${1:-1}"
minutes="${2:-60}"
every="${3:-20}"
[ -x "$B/rts_headless" ] || bash tools/build.sh --no-test > /dev/null
mkdir -p viewer/replays
out="viewer/replays/seed-$seed.rtsr"
"$B/rts_headless" --seed "$seed" --minutes "$minutes" --every "$every" \
    --replay "$out" | tail -1
node tools/pack_samples.js
echo "wrote $out; open viewer/index.html and pick it from the list"
