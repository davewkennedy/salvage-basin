#!/bin/bash
# Remake the sample replays (viewer/replays/seed-*.rtsr) with the
# current engine. Needed after a change that moves any state hash (the
# dale-fair branch does): the samples are frame recordings, so old ones
# still play, but they show the old engine's game.
#   bash tools/regen_samples.sh        (from the repo folder, in WSL)
# Each sample keeps its seed and frame spacing; matches run until a
# winner or MINUTES (default 60, as make_replay.sh). Needs a build
# (tools/build.sh); tools/make_replay.sh does the work and updates
# viewer/samples.js. Check the result with git diff --stat, then open
# viewer/index.html and play one before committing.
set -eo pipefail
cd "$(dirname "$0")/.."
B="${BUILD_DIR:-build}"
[ -x "$B/rts_headless" ] || bash tools/build.sh --no-test > /dev/null
shopt -s nullglob
files=(viewer/replays/seed-*.rtsr)
[ ${#files[@]} -gt 0 ] || { echo "no samples in viewer/replays"; exit 1; }
for f in "${files[@]}"; do
    seed="${f##*/seed-}"
    seed="${seed%.rtsr}"
    meta="$(grep -m1 '^meta ' "$f")"
    every="$(sed -n 's/.* every=\([0-9]*\).*/\1/p' <<< "$meta")"
    if [ -z "$every" ]; then
        echo "$f: cannot read its meta line; skipped"
        continue
    fi
    minutes="${MINUTES:-60}"
    echo "$f: seed $seed, $minutes min, every $every"
    bash tools/make_replay.sh "$seed" "$minutes" "$every"
done
