#!/bin/bash
# SRS-SIM-004 (partial): the same match must give the same final state
# hash from a -O0 debug build and the optimised release build.
set -eo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
B="${BUILD_DIR:-build}"  # build directory (env BUILD_DIR overrides)
cmake -S . -B "$B/debug" -G Ninja -DCMAKE_BUILD_TYPE=Debug > "$B/debug-cmake.log" 2>&1
cmake --build "$B/debug" --target rts_headless > "$B/debug-build.log" 2>&1
command -v clang++ >/dev/null && echo "clang++ found: $(clang++ --version | head -1)" \
    || echo "clang++ not installed: compiler cross-check skipped"
fail=0
for s in 1 2 3; do
    a=$("$B/rts_headless" --seed $s --minutes 10 | tail -1 | grep -o 'state_hash=[0-9a-f]*')
    b=$("$B/debug/rts_headless" --seed $s --minutes 10 | tail -1 | grep -o 'state_hash=[0-9a-f]*')
    echo "seed $s release(-O3) $a  debug(-O0) $b"
    [ "$a" = "$b" ] || fail=1
done
[ $fail = 0 ] && echo "MATCH" || { echo "MISMATCH"; exit 1; }
