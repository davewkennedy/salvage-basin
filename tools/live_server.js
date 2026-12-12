// Playable mode: a small local web server (node, no packages) that runs
// build/rts_live and serves the viewer, which then acts as the game
// client. Player 1 is you; player 2 is the basic AI.
//   node tools/live_server.js [--port 8342] [--seed N] [--map F]
//                             [--out-dir matches] [--sim build/rts_live]
//                             [--token T] [--ai 1|2|3|easy|normal|hard]
//                             [--style plain|rusher|boomer|turtle|auto]
//                             [--mopup]
// --ai, --style and --mopup go to rts_live as they are (words become
// 1-3): the computer player's skill (none: the map's, normal on the
// skirmish map), its plan (easy and hard only) and whether a beaten AI
// ends the match. They ride in the replay's meta; New match keeps them.
// If the port is busy it says so and exits with code 3 before starting
// a match (no stray replay is written).
// Then open http://localhost:8342/ in a browser (Windows browsers reach
// WSL's localhost). Start it from PowerShell with tools/play.ps1.
//
// Routes: GET /            the viewer (viewer/index.html)
//         GET /samples.js  "window.RTS_LIVE = true" (switches the viewer
//                          to live mode; from file:// it lists samples)
//         GET /events      server-sent events: header, keyframe, deltas;
//                          also 'note' events (player 1's rejected
//                          commands and units that gave up) and
//                          'clock' events (running / paused)
//         POST /cmd        JSON command from the viewer
//         POST /new        start a new match (seed + 1)
//         POST /pause, /go stop or restart the clock
//         GET /id          the --token value (play.ps1 checks that the
//                          server answering is the one it started)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
}
const port = +arg('--port', 8342);
let seed = +arg('--seed', Date.now() % 100000);
const mapPath = arg('--map', 'maps/skirmish_01.txt');
const host = arg('--host', '127.0.0.1');
// Played matches are saved here (git-ignored); open them in the viewer
// with Open file, or check them with build/rts_live --verify FILE.
const outDir = arg('--out-dir', 'matches');
const simPath = path.resolve(root, arg('--sim', 'build/rts_live'));
const token = arg('--token', '');
const LEVELS = { easy: '1', normal: '2', hard: '3' };
const aiArg = String(arg('--ai', '')).toLowerCase().split(',')
  .map((v) => LEVELS[v] || v).join(',');
const styleArg = String(arg('--style', '')).toLowerCase();
const mopUp = args.includes('--mopup');
if (aiArg && !/^[1-3](,[1-3])*$/.test(aiArg)) throw new Error('bad --ai (1-3, easy, normal, hard)');
if (styleArg && !/^(plain|rusher|boomer|turtle|auto)(,(plain|rusher|boomer|turtle|auto))*$/.test(styleArg))
  throw new Error('bad --style (plain, rusher, boomer, turtle, auto)');
const simExtra = [].concat(aiArg ? ['--ai', aiArg] : [], styleArg ? ['--style', styleArg] : [], mopUp ? ['--mopup'] : []);
if (!(port >= 1024 && port < 65536)) throw new Error('bad --port');

// ------------------------------------------------------------- the game
let game = null;  // { proc, header, ended, endLine }
const clients = new Set();  // { res, ready, lastTick }

function startGame() {
  const old = game;
  if (old) stopGame(old, () => {});
  fs.mkdirSync(path.resolve(root, outDir), { recursive: true });
  const out = path.join(outDir, 'live-' + new Date().toISOString().replace(/[:.]/g, '-') + '.rtsr');
  const proc = spawn(simPath,
    ['--seed', String(seed), '--map', mapPath, '--out', out].concat(simExtra), { cwd: root });
  const g = { proc, header: null, ended: false, endLine: null, out, seed, paused: false };
  game = g;
  let buf = '', cur = null;
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (cur === null) { cur = { head: line, lines: [] }; continue; }
      if (line === '@.') { onBlock(g, cur); cur = null; continue; }
      cur.lines.push(line);
    }
  });
  proc.stderr.on('data', (d) => process.stderr.write(d));
  proc.on('exit', (code) => {
    if (!g.ended) console.log('rts_live exited (' + code + ')');
    g.ended = true;
  });
  console.log('match started: seed ' + seed + ', ' + (simExtra.join(' ') || 'map defaults') + ', replay ' + out);
}

function onBlock(g, b) {
  if (g !== game) return;
  const [tag, tickStr] = b.head.split(' ');
  const tick = +tickStr;
  const text = b.lines.join('\n');
  if (tag === '@H') { g.header = text; return; }
  if (tag === '@P') {
    g.paused = tickStr === '1';
    for (const c of clients) if (c.ready) sse(c.res, g.paused ? 'paused' : 'running', 'clock');
    return;
  }
  if (tag === '@V') {
    for (const c of clients) if (c.ready) sse(c.res, text, 'note');
    return;
  }
  for (const c of clients) {
    if (tag === '@K' && !c.ready && g.header) {
      sse(c.res, g.header + '\n' + text);
      if (g.paused) sse(c.res, 'paused', 'clock');
      c.ready = true;
      c.lastTick = tick;
      if (!g.started) { g.started = true; toSim('go'); }  // the clock starts with the first viewer
    } else if (tag === '@D' && c.ready && tick > c.lastTick) {
      sse(c.res, text);
      c.lastTick = tick;
    } else if (tag === '@E' && c.ready) {
      sse(c.res, text);
    }
  }
  if (tag === '@E') { g.ended = true; g.endLine = text; console.log(text); }
}

function sse(res, text, event) {
  res.write((event ? 'event: ' + event + '\n' : '') + 'data: ' + text.split('\n').join('\ndata: ') + '\n\n');
}

function toSim(line) {
  if (game && !game.ended && game.proc.stdin.writable) game.proc.stdin.write(line + '\n');
}

// --------------------------------------------------------------- commands
const TYPES = { move: 0, stop: 1, gather: 2, attack: 3, build: 4, train: 5, rally: 6, concede: 7, attackmove: 8, trade: 9 };
function int(v, lo, hi) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error('bad number ' + v);
  return n;
}
function cmdLine(j) {
  if (!Object.prototype.hasOwnProperty.call(TYPES, j.type)) throw new Error('bad type');
  const units = Array.isArray(j.units) ? j.units.slice(0, 500).map((u) => int(u, 1, 0xffffffff)) : [];
  return ['cmd', TYPES[j.type], units.length ? units.join(',') : '-',
    int(j.x || 0, -100000, 100000), int(j.y || 0, -100000, 100000),
    int(j.target || 0, 0, 0xffffffff), int(j.kind || 0, 0, 0xffff), j.queue ? 1 : 0].join(' ');
}

// ----------------------------------------------------------------- http
const TYPES_MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const viewerDir = path.join(root, 'viewer');

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const c = { res, ready: false, lastTick: -1 };
    clients.add(c);
    req.on('close', () => clients.delete(c));
    if (game && game.ended && game.endLine) {
      res.write('data: # this match is over; press New match\n\n');
    }
    toSim('full');
    return;
  }
  if (req.method === 'POST' && (url.pathname === '/pause' || url.pathname === '/go')) {
    toSim(url.pathname.slice(1));
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === 'POST' && (url.pathname === '/cmd' || url.pathname === '/new')) {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 65536) req.destroy(); });
    req.on('end', () => {
      try {
        if (url.pathname === '/new') {
          seed += 1;
          for (const c of clients) c.res.end();
          clients.clear();
          startGame();
        } else {
          toSim(cmdLine(JSON.parse(body)));
        }
        res.writeHead(204);
        res.end();
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end(String(e.message));
      }
    });
    return;
  }
  if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
  if (url.pathname === '/id') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    res.end(token);
    return;
  }
  if (url.pathname === '/samples.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
    res.end('window.RTS_LIVE = true; window.RTS_SAMPLES = [];\n');
    return;
  }
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.join(viewerDir, path.normalize(rel));
  if (!file.startsWith(viewerDir + path.sep) || !TYPES_MIME[path.extname(file)]) {
    res.writeHead(404); res.end(); return;
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': TYPES_MIME[path.extname(file)], 'Cache-Control': 'no-store' });
    res.end(data);
  });
});

// Bind the port first; start the match only once that worked, so a
// second server on a busy port leaves nothing behind.
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error('Port ' + port + ' is already in use (another Salvage Basin server, or another ' +
      'program). Stop it, or pick another port, e.g. -Port ' + (port === 8399 ? 8300 : port + 1) + '.');
  } else {
    console.error('Server error on port ' + port + ': ' + e.message);
  }
  stopGame(game, () => process.exit(3));
});
server.listen(port, host, () => {
  startGame();
  console.log('Salvage Basin live server: open http://localhost:' + port + '/  (Ctrl+C stops it)');
});
// Ask the sim to finish (it writes the replay's end line), then go.
function stopGame(g, done) {
  if (!g || !g.proc || g.proc.exitCode !== null) { done(); return; }
  const timer = setTimeout(() => { g.proc.kill('SIGKILL'); done(); }, 1500);
  g.proc.once('exit', () => { clearTimeout(timer); done(); });
  try { g.proc.stdin.write('quit\n'); } catch (e) { g.proc.kill(); }
}
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  stopGame(game, () => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
