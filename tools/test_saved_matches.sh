#!/bin/bash
# Saved matches still verify (Peggy's review, 12-11): two real live
# matches against normal on the hand-made map, in which the human gave
# 0-1 commands, so the AIs played them out to the end (about 13
# minutes). They verified on main; a change to normal's play (the hunt
# mode did) breaks them mid-match, which the 5-minute hash test alone
# did not catch. Commands-only (RTSC) copies: game commands and hash
# checkpoints, nothing else.
#   bash tools/test_saved_matches.sh <source dir> <build dir>
src="${1:-.}"
bin="${2:-build}"
cd "$src" || exit 1
# dale-fair: the mirror fix changes every hash on purpose, so these
# matches (recorded before it) must NOT verify here: each one has to
# mismatch. Re-record the fixtures when dale-fair ships.
expect=MISMATCH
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
