#!/bin/bash
# Build and test in WSL. Run from Windows with:
#   wsl -e bash tools/build.sh   (from the repo folder)
# Options: --clean (fresh build dir), --no-test (build only).
# BUILD_DIR=dir builds somewhere else (default build).
set -eo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
B="${BUILD_DIR:-build}"  # build directory (env BUILD_DIR overrides)
if [ "$1" = "--clean" ]; then rm -rf "$B"; shift; fi
mkdir -p "$B"
cmake -S . -B "$B" -G Ninja -DCMAKE_BUILD_TYPE=Release > "$B/cmake.log" 2>&1 || {
    cat "$B/cmake.log"; exit 1; }
cmake --build "$B" 2>&1 | tail -n 60
if [ "$1" != "--no-test" ]; then
    cd "$B" && ctest --output-on-failure
fi
