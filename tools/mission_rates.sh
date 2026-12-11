#!/bin/bash
# Mission difficulty curve: a computer player in the player's seat (hard
# by default) plays each campaign mission on many seeds, with nothing
# carried over, against the mission's own rivals at the mission's own
# levels. Prints the win rate and the mean minutes of the wins.
#   bash tools/mission_rates.sh [seeds] [seat-level]
# Default 40 seeds, level 3. Needs a build (tools/build.sh).
# CARRY=1 plays each mission with every earlier mission won (the
# carry-over flags won_campaign_1 .. won_campaign_<n-1>); MISSIONS="5"
# picks missions (default "1 2 3 4 5").
# A bot does not play like a person: it does not escort (mission 4) and
# it sees through the night, so read the numbers as a curve, not as
# the odds a person has.
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
B="${BUILD_DIR:-build}"
seeds="${1:-40}"
me="${2:-3}"
jobs=$(nproc 2>/dev/null || echo 4)
run_one() {  # mission seed
    local f="maps/campaign_$1.txt" lv end w t
    # The seat's level, then each rival's level from the map ("ai none"
    # slots are skipped by rts_headless; a placeholder keeps the order).
    lv="$me"
    for a in $(grep -o '^player [2-4] .* ai [a-z]*' "$f" | awk '{ print $NF }'); do
        case "$a" in easy) lv="$lv,1" ;; normal) lv="$lv,2" ;; hard) lv="$lv,3" ;; *) lv="$lv,2" ;; esac
    done
    local fl=""
    if [ "${CARRY:-0}" = 1 ]; then
        for ((k = 1; k < $1; ++k)); do fl="$fl${fl:+,}won_campaign_$k"; done
    fi
    end=$("$B/rts_headless" --seed "$2" --minutes 50 --map "$f" --ai "$lv" ${fl:+--flags "$fl"} | tail -1)
    w=$(echo "$end" | grep -o 'winner=-\?[0-9]*' | cut -d= -f2)
    t=$(echo "$end" | grep -o 'final_tick=[0-9]*' | cut -d= -f2)
    echo "$1 $2 $w $t"
}
export -f run_one
export B me CARRY
for m in ${MISSIONS:-1 2 3 4 5}; do
    for s in $(seq 1 "$seeds"); do echo "$m $s"; done
done | xargs -P "$jobs" -n 2 bash -c 'run_one "$0" "$1"' > "${LOG:-$B/mission_rates.log}"
awk '{ n[$1]++; if ($3 == 1) { w[$1]++; t[$1] += $4 } else if ($3 < 0) d[$1]++ }
END { for (m = 1; m <= 10; ++m) if (n[m])
  printf "mission %d: won %d of %d (%d%%), no winner %d, wins take %.1f min\n",
    m, w[m], n[m], n[m] ? 100 * w[m] / n[m] : 0, d[m], w[m] ? t[m] / w[m] / 1200 : 0 }' \
    "${LOG:-$B/mission_rates.log}"
