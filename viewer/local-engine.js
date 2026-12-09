// Local play (no server): runs the engine in a Web Worker
// (local-worker.js, which loads rts.js / rts.wasm) and gives viewer.js
// the same interface tools/live_server.js gives it over HTTP:
//   RTS_LOCAL.events()             an EventSource-like object: default
//                                  events (header + keyframe, deltas,
//                                  the end line), 'note' and 'clock'
//   RTS_LOCAL.post(path, body, done)  'cmd', 'new', 'pause', 'go'
// The block-to-event logic is a port of live_server.js (onBlock, sse,
// cmdLine); keep the two in step. The static site (tools/build_web.sh)
// loads this file in place of samples.js, so window.RTS_LIVE is set
// here and viewer.js starts playable mode.
(function () {
  'use strict';
  window.RTS_LIVE = true;
  window.RTS_SAMPLES = [];

  // "New match" reloads the page (viewer.js), so the next seed is kept
  // for the reload in sessionStorage; otherwise a random seed, as the
  // server does.
  var SEED_KEY = 'rts.nextSeed';
  var seed = NaN;
  try {
    seed = parseInt(sessionStorage.getItem(SEED_KEY), 10);
    sessionStorage.removeItem(SEED_KEY);
  } catch (e) { /* no storage */ }
  if (!(seed >= 0 && seed < 4294967296)) seed = Date.now() % 100000;

  var worker = null;
  var gen = 0;       // match number in this page; stale output is dropped
  var game = null;   // { header, ended, endLine, paused, started }
  var clients = [];  // { es, ready, lastTick }
  var buf = '', cur = null;
  var replayWaiters = {}, replayNext = 1;
  var failed = null;

  var api = {
    engine: '',      // 'wasm' or 'standin', once the worker says
    seed: seed,
    sent: [],        // lines sent to the engine (test hook; last 200)
    events: events,
    post: post,
    replay: replay
  };
  window.RTS_LOCAL = api;

  function startGame() {
    gen += 1;
    game = { header: null, ended: false, endLine: null, paused: false, started: false };
    buf = '';
    cur = null;
    worker.postMessage({ type: 'start', seed: seed, gen: gen });
  }

  function fail(msg) {
    failed = msg;
    if (window.console) console.error('Salvage Basin engine: ' + msg);
    clients.forEach(function (c) { if (c.es.onerror) c.es.onerror({ type: 'error' }); });
    var st = document.getElementById('live-status');
    if (st) st.textContent = 'The game engine failed to load: ' + msg;
  }

  try {
    worker = new Worker('local-worker.js');
  } catch (e) {
    setTimeout(function () { fail(e.message || String(e)); }, 0);
  }
  if (worker) {
    worker.onmessage = function (ev) {
      var m = ev.data;
      if (m.type === 'out') {
        if (m.gen === gen) feed(m.text);
      } else if (m.type === 'engine') {
        api.engine = m.name;
      } else if (m.type === 'replay') {
        var cb = replayWaiters[m.id];
        delete replayWaiters[m.id];
        if (cb) cb(m.text);
      } else if (m.type === 'error') {
        fail(m.message);
      }
    };
    worker.onerror = function (ev) {
      ev.preventDefault();
      fail(ev.message || 'worker error');
    };
    startGame();
  }

  // ------------------------------------------------- stdout -> events
  // rts_tick() returns what rts_live prints: blocks of lines, a head
  // line ("@K 120") then the body, ended by "@.".
  function feed(text) {
    buf += text;
    var nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      var line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (cur === null) { cur = { head: line, lines: [] }; continue; }
      if (line === '@.') { onBlock(cur); cur = null; continue; }
      cur.lines.push(line);
    }
  }

  function onBlock(b) {
    var g = game;
    var parts = b.head.split(' ');
    var tag = parts[0], tickStr = parts[1];
    var tick = +tickStr;
    var text = b.lines.join('\n');
    var i, c;
    if (tag === '@H') { g.header = text; return; }
    if (tag === '@P') {
      g.paused = tickStr === '1';
      for (i = 0; i < clients.length; i++) {
        if (clients[i].ready) sse(clients[i], g.paused ? 'paused' : 'running', 'clock');
      }
      return;
    }
    if (tag === '@V') {
      for (i = 0; i < clients.length; i++) if (clients[i].ready) sse(clients[i], text, 'note');
      return;
    }
    for (i = 0; i < clients.length; i++) {
      c = clients[i];
      if (tag === '@K' && !c.ready && g.header) {
        sse(c, g.header + '\n' + text);
        if (g.paused) sse(c, 'paused', 'clock');
        c.ready = true;
        c.lastTick = tick;
        if (!g.started) { g.started = true; toSim('go'); }  // the clock starts with the first viewer
      } else if (tag === '@D' && c.ready && tick > c.lastTick) {
        sse(c, text);
        c.lastTick = tick;
      } else if (tag === '@E' && c.ready) {
        sse(c, text);
      }
    }
    if (tag === '@E') { g.ended = true; g.endLine = text; }
  }

  // One server-sent event. As in a browser's EventSource, an event
  // with empty data is not delivered.
  function sse(c, text, event) {
    if (text === '' || c.closed) return;
    var ev = { type: event || 'message', data: text };
    var es = c.es;
    if (!event && es.onmessage) es.onmessage(ev);
    (es.listeners[ev.type] || []).slice().forEach(function (fn) { fn.call(es, ev); });
  }

  function toSim(line) {
    if (!worker || !game || game.ended) return;
    api.sent.push(line);
    if (api.sent.length > 200) api.sent.shift();
    worker.postMessage({ type: 'input', line: line, gen: gen });
  }

  // The 'events' stream (new EventSource('events') in server mode).
  function events() {
    var c = { ready: false, lastTick: -1, closed: false, es: null };
    var es = {
      readyState: 1, url: 'events', onmessage: null, onerror: null, onopen: null,
      listeners: {},
      addEventListener: function (type, fn) {
        (this.listeners[type] = this.listeners[type] || []).push(fn);
      },
      removeEventListener: function (type, fn) {
        var l = this.listeners[type] || [];
        var k = l.indexOf(fn);
        if (k >= 0) l.splice(k, 1);
      },
      close: function () {
        this.readyState = 2;
        c.closed = true;
        var k = clients.indexOf(c);
        if (k >= 0) clients.splice(k, 1);
      }
    };
    c.es = es;
    clients.push(c);
    // The caller sets its handlers after this returns.
    setTimeout(function () {
      if (failed) { if (es.onerror) es.onerror({ type: 'error' }); return; }
      if (game && game.ended && game.endLine) sse(c, '# this match is over; press New match');
    }, 0);
    toSim('full');
    return es;
  }

  // --------------------------------------------------------- commands
  var TYPES = { move: 0, stop: 1, gather: 2, attack: 3, build: 4, train: 5, rally: 6, concede: 7 };
  function int(v, lo, hi) {
    var n = Number(v);
    if (!(Math.floor(n) === n && isFinite(n)) || n < lo || n > hi) throw new Error('bad number ' + v);
    return n;
  }
  function cmdLine(j) {
    if (!Object.prototype.hasOwnProperty.call(TYPES, j.type)) throw new Error('bad type');
    var units = Array.isArray(j.units) ? j.units.slice(0, 500).map(function (u) { return int(u, 1, 0xffffffff); }) : [];
    return ['cmd', TYPES[j.type], units.length ? units.join(',') : '-',
      int(j.x || 0, -100000, 100000), int(j.y || 0, -100000, 100000),
      int(j.target || 0, 0, 0xffffffff), int(j.kind || 0, 0, 0xffff), j.queue ? 1 : 0].join(' ');
  }

  // post(path, body, done) as in viewer.js; done(status) like the XHR.
  function post(path, body, done) {
    if (typeof body === 'function') { done = body; body = null; }
    var status = 204;
    try {
      if (path === 'cmd') {
        // The same JSON round trip the server does (and the same 400s).
        toSim(cmdLine(JSON.parse(body ? JSON.stringify(body) : '')));
      } else if (path === 'pause' || path === 'go') {
        toSim(path);
      } else if (path === 'new') {
        newMatchReload = true;  // viewer.js reloads next: no leave warning
        seed += 1;
        api.seed = seed;
        try { sessionStorage.setItem(SEED_KEY, String(seed)); } catch (e) { /* no storage */ }
        clients.forEach(function (c) { c.closed = true; });
        clients = [];
        if (worker) startGame();
      } else {
        status = 404;
      }
    } catch (e) {
      status = 400;
    }
    setTimeout(function () { if (done) done(status); }, 0);
  }

  // The replay so far (rts_replay()); cb(text).
  function replay(cb) {
    if (!worker) { cb(''); return; }
    var id = replayNext++;
    replayWaiters[id] = cb;
    worker.postMessage({ type: 'replay', id: id });
  }

  function download() {
    replay(function (text) {
      if (!text) return;
      var blob = new Blob([text], { type: 'application/octet-stream' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'salvage-basin-seed-' + seed + '.rtsr';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 10000);
    });
  }

  // The match lives in this page, so leaving or reloading ends it. Ask
  // first while a match is running (not after it ends, and not for the
  // reload that New match does). Browsers show their own wording.
  var newMatchReload = false;
  window.addEventListener('beforeunload', function (e) {
    if (newMatchReload || !game || !game.started || game.ended) return;
    e.preventDefault();
    e.returnValue = '';
  });

  // Extra top-bar items, after viewer.js has added its own.
  document.addEventListener('DOMContentLoaded', function () {
    var top = document.getElementById('top');
    if (!top) return;
    var b = document.createElement('button');
    b.id = 'download-replay';
    b.textContent = 'Download replay';
    b.title = 'Save this match so far as a replay file (open it on the Replays page)';
    b.onclick = download;
    top.appendChild(b);
    var a = document.createElement('a');
    a.id = 'replays-link';
    a.href = 'replays.html';
    a.target = '_blank';  // a new tab, so this match keeps running
    a.rel = 'noopener';
    a.textContent = 'Replays';
    a.title = 'Watch sample matches, or open a downloaded replay';
    top.appendChild(a);
  });
})();
