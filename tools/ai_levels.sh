#!/bin/bash
# AI skill check (SRS-AI-007): plays level A against level B on the
# hand-made map and on random maps, each seed twice (sides swapped), and
# tallies wins by level. Hard should beat normal, normal should beat
# easy, by a clear margin.
#   bash tools/ai_levels.sh [seeds] [minutes]
# Default 12 seeds, 45 minutes. Needs a build (tools/build.sh).
# PAIRS="1 1,2 2" picks the pairings (default "1 2,2 3,1 3"; "all"
# adds each level against itself). A same-level pair counts the first
# seat's wins as "a" and the second's as "b". The last column is the
# mean length in minutes of the decided matches.
# A level may name a personality (SRS-AI-008): "3/rusher 2" plays a
# hard rusher against normal; "1/turtle 1/boomer" easy against easy. A
# bare level plays what the game would: the seed's pick for easy and
# hard on these skirmish maps ("plain" forces the old level).
# A level ending in "m" turns on that AI's mop-up (AiConfig::mopUp):
# "2m 2" plays normal-with-mop-up against plain normal.
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
B="${BUILD_DIR:-build}"
seeds="${1:-12}"
minutes="${2:-45}"
jobs=$(nproc 2>/dev/null || echo 4)
run_one() {  # a b map seed swapped
    local flag="" la="${1%%/*}" lb="${2%%/*}" sa="auto" sb="auto" ma=0 mb=0
    case "$la" in *m) ma=1; la="${la%m}";; esac
    case "$lb" in *m) mb=1; lb="${lb%m}";; esac
    local lv="$la,$lb"
    case "$1" in */*) sa="${1#*/}";; esac
    case "$2" in */*) sb="${2#*/}";; esac
    if [ "$5" = 1 ]; then flag="--swap-sides"; fi
    local end
    end=$("$B/rts_headless" --seed "$4" --minutes "$minutes" --map "$3" --ai "$lv" --style "$sa,$sb" --mopup "$ma,$mb" $flag | tail -1)
    w=$(echo "$end" | grep -o 'winner=-\?[0-9]*' | cut -d= -f2)
    t=$(echo "$end" | grep -o 'final_tick=[0-9]*' | cut -d= -f2)
    echo "$1 $2 $3 $4 $5 $w $t"
}
export -f run_one
export B minutes
pairs="${PAIRS:-1 2,2 3,1 3}"
if [ "$pairs" = all ]; then pairs="1 2,2 3,1 3,1 1,2 2,3 3"; fi
IFS=, read -r -a plist <<< "$pairs"
for pair in "${plist[@]}"; do
    for s in $(seq 1 "$seeds"); do
        for map in maps/skirmish_01.txt "random:basin:$s" "random:canyon:$s" "random:lakes:$s"; do
            for sw in 0 1; do echo "$pair $map $s $sw"; done
        done
    done
done | xargs -P "$jobs" -n 5 bash -c 'run_one "$0" "$1" "$2" "$3" "$4"' > "${LOG:-$B/ai_levels.log}"
# Columns: first level's wins, second level's wins (seat 1 and seat 2
# for a same-level pair), no winner, mean minutes of decided matches.
awk '{ k = $1 " vs " $2; n[k]++
  if ($6 == 1) { w1[k]++; t[k] += $7 } else if ($6 == 2) { w2[k]++; t[k] += $7 } else d[k]++ }
END { for (k in n) { split(k, a, " vs "); dec = w1[k] + w2[k]
  printf "level %s vs level %s: %d matches, %s won %d, %s won %d, no winner %d, %.1f min\n",
    a[1], a[2], n[k], a[1], w1[k], a[2], w2[k], d[k], dec ? t[k] / dec / 1200 : 0 } }' \
    "${LOG:-$B/ai_levels.log}" | sort
