#!/bin/bash
# Free-for-all bias check (SRS-FFA): four equal AIs on ffa4 maps, each
# map played four times with the seats rotated (rts_headless
# --rotate-seats), so every player number tries every corner. Prints
# wins by player number and by start corner (1 top-left, 2 bottom-
# right, 3 top-right, 4 bottom-left) and how many matches had no winner.
#   bash tools/ffa_fair.sh [maps per style] [minutes] [ai level]
# Default: 8 maps per style, 60 minutes, normal. Needs a build.
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
B="${BUILD_DIR:-build}"
maps="${1:-8}"
minutes="${2:-60}"
level="${3:-2}"
out="$B/ffa_fair.log"
run() {  # style seed rotation
    w=$("$B/rts_headless" --seed "$2" --minutes "$minutes" --map "random:$1:$2:ffa4" \
        --rotate-seats "$3" --ai "$level,$level,$level,$level" | tail -1 |
        sed -n 's/.*winner=\(-\{0,1\}[0-9]*\).*/\1/p')
    if [ "${w:--1}" -ge 1 ]; then
        echo "$1 seed=$2 rot=$3 player $w corner $(( (w - 1 + $3) % 4 + 1 ))"
    else
        echo "$1 seed=$2 rot=$3 none"
    fi
}
export -f run
export B minutes level
for st in basin canyon lakes; do
    for s in $(seq 1 "$maps"); do
        for r in 0 1 2 3; do echo "$st $s $r"; done
    done
done | xargs -P "$(nproc 2>/dev/null || echo 4)" -n 3 bash -c 'run "$@"' _ > "$out"
echo "matches: $(wc -l < "$out"), no winner: $(grep -c ' none$' "$out")"
for k in 1 2 3 4; do
    echo "player $k: $(grep -c " player $k " "$out") wins   corner $k: $(grep -c " corner $k$" "$out") wins"
done
