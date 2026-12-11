// Smoke test of the replay viewer opened from file:// (as David opens
// it), driving headless chromium over DevTools. No server needed.
//   node tests/viewer/replay_smoke.js [shot dir]
// Checks: samples load; playing advances the clock; the scrub bar moves
// the play head; each fog view draws (and hides the far side); clicking
// a unit fills the info panel; the speed control applies; no uncaught
// page errors.
'use strict';
const os = require('os');
const path = require('path');
const { launch, sleep, checker } = require('./cdp');

const shots = process.argv[2] || os.tmpdir();
// DevTools port: RTS_SMOKE_DEVTOOLS + 1, else 8379 (see live_smoke.js).
const DEVTOOLS = +(process.env.RTS_SMOKE_DEVTOOLS || 8378) + 1;
const check = checker();
const url = 'file://' + path.resolve(__dirname, '..', '..', 'viewer', 'index.html');

// Average brightness (0-255) of the canvas over a tile rectangle, to
// see fog. Tile corners go through RtsViewer.toPage (page CSS pixels),
// then to canvas pixels.
const BRIGHT = (tx0, ty0, tx1, ty1) => `(() => {
  const c = document.getElementById('map'), g = c.getContext('2d');
  const r = c.getBoundingClientRect(), k = c.width / r.width;
  const a = RtsViewer.toPage(${tx0} * 256, ${ty0} * 256), b = RtsViewer.toPage(${tx1} * 256, ${ty1} * 256);
  const x0 = Math.round((a.x - r.left) * k), y0 = Math.round((a.y - r.top) * k);
  const w = Math.max(1, Math.round((b.x - a.x) * k)), h = Math.max(1, Math.round((b.y - a.y) * k));
  const d = g.getImageData(x0, y0, w, h).data;
  let s = 0;
  for (let i = 0; i < d.length; i += 4) s += (d[i] + d[i + 1] + d[i + 2]) / 3;
  return s / (d.length / 4);
})()`;

(async () => {
  let B;
  try {
    B = await launch(DEVTOOLS);
    await B.cdp('Page.navigate', { url });
    let st = null;
    for (let i = 0; i < 50; i++) {
      await sleep(200);
      st = await B.eval(`window.RtsViewer && RtsViewer.state().rep ? RtsViewer.state().rep.frames.length : 0`).catch(() => 0);
      if (st) break;
    }
    check(st > 100, 'a sample replay loads from file:// (' + st + ' frames)');
    const n = await B.eval(`document.getElementById('sample').options.length`);
    check(n >= 2, 'sample list has the packed replays (' + n + ')');
    const goal = await B.eval(`RtsViewer.state().goal`);
    check(/destroy every enemy unit and building/.test(goal), 'the goal is shown at the start (' + goal + ')');

    const t0 = await B.eval(`RtsViewer.state().headTick`);
    await sleep(1000);
    const t1 = await B.eval(`RtsViewer.state().headTick`);
    check(t1 > t0 + 20, 'playing advances the clock (' + Math.round(t0) + ' -> ' + Math.round(t1) + ')');

    // Pause, then scrub to 5:00 with the range input.
    await B.eval(`document.getElementById('play').click()`);
    await B.eval(`(() => { const s = document.getElementById('scrub'); s.value = 6000; s.dispatchEvent(new Event('input')); })()`);
    await sleep(300);
    const t2 = await B.eval(`RtsViewer.state().headTick`);
    check(Math.abs(t2 - 6000) < 1, 'scrub bar moves the play head (' + Math.round(t2) + ')');
    const clock = await B.eval(`document.getElementById('clock').textContent`);
    check(/^5:00/.test(clock), 'clock shows 5:00 (' + clock + ')');

    // Fog: player 1 sits top-left; its own base shows under its fog.
    const setFog = (v) => B.eval(`(() => { const f = document.getElementById('fog'); f.value = '${v}'; f.dispatchEvent(new Event('change')); })()`);
    await setFog(1);
    await sleep(200);
    const p1TL = await B.eval(BRIGHT(3, 3, 12, 10));
    check(p1TL > 100, 'player 1 fog shows its own base (' + Math.round(p1TL) + ')');
    await B.shot(path.join(shots, 'replay-fog1.png'));
    // The far corners must go dark. (By 5:00 scouts may have been in
    // either base, so check both views early in the match.)
    await B.eval(`(() => { const s = document.getElementById('scrub'); s.value = 200; s.dispatchEvent(new Event('input')); })()`);
    await setFog(0);
    await sleep(200);
    const allBR = await B.eval(BRIGHT(50, 36, 60, 44));
    await setFog(1);
    await sleep(200);
    const p1BR = await B.eval(BRIGHT(50, 36, 60, 44));
    check(allBR > 100 && p1BR < 60, 'player 1 fog hides the far corner (brightness ' + Math.round(allBR) + ' -> ' + Math.round(p1BR) + ')');
    await setFog(2);
    await sleep(200);
    const p2TL = await B.eval(BRIGHT(3, 3, 12, 10));
    check(p2TL < 60, 'player 2 fog hides player 1 base (' + Math.round(p2TL) + ')');
    await setFog(0);

    // Click a unit: the info panel names it.
    const u = await B.eval(`(() => { const s = RtsViewer.state(), r = s.rep;
      const f = r.frames[RtsReplay.frameAt(r, Math.floor(s.headTick))];
      let pick = null; f.ents.forEach((e) => { if (!pick && r.kinds[e.kind].cat === 'u' && e.owner === 2) pick = e; });
      if (!pick) return null; const p = RtsViewer.toPage(pick.x, pick.y);
      return { id: pick.id, x: p.x, y: p.y, key: r.kinds[pick.kind].key }; })()`);
    check(!!u, 'there is a player 2 unit to click');
    if (u) {
      await B.click(u.x, u.y);
      await sleep(200);
      const sel = await B.eval(`RtsViewer.state().selected`);
      const info = await B.eval(`document.getElementById('info-body').textContent`);
      check(sel.length === 1 && sel[0] === u.id, 'click selects that unit (id ' + u.id + ')');
      check(/Player 2/.test(info) && /HP/.test(info) && /Order/.test(info), 'info panel shows owner, HP and order');
      await B.shot(path.join(shots, 'replay-select.png'));
      // Hovering names it too.
      await B.mouse('mouseMoved', u.x + 1, u.y, 'none');
      await sleep(250);
      const tip = await B.eval(`RtsViewer.state().tip`);
      const uname = await B.eval(`RtsReplay.displayName(RtsViewer.state().rep, '${u.key}')`);
      check(tip.indexOf(uname) === 0 && /Player 2/.test(tip), 'hovering a unit shows its name (' + tip + ')');
      await B.shot(path.join(shots, 'replay-hover.png'));
      // Player 1's fog: that unit is out of sight at 0:10, so it must
      // drop out of the selection, and player 2's economy is hidden.
      await setFog(1);
      await sleep(250);
      const sel1 = await B.eval(`RtsViewer.state().selected`);
      const info1 = await B.eval(`document.getElementById('info-body').textContent`);
      check(sel1.length === 0 && !/Player 2/.test(info1), 'an enemy out of sight drops out of the selection (Peggy F4)');
      const hud1 = await B.eval(`[...document.querySelectorAll('#hud .pl')].map((d) => d.textContent)`);
      check(hud1.length === 2 && /Water/.test(hud1[0]) && /hidden by fog/i.test(hud1[1]) && !/Water/.test(hud1[1]),
        'replay HUD under player 1 fog hides player 2 stock and buildings');
      await B.shot(path.join(shots, 'replay-fog-hud.png'));
      await setFog(0);
    }
    const legend = await B.eval(`RtsViewer.state().legend`);
    const resNames = await B.eval(`RtsViewer.state().rep.res.map((k) => RtsReplay.displayName(RtsViewer.state().rep, k))`);
    check(resNames.length === 4 && resNames.every((r) => legend.indexOf('gives ' + r) >= 0),
      'the map key names the four resources (' + resNames.join(', ') + ')');

    // Speed: 16x plays about 16 times as fast as 1x.
    await B.eval(`(() => { const s = document.getElementById('speed'); s.value = '16'; s.dispatchEvent(new Event('change')); document.getElementById('play').click(); })()`);
    const a = await B.eval(`RtsViewer.state().headTick`);
    await sleep(1000);
    const b2 = await B.eval(`RtsViewer.state().headTick`);
    check(b2 - a > 150, 'speed 16x advances ~320 ticks per second (' + Math.round(b2 - a) + ')');

    // Camera: the wheel zooms around the cursor (the map point under it
    // stays put); the minimap shows up and moves the view when clicked.
    // (While the map is narrower than the window it stays centred, so
    // zoom in with + first, then check the wheel.)
    const cam0 = await B.eval(`RtsViewer.state().cam`);
    await B.eval(`document.getElementById('zoom-in').click(); document.getElementById('zoom-in').click(); document.getElementById('zoom-in').click();`);
    const pin = await B.eval(`RtsViewer.toPage(${30 * 256}, ${22 * 256})`);
    await B.mouse('mouseMoved', pin.x, pin.y, 'none');
    for (let i = 0; i < 2; i++) {
      await B.cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: pin.x, y: pin.y, deltaX: 0, deltaY: -120 });
      await sleep(80);
    }
    const cam1 = await B.eval(`RtsViewer.state().cam`);
    const pin1 = await B.eval(`RtsViewer.toPage(${30 * 256}, ${22 * 256})`);
    check(cam0.zoom === 1 && cam1.zoom > 3 && Math.hypot(pin1.x - pin.x, pin1.y - pin.y) < 1.5,
      'wheel zooms around the cursor (zoom ' + cam1.zoom.toFixed(2) + ', point moved ' +
      Math.hypot(pin1.x - pin.x, pin1.y - pin.y).toFixed(2) + ' px)');
    const mm = await B.eval(`(() => { const m = document.getElementById('minimap'); if (m.hidden) return null; const r = m.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
    check(!!mm, 'the minimap shows when zoomed in');
    if (mm) {
      await B.click(mm.x + mm.w * 0.85, mm.y + mm.h * 0.85);
      await sleep(150);
      const cam2 = await B.eval(`RtsViewer.state().cam`);
      check(cam2.cx > cam1.cx + 10 && cam2.cy > cam1.cy + 5, 'clicking the minimap moves the view (' +
        cam1.cx.toFixed(1) + ',' + cam1.cy.toFixed(1) + ' -> ' + cam2.cx.toFixed(1) + ',' + cam2.cy.toFixed(1) + ')');
      await B.shot(path.join(shots, 'replay-zoom.png'));
    }
    // Round 3 (Peggy N4): the mouse on the left edge pans; leaving the
    // window (mouseout to nowhere) or losing focus stops it.
    const cr = await B.eval(`(() => { const r = document.getElementById('map').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
    const edgePan = async (leave) => {
      await B.mouse('mouseMoved', cr.x + 2, cr.y + cr.h / 2, 'none');
      await sleep(250);
      const c0 = await B.eval(`RtsViewer.state().cam`);
      await sleep(250);
      const c1 = await B.eval(`RtsViewer.state().cam`);
      await B.eval(leave);
      await sleep(50);
      const c2 = await B.eval(`(() => { const s = RtsViewer.state(); return { cam: s.cam, mouseIn: s.mouseIn }; })()`);
      await sleep(400);
      const c3 = await B.eval(`RtsViewer.state().cam`);
      return { pans: c1.cx < c0.cx - 0.5, stopped: !c2.mouseIn && Math.abs(c3.cx - c2.cam.cx) < 0.01,
        txt: c0.cx.toFixed(1) + ' -> ' + c1.cx.toFixed(1) + ', then ' + c2.cam.cx.toFixed(1) + ' -> ' + c3.cx.toFixed(1) };
    };
    let ep = await edgePan(`document.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: null }))`);
    check(ep.pans && ep.stopped, 'edge pan runs, and stops when the mouse leaves the window (' + ep.txt + ')');
    await B.eval(`document.getElementById('zoom-out').click()`);  // room to pan left again
    ep = await edgePan(`window.dispatchEvent(new Event('blur'))`);
    check(ep.pans && ep.stopped, 'edge pan stops when the window loses focus (' + ep.txt + ')');
    await B.eval(`for (let i = 0; i < 12; i++) document.getElementById('zoom-out').click();`);

    // The end banner names the winner (an AI replay has no "you").
    await B.eval(`(() => { document.getElementById('play').click(); const s = document.getElementById('scrub'); s.value = s.max; s.dispatchEvent(new Event('input')); })()`);
    await sleep(300);
    const res = await B.eval(`RtsViewer.state().result`);
    const win = await B.eval(`RtsViewer.state().rep.end.winner`);
    check(win > 0 ? new RegExp('^Player ' + win + ' wins').test(res) && !/you/i.test(res) : /^No winner/.test(res),
      'the end banner names the winner (' + res + ')');
    await B.shot(path.join(shots, 'replay-end.png'));

    // Highlights reel: it runs the moments in order under a caption,
    // moves on by itself, and Esc stops it (speed put back).
    const sp0 = await B.eval(`document.getElementById('speed').value`);
    const r0 = await B.eval(`RtsViewer.reel({ start: true })`);
    let r1 = null;
    for (let i = 0; i < 60 && !(r1 && r1.i >= 1); i++) {
      await sleep(250);
      r1 = await B.eval(`RtsViewer.reel()`);
    }
    const chip = await B.eval(`(document.getElementById('reel-chip') || {}).textContent || ''`);
    await B.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await B.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(200);
    const r2 = await B.eval(`[RtsViewer.reel(), !!document.getElementById('reel-chip'), String(window.__sp = document.getElementById('speed').value)]`);
    check(r0 && r0.i === 0 && r0.n >= 2 && r1 && r1.i >= 1 && /^Highlights \d of \d/.test(chip) && r2[0] === null && !r2[1] && r2[2] === sp0,
      'the highlights reel plays the moments and Esc stops it (' + JSON.stringify([r0, r1, chip, r2]) + ')');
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
