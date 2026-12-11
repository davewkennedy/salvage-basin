#!/bin/bash
# Saved matches still verify (Peggy's review, 12-11): two real live
# matches against normal on the hand-made map, in which the human gave
# 0-1 commands, so the AIs played them out to the end (8-10 minutes
# on the fair engine). They verified on main; a change to normal's
# play (the hunt mode did) breaks them mid-match, which the 5-minute
# hash test alone did not catch. Commands-only (RTSC) copies: game commands and hash
# checkpoints, nothing else.
#   bash tools/test_saved_matches.sh <source dir> <build dir>
src="${1:-.}"
bin="${2:-build}"
cd "$src" || exit 1
# Re-recorded on the fair engine (dale-fair, merged on David's go
# 2026-12-11; the same seeds and the one command at tick 556), so each
# must MATCH again. A change that moves normal's play breaks them.
expect=MATCH
fail=0
for f in "$src"/tests/fixtures/*.rtsc; do
    r=$("$bin/rts_live" --verify "$f" 2>&1 | tail -1)
    case "$r" in
        *" $expect") echo "ok   $(basename "$f") ($expect)" ;;
        *) echo "FAIL $(basename "$f"): $r"; fail=1 ;;
    esac
done
[ $fail = 0 ] && echo "saved matches: OK" || echo "saved matches: FAILED"
exit $fail
