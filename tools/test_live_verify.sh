#!/bin/bash
# CTest entry live_replay_verify: plays a short live match fast (player 1
# from scripted stdin commands, player 2 the AI), then re-simulates the
# saved replay from its recorded commands (rts_live --verify) and needs
# every frame hash to match. Also checks a match cut off by SIGTERM
# still saves a replay that verifies, and that a commands-only copy
# (--compact) verifies and expands back to the same file.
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
    echo "cmd 10 - 0 0 0 0 0"               # malformed: must be ignored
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
awk 'done != 1 && /^C / { print "C 1 1 999 10 - 0 0 0 0 0"; done = 1 } { print }' "$out1" > "$out3"
res=$("$bin/rts_live" --verify "$out3" 2>&1)
echo "$res" | grep -q 'unknown command type 10' || { echo "no warning for an unknown command type"; fail=1; }
echo "$res" | grep -q 'skipped=1 ' || { echo "skipped count missing: $res"; fail=1; }

# 4. Commands-only replay (RTSC 1): compact, verify, expand back. The
# expanded replay is the original byte for byte; a changed command in
# the compact file is a MISMATCH.
c1="$bin/test-live-1.rtsc"
x1="$bin/test-live-1x.rtsr"
"$bin/rts_live" --compact "$out1" "$c1" > /dev/null || fail=1
head -1 "$c1" | grep -q '^RTSC 1$' || { echo "compact file has no RTSC header"; fail=1; }
[ "$(grep -c '^C ' "$c1")" = "$(grep -c '^C ' "$out1")" ] || { echo "compact lost commands"; fail=1; }
"$bin/rts_live" --verify "$c1" > /dev/null || { echo "compact replay does not verify"; fail=1; }
"$bin/rts_live" --expand "$c1" "$x1" > /dev/null || { echo "expand failed"; fail=1; }
cmp -s "$out1" "$x1" || { echo "expanded replay differs from the original"; fail=1; }
# The first move, sent to the far corner instead: one tile off was not
# enough on a loaded machine, where the stop can come a tick or two
# after the move and the first steps toward 31,20 and 30,20 agree.
sed -i '0,/^C .* 30 20 /s/ 30 20 / 2 45 /' "$c1"
grep -q ' 2 45 ' "$c1" || { echo "test did not edit the compact replay"; fail=1; }
"$bin/rts_live" --verify "$c1" > /dev/null 2>&1 && { echo "an edited compact replay still verifies"; fail=1; }

# 5. Free-for-all (SRS-FFA): four players, one skill per computer
# player. The meta line keeps the list; verify re-runs with it (a
# different list does not verify), and compact/expand round-trips.
out5="$bin/test-live-5.rtsr"
c5="$bin/test-live-5.rtsc"
x5="$bin/test-live-5x.rtsr"
{ echo go; for i in $(seq 1 900); do echo tick; done; echo quit; echo tick; } |
    "$bin/rts_live" --lockstep --map random:canyon:9:ffa4 --ai 3,1,2 --out "$out5" > /dev/null || fail=1
grep -q '^meta .*players=4 mode=live ai=3,1,2$' "$out5" || { echo "ffa meta: $(grep '^meta' "$out5")"; fail=1; }
"$bin/rts_live" --verify "$out5" > /dev/null || { echo "ffa replay does not verify"; fail=1; }
sed '/^meta /s/ai=3,1,2/ai=3,3,3/' "$out5" > "$out3"
"$bin/rts_live" --verify "$out3" > /dev/null 2>&1 && { echo "ffa replay verifies with other skills"; fail=1; }
"$bin/rts_live" --compact "$out5" "$c5" > /dev/null || fail=1
"$bin/rts_live" --expand "$c5" "$x5" > /dev/null || fail=1
cmp -s "$out5" "$x5" || { echo "ffa compact round trip differs"; fail=1; }

# 6. Edited files (Bill S2 and the maps/maps/ report): a last tick past
# 4 hours is refused at once, not re-run; a meta map= with a path still
# means the file under maps/, and "../" cannot leave maps/.
"$bin/rts_live" --compact "$out1" "$c1" > /dev/null || fail=1
grep -v '^end ' "$c1" | sed '$s/^F [0-9]*/F 2000000000/' > "$out3"
res=$(timeout 10 "$bin/rts_live" --verify "$out3" 2>&1)
echo "$res" | grep -q 'over 4 hours' || { echo "a 2000000000-tick replay was not refused: $res"; fail=1; }
sed '/^meta /s| map=| map=maps/|' "$c1" > "$out3"
grep -q ' map=maps/' "$out3" || { echo "test did not edit the map name"; fail=1; }
"$bin/rts_live" --verify "$out3" > /dev/null || { echo "map=maps/... does not verify"; fail=1; }
sed '/^meta /s| map=| map=../../|' "$c1" > "$out3"
"$bin/rts_live" --verify "$out3" > /dev/null || { echo "map=../../... does not stay in maps/"; fail=1; }

# 7. AI personalities (SRS-AI-008). A chosen one rides in the meta line
# (style=turtle) and the header names it ("pstyle 2 turtle ..."); verify
# re-runs with it, and another style does not verify. With none chosen,
# a hard AI on a random map plays the seed's pick (named in the header,
# not in the meta line) and still verifies; normal has none.
out7="$bin/test-live-7.rtsr"
c7="$bin/test-live-7.rtsc"
x7="$bin/test-live-7x.rtsr"
run7() { { echo go; for i in $(seq 1 3000); do echo tick; done; echo quit; echo tick; } |
    "$bin/rts_live" --lockstep --map random:basin:4 "$@" --out "$out7" > /dev/null; }
run7 --ai 3 --style turtle || fail=1
grep -q '^meta .*mode=live ai=3 style=turtle$' "$out7" || { echo "style meta: $(grep '^meta' "$out7")"; fail=1; }
grep -q '^pstyle 2 turtle Wall-keepers|' "$out7" || { echo "no pstyle line for a chosen style"; fail=1; }
"$bin/rts_live" --verify "$out7" > /dev/null || { echo "styled replay does not verify"; fail=1; }
sed '/^meta /s/style=turtle/style=boomer/' "$out7" > "$out3"
"$bin/rts_live" --verify "$out3" > /dev/null 2>&1 && { echo "styled replay verifies with another style"; fail=1; }
"$bin/rts_live" --compact "$out7" "$c7" > /dev/null || fail=1
"$bin/rts_live" --expand "$c7" "$x7" > /dev/null || fail=1
cmp -s "$out7" "$x7" || { echo "styled compact round trip differs"; fail=1; }
run7 --ai 3 || fail=1
grep -q '^meta .*mode=live ai=3$' "$out7" || { echo "auto style meta: $(grep '^meta' "$out7")"; fail=1; }
grep -Eq '^pstyle 2 (rusher|boomer|turtle) ' "$out7" || { echo "no pstyle line for the seed's pick"; fail=1; }
"$bin/rts_live" --verify "$out7" > /dev/null || { echo "auto-styled replay does not verify"; fail=1; }
run7 --ai 2 --style turtle || fail=1
grep -q '^pstyle' "$out7" && { echo "normal AI got a personality"; fail=1; }
"$bin/rts_live" --verify "$out7" > /dev/null || { echo "normal replay with style= does not verify"; fail=1; }

# 8. Mop-up (option c): rides in the meta line as mopup=1 (only when
# on), verifies, and survives the compact round trip.
run7 --ai 2 --mopup || fail=1
grep -q '^meta .*mode=live ai=2 mopup=1$' "$out7" || { echo "mop-up meta: $(grep '^meta' "$out7")"; fail=1; }
"$bin/rts_live" --verify "$out7" > /dev/null || { echo "mop-up replay does not verify"; fail=1; }
"$bin/rts_live" --compact "$out7" "$c7" > /dev/null || fail=1
"$bin/rts_live" --expand "$c7" "$x7" > /dev/null || fail=1
cmp -s "$out7" "$x7" || { echo "mop-up compact round trip differs"; fail=1; }

# 9. A concede is seen (round 6, Bill): the live story says
# "conceded <p> <name>" (@T), and both end lines carry " conceded=<p>".
s9="$bin/test-live-9.txt"
{ echo go; for i in $(seq 1 20); do echo tick; done; echo 'cmd 7 - 0 0 0 0 0';
  for i in $(seq 1 20); do echo tick; done; echo quit; echo tick; } |
    "$bin/rts_live" --lockstep --map random:basin:4 --ai 2 --out "$out7" > "$s9"
grep -q '^conceded 1 ' "$s9" || { echo "no live conceded story tag"; fail=1; }
grep -q '^end .* winner=2 .* conceded=1$' "$out7" || { echo "concede end: $(grep '^end' "$out7")"; fail=1; }
"$bin/rts_live" --verify "$out7" > /dev/null || { echo "conceded replay does not verify"; fail=1; }
"$bin/rts_live" --compact "$out7" "$c7" > /dev/null || fail=1
grep -q '^end .* conceded=1$' "$c7" || { echo "compact concede end: $(grep '^end' "$c7")"; fail=1; }
"$bin/rts_live" --expand "$c7" "$x7" > /dev/null || fail=1
cmp -s "$out7" "$x7" || { echo "conceded compact round trip differs"; fail=1; }
rm -f "$s9"

# 10. rts_headless replays say a concede too (Boomhauer, round 6): a hard
# AI against a normal one with mop-up on seed 1 of the skirmish map ends
# in normal's concede; the replay's end line and the printed final line
# both carry " conceded=2", as rts_live and the web write it.
h10="$bin/verify-headless-concede.rtsr"
fin=$("$bin/rts_headless" --seed 1 --minutes 30 --ai 3,2 --style plain,plain --mopup 0,1 --replay "$h10" | tail -1)
grep -q '^end tick=[0-9]* winner=1 hash=[0-9a-f]* conceded=2$' "$h10" ||
    { echo "headless concede end: $(grep '^end' "$h10")"; fail=1; }
echo "$fin" | grep -q 'winner=1 .* conceded=2$' || { echo "headless final line: $fin"; fail=1; }
rm -f "$h10"

rm -f "$out1" "$out2" "$out3" "$c1" "$x1" "$out5" "$c5" "$x5" "$out7" "$c7" "$x7"
[ $fail = 0 ] && echo "live replay verify: OK" || echo "live replay verify: FAILED"
exit $fail
