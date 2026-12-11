// Web Worker for local play (see local-engine.js): loads the engine
// (rts.js + rts.wasm, an Emscripten module made by tools/build_wasm.sh;
// in a stand-in build, rts.js is local-standin.js) and keeps its clock.
//   in:  { type: 'start', seed, gen, map }  a new match: rts_start(seed),
//                                      or rts_start_map(seed, map) when
//                                      map is set (a maps/ file or a
//                                      random map spec); ai = AI skill
//                                      (rts_set_ai: 0 the map's, 1-3);
//                                      flags = "a,b" (rts_set_flags)
//        { type: 'input', line, gen }  rts_input(line): cmd/full/go/pause
//        { type: 'replay', id }        rts_replay()
//        { type: 'compact', id }       rts_compact(): this match, commands
//                                      only ("RTSC 1")
//        { type: 'expand', id, text }  rts_expand(text): a replay of
//                                      either kind, re-run, in full
//   out: { type: 'engine', name }      'wasm' or 'standin'
//        { type: 'out', text, gen }    what rts_tick() returned
//        { type: 'replay', id, text }  (also for compact)
//        { type: 'expand', id, text, error }  text "" when error is set
//        { type: 'error', message }
// Timing: rts_tick() 20 times a second, like rts_live. After the tab
// was throttled the worker catches up, at most CATCH_UP ticks at a
// time; more than MAX_BEHIND ms behind, it forgets the backlog (rts_live
// does the same after one second) so the match never races or freezes.
'use strict';
var TICK_MS = 50, CATCH_UP = 40, MAX_BEHIND = 2000;
var api = null, queue = [], gen = 0, running = false, ended = true;
var nextAt = 0, timer = 0;
// Test hook (modes_smoke.js, through RTS_LOCAL.testScript): player 1's
// commands as "tick line" pairs, fed in at those sim ticks, with the
// clock run as fast as it goes. The worker counts sim ticks itself: a
// match starts paused, and only "go"/"pause" input change that.
var script = null, scriptAt = 0, simTick = 0, paused = true, fast = false;

function report(e) {
  postMessage({ type: 'error', message: (e && e.message) || String(e) });
}

// The engine did not start: say why in words a site owner can act on.
// The usual cause is a server that will not serve rts.wasm (IIS answers
// 404 for an unknown file type unless the game's web.config is there).
function diagnose(e) {
  var why = (e && e.message) || String(e);
  fetch('rts.wasm', { cache: 'no-store' }).then(function (r) {
    if (!r.ok) {
      report(new Error('rts.wasm could not be downloaded (HTTP ' + r.status + '). ' +
        'The server must serve .wasm files: keep the web.config that comes with the game.'));
    } else {
      var type = r.headers.get('content-type') || 'none';
      report(new Error(why + (/application\/wasm/.test(type) ? '' :
        ' (rts.wasm is served as ' + type + ', not application/wasm)')));
    }
  }, function () {
    report(new Error('rts.wasm could not be downloaded (network error). ' + why));
  });
}

try {
  importScripts('rts.js');
} catch (e) {
  report(new Error('cannot load rts.js (' + ((e && e.message) || e) + ')'));
}

// A text argument of any size (a 'string' cwrap argument goes on the
// wasm stack, 64 KB, which a replay overflows).
function bigCall(M, fn, text) {
  var n = M.lengthBytesUTF8(text) + 1, p = M._malloc(n);
  M.stringToUTF8(text, p, n);
  try { return M.UTF8ToString(M[fn](p)); } finally { M._free(p); }
}

// The four exports, as JS functions. cwrap is the usual way; without
// it, call the raw exports and copy strings by hand.
function wrap(M) {
  if (typeof M.cwrap === 'function') {
    return {
      start: M.cwrap('rts_start', 'number', ['number']),
      startMap: M._rts_start_map ? M.cwrap('rts_start_map', 'number', ['number', 'string']) : null,
      setAi: M._rts_set_ai ? M.cwrap('rts_set_ai', null, ['number']) : null,
      setFlags: M._rts_set_flags ? M.cwrap('rts_set_flags', null, ['string']) : null,
      setAiList: M._rts_set_ai_list ? M.cwrap('rts_set_ai_list', null, ['string']) : null,
      setStyles: M._rts_set_styles ? M.cwrap('rts_set_styles', null, ['string']) : null,
      setMopUp: M._rts_set_mopup ? M.cwrap('rts_set_mopup', null, ['number']) : null,
      input: M.cwrap('rts_input', null, ['string']),
      tick: M.cwrap('rts_tick', 'string', []),
      replay: M.cwrap('rts_replay', 'string', []),
      compact: M._rts_compact ? M.cwrap('rts_compact', 'string', []) : null,
      expand: M._rts_expand ? function (text) { return bigCall(M, '_rts_expand', text); } : null
    };
  }
  var str = function (p) { return p ? M.UTF8ToString(p) : ''; };
  return {
    start: function (s) { return M._rts_start(s); },
    input: function (line) {
      var n = M.lengthBytesUTF8(line) + 1, p = M._malloc(n);
      M.stringToUTF8(line, p, n);
      try { M._rts_input(p); } finally { M._free(p); }
    },
    tick: function () { return str(M._rts_tick()); },
    replay: function () { return str(M._rts_replay()); }
  };
}

if (typeof createRtsModule === 'function') {
  createRtsModule().then(function (M) {
    api = wrap(M);
    postMessage({ type: 'engine', name: M.rtsStandIn ? 'standin' : 'wasm' });
    var q = queue;
    queue = [];
    q.forEach(handle);
  }, diagnose);
} else {
  report(new Error('rts.js did not define createRtsModule'));
}

onmessage = function (ev) {
  if (api) handle(ev.data); else queue.push(ev.data);
};

function handle(m) {
  try {
    if (m.type === 'start') {
      gen = m.gen;
      if (api.setAi) api.setAi(m.ai | 0);
      if (api.setFlags) api.setFlags(String(m.flags || ''));
      if (api.setAiList) api.setAiList(String(m.ais || ''));
      if (api.setStyles) api.setStyles(String(m.styles || ''));
      if (api.setMopUp) api.setMopUp(m.mopUp ? 1 : 0);
      var rc = m.map && api.startMap ? api.startMap(m.seed >>> 0, String(m.map))
        : api.start(m.seed >>> 0);
      if (rc !== 0) throw new Error('rts_start(' + m.seed + (m.map ? ', ' + m.map : '') + ') returned ' + rc);
      ended = false;
      simTick = 0;
      paused = true;
      nextAt = performance.now();
      if (!running) { running = true; loop(); }
    } else if (m.type === 'input') {
      if (m.gen === gen && !ended) {
        if (m.line === 'go' || m.line === 'pause') paused = m.line === 'pause';
        api.input(m.line);
      }
    } else if (m.type === 'script') {
      if (m.gen === gen) {
        script = String(m.text || '').split('\n').filter(Boolean).map(function (l) {
          var sp = l.indexOf(' ');
          return [+l.slice(0, sp), l.slice(sp + 1)];
        });
        scriptAt = 0;
        while (scriptAt < script.length && script[scriptAt][0] < simTick) scriptAt++;
        fast = !!m.fast;
      }
    } else if (m.type === 'replay') {
      postMessage({ type: 'replay', id: m.id, text: api.replay() || '' });
    } else if (m.type === 'compact') {
      postMessage({ type: 'replay', id: m.id, text: api.compact ? api.compact() || '' : '' });
    } else if (m.type === 'expand') {
      if (!api.expand) {
        postMessage({ type: 'expand', id: m.id, text: '', error: 'this engine cannot expand replays' });
      } else {
        var full = api.expand(String(m.text || ''));
        var bad = /^error: /.test(full);
        postMessage({ type: 'expand', id: m.id, text: bad ? '' : full, error: bad ? full.slice(7) : '' });
      }
    }
  } catch (e) {
    report(e);
  }
}

function loop() {
  timer = 0;
  if (ended) { running = false; return; }
  var now = performance.now(), out = '', n = 0;
  try {
    while ((fast ? n < 400 : nextAt <= now && n < CATCH_UP)) {
      if (!paused && script) {
        while (scriptAt < script.length && script[scriptAt][0] === simTick) api.input(script[scriptAt++][1]);
      }
      var t = api.tick();
      if (!paused) simTick++;
      if (t) out += t;
      nextAt += TICK_MS;
      n++;
    }
  } catch (e) {
    report(e);
    ended = true;
  }
  if (fast || now - nextAt > MAX_BEHIND) nextAt = now;
  if (out) {
    postMessage({ type: 'out', text: out, gen: gen });
    // The end block: the match is over, the clock can stop.
    if (/(^|\n)@E\n/.test(out)) ended = true;
  }
  if (ended) { running = false; return; }
  timer = setTimeout(loop, Math.max(0, nextAt - performance.now()));
}
