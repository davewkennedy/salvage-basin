#!/bin/bash
# AI skill check (SRS-AI-007): plays level A against level B on the
# hand-made map and on random maps, each seed twice (sides swapped), and
# tallies wins by level. Hard should beat normal, normal should beat
# easy, by a clear margin.
#   bash tools/ai_levels.sh [seeds] [minutes]
# Default 12 seeds, 45 minutes. Needs a build (tools/build.sh).
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
B="${BUILD_DIR:-build}"
seeds="${1:-12}"
minutes="${2:-45}"
jobs=$(nproc 2>/dev/null || echo 4)
run_one() {  # a b map seed swapped
    local flag="" lv="$1,$2"
    if [ "$5" = 1 ]; then flag="--swap-sides"; fi
    w=$("$B/rts_headless" --seed "$4" --minutes "$minutes" --map "$3" --ai "$lv" $flag |
        tail -1 | grep -o 'winner=-\?[0-9]*' | cut -d= -f2)
    echo "$1 $2 $3 $4 $5 $w"
}
export -f run_one
export B minutes
for pair in "1 2" "2 3" "1 3"; do
    for s in $(seq 1 "$seeds"); do
        for map in maps/skirmish_01.txt "random:basin:$s" "random:canyon:$s" "random:lakes:$s"; do
            for sw in 0 1; do echo "$pair $map $s $sw"; done
        done
    done
done | xargs -P "$jobs" -n 5 bash -c 'run_one "$0" "$1" "$2" "$3" "$4"' > "$B/ai_levels.log"
awk '{ k = $1 " vs " $2; n[k]++
  if ($6 == 1) w[k, $1]++; else if ($6 == 2) w[k, $2]++; else d[k]++ }
END { for (k in n) { split(k, a, " vs ")
  printf "level %s vs level %s: %d matches, %s won %d, %s won %d, no winner %d\n",
    a[1], a[2], n[k], a[1], w[k, a[1]], a[2], w[k, a[2]], d[k] } }' "$B/ai_levels.log" | sort
