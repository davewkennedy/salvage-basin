// Smoke test for the "cannot recover" message (round 3, Peggy N6),
// against a live server started on tests/viewer/hopeless_map.txt
// (player 1: two workers, no buildings, 10 Scrap). Checks the message
// and its buttons, the clearer Pop readout, and that Concede ends the
// match as a defeat that says "You conceded".
//   node tests/viewer/stuck_smoke.js <server port> [shot dir]
'use strict';
const os = require('os');
const path = require('path');
const { launch, sleep, checker } = require('./cdp');

const port = +(process.argv[2] || process.env.RTS_SMOKE_PORT || 8374);
const shots = process.argv[3] || os.tmpdir();
const DEVTOOLS = +(process.env.RTS_SMOKE_DEVTOOLS || 8378);  // see live_smoke.js
const check = checker();
let B, step = 'start';
// Under load (three builds at once, Hank) fixed sleeps were too short:
// wait on conditions, up to a generous limit, and say which step it was.
async function until(what, js, ms) {
  step = what;
  let v = null;
  for (const t0 = Date.now(); Date.now() - t0 < (ms || 30000);) {
    v = await B.eval(js).catch(() => null);
    if (v && v.ok) return v;
    await sleep(200);
  }
  return v;
}

(async () => {
  try {
    B = await launch(DEVTOOLS);
    await B.cdp('Page.navigate', { url: 'http://localhost:' + port + '/' });
    // The message and the Pop hint, from the same moment: the side panel
    // is redrawn as frames come, so wait until both are there.
    const s = await until('stuck message and Pop hint', `(() => { const s = window.RtsViewer && RtsViewer.state(); if (!s || !s.rep) return null;
      const hud = document.getElementById('hud').textContent;
      return { stuck: s.stuck, hud: hud, ok: !!s.stuck && /[(]full: /.test(hud) }; })()`, 40000);
    check(s && /cannot recover/.test(s.stuck) && /nowhere to deliver/.test(s.stuck),
      'the page says the player cannot recover, and why (' + (s && s.stuck) + ')');
    // Round 4 (Peggy R3-N6): a Lean-to costs 30 Scrap and there are 10,
    // so the hint says what is missing instead of "build a Lean-to".
    check(s && /Pop \d+ of 0 room \(full: a .+ needs 20 more .+\)/.test(s.hud),
      'Pop reads "N of 0 room (full: a ... needs 20 more ...)" (' + (s && s.hud) + ')');
    const btns = await B.eval(`['stuck-concede', 'stuck-new', 'stuck-keep'].map((id) => { const b = document.getElementById(id); const r = b.getBoundingClientRect(); return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })`);
    check(btns.every((b) => b), 'Concede, New match and Keep playing are offered');
    await B.shot(path.join(shots, 'stuck-1-message.png'));
    // Round 4 (Peggy R3-N2): after "Keep playing", Concede is still in
    // the top bar; it asks first, and a "no" changes nothing.
    await B.click(btns[2].x, btns[2].y);
    await until('Keep playing closes the box', "({ ok: document.getElementById('stuck').hidden })", 10000);
    step = 'Concede in the top bar';
    const top = await B.eval(`(() => { const b = document.getElementById('concede'); const r = b && b.getBoundingClientRect(); return { boxHidden: document.getElementById('stuck').hidden, b: r && r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null }; })()`);
    check(top.boxHidden && top.b, 'after Keep playing the box is gone and Concede is in the top bar');
    await B.eval('window.__asked = 0; window.confirm = () => { window.__asked++; return false; }');
    await B.click(top.b.x, top.b.y);
    await until('Concede asks first', '({ ok: window.__asked >= 1 })', 10000);
    await sleep(600);  // a "no" must not end the match: give it time to
    step = 'answering no';
    const no = await B.eval(`({ asked: window.__asked, res: RtsViewer.state().result, c: RtsViewer.state().conceded })`);
    check(no.asked === 1 && !no.res && !no.c, 'Concede asks first; answering no keeps the match going');
    await B.eval('window.confirm = () => true');
    await B.click(top.b.x, top.b.y);
    const rv = await until('Concede ends the match', '({ ok: !!RtsViewer.state().result, r: RtsViewer.state().result })', 30000);
    const res = (rv && rv.r) || '';
    check(/Defeat/.test(res) && /You conceded/.test(res), 'Concede ends the match: ' + res);
    await sleep(300);
    await B.shot(path.join(shots, 'stuck-2-conceded.png'));
  } catch (e) {
    check(false, 'at step "' + step + '": ' + e.message);
  } finally {
    if (B) {
      check(B.errors.length === 0, 'no uncaught page errors' + (B.errors.length ? ': ' + B.errors[0] : ''));
      await B.close();
    }
  }
  console.log(check.fails() ? check.fails() + ' check(s) failed' : 'all checks passed');
  process.exit(check.fails() ? 1 : 0);
})();
