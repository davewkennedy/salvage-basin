#!/bin/bash
# Build the WebAssembly module (docs/WASM.txt) in WSL:
#   bash tools/build_wasm.sh [--clean]
# Makes $BUILD_DIR/rts.js + $BUILD_DIR/rts.wasm (default build-wasm),
# with data/ and maps/ embedded. Needs emsdk in ~/emsdk (EMSDK_DIR
# overrides): git clone https://github.com/emscripten-core/emsdk ~/emsdk
# then ./emsdk install latest && ./emsdk activate latest in it.
set -eo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
B="${BUILD_DIR:-build-wasm}"
emsdk="${EMSDK_DIR:-$HOME/emsdk}"
[ -f "$emsdk/emsdk_env.sh" ] || { echo "no emsdk at $emsdk (see docs/WASM.txt)"; exit 1; }
EMSDK_QUIET=1 source "$emsdk/emsdk_env.sh" > /dev/null
if [ "$1" = "--clean" ]; then rm -rf "$B"; shift; fi
mkdir -p "$B"
emcmake cmake -S . -B "$B" -G Ninja -DCMAKE_BUILD_TYPE=Release > "$B/cmake.log" 2>&1 || {
    cat "$B/cmake.log"; exit 1; }
cmake --build "$B" --target rts_wasm 2>&1 | tail -n 60
ls -l "$B/rts.js" "$B/rts.wasm"
