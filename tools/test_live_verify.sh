#!/bin/bash
# CTest entry live_replay_verify: plays a short live match fast (player 1
# from scripted stdin commands, player 2 the AI), then re-simulates the
# saved replay from its recorded commands (rts_live --verify) and needs
# every frame hash to match. Also checks a match cut off by SIGTERM
# still saves a replay that verifies.
#   bash tools/test_live_verify.sh <source dir> <build dir>
set -o pipefail
src="$1"
bin="$2"
cd "$src" || exit 1
ids=$(seq -s, 1 80)
out1="$bin/test-live-1.rtsr"
out2="$bin/test-live-2.rtsr"
fail=0

# 1. Normal end (quit after the script).
{
    echo go
    sleep 0.3
    echo "cmd 0 $ids 30 20 0 0 0"          # move every unit player 1 owns
    sleep 0.3
    echo "cmd 1 $ids 0 0 0 0 0"            # stop them
    echo "cmd 5 - 0 0 1 0 0"               # train at entity 1 (rejected
                                           # unless it is player 1's HQ)
    echo "cmd 9 - 0 0 0 0 0"               # malformed: must be ignored
    sleep 0.5
    echo quit
} | "$bin/rts_live" --seed 21 --rate 2000 --out "$out1" > /dev/null 2>&1
"$bin/rts_live" --verify "$out1" || fail=1
n=$(grep -c '^C ' "$out1")
[ "$n" -ge 3 ] || { echo "expected >= 3 recorded commands, got $n"; fail=1; }

# 2. Cut off by SIGTERM mid-match: replay must still verify.
{
    echo go
    sleep 0.2
    echo "cmd 0 $ids 40 30 0 0 0"
    sleep 5
} | "$bin/rts_live" --seed 22 --rate 2000 --out "$out2" > /dev/null 2>&1 &
pid=$!
sleep 1
kill -TERM "$(pgrep -n -f "rts_live --seed 22 --rate 2000")" 2>/dev/null
wait $pid 2>/dev/null
"$bin/rts_live" --verify "$out2" || fail=1
tail -1 "$out2" | grep -q '^end ' || { echo "cut-off match has no end line"; fail=1; }

# 3. A command type this build does not know (a newer build's replay):
# --verify says so on stderr and counts it, instead of skipping it
# silently (round 3).
out3="$bin/test-live-3.rtsr"
awk 'done != 1 && /^C / { print "C 1 1 999 9 - 0 0 0 0 0"; done = 1 } { print }' "$out1" > "$out3"
res=$("$bin/rts_live" --verify "$out3" 2>&1)
echo "$res" | grep -q 'unknown command type 9' || { echo "no warning for an unknown command type"; fail=1; }
echo "$res" | grep -q 'skipped=1 ' || { echo "skipped count missing: $res"; fail=1; }

rm -f "$out1" "$out2" "$out3"
[ $fail = 0 ] && echo "live replay verify: OK" || echo "live replay verify: FAILED"
exit $fail
