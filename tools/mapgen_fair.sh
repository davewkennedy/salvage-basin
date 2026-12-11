#!/bin/bash
# Headless fairness test for random maps (SRS-RMG-006).
#   bash tools/mapgen_fair.sh [maps per style] [check seeds] [minutes]
# 1. rts_mapgen --check: every style and symmetry over seeds 1..N
#    (same spec -> same map, exact symmetry, everything reachable, equal
#    resources near each HQ).
# 2. AI vs AI on random maps: for each style, maps 1..M (map seed =
#    match seed), each played twice, as generated and with sides
#    swapped. Reports wins by map side and by player slot, how many
#    matches ended (a winner within the time limit) and the mean length.
#    A map that leaves AIs stuck shows up as "no winner".
# Default: 20 maps per style, 300 check seeds, 45 minutes. Needs a build
# (tools/build.sh). Log: build/mapgen_fair.log. Runs on all cores.
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
B="${BUILD_DIR:-build}"
maps="${1:-20}"
check="${2:-300}"
minutes="${3:-45}"
log="$B/mapgen_fair.log"
jobs=$(nproc 2>/dev/null || echo 4)
"$B/rts_mapgen" --check "$check" || { echo "mapgen check FAILED"; exit 1; }
run_one() {  # style mode seed
    local flag=""
    [ "$2" = swapped ] && flag="--swap-sides"
    line=$("$B/rts_headless" --seed "$3" --minutes "$minutes" --map "random:$1:$3" $flag | tail -1)
    w=$(echo "$line" | grep -o 'winner=-\?[0-9]*' | cut -d= -f2)
    t=$(echo "$line" | grep -o 'final_tick=[0-9]*' | cut -d= -f2)
    echo "$1 $2 seed=$3 winner=$w tick=$t"
}
export -f run_one
export B minutes
for style in basin canyon lakes; do
    for mode in normal swapped; do
        for s in $(seq 1 "$maps"); do echo "$style $mode $s"; done
    done
done | xargs -P "$jobs" -n 3 bash -c 'run_one "$0" "$1" "$2"' | sort -k1,1 -k2,2 -k3,3V > "$log"
awk '
function ci(k, n,   p, h) {
  if (n == 0) return "n/a"
  p = k / n; h = 1.96 * sqrt(p * (1 - p) / n)
  return sprintf("%.1f%% (95%% CI %.1f%% to %.1f%%, n=%d)", 100 * p, 100 * (p - h), 100 * (p + h), n)
}
{ st = $1; m = $2; split($4, a, "="); w = a[2]; split($5, b, "="); t = b[2]
  n[st]++; N++
  if (w == -1 || w == 0 || w == "") { draw[st]++; D++; next }
  len[st] += t; L += t
  side = (m == "normal") ? (w == 1 ? "A" : "B") : (w == 2 ? "A" : "B")
  if (side == "A") { A[st]++; AA++ }
  if (w == 1) { S1[st]++; SS++ }
  won[st]++; WON++ }
END {
  for (st in n)
    printf "%-6s matches=%d no_winner=%d mean_length=%.1f min  side A wins %s\n",
      st, n[st], draw[st], won[st] ? len[st] / won[st] / 1200 : 0, ci(A[st], won[st])
  printf "all    matches=%d no_winner=%d  side A %s  slot P1 %s\n", N, D, ci(AA, WON), ci(SS, WON)
}' "$log"
