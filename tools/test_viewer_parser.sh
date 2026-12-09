#!/bin/bash
# CTest entry viewer_parser: writes a replay with rts_headless, then runs
# the viewer's parser tests on it with node (tests/viewer/test_parse.js),
# checking the last frame's entity count and hash against the run.
#   bash tools/test_viewer_parser.sh <source dir> <build dir>
set -eo pipefail
src="$1"
bin="$2"
command -v node > /dev/null || { echo "node not found: viewer parser tests skipped"; exit 0; }
out="$bin/test-replay.rtsr"
line=$(cd "$src" && "$bin/rts_headless" --seed 4 --minutes 60 --every 10 --replay "$out" | tail -1)
ents=$(echo "$line" | grep -o 'entities=[0-9]*' | cut -d= -f2)
hash=$(echo "$line" | grep -o 'state_hash=[0-9a-f]*' | cut -d= -f2)
node "$src/tests/viewer/test_parse.js" "$out" "$ents" "$hash"
rm -f "$out"
