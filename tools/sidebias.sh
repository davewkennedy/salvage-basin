#!/bin/bash
# Side- and slot-bias tally (SRS-AI-006). Plays the same seeds twice on a
# mirrored 2-player map: once as written, once with --swap-sides. Reports
# wins by map side (the side player 1 starts on in the map file = "side
# A") and by player slot, each with a 95% interval (normal
# approximation), so a side bias and a slot bias can be told apart.
#   wsl -e bash /mnt/c/.../rts-game/tools/sidebias.sh [seeds] [map] [args]
# Extra args go to every rts_headless run (e.g. --phase 0,0).
# Matches run in parallel on all cores. Needs a build (tools/build.sh).
# Default: 40 seeds, skirmish_01. Log: build/sidebias.log.
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
B="${BUILD_DIR:-build}"  # build directory (env BUILD_DIR overrides)
seeds="${1:-40}"
map="${2:-maps/skirmish_01.txt}"
shift $(( $# < 2 ? $# : 2 ))
extra="$*"
log="$B/sidebias.log"
jobs=$(nproc 2>/dev/null || echo 4)
run_one() {  # mode seed
    local flag=""
    [ "$1" = swapped ] && flag="--swap-sides"
    w=$("$B/rts_headless" --seed "$2" --minutes 60 --map "$map" $flag $extra |
        tail -1 | grep -o 'winner=-\?[0-9]*' | cut -d= -f2)
    echo "$1 seed=$2 winner=$w"
}
export -f run_one
export map extra B
for mode in normal swapped; do
    for s in $(seq 1 "$seeds"); do echo "$mode $s"; done
done | xargs -P "$jobs" -n 2 bash -c 'run_one "$0" "$1"' | sort -k1,1 -k2,2V > "$log"
awk '
function ci(k, n,   p, h) {
  if (n == 0) return "n/a"
  p = k / n; h = 1.96 * sqrt(p * (1 - p) / n)
  return sprintf("%.1f%%, 95%% CI %.1f%% to %.1f%%, n=%d", 100 * p, 100 * (p - h), 100 * (p + h), n)
}
{ split($3, a, "="); w = a[2]; m = $1
  if (w == -1 || w == 0 || w == "") { draw[m]++; next }
  slot[w]++
  side = (m == "normal") ? (w == 1 ? "A" : "B") : (w == 2 ? "A" : "B")
  sides[side]++; bym[m, w]++ }
END {
  printf "normal : P1 %d, P2 %d, no winner %d\n", bym["normal",1], bym["normal",2], draw["normal"]
  printf "swapped: P1 %d, P2 %d, no winner %d\n", bym["swapped",1], bym["swapped",2], draw["swapped"]
  t = sides["A"] + sides["B"]
  printf "by side: A %d, B %d -> side A %s\n", sides["A"], sides["B"], ci(sides["A"], t)
  t = slot[1] + slot[2]
  printf "by slot: P1 %d, P2 %d -> P1 %s\n", slot[1], slot[2], ci(slot[1], t)
}' "$log"
