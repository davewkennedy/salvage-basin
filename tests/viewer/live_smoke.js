// End-to-end smoke test of playable mode, driving headless chromium over
// the DevTools protocol (node's built-in WebSocket; no packages).
// Needs a running live server (tools/live_server.js) and chromium.
//   node tests/viewer/live_smoke.js [server port] [shot dir]
// Ports (round 4, Peggy R3-N5): server = argument, else RTS_SMOKE_PORT,
// else 8374; DevTools = RTS_SMOKE_DEVTOOLS, else 8378. Both defaults are
// outside 8340-8349, where David plays.
// Steps: open the page; drag-select player 1's workers; right-click a
// resource (all should get Gather orders); select one worker, pick a
// building, click to place it (a foundation of that kind must appear);
// select the HQ and press Train; pause and resume the clock; failed
// commands show messages (blocked placement, too many trains, the middle
// heap of a 3x3 block). Fails on any uncaught page error. Saves
// screenshots along the way.
'use strict';
const os = require('os');
const path = require('path');
const { launch, sleep, checker } = require('./cdp');

const port = +(process.argv[2] || process.env.RTS_SMOKE_PORT || 8374);
const shots = process.argv[3] || os.tmpdir();
const DEVTOOLS = +(process.env.RTS_SMOKE_DEVTOOLS || 8378);
const check = checker();
let B;
const evalJs = (e) => B.eval(e);
const mouse = (t, x, y, btn) => B.mouse(t, x, y, btn);
const click = (x, y, btn) => B.click(x, y, btn);
const shot = (name) => B.shot(path.join(shots, name));

// Latest frame summary from the page.
const LATEST = `(() => {
  const s = RtsViewer.state(), r = s.rep;
  if (!r || !r.frames.length) return null;
  const f = r.frames[r.frames.length - 1];
  const ents = [];
  f.ents.forEach((e) => ents.push(Object.assign({ key: r.kinds[e.kind].key, cat: r.kinds[e.kind].cat }, e)));
  return { tick: f.tick, ents, selected: s.selected, live: s.live, stock: f.players[1] && f.players[1].stock };
})()`;

(async () => {
  try {
    B = await launch(DEVTOOLS);
    const cdp = B.cdp;
    await cdp('Page.navigate', { url: 'http://localhost:' + port + '/' });
    let st = null;
    // Waits are on conditions with generous limits (Hank: a busy
    // machine, three builds at once, made a fixed wait run out).
    for (const t0 = Date.now(); Date.now() - t0 < 40000;) {
      await sleep(200);
      st = await evalJs(LATEST).catch(() => null);
      if (st && st.ents.length) break;
    }
    check(st && st.live, 'page is in live mode and receives frames');
    const goal = await evalJs('RtsViewer.state().goal');
    check(/Goal: destroy every enemy unit and building/.test(goal), 'the goal is shown when the match starts');
    const camL = await evalJs('RtsViewer.state().cam');
    // Look-and-feel pass: about 44 CSS px per tile (at least zoom 2), so
    // units read on any map size.
    check(camL.zoom >= 2 && Math.abs(camL.tile - 44) < 1.5, 'live play starts zoomed in on the base (zoom ' + camL.zoom + ', tile ' + camL.tile + ' px)');
    const t0 = st.tick;
    for (const w0 = Date.now(); Date.now() - w0 < 15000;) {
      await sleep(250);
      st = await evalJs(LATEST);
      if (st.tick > t0 + 10) break;
    }
    check(st.tick > t0 + 10, 'the sim clock runs (tick ' + t0 + ' -> ' + st.tick + ')');
    await shot('live-1-start.png');

    // 1. Drag-select player 1's workers, right-click the nearest node.
    const workers = st.ents.filter((e) => e.owner === 1 && e.key === 'worker');
    check(workers.length >= 3, 'player 1 has workers (' + workers.length + ')');
    const pts = [];
    for (const w of workers) pts.push(await evalJs(`RtsViewer.toPage(${w.x}, ${w.y})`));
    const x0 = Math.min(...pts.map((p) => p.x)) - 12, y0 = Math.min(...pts.map((p) => p.y)) - 12;
    const x1 = Math.max(...pts.map((p) => p.x)) + 12, y1 = Math.max(...pts.map((p) => p.y)) + 12;
    await mouse('mouseMoved', x0, y0, 'none');
    await mouse('mousePressed', x0, y0);
    await mouse('mouseMoved', (x0 + x1) / 2, (y0 + y1) / 2, 'left');
    await mouse('mouseMoved', x1, y1, 'left');
    await mouse('mouseReleased', x1, y1);
    st = await evalJs(LATEST);
    check(st.selected.length === workers.length, 'drag box selects the ' + workers.length + ' workers (got ' + st.selected.length + ')');
    // Round 3 (Peggy N7): at 1400 x 860, workers selected (build buttons
    // up), the side panel fits without scrolling (help folded away), and
    // the minimap is in the panel, not over the map.
    await sleep(300);
    const lay = await evalJs(`(() => { const s = document.getElementById('side'), m = document.getElementById('minimap').getBoundingClientRect(), c = document.getElementById('map').getBoundingClientRect(); return { sh: s.scrollHeight, ch: s.clientHeight, w: innerWidth, h: innerHeight, help: document.getElementById('help-box').open, over: m.right > c.left && m.left < c.right && m.bottom > c.top && m.top < c.bottom, mw: m.width }; })()`);
    check(lay.sh <= lay.ch + 1 && !lay.help, 'side panel fits at ' + lay.w + 'x' + lay.h + ' with help folded (' + lay.sh + ' <= ' + lay.ch + ')');
    check(!lay.over && lay.mw > 100, 'the minimap is in the side panel, clear of the map');
    await shot('live-1b-layout.png');
    const hq = st.ents.find((e) => e.owner === 1 && e.key === 'hq');
    // Round 3 (Peggy N5): a note about the enemy HQ, which player 1 has
    // not seen, must not name it; one about player 1's own HQ does.
    const foeHq = st.ents.find((e) => e.owner === 2 && e.key === 'hq');
    const nUnseen = await evalJs(`RtsViewer.noteText('2 4 0 ${workers[0].id} ${foeHq.id} 0 0 0 0')`);
    const nSeen = await evalJs(`RtsViewer.noteText('2 3 0 ${workers[0].id} ${hq.id} 0 0 0 0')`);
    check(/that target/.test(nUnseen) && !/that (HQ|Hub|Foreman)/i.test(nUnseen) && !/that target/.test(nSeen),
      'notes do not name an unseen target (' + nUnseen + ' | ' + nSeen + ')');
    // Round 4 (Peggy R3-N3): own building losing HP raises one "under
    // attack" alert, then nothing for 20 s of game time; a unit hit
    // says units. Round 4 (R3-N2): Concede is in the top bar.
    await evalJs('RtsViewer.attackReset()');
    const a1 = await evalJs(`RtsViewer.attackCheck(${hq.id}, ${hq.hp - 5}, 0)`);
    const a2 = await evalJs(`RtsViewer.attackCheck(${hq.id}, ${hq.hp - 9}, 200)`);
    const a3 = await evalJs(`RtsViewer.attackCheck(${workers[1].id}, 1, 401)`);
    const a4 = await evalJs(`RtsViewer.attackCheck(${hq.id}, ${hq.hp}, 900)`);
    await evalJs('RtsViewer.attackReset()');
    check(/base is under attack/.test(a1) && a2 === '' && /units are under attack/.test(a3) && a4 === '',
      'under-attack alert, throttled (' + [a1, a2, a3, a4].join(' | ') + ')');
    const cb = await evalJs(`(() => { const b = document.getElementById('concede'); return !!b && b.getBoundingClientRect().width > 0 && !b.disabled; })()`);
    check(cb, 'a Concede button is in the top bar');
    const nodes = st.ents.filter((e) => e.cat === 'n' && e.key === 'node_a');
    nodes.sort((a, b) => Math.hypot(a.x - hq.x, a.y - hq.y) - Math.hypot(b.x - hq.x, b.y - hq.y));
    const node = nodes[0];
    const np = await evalJs(`RtsViewer.toPage(${node.x}, ${node.y})`);
    await click(np.x, np.y, 'right');
    await sleep(800);
    st = await evalJs(LATEST);
    const gathering = st.ents.filter((e) => e.owner === 1 && e.key === 'worker' &&
      (e.order === 2 || e.order === 3) && (e.target === node.id || e.order === 3));
    check(gathering.length === workers.length, 'right-click on a ' + node.key + ' sends them all to gather (' + gathering.length + ')');
    await shot('live-2-gather.png');

    // 2. Build: select one worker, pick the cheapest building, place it.
    const w0 = workers[0];
    const wp = await evalJs(`(() => { const s = RtsViewer.state(); const e = s.rep.frames[s.rep.frames.length-1].ents.get(${w0.id}); return RtsViewer.toPage(e.x, e.y); })()`);
    await click(wp.x, wp.y);
    st = await evalJs(LATEST);
    check(st.selected.length === 1 && st.selected[0] === w0.id, 'click selects one worker');
    await sleep(100);
    const btn = await evalJs(`(() => { const b = document.querySelector('button[data-build]'); if (!b) return null; const bs = [...document.querySelectorAll('button[data-build]')]; const pick = bs.find(x => x.textContent.indexOf('Lean') >= 0) || bs[0]; const r = pick.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2, kind: +pick.dataset.build, n: bs.length }; })()`);
    check(btn && btn.n >= 4, 'build panel shows the building kinds (' + (btn && btn.n) + ')');
    await click(btn.x, btn.y);
    // Place 5 tiles toward the map centre from the HQ.
    const tx = Math.floor(hq.x / 256) + 4, ty = Math.floor(hq.y / 256) + 4;
    const pp = await evalJs(`RtsViewer.toPage(${(tx + 1) * 256}, ${(ty + 1) * 256})`);
    await mouse('mouseMoved', pp.x, pp.y, 'none');
    await sleep(100);
    await shot('live-3-placing.png');
    const before = st.ents.filter((e) => e.kind === btn.kind && e.owner === 1).length;
    await click(pp.x, pp.y);
    await sleep(800);
    st = await evalJs(LATEST);
    const after = st.ents.filter((e) => e.kind === btn.kind && e.owner === 1);
    check(after.length === before + 1, 'placing creates a foundation (' + before + ' -> ' + after.length + ')');
    const fnd = after.find((e) => !e.built);
    const builder = st.ents.find((e) => e.id === w0.id);
    check(!!fnd && builder && builder.order === 5 && builder.target === fnd.id, 'the worker goes to build it');

    // 3. Train: select the HQ, press its Train button.
    const hp = await evalJs(`RtsViewer.toPage(${hq.x}, ${hq.y})`);
    await click(hp.x, hp.y);
    await sleep(150);
    const tb = await evalJs(`(() => { const b = document.querySelector('button[data-train]'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 }; })()`);
    check(!!tb, 'selecting the HQ shows a Train button');
    if (tb) {
      await click(tb.x, tb.y);
      await sleep(600);
      st = await evalJs(LATEST);
      const h2 = st.ents.find((e) => e.id === hq.id);
      check(h2.trainQ.length >= 1, 'Train queues a unit (queue ' + h2.trainQ.length + ')');
    }
    await shot('live-4-train.png');

    // 4. Pause and resume.
    const pb = await evalJs(`(() => { const r = document.getElementById('play').getBoundingClientRect(); return { x: r.left + 5, y: r.top + 5 }; })()`);
    await click(pb.x, pb.y);
    await sleep(400);
    const p0 = (await evalJs(LATEST)).tick;
    await sleep(800);
    const p1 = (await evalJs(LATEST)).tick;
    check(p1 === p0, 'Pause stops the clock (' + p0 + ' -> ' + p1 + ')');
    await click(pb.x, pb.y);
    await sleep(800);
    const p2 = (await evalJs(LATEST)).tick;
    check(p2 > p1, 'Resume restarts it (' + p1 + ' -> ' + p2 + ')');

    // 5. Feedback for commands that fail (round 2).
    const toasts = () => evalJs('RtsViewer.state().toasts');
    // 5a. Placing on the HQ: refused on the spot, still placing.
    const wp2 = await evalJs(`(() => { const s = RtsViewer.state(); const e = s.rep.frames[s.rep.frames.length-1].ents.get(${w0.id}); return RtsViewer.toPage(e.x, e.y); })()`);
    await click(wp2.x, wp2.y);
    await sleep(100);
    const b2 = await evalJs(`(() => { const b = document.querySelector('button[data-build]:not(.short)'); if (!b) return { x: 0, y: 0, cost: false }; const r = b.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2, cost: !!b.querySelector('.cost') }; })()`);
    check(b2.cost, 'build buttons show their cost');
    await click(b2.x, b2.y);
    await mouse('mouseMoved', hp.x, hp.y, 'none');
    await sleep(50);
    await click(hp.x, hp.y);
    await sleep(100);
    let ts = await toasts();
    const placingNow = (await evalJs('RtsViewer.state().placing')) >= 0;
    check(placingNow && ts.some((t) => t.indexOf('Cannot build') === 0),
      'placing on the HQ is refused with a message and stays in placing mode (' + ts.join(' | ') + ')');
    await B.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await B.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    // 5b. Train until the queue is full or the money runs out: a message.
    await click(hp.x, hp.y);
    await sleep(150);
    const tb2 = await evalJs(`(() => { const b = document.querySelector('button[data-train]'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 }; })()`);
    for (let i = 0; i < 8 && tb2; i++) { await click(tb2.x, tb2.y); await sleep(120); }
    await sleep(500);
    ts = await toasts();
    check(ts.some((t) => /^Train.*(not enough|queue is full)/.test(t)),
      'too many Train presses say why (' + ts.join(' | ') + ')');
    // Round 3 (Peggy N3): repeats are one toast with a count.
    check(ts.some((t) => /^Train.*\(x\d+\)$/.test(t)) &&
      ts.filter((t) => /^Train/.test(t)).length === new Set(ts.filter((t) => /^Train/.test(t)).map((t) => t.replace(/ \(x\d+\)$/, ''))).size,
      'repeated refusals merge into one toast with a count (' + ts.join(' | ') + ')');
    // 5c. The middle heap of a 3x3 block: the worker is retargeted and
    // says so (Peggy F1).
    st = await evalJs(LATEST);
    const nb = st.ents.filter((e) => e.cat === 'n');
    const at = new Set(nb.map((e) => e.key + ':' + Math.floor(e.x / 256) + ',' + Math.floor(e.y / 256)));
    const mid = nb.filter((e) => {
      const x = Math.floor(e.x / 256), y = Math.floor(e.y / 256);
      return [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]
        .every(([dx, dy]) => at.has(e.key + ':' + (x + dx) + ',' + (y + dy)));
    }).sort((a, b) => Math.hypot(a.x - hq.x, a.y - hq.y) - Math.hypot(b.x - hq.x, b.y - hq.y))[0];
    check(!!mid, 'the map has a node in the middle of a 3x3 block');
    if (mid) {
      const w1 = workers[1];
      const p1w = await evalJs(`(() => { const s = RtsViewer.state(); const e = s.rep.frames[s.rep.frames.length-1].ents.get(${w1.id}); return RtsViewer.toPage(e.x, e.y); })()`);
      await click(p1w.x, p1w.y);
      const wid = (await evalJs('RtsViewer.state().selected'))[0] || w1.id;  // crowds: whoever was hit
      // Walk next to the block first: a heap must be explored to be
      // clicked.
      const mx = Math.floor(mid.x / 256), my = Math.floor(mid.y / 256);
      const near = await evalJs(`RtsViewer.toPage(${(mx - 3) * 256 + 128}, ${my * 256 + 128})`);
      await click(near.x, near.y, 'right');
      let seen = false;
      for (const w0 = Date.now(); Date.now() - w0 < 40000 && !seen;) {
        await sleep(250);
        seen = await evalJs(`(() => { const s = RtsViewer.state(), r = s.rep; return r.frames[RtsReplay.frameAt(r, Math.floor(s.headTick))].exp[1][${my} * r.w + ${mx}] === 1; })()`);  // the frame on screen
      }
      check(seen, 'the middle heap gets explored');
      const mp = await evalJs(`RtsViewer.toPage(${mid.x}, ${mid.y})`);
      await click(mp.x, mp.y, 'right');
      let said = false;
      for (const w0 = Date.now(); Date.now() - w0 < 20000 && !said;) {
        await sleep(250);
        said = (await toasts()).some((t) => t.indexOf('no way to reach') >= 0);
      }
      await shot('live-5-feedback.png');
      check(said, 'right-click on the middle heap says it will gather the nearest one');
      let w1n = null;
      for (const w0 = Date.now(); Date.now() - w0 < 20000;) {
        await sleep(250);
        st = await evalJs(LATEST);
        w1n = st.ents.find((e) => e.id === wid);
        if (w1n && (w1n.order === 2 || w1n.order === 3) && w1n.target !== mid.id) break;
      }
      check(w1n && (w1n.order === 2 || w1n.order === 3) && w1n.target !== mid.id,
        'the worker gathers another heap (order ' + (w1n && w1n.order) + ', target ' + (w1n && w1n.target) + ')');
    }

    // 6. Usability (round 2).
    const hidden = await evalJs(`[document.getElementById('speed-box').hidden, document.getElementById('scrub').hidden, document.getElementById('idle').hidden]`);
    check(hidden[0] && hidden[1] && !hidden[2], 'live play hides Speed and the scrub bar, shows the idle button');
    // 6a. Stop a worker with S, then "." selects an idle worker.
    st = await evalJs(LATEST);
    const busy = st.ents.find((e) => e.owner === 1 && e.key === 'worker' && e.order !== 0);
    if (busy) {
      const bp = await evalJs(`RtsViewer.toPage(${busy.x}, ${busy.y})`);
      await click(bp.x, bp.y);
      await B.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 's', code: 'KeyS', text: 's', windowsVirtualKeyCode: 83 });
      await B.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 's', code: 'KeyS', windowsVirtualKeyCode: 83 });
      await sleep(600);
    }
    await B.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    const idleIds = await evalJs('RtsViewer.state().idle');
    const idleLabel = await evalJs(`document.getElementById('idle').textContent`);
    check(idleIds.length >= 1 && new RegExp(': ' + idleIds.length + '$').test(idleLabel),
      'the idle button counts idle workers (' + idleLabel + ')');
    await B.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: '.', code: 'Period', text: '.', windowsVirtualKeyCode: 190 });
    await B.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: '.', code: 'Period', windowsVirtualKeyCode: 190 });
    const selIdle = await evalJs('RtsViewer.state().selected');
    check(selIdle.length === 1 && idleIds.indexOf(selIdle[0]) >= 0, '"." selects an idle worker (' + selIdle + ')');
    // 6a2. Control groups: Ctrl+1 stores the selection, 1 recalls it.
    const key = async (k, code, vk, mods) => {
      await B.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers: mods || 0 });
      await B.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers: mods || 0 });
    };
    await key('1', 'Digit1', 49, 2);  // Ctrl+1
    await key('Escape', 'Escape', 27);
    const selEmpty = await evalJs('RtsViewer.state().selected');
    await key('1', 'Digit1', 49);
    const selG = await evalJs('RtsViewer.state().selected');
    check(selEmpty.length === 0 && selG.length === 1 && selG[0] === selIdle[0],
      'Ctrl+1 stores the selection and 1 brings it back (' + selG + ')');
    // 6a3. Hotkeys: the Train button shows its key, and Q presses it.
    await click(hp.x, hp.y);
    await sleep(150);
    const kb = await evalJs(`(() => { const b = document.querySelector('#info-body button[data-train]'); return b ? b.querySelector('kbd') && b.querySelector('kbd').textContent : null; })()`);
    const qBefore = (await evalJs(LATEST)).ents.find((e) => e.id === hq.id).trainQ.length;
    await key('q', 'KeyQ', 81);
    await sleep(500);
    const qAfter = (await evalJs(LATEST)).ents.find((e) => e.id === hq.id).trainQ.length;
    const tsQ = await toasts();
    check(kb === 'Q' && (qAfter > qBefore || tsQ.some((t) => /^Train/.test(t))),
      'the Train button shows Q and Q trains (queue ' + qBefore + ' -> ' + qAfter + '; ' + tsQ.join(' | ') + ')');

    // 6b. Rally: select the HQ, right-click the ground.
    await click(hp.x, hp.y);
    await sleep(100);
    const rtx = Math.floor(hq.x / 256) + 2, rty = Math.floor(hq.y / 256) + 6;
    const rp = await evalJs(`RtsViewer.toPage(${rtx * 256 + 128}, ${rty * 256 + 128})`);
    await click(rp.x, rp.y, 'right');
    let rally = null;
    for (let i = 0; i < 20 && !rally; i++) {
      await sleep(150);
      rally = await evalJs(`(() => { const r = RtsViewer.state().rep; const e = r.frames[r.frames.length-1].ents.get(${hq.id}); return e && e.rally; })()`);
    }
    check(rally && rally.x === rtx && rally.y === rty, 'right-click with the HQ selected sets its rally point (' + JSON.stringify(rally) + ')');
    await sleep(400);
    await shot('live-6-rally.png');
    // 6c. Pause, reload: still paused, says so, and one press resumes.
    await click(pb.x, pb.y);
    await sleep(400);
    await B.cdp('Page.reload', {});
    let ok = false;
    for (const w0 = Date.now(); Date.now() - w0 < 30000 && !ok;) {
      await sleep(200);
      ok = await evalJs('!!(window.RtsViewer && RtsViewer.state().rep && RtsViewer.state().paused)').catch(() => false);
    }
    const btnText = await evalJs(`document.getElementById('play').textContent`);
    check(ok && btnText === 'Resume', 'after a reload while paused the page knows it is paused (' + btnText + ')');
    await sleep(300);
    await shot('live-7-paused-after-reload.png');
    const q0 = (await evalJs(LATEST)).tick;
    const pb2 = await evalJs(`(() => { const r = document.getElementById('play').getBoundingClientRect(); return { x: r.left + 5, y: r.top + 5 }; })()`);
    await click(pb2.x, pb2.y);
    await sleep(800);
    const q1 = (await evalJs(LATEST)).tick;
    check(q1 > q0, 'one press of Resume restarts the clock (' + q0 + ' -> ' + q1 + ')');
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
