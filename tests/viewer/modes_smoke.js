// Smoke test of the game modes in the static web build: random maps
// (the Map menu and ?map= links). Run by tools/test_web_smoke.sh after
// local_smoke.js, on the same server. Needs the real engine (wasm); with
// the stand-in it only checks that the menu is there.
//   node tests/viewer/modes_smoke.js [port] [shot dir]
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
const evalAsync = (e) => B.cdp('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true })
  .then((r) => (r.exceptionDetails ? null : r.result.value));
const shot = (name) => B.shot(path.join(shots, name));
const STATE = `(() => { const s = window.RtsViewer && RtsViewer.state(), r = s && s.rep;
  if (!r || !r.frames.length) return null;
  return { map: r.meta.map, w: r.w, h: r.h, tick: r.frames[r.frames.length - 1].tick,
    spec: RTS_LOCAL.map, seed: RTS_LOCAL.seed, engine: RTS_LOCAL.engine,
    button: (document.getElementById('map-button') || {}).textContent }; })()`;

async function waitState(fn) {
  let st = null;
  for (let i = 0; i < 100; i++) {
    await sleep(200);
    st = await evalJs(STATE).catch(() => null);
    if (st && (!fn || fn(st))) break;
  }
  return st;
}

// Navigate, accepting the leave dialog if a match is running.
async function go(url) {
  const nav = B.cdp('Page.navigate', { url });
  for (let i = 0; i < 6; i++) {
    await sleep(100);
    await B.cdp('Page.handleJavaScriptDialog', { accept: true }).catch(() => null);
  }
  await nav;
}

(async () => {
  try {
    B = await launch(DEVTOOLS);
    await go(base + '?map=random:canyon:42');
    let st = await waitState();
    const real = st && st.engine === 'wasm';
    check(!!st, 'the page plays with ?map=random:canyon:42');
    if (real) {
      check(st.map === 'random:canyon:42:rot' && st.spec === 'random:canyon:42:rot' && st.seed === 42,
        'a ?map= link plays that random map (' + st.map + ', seed ' + st.seed + ')');
      check(st.w === 72 && st.h === 56, 'the random map is 72 x 56 (' + st.w + ' x ' + st.h + ')');
      check(/Random canyon #42/.test(st.button), 'the Map button names it (' + st.button + ')');
    }
    await shot('modes-1-random-link.png');
    // A link that is not understood says so (Bill CHECK 15). (Concede
    // first: leaving a running match asks, which headless logs.)
    const leave = async () => {
      await evalJs("RTS_LOCAL.post('cmd', { type: 'concede' }); 1");
      for (let i = 0; i < 20; i++) {
        await sleep(150);
        if (await evalJs('!!(RtsViewer.state().rep && RtsViewer.state().rep.end)')) break;
      }
    };
    await leave();
    await go(base + '?map=random:canyon:-5');
    st = await waitState();
    let bad = null;
    for (let i = 0; i < 20; i++) {
      await sleep(250);
      bad = await evalJs(`({ n: RTS_LOCAL.urlNotice || '', t: RtsViewer.state().toasts })`);
      if (bad.t.some((t) => /not understood/.test(t))) break;
    }
    check(/not understood \(random:canyon:-5\)/.test(bad.n) && / instead\.$/.test(bad.n) &&
      bad.t.some((t) => /not understood/.test(t)), 'a bad map link shows a message (' + bad.n + ')');
    // A cut-short percent escape (Bill S1) used to throw in
    // decodeURIComponent and leave a blank map: it is a bad link too.
    for (const cut of ['%', '%E0%A4%A']) {
      await leave();
      await go(base + '?map=' + cut);
      st = await waitState();
      for (let i = 0; i < 20; i++) {
        await sleep(250);
        bad = await evalJs(`({ local: !!window.RTS_LOCAL, n: (window.RTS_LOCAL && RTS_LOCAL.urlNotice) || '',
          t: RtsViewer.state().toasts, ok: !!(RtsViewer.state().rep) })`);
        if (bad.t.some((t) => /not understood/.test(t))) break;
      }
      check(bad.local && bad.ok && bad.t.some((t) => /not understood/.test(t)),
        'a cut-short link (?map=' + cut + ') plays and says so (' + bad.n + ')');
    }
    await leave();
    // Bill CHECK 2-12: a shared link carries the skills (&ai=), and the
    // page plays against them without saving them as the player's own.
    // (Two players: conceding a free-for-all leaves the AIs playing.)
    await go(base + '?map=random:basin:3:rot&ai=1');
    st = await waitState((s) => s.map === 'random:basin:3:rot');
    const la = await evalJs('({ ais: RTS_LOCAL.ais, ai: RTS_LOCAL.ai, saved: localStorage.getItem("rts.ai") })');
    check(la.ais[0] === 1 && la.ai === 1 && la.saved !== '1',
      'a shared &ai=1 link sets the opponent for that match (' + JSON.stringify(la) + ')');
    await leave();
    // Bill round 6: a skill by name, and with no &map= (the saved map).
    await go(base + '?ai=hard');
    st = await waitState();
    await sleep(300);
    const lh = await evalJs('({ ai: RTS_LOCAL.ai, t: JSON.stringify(RtsViewer.state().toasts || []) })');
    check(lh.ai === 3 && lh.t.indexOf('Unknown AI') < 0,
      '?ai=hard (no &map=) sets a hard opponent with no toast (' + JSON.stringify(lh) + ')');
    await leave();
    // ... and the concede is listed for the end card (RTS_LOCAL.conceded).
    const lc = await evalJs('JSON.stringify(RTS_LOCAL.conceded)');
    check(lc === '[1]', 'a concede is listed in RTS_LOCAL.conceded (' + lc + ')');
    await go(base + '?map=random:canyon:42');
    st = await waitState();

    // The Map menu: random, dry lakes, mirrored, seed 77.
    await evalJs(`document.getElementById('map-button').click(); 1`);
    await sleep(200);
    const menu = await evalJs(`!!document.getElementById('map-menu')`);
    check(menu, 'the Map button opens the map menu');
    await shot('modes-2-map-menu.png');
    await evalJs(`(() => { window.confirm = () => true;
      document.querySelector('#map-menu input[value=random]').checked = true;
      document.getElementById('mm-style').value = 'lakes';
      document.getElementById('mm-sym').value = 'mirror';
      const s = document.getElementById('mm-seed'); s.value = '77'; s.dispatchEvent(new Event('input'));
      return 1; })()`);
    const link = await evalJs(`document.getElementById('mm-link').textContent`);
    check(/\?map=random:lakes:77:mirror&ai=[1-3]$/.test(link), 'the menu shows a link to the map, with the skill (' + link + ')');
    await evalJs(`document.getElementById('mm-start').click(); 1`);
    await sleep(800);
    st = await waitState((s) => s.spec !== 'random:canyon:42:rot');
    if (real) {
      check(st && st.map === 'random:lakes:77:mirror' && st.seed === 77,
        'Start match plays the chosen map (' + (st && st.map) + ')');
      const url = await evalJs('location.search');
      check(!/map=/.test(url), 'the one-off ?map= is gone from the address (' + url + ')');
      // New match: the next seed, the same choice.
      await evalJs(`(() => { window.confirm = () => true;
        [...document.querySelectorAll('#top button')].find((x) => x.textContent === 'New match').click(); return 1; })()`);
      await sleep(800);
      st = await waitState((s) => s.seed === 78);
      check(st && st.map === 'random:lakes:78:mirror', 'New match: the next random map (' + (st && st.map) + ')');
      await shot('modes-3-new-random.png');
      // Back to the hand-made map; the choice is remembered.
      await evalJs(`document.getElementById('map-button').click(); 1`);
      await sleep(200);
      await evalJs(`(() => { window.confirm = () => true;
        document.querySelector('#map-menu input[value=skirmish]').checked = true;
        document.getElementById('mm-start').click(); return 1; })()`);
      await sleep(800);
      st = await waitState((s) => s.spec === '');
      check(st && st.map === 'skirmish_01.txt' && st.w === 64, 'Skirmish: the hand-made map again (' + (st && st.map) + ')');

      // Title-screen hooks: tutorials() and startMatch().
      const tl = await evalJs('RTS_LOCAL.tutorials()');
      check(Array.isArray(tl) && tl.length >= 7 && tl.every((m) => m.id && m.title && m.blurb && typeof m.done === 'boolean' &&
          m.arc === (/^campaign_([1-5])$/.test(m.id) ? 1 : /^campaign_/.test(m.id) ? 2 : 0)),
        'RTS_LOCAL.tutorials() lists the missions (' + (tl && tl.length) + ')');
      const cd = await evalJs(`(() => { const keep = localStorage.getItem('rts.done');
        const all = {}; RTS_LOCAL.tutorials().forEach((m) => { if (/^campaign_/.test(m.id)) all[m.id] = 1; });
        localStorage.setItem('rts.done', JSON.stringify(all)); const yes = RTS_LOCAL.campaignDone();
        delete all.campaign_5; localStorage.setItem('rts.done', JSON.stringify(all)); const no = RTS_LOCAL.campaignDone();
        if (keep === null) localStorage.removeItem('rts.done'); else localStorage.setItem('rts.done', keep);
        return { yes, no, n: Object.keys(all).length + 1, endHow: RTS_LOCAL.endHow }; })()`);
      check(cd.yes === true && cd.no === false && cd.n === 10 && cd.endHow === '',
        'campaignDone() needs the first arc (missions 1-5) won (' + JSON.stringify(cd) + ')');
      // The mission end card's buttons (Bill r5: the last mission of an
      // arc, with no next mission, showed a stray "Begin the next story"
      // between two buttons). Each case: the button ids in order, the
      // primary one, the next button's text, and no loose text.
      const mbs = await evalJs(`(() => {
        const one = (o) => { const d = document.createElement('div'); d.innerHTML = RtsViewer.missionButtons(o).btns;
          const loose = Array.prototype.some.call(d.childNodes, (n) => n.nodeType === 3 && n.textContent.trim());
          const nx = d.querySelector('#ec-next');
          return [Array.prototype.map.call(d.querySelectorAll('button'), (b) => b.id).join(' '),
            (d.querySelector('.primary') || {}).id || '', nx ? nx.textContent : '', loose].join('|'); };
        const m10 = { id: 'campaign_10', tut: false, next: '', nextLabel: '' };
        const m5 = { id: 'campaign_5', tut: false, next: 'campaign_6', nextLabel: 'Next mission' };
        return [
          one({ mi: m10, won: true, canStart: true, arcEnd: true, arcDone: false }),
          one({ mi: m10, won: true, canStart: true, arcEnd: true, arcDone: true }),
          one({ mi: m5, won: true, canStart: true, arcEnd: true, arcDone: true }),
          one({ mi: m5, won: true, canStart: true, arcEnd: false }),
          one({ mi: m5, won: false, canStart: true, arcEnd: false })]; })()`);
      check(JSON.stringify(mbs) === JSON.stringify([
        'ec-again ec-title|ec-again||false',
        'ec-story ec-again ec-title|ec-story||false',
        'ec-story ec-next ec-again ec-title|ec-story|Begin the next story|false',
        'ec-next ec-again ec-title|ec-next|Next mission|false',
        'ec-again ec-title|ec-again||false']),
        'mission end card buttons: no stray next-story label without a next mission (' + JSON.stringify(mbs) + ')');
      const bad = await evalJs(`RTS_LOCAL.startMatch({ kind: 'tutorial', mission: 'nope' })`);
      check(bad === false, 'startMatch refuses an unknown mission');
      await evalJs(`setTimeout(() => RTS_LOCAL.startMatch({ kind: 'tutorial', mission: 'tutorial_1' }), 0); 1`);
      await sleep(800);
      st = await waitState((s) => s.map === 'tutorial_1.txt');
      check(st && st.map === 'tutorial_1.txt' && /Tutorial 1/.test(st.button),
        'startMatch: tutorial 1 starts without asking (' + (st && st.map) + ', ' + (st && st.button) + ')');
      let story = null;
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        story = await evalJs(`({ title: RTS_LOCAL.storyTitle, log: RTS_LOCAL.storyLog.slice(),
          objs: RTS_LOCAL.objectives, marks: RTS_LOCAL.marks,
          box: (document.getElementById('story-objectives') || {}).textContent || '',
          shown: !!document.getElementById('story-objectives') && !document.getElementById('story-objectives').hidden,
          flag: document.querySelectorAll('.story-mark').length,
          goal: !document.getElementById('goal').hidden })`);
        if (story.log.length >= 2 && story.objs.length) break;
      }
      check(story.title === 'Tutorial 1: First steps' && story.shown && /Walk your Salvager to the flag/.test(story.box),
        'the mission title and objective show, with display names (' + story.box + ')');
      check(story.log.length >= 2 && /Salvager/.test(story.log[0]) && !/\{/.test(story.log.join(' ')),
        'mission messages show, {keys} replaced (' + story.log[0] + ')');
      const fm = story.marks.filter((m) => m.id === 'flag1')[0];
      check(fm && fm.x === 19 && fm.y === 13 && fm.text && story.flag === 1, 'the flag marker is on the map, and in RTS_LOCAL.marks (' + JSON.stringify(story.marks) + ')');
      // The opening flag frames the HQ (centre 4.5,13.5) and the flag
      // (19.5,13.5) together (Bill CHECK 22; RtsViewer.frameFlag, which
      // also keeps them clear of the objectives box, Peggy). The glide
      // takes 0.9 s: poll until both are on the map and clear of the box.
      const VIS = `(() => { const m = document.getElementById('map').getBoundingClientRect();
        const ob = document.getElementById('story-objectives'), o = ob && !ob.hidden ? ob.getBoundingClientRect() : null;
        const inView = (p) => p.x > m.left + 8 && p.x < m.right - 8 && p.y > m.top + 8 && p.y < m.bottom - 8 &&
          !(o && p.x < o.right && p.y < o.bottom);
        const hq = RtsViewer.toPage(4.5 * 256, 13.5 * 256), fl = RtsViewer.toPage(19.5 * 256, 13.5 * 256);
        return { hq: inView(hq), flag: inView(fl) }; })()`;
      let hooks = null, vis = null;
      for (const w0 = Date.now(); Date.now() - w0 < 5000;) {
        hooks = await evalJs('({ next: RTS_LOCAL.nextMission, end: RTS_LOCAL.missionEnd, cam: RtsViewer.state().cam })');
        vis = await evalJs(VIS);
        if (vis.hq && vis.flag) break;
        await sleep(100);
      }
      check(hooks.next === 'tutorial_2' && hooks.end === null, 'nextMission and missionEnd (' + JSON.stringify(hooks) + ')');
      check(vis.hq && vis.flag, 'the camera frames the HQ and the opening flag, clear of the objectives box (' +
        JSON.stringify(vis) + ' ' + JSON.stringify(hooks.cam) + ')');
      const onView = await evalJs(`(() => { const r = document.getElementById('map').getBoundingClientRect();
        const p = RtsViewer.toPage(19.5 * 256, 13.5 * 256), h = RtsViewer.toPage(4.5 * 256, 13.5 * 256);
        const inside = (q) => q.x > r.left + 40 && q.x < r.right - 40 && q.y > r.top + 40 && q.y < r.bottom - 40;
        return inside(p) && inside(h); })()`);
      check(onView, 'the flag and the HQ are both well inside the view');
      check(!story.goal, 'the skirmish goal box is hidden in a mission');
      await shot('modes-4-tutorial.png');
      // Walk the worker to the flag: the objective completes.
      await evalJs(`(() => { const s = RtsViewer.state(), r = s.rep, f = r.frames[r.frames.length - 1];
        let id = 0; f.ents.forEach((e) => { if (e.owner === 1 && r.kinds[e.kind].key === 'worker') id = e.id; });
        RTS_LOCAL.post('cmd', { type: 'move', units: [id], x: 19, y: 13 }); return id; })()`);
      let done = null;
      for (let i = 0; i < 80 && !done; i++) {
        await sleep(250);
        done = await evalJs(`RTS_LOCAL.objectives.some((o) => o.id === 'walk' && o.state === 1) ? RTS_LOCAL.objectives : null`);
      }
      check(!!done, 'walking to the flag completes the objective (' + JSON.stringify(done) + ')');
      await sleep(600);
      const sp = await evalJs('RTS_LOCAL.spawned.slice()');
      check(sp.length === 2, 'the two salvagers the mission sends are listed as spawned (' + JSON.stringify(sp) + ')');
      await sleep(400);
      await shot('modes-5-tutorial-done.png');
      const badStyle = await evalJs(`RTS_LOCAL.startMatch({ kind: 'random', aiStyle: 'dancer' })`);
      check(badStyle === false, 'startMatch refuses an unknown AI personality');
      await evalJs(`setTimeout(() => RTS_LOCAL.startMatch({ kind: 'random', style: 'basin', sym: 'rot', seed: 5, ai: 'hard', aiStyle: 'turtle', mopUp: true }), 0); 1`);
      await sleep(800);
      st = await waitState((s) => s.map === 'random:basin:5:rot');
      check(st && st.map === 'random:basin:5:rot', 'startMatch: a random map (' + (st && st.map) + ')');
      const ai = await evalJs('({ level: RTS_LOCAL.ai, meta: RtsViewer.state().rep.meta.ai, button: document.getElementById("map-button").textContent })');
      check(ai.level === 3 && ai.meta === 3 && /Hard AI/.test(ai.button),
        'startMatch: a hard AI, in the replay header too (' + JSON.stringify(ai) + ')');
      // AI personality (SRS-AI-008): the one asked for, named for the view.
      const sty = await evalJs('({ s: RTS_LOCAL.aiStyle, asked: RTS_LOCAL.aiStyles, meta: RtsViewer.state().rep.meta.style })');
      check(sty.s[2] && sty.s[2].id === 'turtle' && sty.s[2].name === 'Wall-keepers' &&
        sty.s[2].text.length > 20 && sty.asked === 'turtle' && sty.meta === 'turtle',
        'startMatch: a chosen AI personality, named in RTS_LOCAL.aiStyle (' + JSON.stringify(sty) + ')');
      // Mop-up (opt-in): remembered, and in the replay's meta line.
      const mop = await evalJs('({ on: RTS_LOCAL.mopUp, meta: RtsViewer.state().rep.meta.mopup })');
      check(mop.on === true && mop.meta === 1, 'startMatch: mop-up on, meta mopup=1 (' + JSON.stringify(mop) + ')');
      // Attack-move by name (Bill round 5): the unit walks with order 6.
      const amId = await evalJs(`(() => { const r = RtsViewer.state().rep, f = r.frames[r.frames.length - 1];
        let id = 0; f.ents.forEach((e) => { if (e.owner === 1 && r.kinds[e.kind].cat === 'u' && !id) id = e.id; });
        RTS_LOCAL.post('cmd', { type: 'attackmove', units: [id], x: 30, y: 30 }); return id; })()`);
      let am = null;
      for (let i = 0; i < 40 && !am; i++) {
        await sleep(150);
        am = await evalJs(`(() => { const r = RtsViewer.state().rep, f = r.frames[r.frames.length - 1];
          const e = f.ents.get(${amId}); return e && e.order === 6 ? { order: e.order, ox: e.ox, oy: e.oy } : null; })()`);
      }
      check(amId > 0 && am && am.ox === 30 && am.oy === 30,
        'an attack-move posted by name walks with order 6 (' + amId + ', ' + JSON.stringify(am) + ')');
      // Free-for-all: 4 players, each computer player its own skill.
      const badFfa = await evalJs(`RTS_LOCAL.startMatch({ kind: 'random', players: 5 })`);
      check(badFfa === false, 'startMatch refuses 5 players');
      await evalJs(`setTimeout(() => RTS_LOCAL.startMatch({ kind: 'random', style: 'canyon', seed: 9, players: 4, ais: ['hard', 'easy', 'normal'], mopUp: false }), 0); 1`);
      await sleep(800);
      st = await waitState((s) => s.map === 'random:canyon:9:ffa4');
      check(st && st.map === 'random:canyon:9:ffa4', 'startMatch: a 4-player free-for-all map (' + (st && st.map) + ')');
      let ffa = null;
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        ffa = await evalJs(`(() => { const r = RtsViewer.state().rep, f = r && r.frames[r.frames.length - 1];
          return { players: r && r.meta.players, ai: r && r.meta.ai, n: RTS_LOCAL.players,
            owners: f ? [...new Set([...f.ents.values()].map((e) => e.owner).filter((o) => o > 0))].sort() : [],
            button: document.getElementById('map-button').textContent }; })()`);
        if (ffa.owners.length >= 4) break;
      }
      check(ffa.players === 4 && ffa.ai === '3,1,2' && ffa.n === 4 && ffa.owners.join() === '1,2,3,4' &&
        /4-player free-for-all \(Hard, Easy, Normal\)/.test(ffa.button),
        'a free-for-all: four sides on the map, skills in the replay header (' + JSON.stringify(ffa) + ')');
      // No personality asked for: hard and easy get the seed's pick,
      // normal none.
      const ffaSty = await evalJs('({ s: RTS_LOCAL.aiStyle, asked: RTS_LOCAL.aiStyles })');
      check(ffaSty.asked === '' && ['rusher', 'boomer', 'turtle'].indexOf(ffaSty.s[2] && ffaSty.s[2].id) >= 0 &&
        ['rusher', 'boomer', 'turtle'].indexOf(ffaSty.s[3] && ffaSty.s[3].id) >= 0 && !ffaSty.s[4],
        'a free-for-all: the seed picks easy and hard personalities, normal has none (' + JSON.stringify(ffaSty) + ')');
      await shot('modes-5b-ffa.png');
      // The Map menu shows the rows for players 3 and 4.
      await evalJs(`document.getElementById('map-button').click(); 1`);
      await sleep(200);
      const menu = await evalJs(`({ players: document.getElementById('mm-players').value,
        sym: document.getElementById('mm-sym-row').hidden, a4: document.getElementById('mm-ai4-row').hidden,
        a3: document.getElementById('mm-ai3').value })`);
      const tip = await evalJs('document.getElementById("map-button").title');
      check(/4-player free-for-all/.test(tip), 'the Map button has its full label as a tooltip (' + tip + ')');
      check(menu.players === '4' && menu.sym === true && menu.a4 === false && menu.a3 === '1',
        'the Map menu shows the free-for-all (' + JSON.stringify(menu) + ')');
      await evalJs(`document.getElementById('map-menu').remove(); 1`);
      // Campaign mission 1: its story starts, and the storm chip is quiet.
      await evalJs(`localStorage.setItem('rts.done', JSON.stringify({ tutorial_1: 1, campaign_2: 1 })); 1`);
      await evalJs(`setTimeout(() => RTS_LOCAL.startMatch({ kind: 'tutorial', mission: 'campaign_1' }), 0); 1`);
      await sleep(800);
      st = await waitState((s) => s.map === 'campaign_1.txt');
      let camp = null;
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        camp = await evalJs(`({ title: RTS_LOCAL.storyTitle, objs: RTS_LOCAL.objectives.map((o) => o.id),
          marks: RTS_LOCAL.marks, storm: RTS_LOCAL.storm, ai: RtsViewer.state().rep.meta.ai })`);
        if (camp.objs.length) break;
      }
      check(camp.title === 'Mission 1: The Dry Season' && camp.objs[0] === 'hollow' &&
        camp.marks.some((m) => m.id === 'hollow') && camp.storm === 'off',
        'campaign mission 1 starts with its story (' + JSON.stringify(camp) + ')');
      await shot('modes-6-campaign.png');
      // A concede ends the mission: the end card gets a plain loss line,
      // not the briefing it last said.
      await evalJs("RTS_LOCAL.post('cmd', { type: 'concede' }); 1");
      let me = null;
      for (let i = 0; i < 20 && !me; i++) { await sleep(250); me = await evalJs('RTS_LOCAL.missionEnd'); }
      check(me && me.won === false && /^Mission failed/.test(me.text),
        'a conceded mission ends on a loss line (' + JSON.stringify(me) + ')');
      const fl = await evalJs('RTS_LOCAL.flags');
      check(fl === 'won_tutorial_1,won_campaign_2', 'won missions go to the next mission as flags (' + fl + ')');
      // The real carry-over chain (Hank, after Bill's playtest): win
      // mission 1 in the page with the scripted plan from
      // campaign_1_winnable (seed 1, its commands at their ticks, clock
      // flat out), then mission 2 brings the veterans. No hand-made
      // rts.done. RTS_M1_SCRIPT names the plan (tools/test_web_smoke.sh).
      const planFile = process.env.RTS_M1_SCRIPT;
      if (planFile && require('fs').existsSync(planFile)) {
        const plan = require('fs').readFileSync(planFile, 'utf8');
        await evalJs(`localStorage.removeItem('rts.done'); RTS_LOCAL.testScript(${JSON.stringify(plan)}, true); 1`);
        await evalJs(`setTimeout(() => RTS_LOCAL.startMatch({ kind: 'tutorial', mission: 'campaign_1', seed: 1 }), 0); 1`);
        await sleep(800);
        st = await waitState((s) => s.map === 'campaign_1.txt');
        let end = null;
        for (let i = 0; i < 240 && !end; i++) { await sleep(500); end = await evalJs('RTS_LOCAL.missionEnd'); }
        const done = await evalJs(`localStorage.getItem('rts.done')`);
        check(end && end.won === true && /^\{"campaign_1":1\}$/.test(done || ''),
          'the scripted plan wins mission 1 in the page, and it is remembered (' +
          JSON.stringify(end) + ', ' + done + ')');
        await shot('modes-6b-mission1-won.png');
        // After the win the Map menu offers the next mission (Bill CHECK 14).
        await evalJs(`document.getElementById('map-button').click(); 1`);
        await sleep(200);
        const nextPick = await evalJs(`(document.getElementById('mm-mission') || {}).value`);
        check(nextPick === 'campaign_2', 'after the win the Map menu offers mission 2 (' + nextPick + ')');
        await evalJs(`(document.getElementById('map-menu') || { remove() {} }).remove(); 1`);
        await evalJs(`setTimeout(() => RTS_LOCAL.startMatch({ kind: 'tutorial', mission: 'campaign_2' }), 0); 1`);
        await sleep(800);
        st = await waitState((s) => s.map === 'campaign_2.txt');
        let m2 = null;
        for (let i = 0; i < 40; i++) {
          await sleep(250);
          m2 = await evalJs(`({ flags: RTS_LOCAL.flags, log: RTS_LOCAL.storyLog.slice(),
            box: (document.getElementById('story-objectives') || {}).textContent || '' })`);
          if (m2.log.some((l) => /Veterans/.test(l))) break;
        }
        check(m2.flags === 'won_campaign_1' && m2.log.some((l) => /Veterans of the Green Hollow/.test(l)),
          'mission 2 then brings the veterans (' + m2.flags + ', ' + m2.log.length + ' lines)');
        check(/8 minutes \([78]:\d\d left\)/.test(m2.box) && !/\{/.test(m2.box),
          'the hold objective counts down (' + m2.box + ')');
      } else {
        console.log('  (no RTS_M1_SCRIPT: the mission 1 -> 2 chain is not checked)');
      }
      // Today's map: a link that everyone shares.
      const daily = await evalJs('RTS_LOCAL.dailyMap()');
      check(daily && /^random:(basin|canyon|lakes):20\d{6}:(rot|mirror)$/.test(daily.spec),
        'dailyMap() names a dated random map (' + JSON.stringify(daily) + ')');
      await evalJs(`setTimeout(() => RTS_LOCAL.startMatch({ kind: 'daily' }), 0); 1`);
      await sleep(800);
      st = await waitState((s) => s.map === daily.spec);
      check(st && st.map === daily.spec && /Today/.test(st.button),
        'startMatch daily: the map of the day (' + (st && st.map) + ', ' + (st && st.button) + ')');
      check((await evalJs('RTS_LOCAL.mapMod')) === null, "today's map has no twist (mapMod null)");
      // The daily challenge: the same map with a twist (the replay
      // checks below then run on it, so a modified spec round-trips).
      const dc = await evalJs('RTS_LOCAL.dailyChallenge()');
      check(dc && dc.spec.indexOf(daily.spec + ':') === 0 && dc.mod && dc.mod.id && dc.mod.name && dc.mod.text,
        'dailyChallenge() is today\'s map with a twist (' + JSON.stringify(dc) + ')');
      await evalJs(`setTimeout(() => RTS_LOCAL.startMatch({ kind: 'challenge' }), 0); 1`);
      await sleep(800);
      st = await waitState((s) => s.map === dc.spec);
      const mm = await evalJs('RTS_LOCAL.mapMod');
      check(st && st.map === dc.spec && /challenge/.test(st.button) && mm && mm.id === dc.mod.id,
        'startMatch challenge: the twisted map (' + (st && st.map) + ', ' + (st && st.button) + ', ' +
        JSON.stringify(mm) + ')');

      // Commands-only replays: Download saves RTSC; it expands back in
      // full here and on the Replays page; an edited copy is refused.
      await sleep(2000);
      const rt = await evalAsync(`new Promise((done) => RTS_LOCAL.compact((c) =>
        RTS_LOCAL.expand(c, (full, err) => {
          const bad = c.replace(/(F \\d+ )[0-9a-f]{16}\\n$/, '$10000000000000000\\n');
          RTS_LOCAL.expand(bad, (full2, err2) => done({ c, n: c.length, full: full.slice(0, 7),
            fullLen: full.length, err, err2 })); })))`);
      check(rt && /^RTSC 1\n/.test(rt.c) && rt.n < 4000 && rt.full === 'RTSR 1\n' && rt.fullLen > 20 * rt.n && !rt.err,
        'compact() saves a small RTSC that expand() re-runs in full (' + (rt && rt.n) + ' -> ' + (rt && rt.fullLen) + ' bytes ' + (rt && rt.err) + ')');
      check(rt && /MISMATCH/.test(rt.err2), 'an edited RTSC is refused (' + (rt && rt.err2) + ')');
      // Concede first: leaving a running match asks (and Chrome blocks
      // that prompt without a click, and logs it).
      await evalJs("RTS_LOCAL.post('cmd', { type: 'concede' }); 1");
      await sleep(1500);
      await go(base + 'replays.html');
      await sleep(500);
      const rp = await evalAsync(`new Promise((done) => {
        const c = ${JSON.stringify(rt ? rt.c : '')};
        if (!window.RTS_REPLAY) { done({ none: true }); return; }
        RTS_REPLAY.expand(c, (err, full) => done({ compact: RTS_REPLAY.isCompact(c), err, head: full.slice(0, 7),
          accept: document.getElementById('file').accept }));
      })`);
      check(rp && rp.compact && !rp.err && rp.head === 'RTSR 1\n' && /\.rtsc/.test(rp.accept),
        'the Replays page expands an RTSC file and its Open file takes .rtsc (' + JSON.stringify(rp) + ')');
      // Bill S2: a file claiming tick 2000000000 is refused at once, and
      // cancel() stops a running expand (the next one still works).
      const s2 = await evalAsync(`new Promise((done) => {
        const c = ${JSON.stringify(rt ? rt.c : '')};
        const huge = c.replace(/\\nend [^\\n]*\\n?$/, '\\n').replace(/F \\d+ ([0-9a-f]{16})\\n$/, 'F 2000000000 $1\\n');
        const t0 = Date.now();
        RTS_REPLAY.expand(huge, (err) => {
          const ms = Date.now() - t0;
          RTS_REPLAY.expand(c, (err2) => {
            const busy = RTS_REPLAY.busy();
            RTS_REPLAY.expand(c, (err3, full3) => done({ err, ms, err2, busy, err3, head3: full3.slice(0, 7) }));
          });
          RTS_REPLAY.cancel();
        });
      })`);
      check(s2 && /over 4 hours/.test(s2.err) && s2.ms < 5000 && s2.err2 === 'cancelled' && !s2.busy &&
        !s2.err3 && s2.head3 === 'RTSR 1\n',
        'an RTSC claiming tick 2000000000 is refused, and cancel() stops an expand (' + JSON.stringify(s2) + ')');
      // Bill S3: the pages run under web.config's CSP and nosniff (the
      // test server sends them; a blocked script, worker or wasm would
      // also show as a console error below).
      const hd = await evalAsync(`fetch('index.html').then((r) => ({
        csp: r.headers.get('content-security-policy') || '', nosniff: r.headers.get('x-content-type-options') }))`);
      check(hd && /frame-ancestors 'self'/.test(hd.csp) && /script-src 'self' 'wasm-unsafe-eval'/.test(hd.csp) &&
        hd.nosniff === 'nosniff', 'the site sends its CSP and nosniff (' + JSON.stringify(hd) + ')');
    }
  } catch (e) {
    check(false, e.message);
  } finally {
    if (B) {
      check(B.errors.length === 0, 'no uncaught page errors' + (B.errors.length ? ': ' + B.errors[0] : ''));
      check(B.consoleErrors.length === 0, 'no console errors' + (B.consoleErrors.length ? ': ' + B.consoleErrors.join(' | ') : ''));
      await B.close();
    }
    console.log(check.fails() ? 'modes smoke: FAIL (' + check.fails() + ')' : 'modes smoke: all passed');
    process.exit(check.fails() ? 1 : 0);
  }
})();
