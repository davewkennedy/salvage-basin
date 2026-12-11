#!/bin/bash
# Assembles the static web build of the game into build-web/site/: the
# viewer plays a match in the browser, the engine running in a Web
# Worker from rts.js + rts.wasm (tools/build_wasm.sh). No server code;
# every path is relative, so the folder works at any URL path (for
# example /rts/). See docs/WEB-BUILD.txt.
#   bash tools/build_web.sh            needs build-wasm/rts.js + rts.wasm
#   bash tools/build_web.sh --standin  no engine: rts.js is
#                                      viewer/local-standin.js, which
#                                      plays back a sample replay
#                                      (browser-side development only)
# Output:
#   index.html     play against the AI (viewer + local-engine.js)
#   replays.html   the replay viewer with the sample replays
#   local-engine.js local-worker.js viewer.js viewer.css replay-parse.js
#   samples.js     the sample replays packed for replays.html
#   phone-check.js mobile.html  phones get "not available on mobile yet"
#   replays/seed-4.rtsr  stand-in build only: what it plays back
#   rts.js rts.wasm  the engine (stand-in build: rts.js only)
#   web.config     IIS: .wasm served as application/wasm, no stale cache
set -e
cd "$(dirname "$0")/.."
standin=0
for a in "$@"; do
    case "$a" in
        --standin) standin=1 ;;
        *) echo "usage: bash tools/build_web.sh [--standin]"; exit 2 ;;
    esac
done
if [ $standin = 0 ] && [ ! -f build-wasm/rts.js -o ! -f build-wasm/rts.wasm ]; then
    echo "build-wasm/rts.js and rts.wasm not found: run tools/build_wasm.sh,"
    echo "or use --standin for a build without the engine"
    exit 1
fi

out=build-web/site
rm -rf "$out"
mkdir -p "$out"
cp viewer/viewer.js viewer/viewer.css viewer/replay-parse.js \
   viewer/local-engine.js viewer/local-worker.js viewer/samples.js \
   viewer/phone-check.js viewer/mobile.html \
   viewer/art.js viewer/fx.js viewer/sfx.js viewer/proj.js \
   viewer/replay-tools.js "$out/"
if [ $standin = 1 ]; then
    cp viewer/local-standin.js "$out/rts.js"
    mkdir -p "$out/replays"
    cp viewer/replays/seed-4.rtsr "$out/replays/"  # what it plays back
    engine="stand-in (viewer/local-standin.js)"
else
    cp build-wasm/rts.js build-wasm/rts.wasm "$out/"
    engine="build-wasm/rts.js + rts.wasm"
fi

# index.html: the viewer page with local-engine.js in place of
# samples.js (it sets RTS_LIVE, so the page plays). An empty icon
# avoids a favicon.ico request. phone-check.js runs first and sends
# phones to mobile.html before the game loads.
icon='<link rel="icon" href="data:,">'
phone='<script src="phone-check.js"></script>'
sed -e 's#<script src="samples.js"></script>#<script src="local-engine.js"></script>#' \
    -e 's#<title>Salvage Basin - replay viewer</title>#<title>Salvage Basin</title>#' \
    -e "s#<link rel=\"stylesheet\" href=\"viewer.css\">#&\n$icon\n$phone#" \
    viewer/index.html > "$out/index.html"
grep -q "$phone" "$out/index.html" || {
    echo "build_web: cannot place phone-check.js in index.html"; exit 1; }
grep -q '<script src="local-engine.js"></script>' "$out/index.html" || {
    echo "build_web: viewer/index.html changed; cannot place local-engine.js"; exit 1; }
# replays.html: the replay viewer as is, plus a link back to play, and
# replay-tools.js (opens commands-only .rtsc files by re-running them).
# Phones go to mobile.html from here too (phone-check.js).
sed -e "s#<link rel=\"stylesheet\" href=\"viewer.css\">#&\n$icon\n$phone#" \
    -e 's#<span id="live-status" hidden></span>#<a id="play-link" href="./">Play a match</a>\n  &#' \
    -e 's#<script src="viewer.js"></script>#<script src="replay-tools.js"></script>\n&#' \
    -e 's#accept=".rtsr,.txt"#accept=".rtsr,.rtsc,.txt"#' \
    viewer/index.html > "$out/replays.html"
grep -q '<script src="replay-tools.js"></script>' "$out/replays.html" || {
    echo "build_web: viewer/index.html changed; cannot place replay-tools.js"; exit 1; }
grep -q "$phone" "$out/replays.html" || {
    echo "build_web: cannot place phone-check.js in replays.html"; exit 1; }

cat > "$out/web.config" <<'EOF'
<?xml version="1.0" encoding="utf-8"?>
<!-- Salvage Basin static site (tools/build_web.sh). IIS does not know
     .wasm or .rtsr; browsers need application/wasm for WebAssembly.
     DisableCache = revalidate each time (cheap 304s), so rts.js and
     rts.wasm never come from two different builds.
     Headers (Bill S3): nosniff, and a CSP: scripts only from this
     site plus WebAssembly ('wasm-unsafe-eval', for rts.wasm in the
     worker), inline styles (mobile.html), data: images (the icon),
     and no framing by other sites. Each header is removed before it
     is added, so a parent site that sets it does not make IIS fail
     with a duplicate. tests/viewer/static_server.js sends these same
     headers, so the web smoke tests run under them in Chromium. -->
<configuration>
  <system.webServer>
    <staticContent>
      <remove fileExtension=".wasm" />
      <mimeMap fileExtension=".wasm" mimeType="application/wasm" />
      <remove fileExtension=".rtsr" />
      <mimeMap fileExtension=".rtsr" mimeType="application/octet-stream" />
      <remove fileExtension=".rtsc" />
      <mimeMap fileExtension=".rtsc" mimeType="application/octet-stream" />
      <clientCache cacheControlMode="DisableCache" />
    </staticContent>
    <httpProtocol>
      <customHeaders>
        <remove name="X-Content-Type-Options" />
        <add name="X-Content-Type-Options" value="nosniff" />
        <remove name="Content-Security-Policy" />
        <add name="Content-Security-Policy" value="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'" />
      </customHeaders>
    </httpProtocol>
  </system.webServer>
</configuration>
EOF

# Relative paths only: no src/href that starts with "/".
if grep -nE '(src|href)="/' "$out"/*.html; then
    echo "build_web: absolute path in a page (must be relative)"; exit 1
fi
echo "build-web/site: $(ls "$out" | wc -l) entries, engine: $engine"
du -sh "$out" | sed 's/^/size: /'
