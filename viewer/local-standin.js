// Stand-in engine for local play, used until the WebAssembly build
// (build-wasm/rts.js) exists: tools/build_web.sh --standin copies this
// file to the site as rts.js. It has the same entry points as the real
// module (createRtsModule() resolves to an object with cwrap), but it
// does not simulate: it plays back the frames of a sample replay
// (replays/seed-4.rtsr) in real time, in rts_live's output format
// (@H @K @D @P @E blocks, each ended by "@."). Commands are checked and
// written to the replay, and otherwise ignored. For developing and
// testing the browser side only.
'use strict';
var createRtsModule = function () {
  return fetch('replays/seed-4.rtsr').then(function (r) {
    if (!r.ok) throw new Error('stand-in: replays/seed-4.rtsr: HTTP ' + r.status);
    return r.text();
  }).then(makeStandIn);
};

function makeStandIn(text) {
  var lines = text.split('\n');
  var header = [], frames = [], f = null;
  lines.forEach(function (l) {
    if (l.slice(0, 2) === 'F ') { f = { tick: +l.split(' ')[1], lines: [l] }; frames.push(f); return; }
    if (!l || l[0] === '#' || l.slice(0, 2) === 'C ' || l.slice(0, 4) === 'end ') return;
    if (f) f.lines.push(l); else header.push(l.replace(/ mode=\w+/, ' mode=live'));
  });
  var headText = header.join('\n');

  var s = null;  // the running match
  function block(head, body) {
    s.out += head + '\n' + (body ? body + '\n' : '') + '@.\n';
  }
  // Apply a delta frame to the state kept for full keyframes.
  function apply(fr) {
    fr.lines.forEach(function (l) {
      var t = l.split(' ', 2);
      if (t[0] === 'F') s.hash = l.split(' ')[2];
      else if (t[0] === 'P') s.P[t[1]] = l;
      else if (t[0] === 'V') s.V[t[1]] = l;
      else if (t[0] === 'Q') s.Q[t[1]] = l;
      else if (t[0] === 'E') s.E.set(t[1], l);
      else if (t[0] === 'X') s.E.delete(t[1]);
    });
  }
  function fullFrame() {
    var out = ['F ' + s.tick + ' ' + s.hash];
    [s.P, s.V, s.Q].forEach(function (m) {
      Object.keys(m).sort().forEach(function (k) { out.push(m[k]); });
    });
    s.E.forEach(function (l) { out.push(l); });
    return out.join('\n');
  }
  function ok(l) {
    return /^cmd [0-7] (-|\d+(,\d+)*) -?\d+ -?\d+ \d+ \d+ [01]$/.test(l);
  }

  var fns = {
    rts_start: function (seed) {
      s = { seed: seed, tick: 0, idx: 0, paused: true, wantKey: false, ended: false,
            in: [], out: '', seq: 0, P: {}, V: {}, Q: {}, E: new Map(), hash: '0',
            rep: [headText] };
      apply(frames[0]);
      s.idx = 1;
      s.rep.push(frames[0].lines.join('\n'));
      block('@H', headText);
      block('@K 0', frames[0].lines.join('\n'));
      return 0;
    },
    rts_input: function (line) {
      if (s && !s.ended) s.in.push(String(line));
    },
    rts_tick: function () {
      if (!s) return '';
      var lines = s.in;
      s.in = [];
      lines.forEach(function (l) {
        if (l === 'full') s.wantKey = true;
        else if (l === 'go' || l === 'pause') {
          s.paused = l === 'pause';
          block('@P ' + (s.paused ? '1' : '0'), '');
        } else if (ok(l)) {
          var p = l.split(' ');
          s.rep.push(['C', s.tick, 1, s.seq++].concat(p.slice(1)).join(' '));
        }
      });
      if (s.ended) { var o0 = s.out; s.out = ''; return o0; }
      if (s.paused) {
        if (s.wantKey) { block('@K ' + s.tick, fullFrame()); s.wantKey = false; }
      } else {
        s.tick++;
        var fr = frames[s.idx];
        if (fr && fr.tick <= s.tick) {
          s.idx++;
          apply(fr);
          s.rep.push(fr.lines.join('\n'));
          if (s.wantKey) { block('@K ' + s.tick, fullFrame()); s.wantKey = false; }
          block('@D ' + s.tick, ['F ' + s.tick + ' ' + s.hash].concat(fr.lines.slice(1)).join('\n'));
        } else if (!fr) {
          s.ended = true;
          var end = 'end tick=' + s.tick + ' winner=-1 hash=' + s.hash;
          s.rep.push(end);
          block('@E', end);
        }
      }
      var o = s.out;
      s.out = '';
      return o;
    },
    rts_replay: function () {
      return s ? s.rep.join('\n') + '\n' : '';
    }
  };
  return {
    rtsStandIn: true,
    cwrap: function (name) { return fns[name]; }
  };
}
