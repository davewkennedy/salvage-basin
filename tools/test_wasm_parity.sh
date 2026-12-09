#!/bin/bash
# WebAssembly parity (docs/WASM.txt): the wasm module must print exactly
# what the native rts_live prints. Run in WSL from the repo root after
# bash tools/build.sh and bash tools/build_wasm.sh:
#   bash tools/test_wasm_parity.sh [native build dir] [wasm build dir]
# (defaults build and build-wasm). Env SEEDS (default 1,2,3,4,5), TICKS
# (default 3000), LONG_TICKS (one long match, seed 7; default 12000; 0
# skips), MATCHES (1: also every matches/*.rtsr, where native and wasm
# --verify verdicts must agree; default 0).
# Uses node from PATH, else emsdk's.
set -o pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root" || exit 1
nb="${1:-build}"
wb="${2:-build-wasm}"
live="$nb/rts_live"
js="$wb/rts.js"
[ -x "$live" ] || { echo "no $live: run tools/build.sh"; exit 1; }
[ -f "$js" ] || { echo "no $js: run tools/build_wasm.sh"; exit 1; }
node=$(command -v node)
if [ -z "$node" ] && [ -f "$HOME/emsdk/emsdk_env.sh" ]; then
    node=$(EMSDK_QUIET=1 bash -c "source $HOME/emsdk/emsdk_env.sh >/dev/null; echo \$EMSDK_NODE")
fi
[ -n "$node" ] || { echo "node not found"; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail=0
P() { "$node" tools/wasm_parity.js --native "$live" --wasm "$js" "$@" || fail=1; }

echo "== scripted matches (rts_live --lockstep vs wasm)"
P --seeds "${SEEDS:-1,2,3,4,5}" --ticks "${TICKS:-3000}" --tmp "$tmp"
long="${LONG_TICKS:-12000}"
[ "$long" -gt 0 ] && P --seeds 7 --ticks "$long" --tmp "$tmp"
P --seeds 6 --ticks 2000 --concede 1500 --tmp "$tmp"   # ends with a winner

echo "== real-time rts_live (clock running) vs wasm"
ids=$(seq -s, 1 40)
rt() {  # seed, then extra seconds before quit
    {
        echo go
        sleep 0.2
        echo "cmd 2 3,5 0 0 9 0 0"
        echo "cmd 5 - 0 0 1 0 0"
        sleep 0.3
        echo "cmd 0 $ids 30 20 0 0 0"
        sleep 0.3
        echo "cmd 4 7 12 4 0 6 0"
        echo "cmd 1 3 0 0 0 0 0"
        sleep "$2"
        echo quit
    } | "$live" --seed "$1" --rate 1000 --out "$tmp/rt-$1.rtsr" > "$tmp/rt-$1.out" 2> /dev/null
    P --realtime "$tmp/rt-$1.out" "$tmp/rt-$1.rtsr"
}
rt 11 0.5
rt 12 1.5

echo "== --verify vs rts_verify"
P --tmp "$tmp" --verify "$tmp"/rt-*.rtsr
if [ "${MATCHES:-0}" = 1 ]; then
    files=()
    for f in matches/*.rtsr; do [ -f "$f" ] && files+=("$f"); done
    [ ${#files[@]} -gt 0 ] && P --tmp "$tmp" --agree "${files[@]}"
fi

[ $fail = 0 ] && echo "wasm parity: OK" || echo "wasm parity: FAILED"
exit $fail
