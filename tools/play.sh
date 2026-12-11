#!/bin/bash
# Start playable mode (WSL side). tools/play.ps1 calls this from Windows.
#   bash tools/play.sh [port] [seed] [token] [--ai hard] [--style rusher]
#                      [--mopup]
# Anything after the token goes to live_server.js (and on to rts_live):
# --ai 1|2|3|easy|normal|hard, --style plain|rusher|boomer|turtle|auto,
# --mopup. Use - for an empty seed or token.
# Builds if needed, then runs the live server until Ctrl+C. Exits with
# code 3 if the port is busy (checked before building, and again by the
# server when it binds). BUILD_DIR=dir builds there (default build).
set -eo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
port="${1:-8342}"
seed="${2:-}"
[ "$seed" = "-" ] && seed=""
token="${3:-}"
[ "$token" = "-" ] && token=""
shift $(( $# < 3 ? $# : 3 ))
B="${BUILD_DIR:-build}"
command -v node > /dev/null || { echo "node is not installed in WSL"; exit 1; }
if (exec 3<> "/dev/tcp/127.0.0.1/$port") 2> /dev/null; then
    echo "Port $port is already in use (another Salvage Basin server?)."
    echo "Stop that one, or pick another port, e.g. -Port $(( port == 8399 ? 8300 : port + 1 ))."
    exit 3
fi
echo "Building (first time takes about a minute)..."
mkdir -p "$B"
export BUILD_DIR="$B"
bash tools/build.sh --no-test > "$B/play-build.log" 2>&1 || {
    cat "$B/play-build.log"; echo "Build failed."; exit 1; }
args=(--port "$port" --sim "$B/rts_live")
[ -n "$seed" ] && args+=(--seed "$seed")
[ -n "$token" ] && args+=(--token "$token")
exec node tools/live_server.js "${args[@]}" "$@"
