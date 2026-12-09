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
let B;

(async () => {
  try {
    B = await launch(DEVTOOLS);
    await B.cdp('Page.navigate', { url: 'http://localhost:' + port + '/' });
    let s = null;
    for (let i = 0; i < 50; i++) {
      await sleep(200);
      s = await B.eval(`(() => { const s = window.RtsViewer && RtsViewer.state(); return s && s.rep ? { stuck: s.stuck, hud: document.getElementById('hud').textContent } : null; })()`).catch(() => null);
      if (s && s.stuck) break;
    }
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
    await sleep(200);
    const top = await B.eval(`(() => { const b = document.getElementById('concede'); const r = b && b.getBoundingClientRect(); return { boxHidden: document.getElementById('stuck').hidden, b: r && r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null }; })()`);
    check(top.boxHidden && top.b, 'after Keep playing the box is gone and Concede is in the top bar');
    await B.eval('window.__asked = 0; window.confirm = () => { window.__asked++; return false; }');
    await B.click(top.b.x, top.b.y);
    await sleep(600);
    const no = await B.eval(`({ asked: window.__asked, res: RtsViewer.state().result, c: RtsViewer.state().conceded })`);
    check(no.asked === 1 && !no.res && !no.c, 'Concede asks first; answering no keeps the match going');
    await B.eval('window.confirm = () => true');
    await B.click(top.b.x, top.b.y);
    let res = '';
    for (let i = 0; i < 30 && !res; i++) {
      await sleep(200);
      res = await B.eval(`RtsViewer.state().result`);
    }
    check(/Defeat/.test(res) && /You conceded/.test(res), 'Concede ends the match: ' + res);
    await sleep(300);
    await B.shot(path.join(shots, 'stuck-2-conceded.png'));
  } catch (e) {
    check(false, e.message);
  } finally {
    if (B) {
      check(B.errors.length === 0, 'no uncaught page errors' + (B.errors.length ? ': ' + B.errors[0] : ''));
      await B.close();
    }
  }
  console.log(check.fails() ? check.fails() + ' check(s) failed' : 'all checks passed');
  process.exit(check.fails() ? 1 : 0);
})();
