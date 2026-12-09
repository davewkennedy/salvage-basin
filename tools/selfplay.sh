#!/bin/bash
# AI-vs-AI self-play tally (SRS-AI-005). Run from Windows with:
#   wsl -e bash /mnt/c/.../rts-game/tools/selfplay.sh [seeds] [map]
# Needs a build (tools/build.sh). Prints one line per seed and a tally.
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
seeds="${1:-20}"
map="${2:-maps/skirmish_01.txt}"
for s in $(seq 1 "$seeds"); do
    line=$(./build/rts_headless --seed "$s" --minutes 60 --map "$map" | tail -1)
    echo "seed $s: $line"
done | tee build/selfplay.log
echo "tally (winner=-1 means no winner within 60 simulated minutes):"
grep -o 'winner=-\?[0-9]*' build/selfplay.log | sort | uniq -c
