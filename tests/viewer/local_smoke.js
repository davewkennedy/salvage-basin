// Smoke test of the static web build (tools/build_web.sh): the game runs
// in the browser, the engine in a Web Worker; no game server. Needs
// build-web/site served under /rts/ (tests/viewer/static_server.js) and
// chromium. Run by tools/test_web_smoke.sh.
//   node tests/viewer/local_smoke.js [port] [shot dir]
// Ports: the static server = argument, else RTS_WEB_PORT, else 8370;
// DevTools = RTS_WEB_DEVTOOLS, else 8371.
// Steps: the page loads from a subfolder and plays; select a worker;
// move, gather, build, train; the clock runs; pause and resume; download
// the replay; New match starts the next seed; the replays page loads the
// samples; no page errors and no console errors.
// With the stand-in engine (build_web.sh --standin; it plays back a
// replay and ignores commands) the command steps check the command lines
// that reach the engine instead of their effect in the match.
'use strict';
const os = require('os');
const path = require('path');
const { launch, sleep, checker } = require('./cdp');

const port = +(process.argv[2] || process.env.RTS_WEB_PORT || 8370);
const shots = process.argv[3] || os.tmpdir();
const DEVTOOLS = +(process.env.RTS_WEB_DEVTOOLS || 8371);
const base = 'http://localhost:' + port + '/rts/';
const check = checker();
let B;
const evalJs = (e) => B.eval(e);
const mouse = (t, x, y, btn) => B.mouse(t, x, y, btn);
const click = (x, y, btn) => B.click(x, y, btn);
const shot = (name) => B.shot(path.join(shots, name));

const LATEST = `(() => {
  const s = RtsViewer.state(), r = s.rep;
  if (!r || !r.frames.length) return null;
  const f = r.frames[r.frames.length - 1];
  const ents = [];
  f.ents.forEach((e) => ents.push(Object.assign({ key: r.kinds[e.kind].key, cat: r.kinds[e.kind].cat }, e)));
  return { tick: f.tick, ents, selected: s.selected, live: s.live, paused: s.paused };
})()`;
const SENT = 'RTS_LOCAL.sent.slice()';
const entPage = (id) => evalJs(`(() => { const s = RtsViewer.state(); const e = s.rep.frames[s.rep.frames.length-1].ents.get(${id}); return e ? RtsViewer.toPage(e.x, e.y) : null; })()`);
const centre = (sel) => evalJs(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2, kind: +(b.dataset.build || b.dataset.train || 0) }; })()`);

async function waitFrames() {
  let st = null;
  for (let i = 0; i < 100; i++) {
    await sleep(200);
    st = await evalJs(LATEST).catch(() => null);
    if (st && st.ents.length) break;
  }
  return st;
}
// Wait until fn(latest) is true (or give up); returns the last state.
async function until(fn, ms) {
  let st = null;
  for (let t = 0; t < (ms || 3000); t += 150) {
    st = await evalJs(LATEST);
    if (fn(st)) break;
    await sleep(150);
  }
  return st;
}
const newLines = async (n0, re) => (await evalJs(SENT)).slice(n0).filter((l) => re.test(l));

(async () => {
  try {
    B = await launch(DEVTOOLS);
    const cdp = B.cdp;
    await cdp('Page.navigate', { url: base });
    let st = await waitFrames();
    check(st && st.live, 'page at /rts/ is in live mode and receives frames');
    const engine = await evalJs('window.RTS_LOCAL && RTS_LOCAL.engine');
    const real = engine === 'wasm';
    console.log('  engine: ' + engine);
    check(engine === 'wasm' || engine === 'standin', 'local engine loaded in a worker (' + engine + ')');
    const net = await evalJs(`performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /\\/(events|cmd|samples\\.js)$/.test(n))`);
    check(net.length === 0, 'no server requests (events, cmd, samples.js): ' + net.join(' '));
    const t0 = st.tick;
    await sleep(2500);
    st = await evalJs(LATEST);
    check(st.tick > t0 + 10, 'time advances (tick ' + t0 + ' -> ' + st.tick + ')');
    await shot('web-1-start.png');

    // Select a worker.
    const hq = st.ents.find((e) => e.owner === 1 && e.key === 'hq');
    const workers = st.ents.filter((e) => e.owner === 1 && e.key === 'worker');
    check(!!hq && workers.length >= 3, 'player 1 has an HQ and workers (' + workers.length + ')');
    const w0 = workers[0];
    let wp = await entPage(w0.id);
    await click(wp.x, wp.y);
    await sleep(100);
    st = await evalJs(LATEST);
    check(st.selected.length === 1 && st.ents.some((e) => e.id === st.selected[0] && e.key === 'worker' && e.owner === 1),
      'click selects one worker (' + st.selected + ')');
    const wid = st.selected[0] || w0.id;

    // Move: right-click open ground 3 tiles from the HQ.
    let n0 = (await evalJs(SENT)).length;
    const mtx = Math.floor(hq.x / 256) + 3, mty = Math.floor(hq.y / 256) + 3;
    const mp = await evalJs(`RtsViewer.toPage(${mtx * 256 + 128}, ${mty * 256 + 128})`);
    await click(mp.x, mp.y, 'right');
    if (real) {
      st = await until((s) => { const e = s.ents.find((x) => x.id === wid); return e && e.order === 1; });
      const e = st.ents.find((x) => x.id === wid);
      check(e && e.order === 1, 'right-click on the ground: the worker moves (order ' + (e && e.order) + ')');
    } else {
      await sleep(300);
      const l = await newLines(n0, new RegExp('^cmd 0 ' + wid + ' '));
      check(l.length === 1, 'right-click on the ground sends a Move line (' + l + ')');
    }

    // Gather: right-click the nearest node_a.
    n0 = (await evalJs(SENT)).length;
    const nodes = st.ents.filter((e) => e.cat === 'n' && e.key === 'node_a');
    nodes.sort((a, b) => Math.hypot(a.x - hq.x, a.y - hq.y) - Math.hypot(b.x - hq.x, b.y - hq.y));
    const node = nodes[0];
    const np = await evalJs(`RtsViewer.toPage(${node.x}, ${node.y})`);
    await click(np.x, np.y, 'right');
    if (real) {
      st = await until((s) => { const e = s.ents.find((x) => x.id === wid); return e && (e.order === 2 || e.order === 3); });
      const e = st.ents.find((x) => x.id === wid);
      check(e && (e.order === 2 || e.order === 3), 'right-click on a ' + node.key + ': the worker gathers (order ' + (e && e.order) + ')');
    } else {
      await sleep(300);
      const l = await newLines(n0, new RegExp('^cmd 2 ' + wid + ' .* ' + node.id + ' '));
      check(l.length === 1, 'right-click on a resource sends a Gather line (' + l + ')');
    }

    // Build: the worker selected, the Lean-to (or first) button, place it.
    wp = await entPage(wid);
    await click(wp.x, wp.y);
    await sleep(150);
    const btn = await evalJs(`(() => { const bs = [...document.querySelectorAll('button[data-build]')]; const b = bs.find(x => x.textContent.indexOf('Lean') >= 0) || bs[0]; if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2, kind: +b.dataset.build }; })()`);
    check(!!btn, 'a selected worker shows Build buttons');
    n0 = (await evalJs(SENT)).length;
    st = await evalJs(LATEST);
    const before = st.ents.filter((e) => btn && e.kind === btn.kind && e.owner === 1).length;
    if (btn) {
      await click(btn.x, btn.y);
      const tx = Math.floor(hq.x / 256) + 4, ty = Math.floor(hq.y / 256) + 4;
      const pp = await evalJs(`RtsViewer.toPage(${(tx + 1) * 256}, ${(ty + 1) * 256})`);
      await mouse('mouseMoved', pp.x, pp.y, 'none');
      await sleep(100);
      await click(pp.x, pp.y);
    }
    if (real) {
      st = await until((s) => s.ents.filter((e) => btn && e.kind === btn.kind && e.owner === 1).length > before);
      const after = st.ents.filter((e) => btn && e.kind === btn.kind && e.owner === 1).length;
      check(after === before + 1, 'placing a building makes a foundation (' + before + ' -> ' + after + ')');
    } else {
      await sleep(300);
      const l = await newLines(n0, new RegExp('^cmd 4 ' + wid + ' -?\\d+ -?\\d+ 0 ' + (btn && btn.kind) + ' '));
      check(l.length === 1, 'placing a building sends a Build line (' + l + ')');
    }
    await shot('web-2-build.png');

    // Train: select the HQ, press its Train button.
    const hp = await evalJs(`RtsViewer.toPage(${hq.x}, ${hq.y})`);
    await click(hp.x, hp.y);
    await sleep(150);
    const tb = await centre('button[data-train]');
    check(!!tb, 'selecting the HQ shows a Train button');
    n0 = (await evalJs(SENT)).length;
    if (tb) await click(tb.x, tb.y);
    if (real) {
      st = await until((s) => { const h = s.ents.find((e) => e.id === hq.id); return h && h.trainQ.length >= 1; });
      const h = st.ents.find((e) => e.id === hq.id);
      check(h && h.trainQ.length >= 1, 'Train queues a unit (queue ' + (h && h.trainQ.length) + ')');
    } else {
      await sleep(300);
      // Train: no units, target = the building (or a 'not enough' toast,
      // as the played-back stock may be short).
      const l = await newLines(n0, new RegExp('^cmd 5 - 0 0 ' + hq.id + ' ' + tb.kind + ' '));
      const short = (await evalJs('RtsViewer.state().toasts')).some((t) => /^Train.*not enough/.test(t));
      check(l.length === 1 || short, 'Train sends a Train line (' + l + '; sent: ' + (await evalJs(SENT)).slice(n0).join(' | ') + ')');
    }

    // 'note' events: a command the engine refuses (gather from the HQ)
    // comes back as a message.
    if (real) {
      await evalJs(`RTS_LOCAL.post('cmd', { type: 'gather', units: [${wid}], target: ${hq.id} }); 1`);
      let ts = [];
      for (let i = 0; i < 20 && !ts.some((t) => /^Gather/.test(t)); i++) {
        await sleep(150);
        ts = await evalJs('RtsViewer.state().toasts');
      }
      check(ts.some((t) => /^Gather/.test(t)), 'a refused command shows a note from the engine (' + ts.join(' | ') + ')');
    }

    // Pause and resume with the Pause button.
    const pb = await centre('#play');
    await click(pb.x, pb.y);
    await sleep(500);
    const p0 = (await evalJs(LATEST)).tick;
    await sleep(1000);
    st = await evalJs(LATEST);
    const label = await evalJs(`document.getElementById('play').textContent`);
    check(st.tick === p0 && st.paused && label === 'Resume', 'Pause stops the clock (' + p0 + ' -> ' + st.tick + ', ' + label + ')');
    await click(pb.x, pb.y);
    await sleep(1200);
    const p2 = (await evalJs(LATEST)).tick;
    check(p2 > p0, 'Resume restarts it (' + p0 + ' -> ' + p2 + ')');

    // Download replay: the button is there; the text is a replay with
    // the commands sent so far.
    check(await evalJs(`!!document.getElementById('download-replay')`), 'a Download replay button is in the top bar');
    const rep = (await B.cdp('Runtime.evaluate', { expression: 'new Promise((ok) => RTS_LOCAL.replay(ok))', awaitPromise: true, returnByValue: true })).result.value || '';
    const cLines = rep.split('\n').filter((l) => /^C \d+ 1 /.test(l)).length;
    check(/^RTSR 1\n/.test(rep) && / mode=live/.test(rep) && cLines >= 4,
      'the replay has the header and the commands (' + rep.length + ' bytes, ' + cLines + ' commands)');
    const parsed = await evalJs(`(() => { const t = ${JSON.stringify(rep)}; try { const r = RtsReplay.parse(t); return r.frames.length; } catch (e) { return 'error: ' + e.message; } })()`).catch((e) => 'error: ' + e.message);
    check(typeof parsed === 'number' && parsed >= 2, 'the downloaded replay parses (' + parsed + ' frames)');
    const bc = await centre('#download-replay');
    await click(bc.x, bc.y);  // opens the full / small menu
    await sleep(300);
    const dm = await evalJs(`!!document.getElementById('download-full') && !!document.getElementById('download-small')`);
    check(dm, 'Download replay offers a full (.rtsr) and a small (.rtsc) file');
    const sc = await centre('#download-small');
    if (sc) await click(sc.x, sc.y);  // must not throw (the file itself is not checked)
    await sleep(300);
    check(!(await evalJs(`!!document.getElementById('download-menu')`)), 'picking one closes the menu');

    // Leaving mid-match asks first (beforeunload is cancelled). New match
    // below reloads the page; it would hang on the dialog if it asked too.
    const asks = await evalJs(`(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })()`);
    check(asks === true, 'leaving or reloading mid-match asks first (' + asks + ')');

    // New match: next seed, back to tick 0, playing.
    const seed0 = await evalJs('RTS_LOCAL.seed');
    const tBefore = (await evalJs(LATEST)).tick;
    await evalJs('window.confirm = () => true; 1');
    const nb = await evalJs(`(() => { const b = [...document.querySelectorAll('#top button')].find((x) => x.textContent === 'New match'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 }; })()`);
    check(!!nb, 'a New match button is in the top bar');
    if (nb) await click(nb.x, nb.y);
    await sleep(800);
    st = await waitFrames();
    const seed1 = await evalJs('RTS_LOCAL.seed').catch(() => null);
    check(st && seed1 === seed0 + 1 && st.tick < tBefore,
      'New match: seed ' + seed0 + ' -> ' + seed1 + ', tick ' + tBefore + ' -> ' + (st && st.tick));
    const t1 = st ? st.tick : 0;
    await sleep(1500);
    st = await evalJs(LATEST);
    check(st && st.tick > t1 + 10 && st.live, 'the new match runs (tick ' + t1 + ' -> ' + (st && st.tick) + ')');
    await shot('web-3-new-match.png');

    // The replays page: samples, file:// style replay mode.
    // Leaving mid-match: the browser shows the leave dialog; accept it.
    const nav = cdp('Page.navigate', { url: base + 'replays.html' });
    let dialog = false;
    for (let i = 0; i < 20 && !dialog; i++) {
      await sleep(150);
      dialog = await cdp('Page.handleJavaScriptDialog', { accept: true }).then(() => true, () => false);
    }
    check(dialog, 'a real navigation mid-match shows the leave dialog');
    await nav;
    let rp = null;
    for (let i = 0; i < 60 && !rp; i++) {
      await sleep(250);
      rp = await evalJs(`(() => { if (!window.RtsViewer) return null; const s = RtsViewer.state(); return s.rep && s.rep.frames.length > 10 ? { live: s.live, n: RTS_SAMPLES.length, link: !!document.getElementById('play-link') } : null; })()`).catch(() => null);
    }
    check(rp && !rp.live && rp.n >= 1 && rp.link, 'replays.html shows the sample replays (' + JSON.stringify(rp) + ')');
    await shot('web-4-replays.png');

    // Once a match is over, Pause and Concede go away; New match stays.
    await cdp('Page.navigate', { url: base });
    st = await waitFrames();
    await evalJs(`(() => { window.confirm = () => true; document.getElementById('concede').click(); })()`);
    let over = null;
    for (let i = 0; i < 60 && !over; i++) {
      await sleep(250);
      over = await evalJs(`(() => { const s = RtsViewer.state(); if (!s.result) return null;
        const b = [...document.querySelectorAll('#top button')].filter((x) => !x.hidden).map((x) => x.textContent);
        return { result: s.result, buttons: b }; })()`).catch(() => null);
    }
    check(over && !over.buttons.includes('Pause') && !over.buttons.includes('Resume') &&
      !over.buttons.includes('Concede') && over.buttons.includes('New match'),
      'after the match ends, Pause and Concede are gone and New match stays (' + JSON.stringify(over) + ')');
    await shot('web-5-over.png');
    // The end card's postcard: a 1500 x 1000 picture that names the
    // result (a conceded match).
    const card = (await B.cdp('Runtime.evaluate', { expression: 'RtsViewer.shareCard({ url: true }).then((o) => o && Object.assign({}, o, { url: o.url.slice(0, 22), len: o.url.length }))', awaitPromise: true, returnByValue: true })).result.value;
    check(card && card.w === 1500 && card.h === 1000 && /^Conceded at \d+:\d\d$/.test(card.res) && card.url === 'data:image/png;base64,' && card.len > 100000 && /^\d{4}-\d\d-\d\d$/.test(card.day),
      'the share card draws the finished match (' + JSON.stringify(card) + ')');
    // The journal kept that postcard for its album, as data (no
    // picture in storage), and it opens drawn again.
    let pcs = [];
    for (let i = 0; i < 20 && !pcs.length; i++) {
      pcs = await evalJs('RtsViewer.postcards()').catch(() => []);
      if (!pcs.length) await sleep(250);
    }
    const pc = pcs[pcs.length - 1];
    check(pc && /^Conceded at/.test(pc.res) && pc.bytes > 200 && pc.bytes < 8000 && pc.ents > 0, 'the journal keeps a postcard as data (' + JSON.stringify(pcs) + ')');
    await evalJs('RtsViewer.postcards({ open: ' + (pcs.length - 1) + ' }); 1');
    let opened = null;
    for (let i = 0; i < 20 && !opened; i++) {
      await sleep(250);
      opened = await evalJs(`(() => { const c = document.querySelector('#jr-card canvas'); return c ? [c.width, c.height] : null; })()`).catch(() => null);
    }
    check(opened && opened[0] === 1500 && opened[1] === 1000, 'a postcard opens, drawn again from its data (' + JSON.stringify(opened) + ')');
    await shot('web-5b-postcard.png');
    await evalJs("document.getElementById('pc-back').click(); 1");
    // The whole album prints on one sheet (one card here: one row).
    const sheet = (await B.cdp('Runtime.evaluate', { expression: 'RtsViewer.postcards({ sheet: true })', awaitPromise: true, returnByValue: true })).result.value;
    check(sheet && sheet.w === 1718 && sheet.h === 510, 'the album prints on one sheet (' + JSON.stringify(sheet) + ')');
    // View menu: Reduce motion and Text size (kept; put back after).
    const acc = await evalJs(`(() => { const h = document.documentElement, o = {};
      RtsViewer.camera({ motion: true, text: 3 }); o.on = [h.classList.contains('calm-ui'), h.classList.contains('bigger-ui'),
        getComputedStyle(document.getElementById('side')).zoom, localStorage.getItem('rts.text')];
      RtsViewer.camera({ motion: false, text: 1 }); o.off = [h.classList.contains('calm-ui'), h.classList.contains('big-ui'),
        h.classList.contains('bigger-ui')];
      localStorage.removeItem('rts.motion'); return o; })()`);
    check(acc && acc.on[0] && acc.on[1] && Math.abs(acc.on[2] - 1.34) < 0.01 && acc.on[3] === '3' && !acc.off[0] && !acc.off[1] && !acc.off[2],
      'Reduce motion and Text size switch the page (' + JSON.stringify(acc) + ')');

    // The title's sky: a dust storm for the squalls twist, at night.
    await cdp('Page.navigate', { url: base + '?title=1&titlewx=squalls&titlenight=1' });
    let sky = null;
    for (let i = 0; i < 40 && !sky; i++) {
      await sleep(250);
      sky = await evalJs('window.RtsViewer && RtsViewer.titleSky() && document.getElementById("title-bg") ? RtsViewer.titleSky() : null').catch(() => null);
    }
    check(sky && sky.weather === 'squalls' && sky.night === true, 'the title sky takes the twist and the night (' + JSON.stringify(sky) + ')');
    await sleep(500);
    await shot('web-6-title-squalls.png');
    // Start the match waiting behind the title and end it, so leaving
    // does not ask (a held match does not take the concede).
    await evalJs("document.getElementById('title-skirmish').click(); 1").catch(() => null);
    await sleep(1500);
    await evalJs("RTS_LOCAL.post('cmd', { type: 'concede' }); 1").catch(() => null);
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      if (await evalJs('!!(RtsViewer.state().rep && RtsViewer.state().rep.end)').catch(() => false)) break;
    }

    // Phones get the "not available on mobile yet" page; tablets play.
    const visit = async (ua, w, h) => {
      await cdp('Emulation.setUserAgentOverride', { userAgent: ua });
      await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: true, screenWidth: w, screenHeight: h });
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
      await cdp('Page.navigate', { url: base });
      let r = null;
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        r = await evalJs(`({ path: location.pathname, text: document.body ? document.body.innerText : '', live: !!(window.RtsViewer && RtsViewer.state().live) })`).catch(() => null);
        if (r && (/mobile\.html$/.test(r.path) || r.live)) break;
      }
      return r || {};
    };
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
    const ipad = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/604.1';
    let v = await visit(iphone, 390, 844);
    check(/mobile\.html$/.test(v.path) && /Sorry, not available on mobile yet\. Please use a computer or tablet\./.test(v.text),
      'a phone gets the not-available page (' + v.path + ')');
    await shot('web-6-phone.png');
    v = await visit(ipad, 820, 1180);
    check(!/mobile\.html$/.test(v.path) && v.live, 'a tablet plays (' + v.path + ', live ' + v.live + ')');
  } catch (e) {
    check(false, e.message);
  } finally {
    if (B) {
      check(B.errors.length === 0, 'no uncaught page errors' + (B.errors.length ? ': ' + B.errors[0] : ''));
      check(B.consoleErrors.length === 0, 'no console errors' + (B.consoleErrors.length ? ': ' + B.consoleErrors.join(' | ') : ''));
      await B.close();
    }
  }
  console.log(check.fails() ? check.fails() + ' check(s) failed' : 'all checks passed');
  process.exit(check.fails() ? 1 : 0);
})();
