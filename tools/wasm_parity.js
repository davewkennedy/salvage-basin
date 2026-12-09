// Parity check: the WebAssembly module (build-wasm/rts.js) against the
// native rts_live, byte for byte (docs/WASM.txt). Run from the repo root.
//
//   node tools/wasm_parity.js --native B/rts_live --wasm W/rts.js
//        [--seeds 1,2,3] [--ticks N] [--tmp DIR] [--concede TICK]
//     Scripted matches: for each seed, the same input lines at the same
//     ticks go to `rts_live --lockstep` and to the module (rts_input /
//     rts_tick). Compares the whole stdout stream, the saved replay
//     (--out vs rts_replay) and the end hash. --concede: player 1 gives
//     up at that tick, so the match ends with a winner.
//   node tools/wasm_parity.js --wasm W/rts.js --realtime OUT REPLAY
//     OUT and REPLAY are the stdout and the --out file of a real-time
//     rts_live run whose input was only "go", cmd lines and "quit". Plays
//     the replay's commands into the module at their recorded ticks and
//     compares the module's stream with OUT and its replay with REPLAY.
//   node tools/wasm_parity.js --native B/rts_live --wasm W/rts.js
//        [--tmp DIR] --verify FILE...   (or --agree FILE...)
//     rts_live --verify FILE against rts_verify(text) on each file. With
//     --verify both must say MATCH; with --agree (saved matches, maybe
//     from an older build) the two verdict lines must only be the same.
// Prints one line per check, ending in MATCH or MISMATCH; exit 1 on any
// mismatch.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : dflt;
}

async function loadModule(file) {
  const create = require(path.resolve(file));
  const M = await create({ printErr: () => {} });
  const verify = M.cwrap('rts_verify', 'string', ['number']);
  return {
    start: M.cwrap('rts_start', 'number', ['number']),
    input: M.cwrap('rts_input', null, ['string']),
    tick: M.cwrap('rts_tick', 'string', []),
    replay: M.cwrap('rts_replay', 'string', []),
    // A replay is far bigger than the wasm stack that a 'string'
    // argument is copied to, so it goes through malloc.
    verify: (text) => {
      const n = M.lengthBytesUTF8(text) + 1;
      const p = M._malloc(n);
      M.stringToUTF8(text, p, n);
      try { return verify(p); } finally { M._free(p); }
    },
  };
}

// The scripted input for one seed: a map tick -> lines given before that
// tick's rts_tick. Fixed commands (player 1 starts top left: HQ 1,
// workers 3 5 7, node_a 9 11 13, enemy HQ 2) plus seeded random ones.
function script(seed, ticks, concede) {
  const at = new Map();
  const add = (t, l) => { if (!at.has(t)) at.set(t, []); at.get(t).push(l); };
  add(0, 'go');
  add(5, 'cmd 2 3,5 0 0 9 0 0');          // gather
  add(10, 'cmd 5 - 0 0 1 0 0');           // train a worker at the HQ
  add(15, 'cmd 5 - 0 0 1 0 1');
  add(40, 'cmd 4 7 12 4 0 6 0');          // build a depot
  add(60, 'full');                        // keyframe while running
  add(80, 'pause');
  add(90, 'cmd 0 7 20 10 0 0 0');         // command while paused
  add(100, 'full');                       // keyframe while paused
  add(110, 'go');
  add(150, 'cmd 0 3,5,7 30 20 0 0 0');    // move
  add(170, 'cmd 1 7 0 0 0 0 0');          // stop
  add(200, 'cmd 4 7 10 10 0 5 0');        // build a shelter
  add(260, 'cmd 6 1 20 15 0 0 0');        // rally
  add(300, 'cmd 3 3,5 0 0 2 0 0');        // attack the enemy HQ
  add(350, 'cmd 9 - 0 0 0 0 0');          // malformed: ignored
  add(351, 'nonsense');
  add(400, 'cmd 2 3,5,7 0 0 11 0 1');     // queued gather
  add(450, 'cmd 5 - 0 0 1 1 0');          // HQ cannot train that
  add(500, 'pause');
  add(505, 'go');
  // Seeded random commands every 23-60 ticks (integer LCG).
  let r = (seed * 2654435761) >>> 0;
  const rnd = (n) => { r = (Math.imul(r, 1664525) + 1013904223) >>> 0; return r % n; };
  for (let t = 520; t < ticks; t += 23 + rnd(38)) {
    const ids = [];
    for (let k = 1 + rnd(5); k > 0; --k) ids.push(1 + rnd(60));
    const u = ids.join(',');
    switch (rnd(7)) {
      case 0: add(t, `cmd 0 ${u} ${rnd(64)} ${rnd(48)} 0 0 ${rnd(2)}`); break;
      case 1: add(t, `cmd 1 ${u} 0 0 0 0 0`); break;
      case 2: add(t, `cmd 2 ${u} 0 0 ${9 + rnd(40)} 0 ${rnd(2)}`); break;
      case 3: add(t, `cmd 3 ${u} 0 0 ${1 + rnd(60)} 0 0`); break;
      case 4: add(t, `cmd 4 ${u} ${rnd(64)} ${rnd(48)} 0 ${4 + rnd(4)} 0`); break;
      case 5: add(t, `cmd 5 - 0 0 ${1 + rnd(60)} ${rnd(4)} 0`); break;
      case 6: add(t, rnd(4) ? 'full' : `cmd 6 1 ${rnd(64)} ${rnd(48)} 0 0 0`); break;
    }
  }
  if (concede > 0) add(concede, 'cmd 7 - 0 0 0 0 0');  // player 1 gives up
  add(ticks - 1, 'quit');
  return at;
}

function endLine(stream) {
  const m = /@E\n(end [^\n]*)/.exec(stream);
  return m ? m[1] : '(no end)';
}

function firstDiff(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) ++i;
  if (i === n && a.length === b.length) return -1;
  return i;
}

function report(label, a, b, extra) {
  const d = firstDiff(a, b);
  const ok = d < 0;
  let s = `${label} bytes=${a.length}${ok ? '' : '/' + b.length} ${extra} ` +
          (ok ? 'MATCH' : 'MISMATCH');
  if (!ok) s += `\n  first difference at byte ${d}: native ` +
                JSON.stringify(a.slice(d, d + 60)) + ' wasm ' +
                JSON.stringify(b.slice(d, d + 60));
  console.log(s);
  return ok;
}

async function scripted(mod, native, seeds, ticks, tmp, concede) {
  let ok = true;
  for (const seed of seeds) {
    const at = script(seed, ticks, concede);
    // Native: lockstep, all lines at once on stdin.
    let stdin = '';
    for (let t = 0; t < ticks; ++t) {
      for (const l of at.get(t) || []) stdin += l + '\n';
      stdin += 'tick\n';
    }
    const out = path.join(tmp, `parity-${seed}.rtsr`);
    const t0 = process.hrtime.bigint();
    const p = spawnSync(native, ['--lockstep', '--seed', String(seed), '--out', out],
                        { input: stdin, maxBuffer: 1 << 30, encoding: 'latin1' });
    const nativeMs = Number(process.hrtime.bigint() - t0) / 1e6;
    if (p.status !== 0) { console.log(`seed ${seed}: rts_live failed`); ok = false; continue; }
    const nat = p.stdout;
    const natReplay = fs.readFileSync(out, 'latin1');
    fs.unlinkSync(out);
    // Wasm: the same lines at the same ticks.
    let got = '';
    const t1 = process.hrtime.bigint();
    if (mod.start(seed) !== 0) { console.log(`seed ${seed}: rts_start failed`); ok = false; continue; }
    let steps = 0;
    for (let t = 0; t < ticks; ++t) {
      for (const l of at.get(t) || []) mod.input(l);
      got += mod.tick();
      ++steps;
    }
    got += mod.tick();  // nothing more after the end
    const wasmMs = Number(process.hrtime.bigint() - t1) / 1e6;
    const rep = mod.replay();
    const end = endLine(nat);
    const lines = [...at.values()].reduce((n, v) => n + v.length, 0);
    const timing = `native ${(nativeMs / steps).toFixed(3)} ms/tick wasm ` +
                   `${(wasmMs / steps).toFixed(3)} ms/tick`;
    ok = report(`seed ${seed} ticks=${ticks} input_lines=${lines} stream`, nat, got,
                `[${end}] [${timing}]`) && ok;
    ok = report(`seed ${seed} replay`, natReplay, rep, '') && ok;
    ok = report(`seed ${seed} end`, end, endLine(got), '') && ok;
  }
  return ok;
}

// Real-time run: feed the recorded commands back in at their ticks.
async function realtime(mod, outFile, replayFile) {
  const nat = fs.readFileSync(outFile, 'latin1');
  const natReplay = fs.readFileSync(replayFile, 'latin1');
  const seed = Number(/meta seed=(\d+)/.exec(natReplay)[1]);
  const endTick = Number(/^end tick=(\d+)/m.exec(natReplay)[1]);
  const cmds = new Map();
  for (const l of natReplay.split('\n')) {
    const f = l.split(' ');
    if (f[0] !== 'C') continue;
    const t = Number(f[1]);
    if (!cmds.has(t)) cmds.set(t, []);
    cmds.get(t).push(['cmd', f[4], f[5], f[6], f[7], f[8], f[9], f[10]].join(' '));
  }
  if (mod.start(seed) !== 0) { console.log('rts_start failed'); return false; }
  mod.input('go');
  // Ended by quit (no winner): quit came in with the last tick's input.
  const quitEnd = /winner=-1/.test(endLine(nat));
  let got = '';
  for (let t = 0; t < endTick; ++t) {
    for (const l of cmds.get(t) || []) mod.input(l);
    if (t === endTick - 1 && quitEnd) mod.input('quit');
    got += mod.tick();
  }
  got += mod.tick();
  const label = `realtime seed ${seed} ticks=${endTick} commands=` +
                [...cmds.values()].reduce((n, v) => n + v.length, 0);
  let ok = report(`${label} stream`, nat, got, `[${endLine(nat)}]`);
  ok = report(`${label} replay`, natReplay, mod.replay(), '') && ok;
  return ok;
}

// strict: the native verdict must be MATCH too. Otherwise (old matches,
// maybe recorded by an older build) only the two verdicts must agree.
// Each file is copied first, so a match still being written is read the
// same by both.
async function verify(mod, native, files, strict, tmp) {
  let ok = true;
  for (const f of files) {
    const text = fs.readFileSync(f, 'latin1');
    const snap = path.join(tmp, 'parity-verify.rtsr');
    fs.writeFileSync(snap, text, 'latin1');
    const p = spawnSync(native, ['--verify', snap], { encoding: 'latin1', maxBuffer: 1 << 26 });
    fs.unlinkSync(snap);
    const nat = p.stdout.trim();
    const t0 = process.hrtime.bigint();
    const lines = mod.verify(text).trim().split('\n');
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const got = lines[lines.length - 1];
    const same = nat === got && (!strict || / MATCH$/.test(nat));
    console.log(`verify ${path.basename(f)}: native [${nat}] wasm ` +
                (nat === got ? '[same]' : `[${got}]`) + ` wasm ${ms.toFixed(0)} ms ` +
                (same ? 'MATCH' : 'MISMATCH'));
    ok = ok && same;
  }
  return ok;
}

(async () => {
  const mod = await loadModule(arg('--wasm', 'build-wasm/rts.js'));
  const native = arg('--native', 'build-dale/rts_live');
  let ok;
  const tmp = arg('--tmp', require('os').tmpdir());
  const vi = process.argv.indexOf('--verify');
  const ai = process.argv.indexOf('--agree');
  const ri = process.argv.indexOf('--realtime');
  if (ri > 0) {
    ok = await realtime(mod, process.argv[ri + 1], process.argv[ri + 2]);
  } else if (vi > 0) {
    ok = await verify(mod, native, process.argv.slice(vi + 1), true, tmp);
  } else if (ai > 0) {
    ok = await verify(mod, native, process.argv.slice(ai + 1), false, tmp);
  } else {
    const seeds = arg('--seeds', '1,2,3').split(',').map(Number);
    ok = await scripted(mod, native, seeds, Number(arg('--ticks', '3000')), tmp,
                        Number(arg('--concede', '0')));
  }
  process.exit(ok ? 0 : 1);
})();
