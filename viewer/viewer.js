// Salvage Basin replay viewer and live client. Plain browser JS, no
// build step, works from file:// (samples come in through samples.js).
// When served by tools/live_server.js over http it switches to live
// play: player 1 against the built-in AI.
(function () {
  'use strict';
  var R = window.RtsReplay;

  // ---------------------------------------------------------------- state
  var rep = null;           // parsed replay (or the live stream so far)
  var parser = null;        // live: the incremental parser
  var live = false;
  var playing = false;
  var speed = 4;
  var headTick = 0;         // play head, in ticks (fractional)
  var lastTime = 0;
  var fogView = 0;          // 0 all, else player
  var selected = [];        // entity ids
  var placing = -1;         // live: building kind being placed
  var amove = false;        // live: A pressed, the next left-click attack-moves
  var mouse = { x: 0, y: 0, in: false };
  var drag = null;          // live: {x0, y0, x1, y1} in canvas px
  var view = { tile: 8, dpr: 1 };
  // Look and feel (Boomhauer, 2026-12-10): the camera projection
  // (proj.js), the procedural art (art.js), the juice (fx.js) and the
  // sound (sfx.js) are separate files; this one decides what to draw.
  var Art = window.RtsArt, Fx = window.RtsFx, Sfx = window.RtsSfx;
  var proj = new window.RtsProj.Proj();
  var fx = new Fx.Fx();
  var terrain = null;        // Art.buildTerrain result
  var fogCanvas = null;      // one pixel per tile, smoothed when drawn
  var animT = 0;             // seconds of wall time, for animation
  var drawDt = 0;            // seconds since the last drawn frame
  var observedIdx = -1;      // last frame index fx has looked at
  var nodeMax = new Map();   // node id -> largest amount seen (for frac)
  var hoverId = 0;           // entity under the mouse
  var pings = [];            // minimap pings: { x, y, t, col }
  var opts = { day: true, tilt: false, life: true, fx: 'auto', cb: false, big: false, text: 1, motion: 'auto' };
  try {
    opts.day = localStorage.getItem('rts.day') !== '0';
    opts.fx = localStorage.getItem('rts.fx') || 'auto';     // 'auto' | 'full' | 'low'
    opts.cb = localStorage.getItem('rts.cb') === '1';       // colour-blind team colours
    opts.big = localStorage.getItem('rts.big') === '1';     // large text
    // Text size 1 normal, 2 large (the old Large text), 3 larger.
    opts.text = +localStorage.getItem('rts.text') || (opts.big ? 2 : 1);
    if (!(opts.text >= 1 && opts.text <= 3)) opts.text = 1;
    opts.big = opts.text > 1;
    // Reduce motion: 'auto' follows the system's prefers-reduced-motion,
    // 'on' and 'off' are the View menu's choice.
    opts.motion = localStorage.getItem('rts.motion') || 'auto';
    opts.life = localStorage.getItem('rts.life') !== '0';
    opts.tilt = localStorage.getItem('rts.tilt') === '1';
  } catch (e) { /* no storage */ }

  var COLORS = {
    p: [null, '#c8553d', '#3f7cac', '#a7c04a', '#5e2a7e', '#d4a017', '#1abc9c', '#e67e22', '#7f8c8d'],
    res: ['#4aa3d8', '#a8714a', '#f4f1ea', '#7aa33c'],
    resDark: ['#1f5f86', '#4a2c18', '#a89f8f', '#3e5c18'],
    unexplored: '#140f0b',
    outline: '#1b140e'
  };
  // Team colours: the usual set, and one that colour-blind players can
  // tell apart (orange, sky blue, bluish green, reddish purple: a
  // well-known colour-blind-safe set). The page's --p1..--p4 follow.
  var TEAM_STD = COLORS.p.slice();
  var TEAM_CB = [null, '#e69f00', '#56b4e9', '#009e73', '#cc79a7', '#f0e442', '#0072b2', '#d55e00', '#999999'];
  var TEAM_WORD_STD = [null, 'red', 'blue', 'green', 'purple'], TEAM_WORD_CB = [null, 'orange', 'sky blue', 'green', 'pink'];
  // Civilians (M7's "Field folk"): a side a mission names as folk is
  // not an enemy, so it wears a plain undyed cream instead of a team
  // colour, the pointer does not offer to attack it and a right-click
  // on it walks there. Hook for later: RTS_LOCAL.civilSides ({ 3: 1 }).
  var CIVIL_COL = '#e4dcc8';
  function civil(p) {
    if (!(p > 1) || !rep) return false;
    var L = window.RTS_LOCAL;
    // The engine says first (Dale's RTS_LOCAL.civilSides, [3] in M7;
    // "pcivil <p>" in a replay's header); else a folk-like name.
    if (live && L && Array.isArray(L.civilSides)) return L.civilSides.indexOf(p) >= 0;
    if (rep.pcivil && rep.pcivil.length) return rep.pcivil.indexOf(p) >= 0;
    // An older build's replay (no pcivil lines): go by the name.
    return /\b(folk|families|villagers)\b/i.test(pName(p));
  }
  function teamWord(p) { return (opts.cb ? TEAM_WORD_CB : TEAM_WORD_STD)[p] || ''; }
  function applyTeamColours() {
    var src = opts.cb ? TEAM_CB : TEAM_STD;
    for (var i = 1; i < src.length; i++) COLORS.p[i] = civil(i) ? CIVIL_COL : src[i];
    for (var j = 1; j <= 4; j++) document.documentElement.style.setProperty('--p' + j, COLORS.p[j]);
    document.documentElement.classList.toggle('big-ui', opts.big);
    document.documentElement.classList.toggle('bigger-ui', opts.text === 3);
    document.documentElement.classList.toggle('calm-ui', motionPref());
    hudKey = '';  // redraw the panels
    if (rep) buildLegend();
    viewMenuState();
  }
  // Effects: 'auto' turns the heavy ones down by itself when frames run
  // slow for a few seconds (software rendering, an old laptop); the
  // View menu forces them on or off.
  var autoLow = false, slowFor = 0, dtAvg = 1 / 60;
  // Reduced motion: no camera shake, sways, turning boards, flashes or
  // card animations; camera glides become cuts.
  function motionPref() {
    if (opts.motion === 'on') return true;
    if (opts.motion === 'off') return false;
    return !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  }
  function lowFx() { return opts.fx === 'low' || (opts.fx === 'auto' && autoLow); }
  function watchSpeed(dt) {
    if (opts.fx !== 'auto' || autoLow || !dt) return;
    if (navigator.webdriver || /HeadlessChrome/.test(navigator.userAgent)) return;  // tests stay full
    if (document.hidden || titleOpen) { slowFor = 0; return; }
    dtAvg += (dt - dtAvg) * 0.1;
    slowFor = dtAvg > 1 / 24 ? slowFor + dt : 0;
    if (slowFor > 5) {
      autoLow = true;
      toast('Effects turned down to keep the game smooth (View menu: Reduce effects)', 'info');
      viewMenuState();
    }
  }

  var $ = function (id) { return document.getElementById(id); };
  var canvas = $('map'), ctx = canvas.getContext('2d');

  // ------------------------------------------------------------- loading
  function showMsg(text, working) {
    var m = $('msg');
    m.textContent = text;
    m.hidden = !text;
    m.classList.toggle('working', !!(text && working));
  }

  // Short messages over the map (failed commands, units that gave up).
  // The same text again within a few seconds refreshes the old message
  // instead of stacking a copy.
  var toastList = [];
  // Toasts sit above a mission's story lines (Dale's #story-log, at the
  // bottom middle too): M10's raid line and its "Raiders at your camp"
  // toast came at once, and the toast (J to jump) was hidden behind it.
  var toastLift = -1;
  function placeToasts() {
    var box = $('toasts'), sl = $('story-log');
    if (!box) return;
    var h = sl && !sl.hidden && sl.offsetParent ? sl.offsetHeight : 0;
    var b = h > 0 ? 14 + h + 8 : 16;
    if (b !== toastLift) { toastLift = b; box.style.bottom = b + 'px'; }
  }
  // A toast; the same text again while it is up adds to its count
  // ("(x3)") instead of stacking (round 3, Peggy N3). n: how many at once.
  function toast(text, kind, n, onClick) {
    var box = $('toasts'), now = Date.now();
    n = n || 1;
    placeToasts();
    var old = toastList.filter(function (t) { return t.text === text; })[0];
    if (old) {
      old.count += n;
      old.el.textContent = text + ' (x' + old.count + ')';
      old.until = now + 4000;
      old.el.classList.remove('fade');
      return;
    }
    if (kind === 'alert') Sfx.play('alert');
    else if (!kind) Sfx.play('deny', 0.7);
    var el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = n > 1 ? text + ' (x' + n + ')' : text;
    if (onClick) {
      el.classList.add('go');
      el.title = 'Click or press J to look';
      el.appendChild(Object.assign(document.createElement('kbd'), { textContent: 'J' }));
      el.onclick = onClick;
    }
    box.appendChild(el);
    toastList.push({ text: text, el: el, until: now + 4000, count: n });
    while (toastList.length > 4) toastList.shift().el.remove();
  }
  function ageToasts() {
    var now = Date.now();
    toastList = toastList.filter(function (t) {
      if (now > t.until + 400) { t.el.remove(); return false; }
      if (now > t.until) t.el.classList.add('fade');
      return true;
    });
  }

  function loadText(text, label) {
    try {
      rep = R.parse(text);
    } catch (e) {
      showMsg('Could not read ' + label + ': ' + e.message);
      return;
    }
    showMsg('');
    if (rep.warnings.length) {
      toast(label + ': ' + rep.warnings.length + ' warning(s); first: ' + rep.warnings[0]);
      if (window.console) console.warn(rep.warnings.join('\n'));
    }
    selected = [];
    cam.zoom = 1;
    cam.cx = null;
    headTick = rep.frames[0].tick;
    setupReplay();
    playing = true;
    $('play').textContent = 'Pause';
    showGoal();
  }

  function setupReplay() {
    var last = rep.frames[rep.frames.length - 1].tick;
    $('scrub').max = String(last);
    $('scrub').value = String(Math.floor(headTick));
    buildTerrain();
    fx.reset();
    observedIdx = -1;
    nodeMax = new Map();
    resize();
    updateBuildPanel();
    buildLegend();
    // The Fog menu lists every player (3-4 in a free-for-all).
    var fsel = $('fog'), np = rep.meta.players || 2;
    for (var p = 3; p <= np; p++) {
      if (fsel.querySelector('option[value="' + p + '"]')) continue;
      var o = document.createElement('option');
      o.value = String(p);
      o.textContent = pName(p) + ' view';
      fsel.appendChild(o);
    }
    syncFogMenu();
    if ($('summary-btn')) $('summary-btn').hidden = live || !rep.end;
  }
  // Live play shows only your own view (Bill CHECK 8: "All" or another
  // player's view against the computer is a one-click map hack). The
  // full menu comes back once the match is over, or once you are out of
  // a free-for-all and watching.
  function syncFogMenu() {
    var fsel = $('fog'), lock = live && !(rep && rep.end) && !watching;
    Array.prototype.forEach.call(fsel.options, function (o) {
      var mine = o.value === '1';
      o.hidden = lock && !mine;
      o.disabled = lock && !mine;
    });
    fsel.title = lock ? 'In a match you see what your side sees; the other views open when it ends' : '';
    if (lock && fogView !== 1) { fogView = 1; fsel.value = '1'; }
  }

  // Map key: the four resource symbols (drawn by art.js, so they match
  // the map) with their names, and the player colours.
  function iconURL(kindIndex) {
    return Art.resourceIcon(rep.kinds[kindIndex].resource, 44);
  }
  // Side names can arrive after the legend and the Fog menu were built
  // (the mission's first story block): rename them when they change.
  var namesKey = '';
  function namesCheck() {
    var np = rep.meta.players || 2, k = '';
    for (var p = 2; p <= np; p++) k += pName(p) + '|';
    if (k === namesKey) return;
    namesKey = k;
    applyTeamColours();
    for (var q = 2; q <= np; q++) {
      var o = $('fog').querySelector('option[value="' + q + '"]');
      if (o) o.textContent = pName(q) + ' view';
    }
  }
  function buildLegend() {
    var html = '', seen = {};
    rep.kinds.forEach(function (k, i) {
      if (k.cat !== 'n' || seen[k.resource]) return;
      seen[k.resource] = 1;
      html += '<div class="row"><img alt="" src="' + iconURL(i) + '"><span>' + esc(kindName(i)) +
        ' <span class="kv">gives</span> ' + esc(resName(k.resource)) + '</span></div>';
    });
    var np = rep.meta.players || 2, pl = [];
    for (var p = 1; p <= np; p++)
      pl.push('<span class="pk"><span class="sw" style="background:' + COLORS.p[p] + '"></span>' + esc(pName(p)) + (live && p === 1 ? ' (you)' : '') + '</span>');
    html += '<div class="row kv">' + pl.join(' ') + '</div>';
    $('legend-body').innerHTML = html;
  }

  // Hover text for whatever is under the mouse (only what the current
  // fog view can see).
  function tipText(e) {
    var k = rep.kinds[e.kind], t = esc(kindName(e.kind));
    if (k.cat === 'n') return t + ' <span class="kv">' + esc(resName(k.resource)) + ', ' + e.amount + ' left</span>';
    var who = e.owner === 1 && live ? 'yours' : pName(e.owner);
    // Folk (a civil side's, or rescued with no hall) are not Salvagers
    // (Bill r5: "Salvager - Field folk").
    if (k.cat === 'u' && (civil(e.owner) || folkSet(e.owner, frameIndex())[e.id])) {
      t = esc(folkName());
      if (civil(e.owner)) who = 'waiting for help';
    }
    var extra = [who];
    if (k.cat === 'u') {
      extra.push(R.ORDER_NAMES[e.order] || '');
      if (e.carry) extra.push('carrying ' + e.carry + ' ' + resName(e.carryKind));
      var kn = kills.n.get(e.id) || 0;
      if (kn) extra.push(kn + (kn === 1 ? ' kill' : ' kills'));
    } else {
      if (!e.built) extra.push('under construction');
      if (k.trains.length) extra.push('trains ' + k.trains.map(kindName).join(', '));
      if (k.dropMask) {
        var acc = [];
        for (var r = 0; r < 4; r++) if (k.dropMask & (1 << r)) acc.push(resName(r));
        extra.push('takes ' + acc.join(', '));
      }
    }
    extra.push('HP ' + e.hp + '/' + k.hp);
    return t + ' <span class="kv">' + esc(extra.filter(Boolean).join(', ')) + '</span>';
  }
  var tipKey = '';
  function updateTip() {
    var tip = $('tip');
    hoverId = 0;
    if (!rep || !mouse.in || drag || placing >= 0) { tip.hidden = true; tipKey = ''; return; }
    var e = pickAt(mouse.x, mouse.y);
    if (!e) { tip.hidden = true; tipKey = ''; return; }
    hoverId = e.id;
    var html = tipText(e);
    if (html !== tipKey) { tip.innerHTML = html; tipKey = html; }
    tip.hidden = false;
    var x = mouse.x / view.dpr + 14, y = mouse.y / view.dpr + 16;
    var st = $('stage').getBoundingClientRect();
    if (x + tip.offsetWidth > st.width) x = Math.max(0, mouse.x / view.dpr - tip.offsetWidth - 8);
    if (y + tip.offsetHeight > st.height) y = mouse.y / view.dpr - tip.offsetHeight - 8;
    tip.style.left = x + 'px';
    tip.style.top = y + 'px';
  }

  function initSamples() {
    var sel = $('sample');
    var list = window.RTS_SAMPLES || [];
    sel.innerHTML = '';
    if (!list.length) {
      var o = document.createElement('option');
      o.textContent = '(no samples: use Open file)';
      sel.appendChild(o);
      return;
    }
    list.forEach(function (s, i) {
      var o = document.createElement('option');
      o.value = String(i);
      o.textContent = s.name;
      sel.appendChild(o);
    });
    sel.onchange = function () {
      var s = /^f/.test(sel.value) ? opened[+sel.value.slice(1)] : list[+sel.value];
      if (s) loadText(s.text, s.name);
    };
    // Optional link parameters: #sample=1&t=6000&fog=2&sel=12&speed=8
    // (t pauses at that tick; handy for screenshots and for sharing).
    var h = {};
    location.hash.replace(/^#/, '').split('&').forEach(function (kv) {
      var p = kv.split('=');
      if (p[0]) h[p[0]] = decodeURIComponent(p[1] || '');
    });
    var start = Math.max(0, Math.min(list.length - 1, +(h.sample || 0)));
    sel.value = String(start);
    loadText(list[start].text, list[start].name);
    if (h.fog) { fogView = +h.fog; $('fog').value = h.fog; }
    if (h.speed) { speed = +h.speed; $('speed').value = h.speed; }
    if (h.t && rep) {
      headTick = Math.max(0, Math.min(+h.t, rep.frames[rep.frames.length - 1].tick));
      playing = false;
      $('play').textContent = 'Play';
    }
    if (h.sel) selected = h.sel.split(',').map(Number);
  }

  // Files opened this visit join the Replay menu, named for themselves
  // (Bill CHECK 10: it kept showing the sample's name).
  var opened = [];
  function loadOpened(text, name) {
    var before = rep;
    loadText(text, name);
    if (rep === before || !rep) return;
    var sel = $('sample'), last = rep.frames[rep.frames.length - 1].tick;
    var e = rep.end, who = e ? (e.winner > 0 ? 'P' + e.winner + ' wins' : 'no winner') : 'unfinished';
    opened.push({ name: name, text: text });
    var o = document.createElement('option');
    o.value = 'f' + (opened.length - 1);
    o.textContent = name + ' (' + fmtTime(last) + ', ' + who + ')';
    var first = sel.querySelector('option[value^="f"]');
    if (!first) {
      var sep = document.createElement('option');
      sep.disabled = true;
      sep.textContent = '-- opened files --';
      sel.appendChild(sep);
    }
    sel.appendChild(o);
    sel.value = o.value;
  }
  var fileSeq = 0;
  $('file').onchange = function (ev) {
    var f = ev.target.files[0];
    if (!f) return;
    var rd = new FileReader(), my = ++fileSeq;
    rd.onload = function () {
      var t = String(rd.result);
      // A commands-only replay (what Download replay saves): the engine
      // re-runs the match to rebuild the full replay (replay-tools.js,
      // on the web build's Replays page). A long match takes seconds.
      if (window.RTS_REPLAY ? !RTS_REPLAY.isCompact(t) : !/^RTSC /.test(t)) { loadOpened(t, f.name); return; }
      if (!window.RTS_REPLAY) {
        showMsg(f.name + ' is a commands-only replay: open it on the Replays page of the web build, which can re-run it.');
        return;
      }
      // One re-run at a time: a newer file stops the older one.
      if (RTS_REPLAY.busy && RTS_REPLAY.cancel && RTS_REPLAY.busy()) RTS_REPLAY.cancel();
      showMsg('Re-running ' + f.name + ' to rebuild the replay...', true);
      if (RTS_REPLAY.cancel) {
        var stop = el('button', { id: 'msg-cancel', title: 'Stop re-running this replay' }, 'Cancel');
        stop.onclick = function () {
          fileSeq++;  // its answer ("cancelled") is no longer wanted
          RTS_REPLAY.cancel();
          showMsg('Stopped re-running ' + f.name + '. Open it again any time.');
          setTimeout(function () { if ($('msg').textContent.indexOf('Stopped re-running') === 0) showMsg(''); }, 4000);
        };
        $('msg').appendChild(stop);
        stop.focus();
      }
      RTS_REPLAY.expand(t, function (err, full) {
        if (my !== fileSeq) return;  // another file was opened since, or Cancel
        if (err && /MISMATCH/.test(err)) {
          // The verifier's line is for us; say it plainly.
          if (window.console) console.warn(f.name + ': ' + err);
          showMsg('Cannot open ' + f.name + ': it does not re-run the same way. It was edited, ' +
                  'or another version of the game saved it.');
        } else if (err) showMsg('Cannot open ' + f.name + ': ' + err);
        else loadOpened(full, f.name);
      });
    };
    rd.onerror = function () { showMsg('Could not read ' + f.name); };
    rd.readAsText(f);
  };

  // ---------------------------------------------------------------- live
  function startLive() {
    live = true;
    fogView = 1;
    $('fog').value = '1';
    syncFogMenu();
    $('sample').parentNode.hidden = true;
    $('file').parentNode.hidden = true;
    // Live play has one speed (real time) and no scrubbing: hide both
    // rather than show them greyed out (Peggy, first-time player notes).
    $('scrub').hidden = true;
    $('speed-box').hidden = true;
    $('idle').hidden = false;
    $('play').textContent = 'Pause';
    var nb = document.createElement('button');
    nb.textContent = 'New match';
    nb.title = 'Start a new match against the AI';
    nb.onclick = function () {
      if (!confirm('Start a new match? This one ends.')) return;
      post('new', function () { location.reload(); });
    };
    $('top').appendChild(nb);
    // Concede at any time, not only from the "cannot recover" box
    // (round 4, Peggy R3-N2).
    var cb = document.createElement('button');
    cb.id = 'concede';
    cb.textContent = 'Concede';
    cb.title = 'Give up this match (you lose)';
    cb.onclick = concede;
    $('top').appendChild(cb);
    var st = $('live-status');
    st.hidden = false;
    st.textContent = 'Connecting...';
    parser = new R.Parser();
    // Static site (tools/build_web.sh): the engine runs in this page,
    // in a Web Worker (local-engine.js); same events, same payloads.
    var es = window.RTS_LOCAL ? window.RTS_LOCAL.events() : new EventSource('events');
    es.onmessage = function (ev) {
      try {
        parser.feed(ev.data + '\n');
      } catch (e) {
        st.textContent = 'Stream error: ' + e.message;
        es.close();
        return;
      }
      var r = parser.r;
      if (!r.frames.length) return;
      if (!rep) {
        rep = r;
        rep.ledger = newLedger();
        headTick = r.frames[r.frames.length - 1].tick;
        setupReplay();
        playing = true;
        showGoal();
        // Live: start close to your base with units readable: about
        // 44 CSS px per tile, whatever the map size (random maps).
        var fit = Math.min(canvas.width / rep.w, canvas.height / rep.h);
        cam.zoom = Math.max(2, Math.min(ZOOM_MAX, 44 * view.dpr / Math.max(1e-3, fit)));
        lookHome();
        goalClearOfHome();
        if (wantIntro()) showIntro();
      }
      ledgerFeed();
      $('scrub').max = String(r.frames[r.frames.length - 1].tick);
      st.textContent = r.end ? gameOverText(r.end.winner) : 'Live: you are Player 1';
      st.title = st.textContent;
      if (r.end) liveOver();
    };
    es.addEventListener('note', function (ev) { showNotes(ev.data); });
    // The server says whether the clock runs, also right after a reload
    // (the button used to say Pause while the match was paused).
    es.addEventListener('clock', function (ev) {
      // The clock starts when the page connects; hold it while the
      // title screen is up.
      if ((titleOpen || introOpen) && ev.data === 'running') { post('pause'); return; }
      setLivePaused(ev.data === 'paused');
    });
    es.onerror = function () {
      st.textContent = rep && rep.end ? gameOverText(rep.end.winner) : 'Disconnected (is the server running?)';
    };
  }

  // 'note' events: player 1's rejected commands and units that gave up,
  // one per line: type cmd reason unit target a b c d (see rts_live.cpp).
  var CMD_VERB = ['Move', 'Stop', 'Gather', 'Attack', 'Build', 'Train', 'Rally', 'Concede', 'Attack-move', 'Trade'];
  var PLACE_WHY = [null, 'outside the map', 'the ground is blocked', 'not explored yet', 'not a building'];
  function showNotes(data) {
    var counts = {}, order = [];
    data.split('\n').forEach(function (line) {
      var f = line.trim().split(/\s+/).map(Number);
      if (f.length < 9 || !rep) return;
      var text = noteText(f[0], f[1], f[2], f[3], f[4], f.slice(5, 9));
      if (!text) return;
      if (!counts[text]) order.push(text);
      counts[text] = (counts[text] || 0) + 1;
    });
    order.forEach(function (t) { toast(t, '', counts[t]); });
  }
  // Name of an entity in a note to player 1; one player 1 cannot see is
  // just "target" (round 3, Peggy N5: notes named unseen enemies).
  function entName(id) {
    var fr = rep.frames[rep.frames.length - 1], e = fr.ents.get(id);
    return e && canSee(fr, 1, e) ? kindName(e.kind) : 'target';
  }
  function missingText(m) {
    var parts = [];
    for (var r = 0; r < 4; r++) if (m[r] > 0) parts.push(m[r] + ' more ' + resName(r));
    return parts.join(', ');
  }
  function noteText(type, cmd, reason, unit, target, a) {
    if (type === 1) {
      return entName(unit) + (a[1] === 1 ? ': could not get to that ' : ': no way to reach that ') +
        entName(a[0]) + '; gathering the nearest one instead';
    }
    if (type === 2) {
      var what = { 2: 'gather from', 3: 'reach', 4: 'attack', 5: 'build' }[cmd] || 'reach';
      if (cmd === 3) what = 'return cargo to';
      // a[1] = event b: 2 = there is a path but every side is blocked
      // (round 4, Peggy R3-N1: the toast blamed "no path" for a crowd).
      var why = a[1] === 2 ? 'every side of it is blocked' : 'no path';
      return entName(unit) + ': cannot ' + what + ' that ' + entName(target) + ' (' + why + '); stopped';
    }
    var verb = CMD_VERB[cmd] || 'Command';
    switch (reason) {
      case 3: return verb + ': not enough resources (need ' + missingText(a) + ')';
      case 4: return 'Cannot build there: ' + (PLACE_WHY[a[0]] || 'blocked') +
        (a[0] === 3 ? '. Build where the map is uncovered, or send a unit to look first.' : '');
      case 5: return 'Train: the queue is full';
      case 6: return 'Train: that building is not finished yet';
      case 7: return 'Train: that building cannot train it';
      case 1: return verb + ': none of the selected units can do that';
      case 8: return 'You have been defeated';
      default: return verb + ': that target is not valid any more';
    }
  }

  // What player 1 lacks for kind k, per resource (all zero if affordable).
  function shortfall(k) {
    var fr = rep.frames[rep.frames.length - 1], P = fr.players[1], m = [0, 0, 0, 0];
    if (!P) return m;
    for (var r = 0; r < 4; r++) m[r] = Math.max(0, k.cost[r] - P.stock[r]);
    return m;
  }
  function affordable(k) { return shortfall(k).every(function (v) { return v === 0; }); }

  // What to do about a full Pop (round 4, Peggy R3-N6: "build a Lean-to"
  // was shown when one could not be paid for, or built by nobody).
  function popFullHint(fr) {
    var sh = rep.kinds.filter(function (k) { return k.key === 'shelter'; })[0];
    var hasWorker = false;
    fr.ents.forEach(function (e) {
      if (e.owner === 1 && rep.kinds[e.kind].cat === 'u' && rep.kinds[e.kind].carry > 0) hasWorker = true;
    });
    if (!sh) return 'full';
    var what = name('shelter');
    if (!hasWorker) return 'full: no ' + name('worker') + ' to build a ' + what;
    if (!affordable(sh)) return 'full: a ' + what + ' needs ' + missingText(shortfall(sh));
    return 'full: build a ' + what;
  }

  // How a match ended, in words. Live: from player 1's side. Replays
  // (AI against AI): name the winner.
  // The mission being played (Dale's RTS_LOCAL.mission), or null:
  // { id, title, tut, next, nextLabel, text, objs: [done, all] }. Every
  // hook is feature-detected; without nextMission / missionEnd the
  // next one comes from tutorials() order.
  function missionInfo() {
    var L = window.RTS_LOCAL;
    if (!live || !L || !L.mission) return null;
    var list = [];
    try { list = typeof L.tutorials === 'function' ? (L.tutorials() || []) : []; } catch (e) { list = []; }
    var i = -1;
    list.forEach(function (m, k) { if (m.id === L.mission) i = k; });
    var tut = /^tutorial/.test(L.mission);
    var next = typeof L.nextMission === 'string' ? L.nextMission : (i >= 0 && list[i + 1] ? list[i + 1].id : '');
    var nextTut = /^tutorial/.test(next);
    var end = L.missionEnd && typeof L.missionEnd === 'object' ? L.missionEnd : null;
    var objs = Array.isArray(L.objectives) ? L.objectives : [];
    return {
      id: L.mission, title: i >= 0 ? list[i].title : (L.storyTitle || 'Mission'), tut: tut,
      next: next, nextLabel: !next ? '' : nextTut ? 'Next lesson' : tut ? 'Start the campaign' : 'Next mission',
      text: end && end.text ? String(end.text) : '',
      objs: [objs.filter(function (o) { return o.state === 1; }).length, objs.length]
    };
  }
  // A side's name (Bill 3-7): a mission can name its clans (Dale's
  // RTS_LOCAL.playerNames live, "pname <n> <name>" in replays); else
  // "Player N". pShort: the name, or "P3" for an unnamed side.
  function pName(p) {
    var L = window.RTS_LOCAL;
    var n = (live && L && L.playerNames && L.playerNames[p]) || (rep && rep.pnames && rep.pnames[p]);
    return n ? String(n) : 'Player ' + p;
  }
  function pShort(p) { var n = pName(p); return /^Player \d+$/.test(n) ? 'P' + p : n; }
  function result(w) {
    var mi = missionInfo();
    if (mi) {
      if (w === 1) return { title: mi.tut ? 'Lesson complete' : 'Mission complete', detail: mi.text || (mi.tut ? 'You finished this lesson.' : 'The mission is won.'), color: '#8fe08f' };
      if (w > 1 && conceded(1)) return { title: mi.tut ? 'Lesson failed' : 'Mission failed', detail: 'You conceded.', color: '#ff7a6a' };
      if (w > 1) return { title: mi.tut ? 'Lesson failed' : 'Mission failed', detail: mi.text || (mi.tut ? 'Try the lesson again.' : 'The mission is lost.'), color: '#ff7a6a' };
      // A finale lost while two AIs fight on ends with no winner (Bill
      // 3-6): the mission's own end says whether it was lost.
      var me = window.RTS_LOCAL && RTS_LOCAL.missionEnd;
      if (me && me.won === false) return { title: mi.tut ? 'Lesson failed' : 'Mission failed', detail: mi.text || 'The mission is lost.', color: '#ff7a6a' };
      return { title: 'Mission over', detail: mi.text || 'No winner.', color: '#ffe9a8' };
    }
    var ffa = rep && (rep.meta.players || 2) > 2;
    // Dale's stalemate rule (World::endStalemate): a free-for-all that
    // went quiet ends with the richest side the winner, a tie none.
    if (ffa && stalemateEnd()) {
      var who = live && w === 1 ? 'Your camp' : pName(w) + "'s camp";
      if (w > 0) return { title: live ? (w === 1 ? 'Victory!' : 'Defeat') : pName(w) + ' wins',
        detail: 'The basin went quiet: the richest camp takes it. ' + who + ' had the most standing.',
        color: live ? (w === 1 ? '#8fe08f' : '#ff7a6a') : COLORS.p[w] || '#ffe9a8' };
      return { title: 'Match over', detail: 'The basin went quiet, and the richest camps were level: no winner.', color: '#ffe9a8' };
    }
    if (live && ffa) {
      if (w === 1) return { title: 'Victory!', detail: 'Every other side is gone. You are the last one standing.', color: '#8fe08f' };
      if (w > 1) return { title: 'Defeat', detail: pName(w) + ' is the last side standing.', color: '#ff7a6a' };
      return { title: 'Match over', detail: 'No winner.', color: '#ffe9a8' };
    }
    if (!live && ffa && w > 0) return { title: pName(w) + ' wins', detail: 'Every other side is gone.', color: COLORS.p[w] || '#ffe9a8' };
    var gave = foeGaveUp(w);
    if (live) {
      if (w === 1 && gave > 0) return { title: 'Victory!', detail: gaveText(gave), color: '#8fe08f' };
      if (w === 1 && gave < 0) return { title: 'Victory!', detail: 'The other side gave up the basin.', color: '#8fe08f' };
      if (w === 1) return { title: 'Victory!', detail: 'You destroyed every enemy unit and building.', color: '#8fe08f' };
      if (w > 1 && conceded(1)) return { title: 'Defeat', detail: 'You conceded.', color: '#ff7a6a' };
      if (w > 1) return { title: 'Defeat', detail: pName(w) + ' destroyed all your units and buildings.', color: '#ff7a6a' };
      return { title: 'Match over', detail: 'No winner.', color: '#ffe9a8' };
    }
    if (w > 0 && gave > 0) return { title: pName(w) + ' wins', detail: gaveText(gave), color: COLORS.p[w] || '#ffe9a8' };
    if (w > 0 && gave < 0) return { title: pName(w) + ' wins', detail: 'The other side gave up the basin.', color: COLORS.p[w] || '#ffe9a8' };
    if (w > 0) return { title: pName(w) + ' wins', detail: 'Every unit and building of the other side is gone.', color: COLORS.p[w] || '#ffe9a8' };
    return { title: 'No winner', detail: 'The match hit its time limit with both sides standing.', color: '#ffe9a8' };
  }
  // The end record says " stalemate=1" (replays and live alike).
  function stalemateEnd() {
    var L = window.RTS_LOCAL;
    return !!(rep && rep.end && (rep.end.stalemate === 1 || (live && L && L.endHow === 'stalemate')));
  }
  // A two-side match won by w: the loser that conceded (Bill r6: a
  // beaten AI with mop-up on concedes, and the card said "every unit
  // and building" with its buildings still standing). Dale's signal
  // (48b46d2): live RTS_LOCAL.conceded = [p, ...] (human and mop-up
  // concedes, in order), the end line's "conceded=2,3"
  // (rep.end.concededList), and a saved replay's concede commands.
  // Without any, a loser still standing in the last frame gives -1
  // (gave up, side unknown); else 0.
  function concededList() {
    var L = window.RTS_LOCAL, list = [];
    var add = function (v) { v = +v; if (v > 0 && list.indexOf(v) < 0) list.push(v); };
    if (live && L && Array.isArray(L.conceded)) L.conceded.forEach(add);
    if (rep && rep.end) {
      if (Array.isArray(rep.end.concededList)) rep.end.concededList.forEach(add);
      else if (rep.end.conceded > 0) add(rep.end.conceded);
    }
    if (rep) rep.commands.forEach(function (cm) { if (cm.type === 7) add(cm.player); });
    if (live && iConceded) add(1);
    return list;
  }
  // Does side p still have a Cistern Hall in the last frame?
  function hasHall(p) {
    var fr = rep.frames[rep.frames.length - 1], yes = false;
    if (fr) fr.ents.forEach(function (e) { var k = rep.kinds[e.kind]; if (e.owner === p && k && k.key === 'hq' && !(e.hp <= 0)) yes = true; });
    return yes;
  }
  // Dale's engine words it the same way: the hall is the reason only
  // when it is gone.
  function gaveText(p) {
    return hasHall(p) ? pName(p) + ' conceded.' : pName(p) + ' conceded: with their hall gone they could not rebuild.';
  }
  function foeGaveUp(w) {
    if (!rep || !rep.end || !(w > 0)) return 0;
    var list = concededList();
    for (var i = 0; i < list.length; i++) if (list[i] !== w) return list[i];
    var fr = rep.frames[rep.frames.length - 1], standing = false;
    if (fr) fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (k && k.cat !== 'n' && e.owner > 0 && e.owner !== w && !civil(e.owner) && !(e.hp <= 0)) standing = true;
    });
    return standing ? -1 : 0;
  }
  // Player p conceded: this page sent it (the live stream carries no
  // commands), or a saved replay lists it.
  var iConceded = false;
  function conceded(p) {
    return concededList().indexOf(p) >= 0;
  }

  // Live: can player 1 still turn this around? (Round 3, Peggy N6: with
  // every building gone and no way to pay for a drop-off, the match ran
  // on to the time limit without a word.) No army, and either nobody to
  // work and no way to train a worker, or nowhere to deliver and no way
  // to pay for a drop-off. Returns why not, or '' if it still can.
  function cannotRecover(fr) {
    var wk = 0, army = 0, drop = false, trainsWorker = false;
    fr.ents.forEach(function (e) {
      if (e.owner !== 1) return;
      var k = rep.kinds[e.kind];
      if (k.cat === 'u') { if (k.carry > 0) wk++; else army++; return; }
      if (k.cat !== 'b') return;
      if (k.dropMask) drop = true;  // a foundation counts: it can be finished
      if (e.built && k.trains.some(function (t) { return rep.kinds[t].carry > 0 && affordable(rep.kinds[t]); }))
        trainsWorker = true;
    });
    if (army > 0) return '';
    if (!wk && !trainsWorker)
      return 'You have no ' + name('worker') + 's left and cannot train one.';
    if (wk && !drop && !rep.kinds.some(function (k) { return k.cat === 'b' && k.dropMask && affordable(k); }))
      return 'You have nowhere to deliver resources and cannot pay for a ' + name('hq') + ' or a drop-off.';
    return '';
  }
  var stuckShown = false, stuckDismissed = false;
  // Free-for-all: once you are out the others fight on. The fog
  // lifts (nothing left to hide), a banner says so, Leave goes to the
  // title, and the end card comes when one side remains.
  var watching = false;
  function updateWatching(fr) {
    if (watching || !live || !rep || rep.end || (rep.meta.players || 2) <= 2) return;
    if (!fr.players[1] || !fr.players[1].defeated) return;
    watching = true;
    stuckDismissed = true;
    $('stuck').hidden = true;
    if ($('concede')) $('concede').hidden = true;
    fogView = 0;
    $('fog').value = '0';
    syncFogMenu();
    var b = el('div', { id: 'watching', role: 'status' },
      '<b>You were defeated.</b> The others fight on: watching with the fog lifted.' +
      ' <button id="watch-leave">Leave</button> <button id="watch-new">New match</button>');
    $('stage').appendChild(b);
    $('watch-leave').onclick = function () { b.remove(); showTitle(); };
    $('watch-new').onclick = function () { post('new', function () { location.reload(); }); };
    toast('You were defeated; the match goes on without you', 'info');
  }
  function updateStuck(fr) {
    updateWatching(fr);
    var why = live && rep && !rep.end && !stuckDismissed && !watching ? cannotRecover(fr) : '';
    var box = $('stuck');
    if (!why) { if (stuckShown) box.hidden = true; stuckShown = false; return; }
    if (!stuckShown) {
      $('stuck-text').innerHTML = '<b>You cannot recover</b><br>' + esc(why) +
        '<br>Concede, start a new match, or keep playing.';
      box.hidden = false;
      stuckShown = true;
    }
  }
  function concede() {
    if (iConceded || (rep && rep.end)) return;
    if (!confirm('Concede this match? You lose.')) return;
    iConceded = true;
    send({ type: 'concede' });
    $('stuck').hidden = true;
    stuckDismissed = true;
    if ($('concede')) $('concede').disabled = true;
  }
  $('stuck-concede').onclick = concede;

  // "Under attack" alert (round 4, Peggy R3-N3: the base was razed
  // without a word). Any of player 1's buildings, or else units, losing
  // HP since the last frame looked at raises one toast; after that,
  // quiet for ATTACK_QUIET game ticks (20 s), so a long fight does not
  // spam. Returns the text shown, or ''.
  var ATTACK_QUIET = 400, attackPrev = null, attackNextTick = -1, attackWhere = null;
  function underAttack(prev, fr) {
    if (!prev || !fr || fr.tick < attackNextTick) return '';
    var bld = null, unit = null;
    fr.ents.forEach(function (e) {
      if (e.owner !== 1) return;
      var o = prev.ents.get(e.id);
      if (!o || e.hp >= o.hp) return;
      if (rep.kinds[e.kind].cat === 'b') { if (!bld) bld = e; } else if (!unit) unit = e;
    });
    var hit = bld || unit;
    if (!hit) return '';
    attackNextTick = fr.tick + ATTACK_QUIET;
    attackWhere = { x: hit.x / sub(), y: hit.y / sub() };
    return bld ? 'Your base is under attack! (' + kindName(bld.kind) + ')'
               : 'Your units are under attack!';
  }
  function checkAttack() {
    var fr = rep.frames[rep.frames.length - 1];
    if (attackPrev && fr !== attackPrev && !rep.end) {
      var text = underAttack(attackPrev, fr);
      if (text) {
        if (attackWhere) lastAlert = { x: attackWhere.x, y: attackWhere.y };
        toast(text, 'alert', 1, attackWhere ? jumpToAlert : null);
        if (attackWhere) pings.push({ x: attackWhere.x, y: attackWhere.y, t: Date.now(), col: '#ff5a4a' });
      }
    }
    attackPrev = fr;
  }
  $('stuck-new').onclick = function () { post('new', function () { location.reload(); }); };
  $('stuck-keep').onclick = function () { $('stuck').hidden = true; stuckDismissed = true; };

  function gameOverText(w) {
    var r = result(w);
    return r.title + ' — ' + r.detail;
  }

  // Who played, from the replay's meta line: "mode=ai" is computer
  // against computer; "mode=live ai=1" (or "ai=3,1,2" in a
  // free-for-all) is a person as Player 1 against those levels.
  function missionFile() {
    return String(rep && rep.meta.map || '').replace(/^.*[\\/]/, '').replace(/\.txt$/, '');
  }
  // The rescue mission (M7): its end card counts the folk brought over.
  // M10 also has a civil side, but nobody is rescued there (Bill r5).
  // Live: Dale's RTS_LOCAL.missionKind; a replay: the mission file.
  function isRescueMission() {
    var L = window.RTS_LOCAL;
    if (live) return !!(L && L.mission && L.missionKind === 'rescue');
    return missionFile() === 'campaign_7';  // a replay has no kind
  }
  function replayWho() {
    var m = rep.meta, np = m.players || 2;
    if (m.mode !== 'live') return np + ' AI players';
    var mf = missionFile(), mm = /^(tutorial|campaign)_(\d+)$/.exec(mf);
    if (mm) return 'your ' + (mm[1] === 'tutorial' ? 'Tutorial lesson ' : 'Campaign mission ') + mm[2];
    var names = { 1: 'Easy', 2: 'Normal', 3: 'Hard' };
    var lv = String(m.ai == null ? 2 : m.ai).split(',').map(function (v) { return names[+v] || 'Normal'; });
    while (lv.length < np - 1) lv.push(lv[lv.length - 1]);
    if (np <= 2) return 'You vs ' + lv[0] + ' AI';
    var same = lv.every(function (v) { return v === lv[0]; });
    return 'You vs ' + (np - 1) + ' ' + (same ? lv[0] + ' ' : '') + 'AIs' + (same ? '' : ' (' + lv.join(', ') + ')') +
      ', free-for-all';
  }

  // A random map gets a place name, made from its spec (the same map
  // always has the same name, on every computer): "Rustwater Flats",
  // "The Salt Narrows", "Far Shallows". It opens the match as a film
  // title and is printed on photo borders and the end card.
  var PLACE = {
    first: ['Rust', 'Salt', 'Dust', 'Bone', 'Glass', 'Copper', 'Ash', 'Cinder', 'Brine', 'Tin', 'Ochre', 'Scrap',
            'Wire', 'Iron', 'Gravel', 'Bitter', 'Red', 'Pale', 'Sun', 'Lantern', 'Hammer', 'Mule', 'Crow', 'Tanker'],
    mid: ['water', 'wind', 'glass', 'iron', 'bone', 'fall', 'reach', 'well', 'gate', 'pipe'],
    adj: ['Lower', 'Far', 'Broken', 'Old', 'Long', 'Dry', 'Quiet', 'Burnt', 'Sunken', 'High'],
    basin: ['Flats', 'Basin', 'Pan', 'Bowl', 'Reach', 'Plain', 'Yards', 'Barrens'],
    canyon: ['Gulch', 'Narrows', 'Cut', 'Gorge', 'Draw', 'Teeth', 'Breaks', 'Wash'],
    lakes: ['Mere', 'Shallows', 'Sinks', 'Pools', 'Springs', 'Wells', 'Lakes', 'Marsh']
  };
  var STYLE_WORDS = { basin: 'Open basin', canyon: 'Canyon', lakes: 'Dry lakes' };
  var SYM_WORDS = { rot: 'corner starts', mirror: 'side starts', ffa3: 'three-way', ffa4: 'four-way' };
  // Materials that make a clumsy compound together ("Ochreiron").
  var PLACE_STUFF = /^(rust|salt|glass|copper|tin|ochre|scrap|wire|iron|bone|ash|cinder|brine|gravel)$/;
  function placeName(spec) {
    var m = /^random:(basin|canyon|lakes):(\d+)(?::(\w+))?(?::\w+)?$/.exec(String(spec || ''));
    if (!m) return null;
    var seed = +m[2], name = placeRaw(m[1], seed, 0);
    // Seeds next to each other (today and tomorrow, seed 86 and 95) do
    // not share a name: a seed whose name an earlier seed up to 9 back
    // already has rolls again, avoiding its neighbours both ways.
    var near = function (nm, both) {
      for (var k = 1; k <= 9; k++) {
        if (seed - k >= 0 && placeRaw(m[1], seed - k, 0) === nm) return true;
        if (both && placeRaw(m[1], seed + k, 0) === nm) return true;
      }
      return false;
    };
    if (near(name, false)) {
      for (var salt = 1; salt <= 6; salt++) { name = placeRaw(m[1], seed, salt); if (!near(name, true)) break; }
    }
    return { name: name, sub: STYLE_WORDS[m[1]] + ' \u00b7 ' + (SYM_WORDS[m[3] || 'rot'] || m[3]) + ' \u00b7 seed ' + m[2] };
  }
  // ------------------------------------------------- daily challenge
  // Dale's daily challenge: today's map with a twist, the spec's 5th
  // part (random:<style>:<seed>:<sym>:<mod>). Live, RTS_LOCAL.mapMod
  // names it; replays and shared links read it from the spec (the
  // names below are the engine's, for when RTS_LOCAL is not there).
  var MOD_NAMES = {
    squalls: ['Squall season', 'Dust storms every three minutes or so, the first at two.'],
    calm: ['Still air', 'No dust storms today.'],
    drought: ['Drought', 'The springs do not refill.'],
    lean: ['Lean times', 'Everyone starts with half the usual stock.'],
    rich: ['Salvage find', 'Everyone starts with 400 scrap and 200 salt.'],
    armed: ['Armed camps', 'Everyone starts with two Breakers and a Slinger.']
  };
  function specMod(spec) {
    var m = /^random:\w+:\d+:\w+:(\w+)$/.exec(String(spec || ''));
    return m ? m[1] : '';
  }
  function modOf(spec) {
    var id = specMod(spec), t = MOD_NAMES[id];
    return id ? { id: id, name: t ? t[0] : id, text: t ? t[1] : '' } : null;
  }
  // The twist of the match on screen, or null.
  function mapMod() {
    if (!rep) return null;
    var L = window.RTS_LOCAL;
    if (live && L && L.mapMod && L.mapMod.id) return L.mapMod;
    return modOf(rep.meta.map);
  }
  function todayChallenge() {
    var L = window.RTS_LOCAL;
    try { return L && typeof L.dailyChallenge === 'function' ? L.dailyChallenge() : null; } catch (e) { return null; }
  }
  // Today's challenge, if that is the match on screen (live or a shared
  // link with the same spec), else null. Settled once per match, when it
  // starts (Peggy: a challenge begun before midnight and won after it
  // was no longer today's, so the win was not counted and the streak
  // broke); the day it is recorded under is the challenge's own date.
  var chMemo = { rep: null, c: null };
  function challengeMatch() {
    if (!rep) return null;
    if (chMemo.rep === rep) return chMemo.c;
    var c = todayChallenge();
    c = c && (rep.meta.map === c.spec || (live && window.RTS_LOCAL.map === c.spec)) ? c : null;
    chMemo = { rep: rep, c: c };
    return c;
  }
  // Your challenge days (localStorage rts.challenge): { 'YYYY-MM-DD':
  // { tries, won, best (seconds of the fastest win), ai, mod } }, the
  // last 400 days. The streak is the run of days won up to today (or
  // up to yesterday while today is not won yet).
  var CH_KEY = 'rts.challenge';
  function chLoad() {
    try {
      var o = JSON.parse(localStorage.getItem(CH_KEY) || '{}');
      return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
    } catch (e) { return {}; }
  }
  function chRecord(c, won, secs, ai) {
    var o = chLoad(), d = o[c.date] || { tries: 0, won: 0, best: 0, ai: 0, mod: c.mod ? c.mod.id : '' };
    d.tries++;
    if (won) {
      d.won++;
      if (!d.best || secs < d.best) { d.best = Math.round(secs); d.ai = ai; }
    }
    o[c.date] = d;
    var keys = Object.keys(o).sort();
    while (keys.length > 400) delete o[keys.shift()];
    try { localStorage.setItem(CH_KEY, JSON.stringify(o)); } catch (e) { /* no storage */ }
  }
  function isoBack(iso, n) {
    var p = String(iso).split('-').map(Number), d = new Date(p[0], p[1] - 1, p[2] - n);
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }
  function chStreak(today) {
    var o = chLoad(), now = 0, best = 0, run = 0, prev = '';
    if (today) {
      var k = o[today] && o[today].won ? 0 : 1;
      while (o[isoBack(today, k)] && o[isoBack(today, k)].won) { now++; k++; }
    }
    Object.keys(o).sort().forEach(function (day) {
      if (!o[day].won) { run = 0; prev = day; return; }
      run = prev && isoBack(day, 1) === prev && run ? run + 1 : 1;
      prev = day;
      if (run > best) best = run;
    });
    return { now: now, best: Math.max(best, now), today: today ? o[today] || null : null };
  }
  function mmss(secs) { secs = Math.round(secs); return Math.floor(secs / 60) + ':' + ('0' + (secs % 60)).slice(-2); }
  function streakText(n) { return n + (n === 1 ? ' day' : ' days'); }
  // A small badge per twist, drawn in code (32 px, 2x).
  var modArt = {};
  // AI personalities (Dale, SRS-AI-008): live RTS_LOCAL.aiStyle { p: {
  // id, name, text } }, replays "pstyle" header lines (rep.pstyles).
  // Easy and hard rivals on skirmish and random maps only.
  var STYLE_NAMES = { rusher: 'Raiders', boomer: 'Builders', turtle: 'Wall-keepers' };
  function aiStyleOf(p) {
    if (!rep) return null;
    var L = window.RTS_LOCAL, s = live ? L && L.aiStyle && L.aiStyle[p] : rep.pstyles && rep.pstyles[p];
    return s && s.id && STYLE_NAMES[s.id] ? s : null;
  }
  // Under the side's name: "Iron Ferry are Raiders today", or for an
  // unnamed side just "Raiders today" (the heading says "Player 2").
  // The plan's advice for the side panel. On short screens only its
  // last sentence shows, on one line (Bill 6-3: "Keep soldiers at home
  // from the start." is the useful part); the rest is in the tooltip.
  function styleHint(text) {
    var parts = String(text || '').split(/(?:\.\s+)/);
    if (parts.length < 2) return esc(text);
    var last = parts.pop();
    return '<span class="sh-a">' + esc(parts.join('. ') + '. ') + '</span><span class="sh-b">' + esc(last) + '</span>';
  }
  function styleLine(p, s) {
    var who = pName(p), when = live ? ' today' : '';
    return /^Player \d+$/.test(who) ? s.name + when : who + ' are ' + s.name + when;
  }
  // The title's skirmish card, when a link or the Map menu chose the
  // rivals' plan for this tab (RTS_LOCAL.aiStyles, e.g. "turtle").
  function forcedPlan() {
    var L = window.RTS_LOCAL, ids = L && typeof L.aiStyles === 'string' ? L.aiStyles.split(',') : [];
    ids = ids.filter(function (v, i) { return STYLE_NAMES[v] && ids.indexOf(v) === i; });
    if (!ids.length) return '';
    return ' <span class="plan" title="Easy and hard rivals play this plan (normal has none)">&middot; their plan <img alt="" src="' + modIcon('st-' + ids[0]) + '">' +
      esc(ids.map(function (v) { return STYLE_NAMES[v]; }).join(', ')) + '</span>';
  }
  function modIcon(id) {
    if (modArt[id]) return modArt[id];
    var d = 2, c = document.createElement('canvas');
    c.width = c.height = 32 * d;
    var g = c.getContext('2d');
    g.scale(d, d);
    g.lineCap = 'round'; g.lineJoin = 'round';
    // A dark disc with a brass rim.
    var gr = g.createRadialGradient(13, 12, 2, 16, 16, 16);
    gr.addColorStop(0, '#4a3a2c'); gr.addColorStop(1, '#1e1610');
    g.fillStyle = gr; g.beginPath(); g.arc(16, 16, 15, 0, Math.PI * 2); g.fill();
    g.strokeStyle = '#c48a3c'; g.lineWidth = 1.5; g.beginPath(); g.arc(16, 16, 14.2, 0, Math.PI * 2); g.stroke();
    g.save(); g.beginPath(); g.arc(16, 16, 13.4, 0, Math.PI * 2); g.clip();
    var line = function (col, w, pts) {
      g.strokeStyle = col; g.lineWidth = w; g.beginPath(); g.moveTo(pts[0], pts[1]);
      for (var i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
      g.stroke();
    };
    if (id === 'squalls') {
      // Wind lines curling over, grit flying.
      g.strokeStyle = '#e8c48a'; g.lineWidth = 2;
      g.beginPath(); g.moveTo(5, 11); g.quadraticCurveTo(18, 7, 21, 11); g.arc(19, 12.5, 2.4, -0.3, 2.6); g.stroke();
      g.beginPath(); g.moveTo(4, 17); g.lineTo(23, 17); g.quadraticCurveTo(28, 17, 27, 21); g.stroke();
      g.strokeStyle = '#b98a52'; g.beginPath(); g.moveTo(7, 23); g.quadraticCurveTo(14, 21, 19, 24); g.stroke();
      g.fillStyle = '#f2dcb0';
      [[25, 8], [27, 13], [11, 27], [23, 26], [8, 6]].forEach(function (p) { g.fillRect(p[0], p[1], 1.6, 1.6); });
    } else if (id === 'calm') {
      // A still sun over a flat horizon.
      g.fillStyle = '#f0c27a'; g.beginPath(); g.arc(16, 15, 6, 0, Math.PI * 2); g.fill();
      g.strokeStyle = '#f0c27a'; g.lineWidth = 1.3;
      for (var a = 0; a < 8; a++) {
        var an = a * Math.PI / 4;
        line('#f0c27a', 1.3, [16 + Math.cos(an) * 8, 15 + Math.sin(an) * 8, 16 + Math.cos(an) * 10.5, 15 + Math.sin(an) * 10.5]);
      }
      g.fillStyle = '#3a2c20'; g.fillRect(0, 20, 32, 12);
      line('#d9b27a', 1.4, [4, 20.5, 28, 20.5]);
      line('#8a6a48', 1.2, [8, 24.5, 24, 24.5]);
    } else if (id === 'drought') {
      // Cracked mud and an empty drop.
      g.fillStyle = '#8a6440'; g.fillRect(0, 18, 32, 14);
      line('#3a2618', 1.2, [2, 22, 9, 21, 13, 25, 20, 23, 27, 26, 31, 24]);
      line('#3a2618', 1.2, [9, 21, 8, 18]); line('#3a2618', 1.2, [13, 25, 12, 31]); line('#3a2618', 1.2, [20, 23, 21, 18]);
      g.strokeStyle = '#8fd0ff'; g.lineWidth = 1.6;
      g.beginPath(); g.moveTo(16, 4); g.quadraticCurveTo(21, 10, 21, 12.5); g.arc(16, 12.5, 5, 0, Math.PI); g.quadraticCurveTo(11, 10, 16, 4); g.stroke();
      line('#c9584a', 1.6, [10, 5, 22, 17]);
    } else if (id === 'lean') {
      // A sack slumped half empty.
      g.fillStyle = '#b98a52';
      g.beginPath(); g.moveTo(9, 27); g.quadraticCurveTo(7, 19, 11, 17); g.lineTo(21, 17); g.quadraticCurveTo(25, 19, 23, 27); g.closePath(); g.fill();
      g.fillStyle = '#d9b27a'; g.beginPath(); g.ellipse(16, 17, 5.5, 1.6, 0, 0, Math.PI * 2); g.fill();
      g.strokeStyle = '#d9b27a'; g.lineWidth = 1.4;
      g.beginPath(); g.moveTo(13, 17); g.quadraticCurveTo(12, 10, 16, 7); g.quadraticCurveTo(20, 10, 19, 17); g.stroke();
      line('#6b4520', 1.2, [12, 22, 20, 22]);
    } else if (id === 'rich') {
      // Rusty plates and salt crystals in a heap.
      g.fillStyle = '#9a5a2e'; g.beginPath(); g.moveTo(5, 26); g.lineTo(11, 16); g.lineTo(18, 19); g.lineTo(15, 27); g.closePath(); g.fill();
      g.fillStyle = '#c4703a'; g.beginPath(); g.moveTo(12, 27); g.lineTo(17, 13); g.lineTo(24, 17); g.lineTo(22, 27); g.closePath(); g.fill();
      line('#5a3218', 1, [17, 13, 22, 27]);
      g.fillStyle = '#f4f2ea';
      [[22, 22, 3], [26, 25, 2.4], [9, 24, 2]].forEach(function (p) {
        g.beginPath(); g.moveTo(p[0], p[1] - p[2] * 1.6); g.lineTo(p[0] + p[2], p[1]); g.lineTo(p[0], p[1] + p[2] * 0.8); g.lineTo(p[0] - p[2], p[1]); g.closePath(); g.fill();
      });
      g.fillStyle = '#fff0c0'; g.fillRect(19, 9, 1.5, 1.5); g.fillRect(25, 12, 1.2, 1.2);
    } else if (id === 'armed') {
      // A hammer crossed with a sling's cord and stone.
      line('#8b6a48', 2.2, [8, 25, 23, 9]);
      g.fillStyle = '#b8b2a6'; g.save(); g.translate(23, 9); g.rotate(-Math.PI / 4); g.fillRect(-6, -3, 12, 6); g.restore();
      g.strokeStyle = '#d9b27a'; g.lineWidth = 1.4;
      g.beginPath(); g.moveTo(24, 26); g.quadraticCurveTo(13, 22, 10, 9); g.stroke();
      g.fillStyle = '#9a9088'; g.beginPath(); g.arc(10, 9, 2.6, 0, Math.PI * 2); g.fill();
    } else if (id === 'st-rusher') {
      // Raiders: two chevrons charging, dust kicked up behind.
      line('#e07a52', 3, [9, 9, 16, 16, 9, 23]);
      line('#f0b07a', 3, [17, 9, 24, 16, 17, 23]);
      g.fillStyle = '#b98a52';
      [[4, 12], [3, 17], [5, 21]].forEach(function (p) { g.fillRect(p[0], p[1], 1.8, 1.8); });
    } else if (id === 'st-boomer') {
      // Builders: a gabled hall, a second roof rising beside it.
      g.fillStyle = '#8a6a48'; g.fillRect(6, 17, 12, 9);
      g.fillStyle = '#c48a3c'; g.beginPath(); g.moveTo(4, 18); g.lineTo(12, 10); g.lineTo(20, 18); g.closePath(); g.fill();
      g.fillStyle = '#6b5236'; g.fillRect(19, 20, 8, 6);
      line('#e8c48a', 1.3, [18, 21, 23, 15, 28, 21]);
      line('#d9b27a', 1.2, [23, 15, 23, 11]); line('#d9b27a', 1.2, [21, 12, 25, 12]);
      g.fillStyle = '#2a1e14'; g.fillRect(10, 21, 4, 5);
    } else if (id === 'st-turtle') {
      // Wall-keepers: a block wall with a pennant over it.
      g.fillStyle = '#8f8a80';
      for (var row = 0; row < 3; row++) for (var col = 0; col < 4; col++) {
        var bx = 4 + col * 6 + (row % 2 ? 3 : 0);
        if (bx > 24) continue;
        g.fillRect(bx, 16 + row * 4, 5.2, 3.2);
      }
      line('#d9b27a', 1.3, [16, 16, 16, 5]);
      g.fillStyle = '#c9584a'; g.beginPath(); g.moveTo(16.5, 5); g.lineTo(24, 7.5); g.lineTo(16.5, 10); g.closePath(); g.fill();
    } else {
      g.fillStyle = '#e8c48a'; g.font = 'bold 16px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('?', 16, 17);
    }
    g.restore();
    modArt[id] = c.toDataURL('image/png');
    return modArt[id];
  }
  // The twist during the match: a small chip at the top left of the map.
  var modChipFor = null;
  function modChip() {
    if (modChipFor === rep) return;
    modChipFor = rep;
    challengeMatch();  // settle it now, at the start
    if ($('mod-chip')) $('mod-chip').remove();
    var m = mapMod();
    if (!m) return;
    var c = challengeMatch();
    $('stage').appendChild(el('div', { id: 'mod-chip', role: 'status', title: m.text },
      '<img alt="" src="' + modIcon(m.id) + '"><span><b>' + esc(m.name) + '</b>' +
      (c ? '<small>Daily challenge</small>' : '') + '</span>'));
  }
  // The title's record line for today's challenge, and the streak.
  function chTitleLine(c) {
    var st = chStreak(c.date), t = st.today, AI = ['', 'Easy', 'Normal', 'Hard'];
    var best = !t ? 'Not tried yet today' : t.won ? 'Won today in ' + mmss(t.best) + (AI[t.ai] ? ' (' + AI[t.ai] + ')' : '') :
      'Tried ' + (t.tries === 1 ? 'once' : t.tries + ' times') + ' today, not won yet';
    return '<span class="ch-best">' + best + '</span>' + (st.now ? '<span class="ch-streak">Streak ' + streakText(st.now) +
      (t && t.won ? '' : ': win today to keep it') + '</span>' : '');
  }
  function placeRaw(style, seed, salt) {
    var h = (seed ^ (style.length * 0x9e3779b9)) >>> 0;
    var pick = function (list) {  // a 32-bit mix (murmur3's finaliser) per pick
      h = (h + 0x6d2b79f5) >>> 0;
      var x = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
      x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
      return list[((x ^ (x >>> 16)) >>> 0) % list.length];
    };
    // Awkward draws ("Mulereach Reach", "The Ash Wash", "Ochreiron
    // Sinks") are drawn again from the same stream; a salt skips ahead
    // to a different, still fixed, name.
    for (var tries = 0; ; tries++) {
      var form = pick([0, 0, 1, 1, 2, 2, 2, 3]), a = pick(PLACE.first), mid = pick(PLACE.mid), b = pick(PLACE[style]);
      var name = form === 0 ? a + ' ' + b : form === 1 ? 'The ' + a + ' ' + b :
        form === 2 ? a + mid + ' ' + b : pick(PLACE.adj) + ' ' + b;
      var la = a.toLowerCase(), lb = b.toLowerCase();
      var bad = form !== 3 && la.length > 2 && lb.slice(-3) === la.slice(-3) ||           // rhyme: Ash Wash
        form === 2 && (lb.indexOf(mid) === 0 || mid.indexOf(lb.slice(0, 4)) === 0 ||        // Mulereach Reach
                       la === mid || PLACE_STUFF.test(la) && PLACE_STUFF.test(mid));        // Ochreiron
      if ((!bad && salt-- <= 0) || tries > 40) return name;
    }
  }
  function showPlaceTitle() {
    var pn = rep && placeName(rep.meta.map);
    if (!pn || titleOpen || $('place-title')) return;
    var auto = !navigator.webdriver && !/HeadlessChrome/.test(navigator.userAgent);
    if (!auto && !/[?&#]placetitle=1/.test(location.search + location.hash)) return;
    var t = el('div', { id: 'place-title', 'aria-hidden': 'true' },
      '<span class="pt-rule"></span><h2>' + esc(pn.name) + '</h2><p>' + esc(pn.sub) + '</p><span class="pt-rule"></span>');
    $('stage').appendChild(t);
    setTimeout(function () { t.remove(); }, 5200);
  }

  // The goal, shown when a match or replay starts; it fades after a
  // while or at the first click on the map.
  var goalUntil = 0;
  function showGoal() {
    var g = $('goal');
    var np = rep && rep.meta.players || 2;
    g.innerHTML = live
      ? (np > 2 ? '<b>Free-for-all: be the last side standing.</b><br>You are Player 1 (' + teamWord(1) + ') against ' + (np - 1) +
         ' computer players, who fight each other too.<br>You lose if all of yours are destroyed.'
         : '<b>Goal: destroy every enemy unit and building.</b><br>You are Player 1 (' + teamWord(1) + '). Gather resources, build, train an army, and attack.<br>You lose if all of yours are destroyed.')
      : '<b>Replay: ' + esc(replayWho()) + '.</b><br>' + (/^(tutorial|campaign)_/.test(missionFile())
        ? 'A mission, played to its own objectives.' : 'Goal of the match: destroy every enemy unit and building.');
    g.hidden = false;
    g.classList.remove('fade');
    goalUntil = Date.now() + (live ? 12000 : 6000);
    showPlaceTitle();
  }
  // A start in a top corner can put your Cistern Hall right under the
  // goal box (Bill CHECK 22): then the box goes to the bottom.
  function goalClearOfHome() {
    var g = $('goal'), fr = rep.frames[rep.frames.length - 1], st = $('stage').getBoundingClientRect();
    g.classList.remove('low');
    if (g.hidden) return;
    var gr = g.getBoundingClientRect(), hit = false;
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (hit || e.owner !== 1 || k.cat !== 'b') return;
      var p = proj.toScreen(e.x / sub(), e.y / sub(), 0), r = k.size * view.tile / 2;
      var x = st.left + p.x / view.dpr, y = st.top + p.y / view.dpr, rr = r / view.dpr;
      hit = x + rr > gr.left && x - rr < gr.right && y + rr > gr.top - 10 && y - rr < gr.bottom + 10;
    });
    if (hit) g.classList.add('low');
  }
  function ageGoal() {
    var g = $('goal');
    if (g.hidden || !goalUntil) return;
    var now = Date.now();
    if (now > goalUntil) g.classList.add('fade');
    if (now > goalUntil + 700) { g.hidden = true; goalUntil = 0; }
  }
  function hideGoal() { if (goalUntil) goalUntil = Math.min(goalUntil, Date.now()); }

  function post(path, body, done) {
    if (window.RTS_LOCAL) { window.RTS_LOCAL.post(path, body, done); return; }
    if (typeof body === 'function') { done = body; body = null; }
    var xhr = new XMLHttpRequest();
    xhr.open('POST', path);
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.onloadend = function () { if (done) done(xhr.status); };
    xhr.send(body ? JSON.stringify(body) : '');
  }

  function send(cmd) {
    if (live) post('cmd', cmd);
  }

  // ------------------------------------------------------------ geometry
  function resize() {
    var r = canvas.getBoundingClientRect();
    view.dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(r.width * view.dpr));
    canvas.height = Math.max(1, Math.round(r.height * view.dpr));
    if (!rep) return;
    if (cam.cx === null) { cam.cx = rep.w / 2; cam.cy = rep.h / 2; }
    applyCam();
  }
  window.addEventListener('resize', resize);

  // ------------------------------------------------------------- camera
  // zoom 1 = the whole map fits; cx, cy = the map point (in tiles) at
  // the centre of the canvas. Wheel zooms around the cursor; arrow keys,
  // the middle mouse button, the screen edges and the minimap pan.
  var cam = { zoom: 1, cx: null, cy: null };
  var ZOOM_MAX = 5;
  // Tilt mode (2.5D): the board turned by cam.angle and tipped back by
  // cam.pitch. Rotation eases toward cam.angleTo.
  cam.angle = 0; cam.angleTo = 0; cam.pitch = 0.82;
  // Presets (View menu): how far the board tips back when tilted.
  var PITCH = { tilted: 0.82, low: 1.05 };
  cam.pitchTo = PITCH.tilted;
  try { if (localStorage.getItem('rts.pitch') === 'low') cam.pitchTo = PITCH.low; } catch (e) { /* */ }
  cam.pitch = cam.pitchTo;
  var leavingTilt = false;  // easing back to top-down
  function applyCam() {
    var fit = Math.max(1e-3, Math.min(canvas.width / rep.w, canvas.height / rep.h));
    cam.zoom = Math.max(1, Math.min(ZOOM_MAX, cam.zoom));
    view.tile = fit * cam.zoom;
    proj.mode = opts.tilt ? 'tilt' : 'top';
    if (proj.mode === 'top') {
      var vw = canvas.width / view.tile, vh = canvas.height / view.tile;
      cam.cx = vw >= rep.w ? rep.w / 2 : Math.max(vw / 2, Math.min(rep.w - vw / 2, cam.cx));
      cam.cy = vh >= rep.h ? rep.h / 2 : Math.max(vh / 2, Math.min(rep.h - vh / 2, cam.cy));
    } else {
      // Turned, the map no longer lines up with the screen: keep the
      // centre on the map and let the edges show.
      cam.cx = Math.max(0, Math.min(rep.w, cam.cx));
      cam.cy = Math.max(0, Math.min(rep.h, cam.cy));
    }
    proj.tile = view.tile;
    proj.cx = cam.cx; proj.cy = cam.cy;
    proj.W = canvas.width; proj.H = canvas.height;
    proj.angle = cam.angle; proj.pitch = cam.pitch;
    proj.update();
  }
  // Zoom by factor f keeping the map point under canvas pixel (px, py)
  // where it is.
  function zoomAt(f, px_, py_) {
    if (!rep) return;
    var g0 = proj.toGround(px_, py_);
    cam.zoom *= f;
    applyCam();
    var g1 = proj.toGround(px_, py_);
    cam.cx += g0.x - g1.x;
    cam.cy += g0.y - g1.y;
    applyCam();
  }
  function lookAt(tx, ty) {
    glide = null;
    directorOff();
    cam.cx = tx;
    cam.cy = ty;
    applyCam();
  }
  // A smooth camera move (alerts): eases over about half a second; any
  // other camera move cancels it.
  var glide = null;
  function glideTo(tx, ty) {
    directorOff();
    glide = { x0: cam.cx, y0: cam.cy, x1: tx, y1: ty, t: 0, dur: 0.55 };
  }
  // Director camera (View menu or C; replays, or live once the match
  // is over or you are out and watching): the camera finds the action
  // by itself like a match broadcast. Every 2 s it scores 8-tile
  // patches of the map by fighting units and fresh falls (only what
  // the fog view can see), cuts with a slow glide to a new hot spot,
  // follows it smoothly, and between fights drifts to the biggest
  // army. Tilted, the board turns slowly too. Any pan, minimap click
  // or alert jump hands the camera back.
  var director = null, ambWait = 0;
  function directorAllowed() { return !live || watching || !!(rep && rep.end); }
  function toggleDirector() {
    if (!rep) return;
    if (director) { directorOff(true); return; }
    if (!directorAllowed()) { toast('The director camera is for replays and for watching after a match', 'info'); return; }
    director = { next: 0, tx: cam.cx, ty: cam.cy, label: '' };
    if (!$('director-chip')) $('stage').appendChild(el('div', { id: 'director-chip', role: 'status' }, '<i></i>Director<span></span>'));
    viewMenuState();
  }
  function directorOff(said) {
    if (!director) return;
    director = null;
    if ($('director-chip')) $('director-chip').remove();
    viewMenuState();
    if (said) toast('Director camera off', 'info');
  }
  function directorPick() {
    var fr = rep.frames[frameIndex()], prev = rep.frames[Math.max(0, frameIndex() - 6)], B = 8, cells = {}, S = sub();
    var add = function (x, y, w) {
      var key = Math.floor(x / B) + ',' + Math.floor(y / B), c = cells[key];
      if (!c) c = cells[key] = { w: 0, x: 0, y: 0 };
      c.w += w; c.x += x * w; c.y += y * w;
    };
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (k.cat !== 'u' || !canSee(fr, fogView, e)) return;
      if (e.order === 4) add(e.x / S, e.y / S, k.carry > 0 ? 0.5 : 1);
    });
    prev.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (fr.ents.has(e.id) || k.cat === 'n' || !canSee(prev, fogView, e)) return;
      add(e.x / S, e.y / S, k.cat === 'b' ? 6 : 3);
    });
    var best = null;
    Object.keys(cells).forEach(function (key) {
      var c = cells[key];
      // Neighbouring patches count half, so a fight on a patch edge is
      // not split in two.
      var p = key.split(',').map(Number), w = c.w;
      [[1, 0], [-1, 0], [0, 1], [0, -1]].forEach(function (d) { var n = cells[(p[0] + d[0]) + ',' + (p[1] + d[1])]; if (n) w += n.w / 2; });
      if (!best || w > best.w) best = { w: w, x: c.x / c.w, y: c.y / c.w };
    });
    if (best && best.w >= 3) return { x: best.x, y: best.y, label: 'the fighting' };
    // No fight: the biggest army of any side (or of yours, live).
    var armies = {};
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (k.cat !== 'u' || k.carry > 0 || !canSee(fr, fogView, e)) return;
      var a = armies[e.owner] || (armies[e.owner] = { n: 0, x: 0, y: 0 });
      a.n++; a.x += e.x / S; a.y += e.y / S;
    });
    var big = null;
    Object.keys(armies).forEach(function (o) { var a = armies[o]; if (a.n >= 3 && (!big || a.n > big.n)) big = { n: a.n, x: a.x / a.n, y: a.y / a.n, o: +o }; });
    if (big) return { x: big.x, y: big.y, label: (live && big.o === 1 ? 'your' : pName(big.o) + "'s") + ' army' };
    return null;
  }
  function updateDirector(dt) {
    if (!director || !rep) return;
    if (!directorAllowed()) { directorOff(); return; }
    director.next -= dt;
    if (director.next <= 0) {
      director.next = 2;
      var t = directorPick();
      if (t) {
        var far = Math.hypot(t.x - director.tx, t.y - director.ty) > 10;
        director.tx = t.x; director.ty = t.y;
        if (far) glide = { x0: cam.cx, y0: cam.cy, x1: t.x, y1: t.y, t: 0, dur: 1.8 };
        if (t.label !== director.label && $('director-chip')) {
          director.label = t.label;
          $('director-chip').querySelector('span').textContent = ' · ' + t.label;
        }
      }
    }
    if (!glide) {
      var f = Math.min(1, dt * 0.8);
      cam.cx += (director.tx - cam.cx) * f;
      cam.cy += (director.ty - cam.cy) * f;
      if (!proj.isTop() && !reduceMotion) {
        cam.angle += dt * 0.025; cam.angleTo = cam.angle;
      }
      applyCam();
    }
  }
  function updateGlide(dt) {
    if (!glide) return;
    glide.t = reduceMotion ? glide.dur : Math.min(glide.dur, glide.t + dt);
    var u = glide.t / glide.dur, e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
    var g = glide;
    cam.cx = g.x0 + (g.x1 - g.x0) * e;
    cam.cy = g.y0 + (g.y1 - g.y0) * e;
    if (g.z1 !== undefined) cam.zoom = g.z0 + (g.z1 - g.z0) * e;
    applyCam();
    if (glide === g && g.t >= g.dur) glide = null;
  }
  // A new mission flag, framed with your people (Peggy: tutorial 1's
  // camera went to the next flag and left the Salvagers off screen or
  // under the objectives box, as the lesson said to box them). Frames
  // the flag and your units (the selected ones when you have many),
  // zooming out only, in the part of the map the objectives box and
  // the chips leave free. Dale's mark glide calls it when it is there.
  // Returns false when it cannot (no map yet, tilted view).
  function frameFlag(fx_, fy_) {
    if (!rep || !rep.frames.length || !canvas.width || !proj.isTop()) return false;
    var fr = rep.frames[rep.frames.length - 1], S = sub(), pts = [[fx_ + 0.5, fy_ + 0.5]], mine = [];
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (e.owner === 1 && k && k.cat === 'u') mine.push(e);
    });
    if (mine.length > 16) {
      var picked = mine.filter(function (e) { return selected.indexOf(e.id) >= 0; });
      mine = picked.length && picked.length <= 16 ? picked : [];
    }
    mine.forEach(function (e) { pts.push([e.x / S, e.y / S]); });
    // The opening flag (first 3 s): the hall too, so the first view
    // shows home and where to go (Bill CHECK 22).
    if (fr.tick <= 3 * (rep.meta.tps || 20)) fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (e.owner === 1 && k && k.key === 'hq') pts.push([e.x / S, e.y / S]);
    });
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    pts.forEach(function (p) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); });
    var d = view.dpr || 1, cr = canvas.getBoundingClientRect();
    // Room taken: the objectives box on the left, the chips at the top,
    // the story lines at the bottom.
    var left = 0, top = 34, bot = 0, ob = $('story-objectives'), sl = $('story-log');
    if (sl && !sl.hidden && sl.offsetParent && sl.offsetHeight) bot = Math.min(cr.height / 3, sl.offsetHeight + 14);
    if (ob && !ob.hidden && ob.offsetParent) {
      var r = ob.getBoundingClientRect();
      if (r.width > 0 && r.right - cr.left < cr.width / 2) left = r.right - cr.left + 8;
    }
    var aw = canvas.width - left * d, ah = canvas.height - (top + bot) * d;
    var fit = Math.max(1e-3, Math.min(canvas.width / rep.w, canvas.height / rep.h));
    var pad = 2.5, t = Math.min(aw / (x1 - x0 + 2 * pad), ah / (y1 - y0 + 2 * pad));
    var z = Math.max(1, Math.min(cam.zoom, t / fit)), tile = fit * z;
    var cx = (x0 + x1) / 2 - (left * d / 2) / tile, cy = (y0 + y1) / 2 - ((top - bot) * d / 2) / tile;
    directorOff();
    glide = { x0: cam.cx, y0: cam.cy, x1: cx, y1: cy, z0: cam.zoom, z1: z, t: 0, dur: 0.9 };
    return true;
  }
  // The last alert's place; J or a click on its toast goes there.
  var lastAlert = null;
  // A story line about raiders at your camp (M5's "Ash Wind raiders at
  // our Cistern Hall!", Bill 4): find the raiders you can see nearest
  // your buildings (else your hall), make that the last alert, ping the
  // minimap and give a toast that J or a click follows.
  function raidAlert() {
    var fr = rep.frames[rep.frames.length - 1], S = sub(), mine = [], best = null;
    fr.ents.forEach(function (e) {
      if (e.owner === 1 && rep.kinds[e.kind].cat === 'b') mine.push(e);
    });
    if (!mine.length) return;
    var hall = mine.filter(function (e) { return rep.kinds[e.kind].key === 'hq'; })[0] || mine[0];
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (!e.owner || e.owner === 1 || civil(e.owner) || k.cat !== 'u' || !k.attack || !canSee(fr, 1, e)) return;
      mine.forEach(function (b) {
        var d = Math.hypot(e.x - b.x, e.y - b.y) / S;
        if (d < 14 && (!best || d < best.d)) best = { d: d, b: b };
      });
    });
    var near = best ? best.b : hall, sx = 0, sy = 0, n = 0;
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (!e.owner || e.owner === 1 || civil(e.owner) || k.cat !== 'u' || !k.attack || !canSee(fr, 1, e)) return;
      if (Math.hypot(e.x - near.x, e.y - near.y) / S < 14) { sx += e.x; sy += e.y; n++; }
    });
    var x = n ? sx / n / S : near.x / S, y = n ? sy / n / S : near.y / S;
    lastAlert = { x: x, y: y, raid: true, n: n };
    pings.push({ x: x, y: y, t: Date.now(), col: '#ff5a4a' });
    toast(n ? 'Raiders at your camp: ' + n + ' in sight' : 'Raiders at your ' + kindName(near.kind), 'alert', 1, jumpToAlert);
  }
  function jumpToAlert() {
    if (!lastAlert) { toast('No recent alerts', 'info'); return; }
    glideTo(lastAlert.x, lastAlert.y);
    pings.push({ x: lastAlert.x, y: lastAlert.y, t: Date.now(), col: '#ff5a4a' });
  }
  function panBy(dxPx, dyPx) {
    glide = null;
    directorOff();
    var d = proj.screenDelta(dxPx, dyPx);
    cam.cx += d.x;
    cam.cy += d.y;
    applyCam();
  }
  // Camera mode: top-down (default) or tilted. Turning eases.
  // The board tips back (and flattens again) over about half a second;
  // instant for tests and with prefers-reduced-motion.
  function setTilt(on, instant) {
    on = !!on;
    try { localStorage.setItem('rts.tilt', on ? '1' : '0'); } catch (e) { /* */ }
    var calm = instant || !rep || (typeof reduceMotion !== 'undefined' && reduceMotion);
    if (on) {
      if (!opts.tilt && !calm) cam.pitch = 0.02;
      opts.tilt = true;
      leavingTilt = false;
      if (calm) cam.pitch = cam.pitchTo;
    } else if (opts.tilt) {
      if (calm) {
        opts.tilt = false; leavingTilt = false;
        cam.angle = cam.angleTo = 0; cam.pitch = cam.pitchTo;
      } else {
        leavingTilt = true;
        cam.angleTo = Math.round(cam.angle / (2 * Math.PI)) * 2 * Math.PI;
      }
    }
    if ($('tilt-btn')) $('tilt-btn').classList.toggle('on', opts.tilt && !leavingTilt);
    if (rep) applyCam();
  }
  // A camera preset: 'top', 'tilted' or 'low'.
  function cameraPreset(p) {
    if (p === 'top') { setTilt(false); return; }
    cam.pitchTo = PITCH[p] || PITCH.tilted;
    try { localStorage.setItem('rts.pitch', p); } catch (e) { /* */ }
    setTilt(true);
  }
  function turnBy(steps) {
    if (!opts.tilt) setTilt(true);
    cam.angleTo += steps * Math.PI / 4;
  }
  function updateTurn(dt) {
    if (!rep) return;
    if (opts.tilt) {
      var goal = leavingTilt ? 0 : cam.pitchTo, dp = goal - cam.pitch;
      if (Math.abs(dp) > 1e-3) { cam.pitch += dp * Math.min(1, dt * 7); applyCam(); }
      else if (dp) { cam.pitch = goal; applyCam(); }
      if (leavingTilt && Math.abs(cam.pitch) < 0.01 && Math.abs(cam.angleTo - cam.angle) < 1e-3) {
        opts.tilt = false; leavingTilt = false;
        cam.angle = cam.angleTo = 0; cam.pitch = cam.pitchTo;
        applyCam();
        viewMenuState();
        return;
      }
    }
    var d = cam.angleTo - cam.angle;
    if (Math.abs(d) < 1e-4) { if (d) { cam.angle = cam.angleTo; applyCam(); } return; }
    cam.angle += d * Math.min(1, dt * 7);
    applyCam();
  }
  canvas.addEventListener('wheel', function (ev) {
    if (!rep) return;
    ev.preventDefault();
    if (ev.altKey) { orbitBy((ev.deltaY || ev.deltaX) > 0 ? 0.12 : -0.12, 0); return; }  // Alt + wheel turns
    var p = canvasPos(ev);
    zoomAt(ev.deltaY < 0 ? 1.25 : 0.8, p.x, p.y);
  }, { passive: false });
  // Free orbit ("turn the board in all directions"): Alt or Shift with
  // the middle button, or Alt with the left, drags the camera around:
  // across turns the board to any angle, up and down tips it from
  // nearly flat to low over the ground. Top view switches to tilt.
  var ORBIT_PITCH = [0.3, 1.2];
  function orbitBy(dAngle, dPitch) {
    glide = null;
    directorOff();
    if (!opts.tilt || leavingTilt) { setTilt(true, true); viewMenuState(); }
    cam.angle = cam.angleTo = cam.angle + dAngle;
    cam.pitch = cam.pitchTo = Math.max(ORBIT_PITCH[0], Math.min(ORBIT_PITCH[1], cam.pitch + dPitch));
    applyCam();
  }
  var orbitDrag = null;
  $('zoom-in').onclick = function () { zoomAt(1.25, canvas.width / 2, canvas.height / 2); };
  $('zoom-out').onclick = function () { zoomAt(0.8, canvas.width / 2, canvas.height / 2); };
  var keysHeld = {};
  var panDrag = null;  // middle-button drag: {x, y} last canvas px
  // Called every animation frame with the seconds since the last one.
  function updatePan(dt) {
    if (!rep) return;
    var v = 900 * view.dpr * dt, dx = 0, dy = 0;  // screen px per second
    if (keysHeld.ArrowLeft) dx -= v;
    if (keysHeld.ArrowRight) dx += v;
    if (keysHeld.ArrowUp) dy -= v;
    if (keysHeld.ArrowDown) dy += v;
    // Screen edges, only when zoomed in and not dragging a box.
    if (mouse.in && cam.zoom > 1.001 && !drag && !panDrag) {
      var m = 10 * view.dpr;
      if (mouse.x < m) dx -= v;
      else if (mouse.x > canvas.width - m) dx += v;
      if (mouse.y < m) dy -= v;
      else if (mouse.y > canvas.height - m) dy += v;
    }
    if (dx || dy) panBy(dx, dy);
  }

  // Minimap: the whole map, the fog of the current view, what that view
  // can see, and the camera's rectangle. Click or drag to move there.
  var mini = $('minimap'), mctx = mini.getContext('2d');
  function drawMinimap(frame, list) {
    // In the side panel (round 3): always there once a match is loaded.
    $('mini-box').hidden = false;
    var r = mini.getBoundingClientRect();
    var W = Math.max(1, Math.round(r.width * view.dpr)), H = Math.max(1, Math.round(r.height * view.dpr));
    if (mini.width !== W || mini.height !== H) { mini.width = W; mini.height = H; }
    var s = Math.min(W / rep.w, H / rep.h), ox = (W - s * rep.w) / 2, oy = (H - s * rep.h) / 2;
    mctx.setTransform(1, 0, 0, 1, 0, 0);
    mctx.fillStyle = '#140f0b';
    mctx.fillRect(0, 0, W, H);
    mctx.imageSmoothingEnabled = true;
    mctx.drawImage(terrain.canvas, ox, oy, s * rep.w, s * rep.h);
    if (fogView && fogCanvas) {
      mctx.imageSmoothingEnabled = false;
      mctx.drawImage(fogCanvas, 1, 1, rep.w, rep.h, ox, oy, s * rep.w, s * rep.h);
      mctx.imageSmoothingEnabled = true;
    }
    // A light vignette so the edges of the map read as edges.
    var mv = mctx.createRadialGradient(ox + s * rep.w / 2, oy + s * rep.h / 2, Math.min(s * rep.w, s * rep.h) * 0.3,
                                       ox + s * rep.w / 2, oy + s * rep.h / 2, Math.hypot(s * rep.w, s * rep.h) * 0.55);
    mv.addColorStop(0, 'rgba(30,18,8,0)');
    mv.addColorStop(1, 'rgba(30,18,8,.45)');
    mctx.fillStyle = mv;
    mctx.fillRect(ox, oy, s * rep.w, s * rep.h);
    // Resources as small diamonds, buildings as outlined blocks, units
    // as outlined dots (drawn last, on top).
    var md = view.dpr, units = [];
    mctx.lineWidth = Math.max(1, md * 0.8);
    mctx.strokeStyle = 'rgba(20,12,6,.85)';
    list.forEach(function (d) {
      if (!canSee(frame, fogView, d.e)) return;
      var k = rep.kinds[d.e.kind], x = ox + d.x / sub() * s, y = oy + d.y / sub() * s;
      if (k.cat === 'n') {
        var rr = Math.max(1.6 * md, s * 0.45);
        mctx.fillStyle = COLORS.res[k.resource] || '#ccc';
        mctx.beginPath();
        mctx.moveTo(x, y - rr); mctx.lineTo(x + rr, y); mctx.lineTo(x, y + rr); mctx.lineTo(x - rr, y);
        mctx.closePath();
        mctx.fill();
      } else if (k.cat === 'b') {
        var z = Math.max(3 * md, k.size * s * 0.9);
        mctx.fillStyle = COLORS.p[d.e.owner] || '#888';
        mctx.globalAlpha = d.e.built ? 1 : 0.55;
        mctx.fillRect(x - z / 2, y - z / 2, z, z);
        mctx.globalAlpha = 1;
        mctx.strokeRect(x - z / 2, y - z / 2, z, z);
      } else {
        units.push([x, y, COLORS.p[d.e.owner] || '#888']);
      }
    });
    var ur = Math.max(1.6 * md, s * 0.5);
    // One path per team colour (hundreds of dots in a big match).
    var byCol = {};
    units.forEach(function (u) { (byCol[u[2]] || (byCol[u[2]] = [])).push(u); });
    Object.keys(byCol).forEach(function (col) {
      mctx.fillStyle = col;
      mctx.beginPath();
      byCol[col].forEach(function (u) { mctx.moveTo(u[0] + ur, u[1]); mctx.arc(u[0], u[1], ur, 0, Math.PI * 2); });
      mctx.fill();
      mctx.stroke();
    });
    // Dust storm: the minimap browns out too, with bands drifting
    // across; a warning makes the frame pulse.
    var sl = typeof storm !== 'undefined' ? storm.lvl : 0;
    if (sl > 0.02) {
      mctx.save();
      mctx.beginPath();
      mctx.rect(ox, oy, s * rep.w, s * rep.h);
      mctx.clip();
      // The same night lean as the main view (grey-blue after dark).
      var mnt = stormNight();
      mctx.fillStyle = 'rgba(' + stormRgb([150, 100, 52], [70, 80, 100], mnt) + ',' + (0.5 * Math.min(1, sl * 1.4) * (1 - 0.3 * mnt)).toFixed(3) + ')';
      mctx.fillRect(ox, oy, s * rep.w, s * rep.h);
      for (var sb = 0; sb < 3; sb++) {
        var bx = ox + ((storm.t * 18 * md + sb * W / 3) % (W + 60 * md)) - 30 * md;
        mctx.fillStyle = 'rgba(' + stormRgb([205, 160, 100], [120, 132, 156], mnt) + ',' + (0.3 * sl).toFixed(3) + ')';
        mctx.beginPath();
        mctx.moveTo(bx, oy); mctx.lineTo(bx + 14 * md, oy);
        mctx.lineTo(bx - 10 * md, oy + H); mctx.lineTo(bx - 24 * md, oy + H);
        mctx.closePath();
        mctx.fill();
      }
      mctx.restore();
    }
    var warn = window.RTS_STORM_TEST || (window.RTS_LOCAL && window.RTS_LOCAL.storm);
    if (warn === 'warn' || warn === 'on') {
      var lab = warn === 'on' ? 'DUST STORM' : 'STORM COMING';
      mctx.font = 'bold ' + Math.round(9 * md) + 'px Bahnschrift, "Segoe UI", sans-serif';
      mctx.textBaseline = 'bottom';
      mctx.textAlign = 'left';
      var lw = mctx.measureText(lab).width + 8 * md;
      mctx.fillStyle = 'rgba(30,18,8,.8)';
      mctx.fillRect(3 * md, H - 15 * md, lw, 12 * md);
      mctx.fillStyle = '#f0c878';
      mctx.fillText(lab, 7 * md, H - 4 * md);
    }
    if (warn === 'warn') {
      var pulse = 0.5 + 0.5 * Math.sin(Date.now() / 250);
      mctx.strokeStyle = 'rgba(224,164,88,' + (0.4 + 0.5 * pulse).toFixed(3) + ')';
      mctx.lineWidth = 2 * md;
      mctx.strokeRect(ox + md, oy + md, s * rep.w - 2 * md, s * rep.h - 2 * md);
    }
    drawMiniMarks(s, ox, oy);
    // Pings: where something happened (under attack), fading rings.
    var nowMs = Date.now();
    pings = pings.filter(function (p) { return nowMs - p.t < 3000; });
    pings.forEach(function (p) {
      var f = (nowMs - p.t) / 3000, ring = (nowMs - p.t) % 1000 / 1000;
      mctx.strokeStyle = p.col;
      mctx.globalAlpha = 1 - f;
      mctx.lineWidth = 2 * view.dpr;
      mctx.beginPath();
      mctx.arc(ox + p.x * s, oy + p.y * s, (3 + ring * 9) * view.dpr, 0, Math.PI * 2);
      mctx.stroke();
      mctx.globalAlpha = 1;
    });
    // Camera outline: what the main view shows (a rectangle top-down, a
    // turned trapezoid when tilted), clipped to the map.
    mctx.save();
    mctx.beginPath();
    mctx.rect(ox, oy, s * rep.w, s * rep.h);
    mctx.clip();
    // Outside the view is dimmed a little; the view itself has a brass
    // edge with a dark line under it.
    var quad = proj.viewQuad();
    mctx.beginPath();
    mctx.rect(ox, oy, s * rep.w, s * rep.h);
    quad.forEach(function (q, i) {
      var qx = ox + q.x * s, qy = oy + q.y * s;
      if (i) mctx.lineTo(qx, qy); else mctx.moveTo(qx, qy);
    });
    mctx.closePath();
    mctx.fillStyle = 'rgba(15,9,4,.28)';
    mctx.fill('evenodd');
    mctx.beginPath();
    quad.forEach(function (q, i) {
      var qx = ox + q.x * s, qy = oy + q.y * s;
      if (i) mctx.lineTo(qx, qy); else mctx.moveTo(qx, qy);
    });
    mctx.closePath();
    mctx.strokeStyle = 'rgba(20,12,6,.8)';
    mctx.lineWidth = Math.max(2, 2.5 * view.dpr);
    mctx.stroke();
    mctx.strokeStyle = '#f0c878';
    mctx.lineWidth = Math.max(1, 1.2 * view.dpr);
    mctx.stroke();
    mctx.restore();
    mini.dataset.s = String(s);
    mini.dataset.ox = String(ox);
    mini.dataset.oy = String(oy);
  }
  var miniDrag = false;
  function miniPoint(ev) {
    var r = mini.getBoundingClientRect(), s = +mini.dataset.s || 1;
    return { x: ((ev.clientX - r.left) * view.dpr - (+mini.dataset.ox || 0)) / s,
             y: ((ev.clientY - r.top) * view.dpr - (+mini.dataset.oy || 0)) / s };
  }
  function miniLook(ev) {
    var p = miniPoint(ev);
    lookAt(p.x, p.y);
  }
  // Right-click on the minimap (Bill CHECK 13): selected units move
  // there; selected buildings set their rally point there.
  function miniOrder(ev) {
    if (!live || !rep || rep.end) return;
    var p = miniPoint(ev), tx = Math.floor(p.x), ty = Math.floor(p.y);
    if (tx < 0 || ty < 0 || tx >= rep.w || ty >= rep.h) return;
    var units = ownSelected();
    if (units.length) {
      send({ type: 'move', units: units.map(function (e) { return e.id; }), x: tx, y: ty, queue: ev.shiftKey });
      cmdMark('160,240,140', tx + 0.5, ty + 0.5);
      return;
    }
    var bs = ownBuildings();
    if (!bs.length) return;
    send({ type: 'rally', units: bs.map(function (e) { return e.id; }), x: tx, y: ty, target: 0 });
    cmdMark('255,225,77', tx + 0.5, ty + 0.5);
    toast('Rally point set: new units will go there', 'info');
  }
  mini.addEventListener('mousedown', function (ev) {
    if (rep && ev.button === 2) { ev.preventDefault(); ev.stopPropagation(); miniOrder(ev); return; }
    if (!rep || ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    miniDrag = true;
    miniLook(ev);
  });
  mini.addEventListener('contextmenu', function (ev) { ev.preventDefault(); });

  function sub() { return rep.meta.sub || 256; }
  // A sim position (sub-tile units) on the canvas, through the camera
  // projection; z in tiles.
  function scr(subX, subY, z) { return proj.toScreen(subX / sub(), subY / sub(), z || 0); }
  function toSub(px, py) {
    var g = proj.toGround(px, py);
    return { x: g.x * sub(), y: g.y * sub() };
  }
  function canvasPos(ev) {
    var r = canvas.getBoundingClientRect();
    return { x: (ev.clientX - r.left) * view.dpr, y: (ev.clientY - r.top) * view.dpr };
  }

  // ------------------------------------------------------------- terrain
  // Built once per map by art.js; the fog layer is one pixel per tile.
  function buildTerrain() {
    terrain = Art.buildTerrain(rep.w, rep.h, rep.terrain);
    ford = { key: null, cache: {}, base: null, anim: null };
    fogCanvas = document.createElement('canvas');
    fogCanvas.width = rep.w + 2;   // a one-tile border repeats the edge,
    fogCanvas.height = rep.h + 2;  // so the blur does not lighten it
  }

  // ---------------------------------------------------------------- fords
  // Mission 6's fords (Dale's hooks): live RTS_LOCAL.fords = [{ id, x0,
  // y0, x1, y1, name, flooded, nextTick }]; replays fold the "T <tick>
  // flood ..." lines (rep.floods) up to the play head. A dry ford's
  // open tiles are drawn as wet shallows (art code 3), a flooded one's
  // as water (code 2, also in rep.terrain, so placing and the ground
  // checks see it); rock stays rock. Each state's terrain picture is
  // built once and kept (by the fords' flooded flags), and the fallen
  // buildings' scars are painted back on after a swap. The change is
  // animated: the water spreads in from the river over about 3 s (the
  // tiles nearest standing water first) with a line of foam at its
  // edge, and drains the other way. In the last 20 s before high water
  // a dry ford pulses blue, and a chip counts down ("High water at the
  // North Ford in 12 s", "Low water in 40 s").
  var ford = { key: null, cache: {}, base: null, anim: null };
  var FORD_WARN = 20, FORD_ANIM = 3.2;
  function fordsNow() {
    if (!rep) return null;
    var L = window.RTS_LOCAL;
    if (live) return L && Array.isArray(L.fords) && L.fords.length ? L.fords : null;
    var log = rep.floods;
    if (!log || !log.length) return null;
    var t = Math.floor(headTick), by = {}, order = [];
    for (var i = 0; i < log.length; i++) {
      if (log[i].tick > t) continue;
      if (!by[log[i].id]) order.push(log[i].id);
      if (!by[log[i].id] || by[log[i].id].tick <= log[i].tick) by[log[i].id] = log[i];
    }
    return order.length ? order.map(function (id) { return by[id]; }) : null;
  }
  function fordTiles(f, fn) {
    var x0 = Math.max(0, Math.min(f.x0, f.x1)), x1 = Math.min(rep.w - 1, Math.max(f.x0, f.x1));
    var y0 = Math.max(0, Math.min(f.y0, f.y1)), y1 = Math.min(rep.h - 1, Math.max(f.y0, f.y1));
    for (var y = y0; y <= y1; y++) for (var x = x0; x <= x1; x++) fn(x, y, y * rep.w + x);
  }
  function updateFordTerrain() {
    var fs = fordsNow();
    if (!fs || !terrain) return;
    if (!ford.base) ford.base = Array.prototype.slice.call(rep.terrain);
    var key = fs.map(function (f) { return f.id + (f.flooded ? 1 : 0); }).join(',');
    if (key === ford.key) return;
    var base = ford.base, eff = base.slice(), art = base.slice();
    fs.forEach(function (f) {
      fordTiles(f, function (x, y, k) {
        if (base[k] !== 0) return;
        if (f.flooded) { eff[k] = 2; art[k] = 2; } else art[k] = 3;
      });
    });
    for (var i = 0; i < eff.length; i++) rep.terrain[i] = eff[i];
    var pristine = ford.cache[key];
    if (!pristine) pristine = ford.cache[key] = Art.buildTerrain(rep.w, rep.h, art);
    var prev = terrain, c = document.createElement('canvas');
    c.width = pristine.canvas.width; c.height = pristine.canvas.height;
    c.getContext('2d').drawImage(pristine.canvas, 0, 0);
    terrain = { canvas: c, T: pristine.T, waterTiles: pristine.waterTiles };
    terrainClean = { rep: rep, canvas: pristine.canvas };
    if (kills.rep === rep) kills.ruins.forEach(paintRuin);
    // Animate only a change seen as the match runs on (not the first
    // state, nor a jump in a replay).
    var old = {};
    String(ford.key || '').split(',').forEach(function (p) { if (p) old[p.slice(0, -1)] = p.slice(-1) === '1'; });
    var moved = ford.key === null ? [] : fs.filter(function (f) { return old[f.id] !== undefined && old[f.id] !== !!f.flooded; });
    var t = Math.floor(headTick), tps = rep.meta.tps || 20;
    var near = moved.length && moved.every(function (f) { return f.tick === undefined || t - f.tick < 4 * tps; });
    if (near && !reduceMotion) {
      ford.anim = { from: prev.canvas, T: prev.canvas.width / rep.w, t0: animT, fords: moved.map(function (f) {
        return { rising: !!f.flooded, delay: fordDelays(f) };
      }) };
    } else ford.anim = null;
    ford.key = key;
  }
  // Per open tile of a ford: 0..1, how far it is from standing water
  // (steps inside the rect from the tiles next to the river).
  function fordDelays(f) {
    var d = {}, q = [], base = ford.base, max = 0, inRect = {};
    var x0 = Math.min(f.x0, f.x1), y0 = Math.min(f.y0, f.y1);
    fordTiles(f, function (x, y, k) {
      if (base[k] !== 0) return;
      inRect[k] = true;
      var wet = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(function (o) {
        var nx = x + o[0], ny = y + o[1];
        return nx >= 0 && ny >= 0 && nx < rep.w && ny < rep.h && base[ny * rep.w + nx] === 2;
      });
      if (wet) { d[k] = 0; q.push(k); }
    });
    if (!q.length) fordTiles(f, function (x, y, k) { if (inRect[k] && (x === x0 || y === y0)) { d[k] = 0; q.push(k); } });
    for (var i = 0; i < q.length; i++) {
      var k = q[i], x = k % rep.w, y = (k - x) / rep.w;
      [[1, 0], [-1, 0], [0, 1], [0, -1]].forEach(function (o) {
        var nx = x + o[0], ny = y + o[1], nk = ny * rep.w + nx;
        if (nx < 0 || ny < 0 || nx >= rep.w || ny >= rep.h) return;
        if (inRect[nk] && d[nk] === undefined) { d[nk] = d[k] + 1; max = Math.max(max, d[nk]); q.push(nk); }
      });
    }
    Object.keys(inRect).forEach(function (k) { d[k] = d[k] === undefined ? 1 : max ? d[k] / max : 0; });
    return d;
  }
  // In the ground transform: the tide animation over the new terrain,
  // then the warning on a ford about to flood.
  function drawFords() {
    var a = ford.anim;
    if (a) {
      var el = animT - a.t0;
      if (el > FORD_ANIM || el < 0) ford.anim = null;
      else {
        a.fords.forEach(function (o) {
          Object.keys(o.delay).forEach(function (ks) {
            var k = +ks, x = k % rep.w, y = (k - x) / rep.w, dl = o.rising ? o.delay[ks] : 1 - o.delay[ks];
            var p = Math.max(0, Math.min(1, el / FORD_ANIM * 1.6 - dl * 0.6));
            if (p < 1) {
              ctx.globalAlpha = 1 - p;
              ctx.drawImage(a.from, x * a.T, y * a.T, a.T, a.T, x, y, 1, 1);
            }
            if (p > 0.15 && p < 0.85) {
              // The water's edge: foam (rising) or a wet glint (draining).
              ctx.globalAlpha = Math.sin((p - 0.15) / 0.7 * Math.PI) * (o.rising ? 0.55 : 0.35);
              ctx.fillStyle = o.rising ? '#eef6f2' : '#bcd6dc';
              var wv = Math.sin(animT * 6 + x * 1.7 + y * 2.3) * 0.12;
              ctx.fillRect(x + 0.1, y + 0.42 + wv, 0.8, 0.16);
            }
          });
        });
        ctx.globalAlpha = 1;
      }
    }
    var fs = fordsNow();
    if (!fs) return;
    var t = Math.floor(headTick), tps = rep.meta.tps || 20;
    fs.forEach(function (f) {
      var left = f.nextTick > 0 ? (f.nextTick - t) / tps : -1;
      if (f.flooded || left < 0 || left > FORD_WARN || (rep.end && t >= rep.end.tick)) return;
      var x0 = Math.min(f.x0, f.x1), y0 = Math.min(f.y0, f.y1), w = Math.abs(f.x1 - f.x0) + 1, h = Math.abs(f.y1 - f.y0) + 1;
      var pulse = 0.5 + 0.5 * Math.sin(animT * (left < 6 ? 9 : 4));
      ctx.fillStyle = 'rgba(70,150,210,' + (0.08 + 0.14 * pulse * (1 - left / FORD_WARN)).toFixed(3) + ')';
      ctx.fillRect(x0, y0, w, h);
      ctx.strokeStyle = 'rgba(150,210,255,' + (0.5 + 0.4 * pulse).toFixed(3) + ')';
      ctx.lineWidth = Math.max(0.05, 2 * view.dpr / view.tile);
      ctx.setLineDash([0.3, 0.2]);
      ctx.strokeRect(x0 + 0.05, y0 + 0.05, w - 0.1, h - 0.1);
      ctx.setLineDash([]);
    });
  }
  // The chip: the soonest high water within 20 s, else the soonest
  // low water.
  var fordChip = null;
  function updateFordChip() {
    var fs = fordsNow(), head = '', why = '';
    var t = Math.floor(headTick), tps = rep.meta.tps || 20, warn = null, low = null, next = null;
    if (fs && !(rep.end && t >= rep.end.tick)) fs.forEach(function (f) {
      if (!(f.nextTick > 0)) return;
      var left = Math.max(0, Math.ceil((f.nextTick - t) / tps));
      if (!f.flooded && left <= FORD_WARN && (!warn || left < warn.left)) warn = { f: f, left: left };
      if (!f.flooded && (!next || left < next.left)) next = { f: f, left: left };
      if (f.flooded && (!low || left < low.left)) low = { f: f, left: left };
    });
    if (warn) { head = 'High water at ' + warn.f.name + ' in ' + warn.left + ' s'; why = 'Anyone in the ford is swept away'; }
    else if (low) { head = 'Low water in ' + low.left + ' s'; why = low.f.name + ' is under water'; }
    // Low water, no warning yet (Bill r5): a quiet clock, one line.
    else if (next) head = 'Next high water in ' + Math.floor(next.left / 60) + ':' + ('0' + next.left % 60).slice(-2);
    var quiet = !warn && !low && !!next;
    if (!fordChip) {
      if (!head) return;
      fordChip = el('div', { id: 'ford-chip', role: 'status' }, '<b></b><span></span>');
      document.getElementById('stage').appendChild(fordChip);
    }
    fordChip.classList.toggle('warn', !!warn);
    fordChip.classList.toggle('quiet', quiet);
    var b = fordChip.firstChild, sp = fordChip.lastChild;
    if (b.textContent !== head) b.textContent = head;
    if (sp.textContent !== why) { sp.textContent = why; sp.hidden = !why; }
    fordChip.hidden = !head;
  }
  // --------------------------------------------------------------- zones
  // A held ground (M9's Market Stones; Dale's hook, map line "zone
  // stones 36 21 44 29 The Market Stones"): live RTS_LOCAL.zones = [{ id,
  // name, x0, y0, x1, y1, holder }], tiles inclusive. holder: 1 us, 2 or
  // 3 that side alone, 0 nobody, -1 contested (World::holderOf); when
  // a zone has none it is worked out here by the same rule (a soldier
  // of one side there and nobody else's unit). Drawn like a ford: a
  // dashed outline in the holder's colour (sand when nobody, a
  // red-orange flicker when contested), and a chip "Market Stones: ours
  // / contested / Iron Ferry" while the watches run: until the
  // objective with the zone's id is settled (M9's "stones"). Optional
  // extras a later map may give: short (the chip's name), nextTick and
  // nextName (a countdown), active: false.
  function zonesNow() {
    var L = window.RTS_LOCAL;
    if (!live || !L || !Array.isArray(L.zones) || !L.zones.length) return null;
    var objs = Array.isArray(L.objectives) ? L.objectives : [];
    var on = L.zones.filter(function (z) {
      if (z.active === false) return false;
      return !objs.some(function (o) { return o && o.id === z.id && o.state !== 0; });
    });
    return on.length ? on : null;
  }
  function zoneHolder(z, fr) {
    if (typeof z.holder === 'number') return z.holder;
    if (!fr) return 0;
    var x0 = Math.min(z.x0, z.x1), x1 = Math.max(z.x0, z.x1), y0 = Math.min(z.y0, z.y1), y1 = Math.max(z.y0, z.y1);
    var sides = {}, soldier = {}, n = 0;
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (!k || k.cat !== 'u' || !(e.owner > 0)) return;
      var tx = Math.floor(e.x / sub()), ty = Math.floor(e.y / sub());
      if (tx < x0 || tx > x1 || ty < y0 || ty > y1) return;
      if (!sides[e.owner]) { sides[e.owner] = true; n++; }
      if (!(k.carry > 0)) soldier[e.owner] = true;
    });
    if (n > 1) return -1;
    var only = +Object.keys(sides)[0] || 0;
    return only && soldier[only] ? only : 0;
  }
  function zoneWord(h) {
    if (h === -1) return 'contested';
    if (!h) return 'nobody holds them';
    return live && h === 1 ? 'ours' : pShort(h);
  }
  function drawZones() {
    var zs = zonesNow();
    if (!zs) return;
    var fr = rep.frames[frameIndex()];
    zs.forEach(function (z) {
      var h = zoneHolder(z, fr);
      var x0 = Math.min(z.x0, z.x1), y0 = Math.min(z.y0, z.y1), w = Math.abs(z.x1 - z.x0) + 1, hh = Math.abs(z.y1 - z.y0) + 1;
      var col = h > 0 ? COLORS.p[h] : h === -1 ? '#e8743c' : '#e8d3a8';
      var pulse = h === -1 ? 0.5 + 0.5 * Math.sin(animT * 7) : 0.5 + 0.5 * Math.sin(animT * 1.6);
      ctx.save();
      ctx.globalAlpha = h === 0 ? 0.06 : 0.1 + 0.06 * pulse;
      ctx.fillStyle = col;
      ctx.fillRect(x0, y0, w, hh);
      ctx.globalAlpha = h === 0 ? 0.55 : 0.7 + 0.25 * pulse;
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(0.05, 2 * view.dpr / view.tile);
      ctx.setLineDash([0.45, 0.25]);
      ctx.lineDashOffset = -animT * 0.4;
      ctx.strokeRect(x0 + 0.05, y0 + 0.05, w - 0.1, hh - 0.1);
      // Corner stones: four small squares so the ground reads as a place.
      ctx.setLineDash([]);
      ctx.globalAlpha = 0.85;
      ctx.fillStyle = '#d8c8a8';
      [[x0, y0], [x0 + w, y0], [x0, y0 + hh], [x0 + w, y0 + hh]].forEach(function (c) {
        ctx.fillRect(c[0] - 0.18, c[1] - 0.18, 0.36, 0.36);
      });
      ctx.restore();
    });
  }
  var zoneChip = null;
  function updateZoneChip() {
    var zs = zonesNow(), head = '', why = '', h = 0;
    var t = Math.floor(headTick), tps = rep.meta.tps || 20;
    var z = zs && !(rep.end && t >= rep.end.tick) ? zs[0] : null;
    if (z) {
      h = zoneHolder(z, rep.frames[frameIndex()]);
      var nm = z.short ? String(z.short) : String(z.name || 'The ground').replace(/^the /i, '');
      head = nm + ': ' + zoneWord(h);
      if (z.nextTick > t) {
        var left = Math.ceil((z.nextTick - t) / tps);
        why = (z.nextName ? String(z.nextName) : 'Next watch') + ' in ' + Math.floor(left / 60) + ':' + ('0' + left % 60).slice(-2);
      }
    }
    if (!zoneChip) {
      if (!head) return;
      zoneChip = el('div', { id: 'zone-chip', role: 'status' }, '<b></b><span></span>');
      document.getElementById('stage').appendChild(zoneChip);
    }
    zoneChip.className = h > 0 ? (live && h === 1 ? 'ours' : 'theirs') : h === -1 ? 'contested' : '';
    if (h > 0) zoneChip.style.setProperty('--zc', COLORS.p[h]); else zoneChip.style.removeProperty('--zc');
    var b = zoneChip.firstChild, sp = zoneChip.lastChild;
    if (b.textContent !== head) b.textContent = head;
    if (sp.textContent !== why) { sp.textContent = why; sp.hidden = !why; }
    zoneChip.hidden = !head;
  }
  function zonesState() {
    var zs = zonesNow(), fr = rep && rep.frames.length ? rep.frames[frameIndex()] : null;
    return { zones: zs ? zs.map(function (z) { return { id: z.id, holder: zoneHolder(z, fr) }; }) : null,
             chip: zoneChip && !zoneChip.hidden ? zoneChip.textContent : '' };
  }
  function fordsState() {
    return { fords: fordsNow(), key: ford.key, anim: !!ford.anim,
             chip: fordChip && !fordChip.hidden ? fordChip.textContent : '' };
  }

  // --------------------------------------------------------------- frames
  function frameIndex() { return R.frameAt(rep, Math.floor(headTick)); }

  // Entity list for drawing: positions interpolated between two frames.
  function currentEntities() {
    var i = frameIndex(), a = rep.frames[i], b = rep.frames[i + 1];
    var f = 0;
    if (b && b.tick > a.tick) f = Math.max(0, Math.min(1, (headTick - a.tick) / (b.tick - a.tick)));
    var out = [];
    a.ents.forEach(function (e) {
      var x = e.x, y = e.y;
      if (b && f > 0) {
        var eb = b.ents.get(e.id);
        if (eb) { x = e.x + (eb.x - e.x) * f; y = e.y + (eb.y - e.y) * f; }
      }
      out.push({ e: e, x: x, y: y });
    });
    return { frame: a, list: out };
  }

  function canSee(frame, p, e) {
    if (!p) return true;
    var tx = Math.floor(e.x / sub()), ty = Math.floor(e.y / sub());
    var k = rep.kinds[e.kind];
    if (e.owner === p) return true;
    var idx = ty * rep.w + tx;
    // Units and enemy buildings only while in sight: the replay holds the
    // current state, not what the player last saw, so showing an enemy
    // building on merely explored ground would leak new construction.
    if (k.cat !== 'n') return frame.vis[p][idx] === 1;
    return frame.exp[p][idx] === 1;  // resource nodes: once explored
  }

  // ------------------------------------------------- building memory
  // Live play: enemy buildings you have seen stay on the map, faded,
  // where you last saw them, until you see the spot again without
  // them. Right-click one to attack it (the sim takes an attack order
  // on any enemy). Only what you saw: nothing new leaks through fog.
  var memB = new Map(), memRep = null;
  function updateMemory(frame) {
    if (!live || fogView !== 1 || memRep !== rep) { memB.clear(); memRep = rep; if (!live || fogView !== 1) return; }
    frame.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (k.cat === 'b' && e.owner && e.owner !== 1 && canSee(frame, 1, e)) memB.set(e.id, e);
    });
    memB.forEach(function (m, id) {
      var tx = Math.floor(m.x / sub()), ty = Math.floor(m.y / sub());
      if (frame.vis[1][ty * rep.w + tx] !== 1) return;
      var now = frame.ents.get(id);
      if (!now || !canSee(frame, 1, now)) memB.delete(id);
    });
  }
  // Remembered buildings not in sight now: [{ e, x, y, mem: true }].
  function memList(frame) {
    var out = [];
    memB.forEach(function (m, id) {
      var now = frame.ents.get(id);
      if (now && canSee(frame, 1, now)) return;
      out.push({ e: m, x: m.x, y: m.y, mem: true });
    });
    return out;
  }
  function pickMem(px_, py_) {
    if (!memB.size) return null;
    var s = toSub(px_, py_), hit = null;
    memList(rep.frames[frameIndex()]).forEach(function (d) {
      var k = rep.kinds[d.e.kind], half = k.size * sub() / 2;
      var inside = Math.abs(s.x - d.x) <= half && Math.abs(s.y - d.y) <= half;
      if (!inside && !proj.isTop()) {
        var g2 = proj.toGround(px_, py_ + bHeight(k, d.e) * proj.tile * proj.h);
        inside = Math.abs(g2.x * sub() - d.x) <= half && Math.abs(g2.y * sub() - d.y) <= half;
      }
      if (inside) hit = d.e;
    });
    return hit;
  }

  // ----------------------------------------------------------------- draw
  // How tall each kind of building stands in tilt mode, in tiles.
  var ROLE_HEIGHT = { hq: 1.25, trainer: 0.75, shelter: 0.6, depot: 0.4 };
  var ROLE_WALL = { hq: '#8b8379', trainer: '#9c8a74', shelter: '#7a5a3a', depot: '#6b5a47' };
  function team(owner) { return COLORS.p[owner] || '#888888'; }
  function bHeight(k, e) {
    var h = ROLE_HEIGHT[roleOf(k)] || 0.6;
    return e.built ? h : h * Math.max(0.06, e.progress / Math.max(1, k.buildTicks));
  }

  // Section timings for draw() (test hook; off unless asked for).
  var prof = null, lapT = 0;
  function lap(name) {
    if (!prof) return;
    var t = performance.now();
    if (name) prof.ms[name] = (prof.ms[name] || 0) + (t - lapT);
    lapT = t;
  }
  function draw() {
    if (prof) { prof.frames++; lap(''); }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#1c1611';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (!rep) return;
    if (!proj.isTop()) drawSky();
    var cur = currentEntities(), frame = cur.frame;
    var byId = new Map();
    cur.list.forEach(function (d) { byId.set(d.e.id, d); });
    var rect = proj.visibleRect(rep.w, rep.h, 3);
    // Ground: the board (tilt), terrain, water shimmer, decals.
    if (!proj.isTop()) {
      Art.drawPrism(ctx, proj, 0, 0, rep.w, rep.h, -0.9, 0, '#5a4636', null);
    }
    proj.ground(ctx);
    ctx.imageSmoothingEnabled = true;
    updateFordTerrain();
    ctx.drawImage(terrain.canvas, 0, 0, rep.w, rep.h);
    drawFords();
    lap('prep+terrain');
    if (!lowFx()) Art.drawWater(ctx, terrain.waterTiles, animT, rect);
    lap('water');

    fx.low = lowFx();
    if (!snap) fx.drawGround(ctx, proj);
    if (!proj.isTop()) drawStandingRocks(rect);
    lap('decals+rocks');
    // Resource nodes lie on the ground, under the fog; buildings and
    // units stand above it.
    var things = [];
    cur.list.forEach(function (d) {
      var k = rep.kinds[d.e.kind], x = d.x / sub(), y = d.y / sub(), m = k.size / 2 + 2;
      if (!canSee(frame, fogView, d.e)) return;
      if (x < rect.x0 - m || x > rect.x1 + m || y < rect.y0 - m || y > rect.y1 + m) return;
      if (k.cat === 'n') drawNode(d, k);
      else things.push(d);
    });
    lap('nodes');
    if (!snap) updateMemory(frame);
    (snap ? [] : memList(frame)).forEach(function (d) {
      var k = rep.kinds[d.e.kind], x = d.x / sub(), y = d.y / sub(), m = k.size / 2 + 2;
      if (x < rect.x0 - m || x > rect.x1 + m || y < rect.y0 - m || y > rect.y1 + m) return;
      things.push(d);
    });
    if (fogView) drawFog(frame);
    drawZones();  // a known place: above the fog
    lap('memory+fog');
    if (!photo) drawRings(byId, frame);
    lap('rings');
    // Back to front: top-down, buildings first, then units by row;
    // tilted, by depth into the screen.
    if (proj.isTop()) {
      things.sort(function (a, b) {
        var ca = rep.kinds[a.e.kind].cat, cb = rep.kinds[b.e.kind].cat;
        return ca !== cb ? (ca === 'b' ? -1 : 1) : a.y - b.y;
      });
    } else {
      things.forEach(function (d) {
        var k = rep.kinds[d.e.kind], x = d.x / sub(), y = d.y / sub();
        // A building sorts by its nearest edge, so units behind it stay
        // behind it.
        d.depth = proj.depth(x, y) + (k.cat === 'b' ? k.size * 0.35 : 0);
      });
      things.sort(function (a, b) { return a.depth - b.depth; });
    }
    things.forEach(function (d) {
      var k = rep.kinds[d.e.kind];
      if (d.mem) { ctx.globalAlpha = 0.5; drawBuilding(d, k); ctx.globalAlpha = 1; }
      else if (k.cat === 'b') drawBuilding(d, k);
      else drawUnit(d, k, byId);
    });
    lap('sort+things');
    if (!snap) fx.drawAir(ctx, proj, view.dpr);
    lap('particles');
    if (opts.life && !snap) fx.drawAmbient(ctx, proj, view.dpr);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    lap('ambient');
    drawClouds();
    lap('clouds');
    drawDayTint(things);
    var bl = boltLevel();
    if (bl > 0 && !snap) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = 'rgba(200,210,255,' + (0.1 * bl).toFixed(3) + ')';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    lap('daytint');
    drawHaze();
    lap('haze');
    drawStorm();
    lap('storm');
    if (!photo) {  // photo mode: just the world
      things.forEach(function (d) { if (!d.mem) drawBar(d, rep.kinds[d.e.kind]); });
      drawRanks(things);
      drawOrders(byId);
      if (live) drawIdleMarks(byId);
      drawConvoyMarks(byId);
      if (live) drawBark(byId);
      if (live) drawCoach(byId);
      drawRallies(byId, frame);
      drawMarks();
    }
    lap('bars+orders+marks');
    if (placing >= 0 && mouse.in) drawGhost();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (live && !photo) drawAmoveCursor();
    if (drag) {
      ctx.fillStyle = 'rgba(255,233,168,.08)';
      ctx.fillRect(Math.min(drag.x0, drag.x1), Math.min(drag.y0, drag.y1),
                   Math.abs(drag.x1 - drag.x0), Math.abs(drag.y1 - drag.y0));
      ctx.strokeStyle = '#ffe9a8';
      ctx.lineWidth = Math.max(1, view.dpr);
      ctx.strokeRect(Math.min(drag.x0, drag.x1), Math.min(drag.y0, drag.y1),
                     Math.abs(drag.x1 - drag.x0), Math.abs(drag.y1 - drag.y0));
    }
    miniWait -= drawDt;
    if (miniWait <= 0 || !spritesOn) { miniWait = 1 / 15; drawMinimap(frame, cur.list); }
    lap('minimap');
    if (photo) return;
    if (rep.end && Math.floor(headTick) >= rep.end.tick) { if (!$('endcard')) drawBanner(result(rep.end.winner)); }
    else if (live && livePaused && !introOpen) drawPaused();
  }

  // Fog: one pixel per tile, drawn smoothed, so its edges are soft.
  var fogImg = null, fogSoft = null;
  function drawFog(frame) {
    var vis = frame.vis[fogView], exp = frame.exp[fogView], W2 = rep.w + 2, H2 = rep.h + 2;
    var g = fogCanvas.getContext('2d');
    if (!fogImg || fogImg.width !== W2 || fogImg.height !== H2) fogImg = g.createImageData(W2, H2);
    var px = fogImg.data;
    for (var y = 0; y < H2; y++)
      for (var x = 0; x < W2; x++) {
        var i = Math.min(rep.h - 1, Math.max(0, y - 1)) * rep.w + Math.min(rep.w - 1, Math.max(0, x - 1));
        var o = (y * W2 + x) * 4;
        px[o] = 20; px[o + 1] = 14; px[o + 2] = 10;
        px[o + 3] = vis[i] ? 0 : exp[i] ? 128 : 255;
      }
    g.putImageData(fogImg, 0, 0);
    // Blur it up to four pixels per tile: soft, round edges.
    if (!fogSoft || fogSoft.width !== W2 * 4 || fogSoft.height !== H2 * 4) {
      fogSoft = document.createElement('canvas');
      fogSoft.width = W2 * 4;
      fogSoft.height = H2 * 4;
    }
    var fs = fogSoft.getContext('2d');
    fs.clearRect(0, 0, fogSoft.width, fogSoft.height);
    fs.imageSmoothingEnabled = true;
    fs.filter = 'blur(2px)';
    fs.drawImage(fogCanvas, 0, 0, fogSoft.width, fogSoft.height);
    fs.filter = 'none';
    proj.ground(ctx);
    ctx.imageSmoothingEnabled = true;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, rep.w, rep.h);
    ctx.clip();
    ctx.drawImage(fogSoft, -1, -1, W2, H2);
    ctx.restore();
  }

  // Tilt view: rock tiles stand up as low rubble mesas, their tops
  // the same terrain picture lifted. Drawn back to front, before fog.
  var rockLayer = null, rockKey = '', miniWait = 0;
  function drawStandingRocks(rect) {
    if (view.tile < 10 * view.dpr) return;
    if (spritesOn) {
      var key = [proj.a, proj.b, proj.c, proj.d, proj.e, proj.f, proj.h, canvas.width, canvas.height].map(function (n) { return n.toFixed(3); }).join(',');
      if (!rockLayer || rockLayer.width !== canvas.width || rockLayer.height !== canvas.height) {
        rockLayer = document.createElement('canvas');
        rockLayer.width = canvas.width; rockLayer.height = canvas.height;
        rockKey = '';
      }
      if (key !== rockKey) {
        rockKey = key;
        var g = rockLayer.getContext('2d'), keep = ctx;
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, rockLayer.width, rockLayer.height);
        ctx = g;
        try { drawRocksNow(rect); } finally { ctx = keep; }
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(rockLayer, 0, 0);
      return;
    }
    drawRocksNow(rect);
  }
  function drawRocksNow(rect) {
    var T = terrain.T, cells = [];
    for (var y = Math.max(0, Math.floor(rect.y0)); y < Math.min(rep.h, Math.ceil(rect.y1)); y++) {
      for (var x = Math.max(0, Math.floor(rect.x0)); x < Math.min(rep.w, Math.ceil(rect.x1)); x++) {
        if (rep.terrain[y * rep.w + x] === 1) cells.push([x, y, proj.depth(x + 0.5, y + 0.5)]);
      }
    }
    cells.sort(function (a, b) { return a[2] - b[2]; });
    for (var i = 0; i < cells.length; i++) {
      var cx = cells[i][0], cy = cells[i][1];
      var z = 0.28 + 0.22 * Art.hash2(Math.floor(cx / 2), Math.floor(cy / 2)) + 0.08 * Art.hash2(cx, cy);
      Art.drawPrism(ctx, proj, cx, cy, cx + 1, cy + 1, 0, z, '#7a5c49', null, true);
      proj.ground(ctx, z);
      ctx.drawImage(terrain.canvas, cx * T, cy * T, T, T, cx, cy, 1, 1);
    }
  }

  // ------------------------------------------------------ sprite cache
  // Units, standing figures and resource nodes are drawn once into a
  // small offscreen canvas per look (kind, team, pose, animation step)
  // at the current zoom, then stamped with drawImage: one call instead
  // of dozens of paths each frame. Animation is quantised into steps
  // (walk 12, swing 6, idle motion 16 per 2 s), fine at game speed.
  // The cache empties when the zoom changes, and when it grows large.
  var sprites = new Map(), spriteTile = 0, SPRITE_MAX = 3000, spritesOn = true;
  // key: string; E: half size in units; ppu: pixels per unit;
  // paint(g): draws centred on (0, 0) in units.
  function sprite(key, E, ppu, paint) {
    if (spriteTile !== view.tile) { sprites.clear(); spriteTile = view.tile; }
    var s = sprites.get(key);
    if (prof) prof.ms[s ? 'hits' : 'misses'] = (prof.ms[s ? 'hits' : 'misses'] || 0) + 1;
    if (s) return s;
    if (sprites.size >= SPRITE_MAX) {  // drop the oldest fifth
      var drop = SPRITE_MAX / 5, it = sprites.keys();
      while (drop-- > 0) sprites.delete(it.next().value);
    }
    var px = Math.max(2, Math.ceil(2 * E * ppu));
    s = document.createElement('canvas');
    s.width = s.height = px;
    var g = s.getContext('2d');
    g.setTransform(px / (2 * E), 0, 0, px / (2 * E), px / 2, px / 2);
    paint(g);
    sprites.set(key, s);
    return s;
  }
  var TAU = Math.PI * 2;
  function qWrap(v, n) { var u = ((v % TAU) + TAU) % TAU; return Math.round(u / TAU * n) % n; }
  function drawNode(d, k) {
    var e = d.e, m = nodeMax.get(e.id) || 0;
    if (e.amount > m) { m = e.amount; nodeMax.set(e.id, m); }
    proj.at(ctx, d.x / sub(), d.y / sub(), 0);
    var frac = m ? e.amount / m : 1;
    if (!spritesOn) { Art.drawNode(ctx, k.resource, k.size, frac, animT, e.id); return; }
    // Scrap heaps and gardens hold still; springs and salt pans keep
    // 8 steps of their 2 s ripple / glint cycle.
    var res = k.resource, fq = Math.round(frac * 12) / 12;
    var tq = (res === 0 || res === 2) ? Math.floor((animT % 2) * 4) / 4 : 0;
    var E = k.size * 0.75;
    var img = sprite('n' + e.id + '|' + fq + '|' + tq, E, view.tile, function (g) {
      Art.drawNode(g, res, k.size, fq, tq, e.id);
    });
    ctx.drawImage(img, -E, -E, 2 * E, 2 * E);
  }

  function drawBuilding(d, k) {
    var e = d.e, x = d.x / sub(), y = d.y / sub(), role = roleOf(k);
    var o = { team: team(e.owner), built: e.built, progress: k.buildTicks ? e.progress / k.buildTicks : 1,
              hp: e.hp / k.hp, t: animT, id: e.id };
    var z = 0;
    if (!proj.isTop()) {
      z = bHeight(k, e);
      var hs = k.size * 0.45;
      Art.drawPrism(ctx, proj, x - hs, y - hs, x + hs, y + hs, 0, z, ROLE_WALL[role] || '#8d8378',
                    e.built ? o.team : null);
    }
    proj.at(ctx, x, y, z);
    Art.drawBuilding(ctx, role, k.size, o);
    // Smoke from a burning building.
    if (!d.mem && e.built && o.hp < 0.5 && Math.random() < drawDt * (o.hp < 0.25 ? 7 : 2.5))
      fx.smoke(x + (Math.random() - 0.5) * k.size * 0.5, y + (Math.random() - 0.5) * k.size * 0.5, z + 0.3);
  }

  function roleOf(k) {
    if (k.trains.some(function (i) { return rep.kinds[i] && rep.kinds[i].carry > 0; })) return 'hq';
    if (k.trains.length) return 'trainer';
    if (k.dropMask) return 'depot';
    if (k.pop > 0) return 'shelter';
    return '';
  }
  function unitRole(k) {
    if (k.carry > 0) return 'worker';
    if (k.range > 0) return 'slinger';
    if (k.key.indexOf('fast') === 0) return 'rider';
    return 'breaker';
  }

  // Drawn unit size in canvas px: well above the body radius so units
  // read at a glance (round 2: they were about 4 px across at the
  // whole-map scale), with a floor for small zoom levels.
  function unitDrawR(k) {
    var t = view.tile, body = k.radius / sub() * t;
    // Look-and-feel pass (Hank: salvagers were dots at the default
    // zoom): bigger again, with a floor of 7 CSS px.
    return Math.max(7 * view.dpr, body * (k.carry > 0 ? 1.75 : 2));
  }
  // Height of a standing figure in the tilt view, tiles.
  function figureH(k) {
    return Math.max(0.8, unitDrawR(k) / view.tile * 2.7) * (unitRole(k) === 'rider' ? 1.15 : 1);
  }
  function unitLift() { return proj.isTop() ? 0 : 0.12; }

  function drawUnit(d, k, byId) {
    var e = d.e, x = d.x / sub(), y = d.y / sub(), role = unitRole(k);
    var face = null, working = false, aiming = false, tgt = e.target ? byId.get(e.target) : null;
    if (tgt && (e.order === 2 || e.order === 4 || e.order === 5)) {
      var tx = tgt.x / sub(), ty = tgt.y / sub(), dist = Math.hypot(tx - x, ty - y);
      var reach = (rep.kinds[tgt.e.kind].size || 0) / 2 + 0.9;
      face = Math.atan2(ty - y, tx - x);
      working = (e.order === 2 || e.order === 5) && dist < reach;
      aiming = e.order === 4 && k.range > 0 && dist < k.range / sub() + 1.5;
    }
    var a = snap ? snapPose(e, x, y, face) : fx.stepUnit(e.id, x, y, face, drawDt, role === 'rider', true);
    var rT = unitDrawR(k) / view.tile;
    var o = {
      team: team(e.owner), facing: a.facing, walk: a.walk, moving: a.moving,
      carry: k.carry ? e.carry / k.carry : 0, carryRes: e.carryKind, swing: a.swing,
      aiming: aiming, working: working, t: animT, id: e.id, lod: unitDrawR(k) < 6 * view.dpr
    };
    // Tilt view: people stand up. Shadow and team ring on the ground,
    // then an upright figure facing left or right on screen.
    if (!proj.isTop() && !o.lod) {
      var H = figureH(k);
      if (H * view.tile >= 14 * view.dpr) {
        proj.at(ctx, x, y, 0);
        var paintFoot = function (g) {
          Art.shadowEllipse(g, 0, 0, rT * 0.95, rT * 0.95, 0.3);
          g.strokeStyle = o.team; g.lineWidth = 0.05;
          g.beginPath(); g.arc(0, 0, rT * (role === 'rider' ? 1.1 : 0.85), 0, Math.PI * 2); g.stroke();
        };
        if (spritesOn) {
          var GE = rT * 1.3;
          ctx.drawImage(sprite('g' + role + '|' + o.team + '|' + rT.toFixed(4), GE, view.tile, paintFoot), -GE, -GE, 2 * GE, 2 * GE);
        } else paintFoot(ctx);
        proj.billboard(ctx, x, y, 0);
        var sx = proj.a * Math.cos(a.facing) + proj.c * Math.sin(a.facing);
        if (!spritesOn) {
          if (sx < 0) ctx.scale(-1, 1);
          Art.drawFigure(ctx, role, H, o);
          return;
        }
        var q = poseKey(o, role), flip = sx < 0;
        // The figure stands on its feet at (0, 0), about H tall; the
        // box is H * 1.3 each way (riders' lances reach far).
        var FE = H * 1.3;
        var fimg = sprite('f' + role + '|' + o.team + '|' + H.toFixed(3) + '|' + flip + '|' + q.key, FE, view.tile, function (g) {
          if (flip) g.scale(-1, 1);
          Art.drawFigure(g, role, H, q.o);
        });
        ctx.drawImage(fimg, -FE, -FE, 2 * FE, 2 * FE);
        return;
      }
    }
    var bob = a.moving ? Math.abs(Math.sin(a.walk)) : Math.abs(Math.sin(animT * 1.3 + e.id)) * 0.28;
    proj.at(ctx, x, y, unitLift() + bob * 0.05);
    if (bob) ctx.scale(1 + bob * 0.05, 1 + bob * 0.05);
    if (!spritesOn) { Art.drawUnit(ctx, role, rT, o); return; }
    var uq = poseKey(o, role), fb = Math.round(((o.facing || 0) % TAU + TAU) % TAU / TAU * 16) % 16;
    uq.o.facing = fb / 16 * TAU;
    var UE = rT * 2.4;
    var uimg = sprite('u' + role + '|' + o.team + '|' + rT.toFixed(4) + '|' + fb + '|' + o.lod + '|' + uq.key, UE, view.tile, function (g) {
      Art.drawUnit(g, role, rT, uq.o);
    });
    ctx.drawImage(uimg, -UE, -UE, 2 * UE, 2 * UE);
  }
  // A unit's look, quantised for the sprite cache: the steps that show
  // and a copy of o with exactly those values (so the sprite matches
  // its key). Idle motion (cloak, tools, sling) runs on o.t + o.id;
  // those are folded into one 2 s cycle of 16 steps.
  function poseKey(o, role) {
    var walk = o.moving ? qWrap(o.walk, 8) : -1;
    var swing = o.swing > 0 ? Math.min(4, Math.ceil(o.swing * 4)) : 0;
    // Idle motion: 8 steps; while walking it follows the steps (a
    // cloak flaps with the stride), which keeps the number of looks down.
    var anim = true;  // every unit gets idle motion (weight shift, breathing)
    var tq = !anim ? 0 : walk >= 0 ? walk : qWrap(o.t * Math.PI + o.id * 0.7, 8);
    var carry = o.carry > 0 ? Math.max(1, Math.round(o.carry * 4)) : 0;
    var q = {
      team: o.team, facing: o.facing, walk: walk < 0 ? 0 : walk / 8 * TAU, moving: walk >= 0,
      carry: carry / 4, carryRes: o.carryRes, swing: swing / 4, aiming: o.aiming, working: o.working,
      t: tq / 8 * 2, id: 0, lod: o.lod
    };
    return { o: q, key: walk + '|' + swing + '|' + tq + '|' + carry + '|' + o.carryRes + '|' + (o.aiming ? 1 : 0) + (o.working ? 1 : 0) };
  }

  // Health bars, upright over the thing, in screen space.
  // Veterans: the viewer credits a fall to the attacker that had it as
  // its attack target in the frame before, nearest first (cosmetic: the
  // sim keeps no such count). Kept up to the play head, recounted after
  // a jump back. 2 kills earn a chevron over the health bar, 5 two,
  // 9 three; the selection panel and the tooltip give the count.
  var kills = { rep: null, upto: 0, n: new Map(), log: [], ruins: [] };
  function creditKills(fr, from, to, K) {
    var S = sub();
    for (var i = from + 1; i <= to; i++) {
      var a = fr[i - 1], b = fr[i];
      a.ents.forEach(function (v) {
        if (b.ents.has(v.id) || !v.owner || rep.kinds[v.kind].cat === 'n') return;
        var best = null, bd = 1e18;
        a.ents.forEach(function (u) {
          if (u.target !== v.id || u.order !== 4 || !b.ents.has(u.id)) return;
          var dd = (u.x - v.x) * (u.x - v.x) + (u.y - v.y) * (u.y - v.y);
          if (dd < bd) { bd = dd; best = u; }
        });
        if (!best) return;
        var c = (K.n.get(best.id) || 0) + 1;
        K.n.set(best.id, c);
        K.log.push({ id: best.id, kind: best.kind, owner: best.owner, t: a.tick, x: v.x / S, y: v.y / S, kx: best.x / S, ky: best.y / S, n: c });
      });
    }
  }
  function updateKills() {
    var fi = frameIndex();
    if (rep.ledger) return killsFromLedger(rep.frames[fi].tick);
    if (kills.rep !== rep || fi < kills.upto) {
      kills = { rep: rep, upto: 0, n: new Map(), log: [], ruins: [] };
      cleanTerrain();
    }
    if (fi > kills.upto) {
      creditKills(rep.frames, kills.upto, fi, kills);
      scarTerrain(kills.upto, fi);
      kills.upto = fi;
    }
  }
  // Live play: the ledger credits every fall as frames arrive (before
  // old frames are thinned); the play head takes them up to its time.
  function killsFromLedger(ft) {
    var L = rep.ledger;
    if (kills.rep !== rep || ft < kills.t) {
      kills = { rep: rep, upto: 0, t: 0, ki: 0, ri: 0, n: new Map(), log: [], ruins: [] };
      cleanTerrain();
    }
    if (!terrainClean || terrainClean.rep !== rep) cleanTerrain();
    for (; kills.ki < L.kills.log.length && L.kills.log[kills.ki].t < ft; kills.ki++) {
      var l = L.kills.log[kills.ki];
      kills.n.set(l.id, l.n); kills.log.push(l);
    }
    for (; kills.ri < L.ruins.length && L.ruins[kills.ri].t < ft; kills.ri++) {
      kills.ruins.push(L.ruins[kills.ri]);
      if (terrain) paintRuin(L.ruins[kills.ri]);
    }
    kills.t = ft;
  }
  // Scars: a building that falls leaves its burnt footprint painted
  // into the terrain picture for good (no cost per frame): a scorched
  // pad, the charred stubs of its corner posts and a few fallen beams.
  // A jump back restores the clean terrain (kept once) and repaints.
  var terrainClean = null;
  function cleanTerrain() {
    if (!terrain) return;
    var g = terrain.canvas.getContext('2d');
    if (!terrainClean || terrainClean.rep !== rep) {
      var c = document.createElement('canvas');
      c.width = terrain.canvas.width; c.height = terrain.canvas.height;
      c.getContext('2d').drawImage(terrain.canvas, 0, 0);
      terrainClean = { rep: rep, canvas: c };
      return;
    }
    // Art.buildTerrain may leave alpha or blending set on this context.
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = 'copy'; g.filter = 'none';
    g.drawImage(terrainClean.canvas, 0, 0);
    g.restore();
  }
  function scarTerrain(from, to) {
    if (!terrain) return;
    if (!terrainClean || terrainClean.rep !== rep) cleanTerrain();
    var fr = rep.frames, S = sub();
    for (var i = from + 1; i <= to; i++) {
      var a = fr[i - 1], b = fr[i];
      a.ents.forEach(function (e) {
        var k = rep.kinds[e.kind];
        if (k.cat !== 'b' || b.ents.has(e.id) || !e.built) return;
        var ru = { t: a.tick, id: e.id, x: e.x / S, y: e.y / S, h: k.size / 2 };
        kills.ruins.push(ru);
        paintRuin(ru);
      });
    }
  }
  // Highlight prints (CHECK 2-9): the terrain with only the ruins of
  // buildings that had fallen by tick t; null puts every ruin back.
  function ruinsAt(t) {
    if (!terrain || !terrainClean || terrainClean.rep !== rep || kills.rep !== rep) return;
    var ft = t === null ? Infinity : rep.frames[R.frameAt(rep, t)].tick;
    cleanTerrain();
    kills.ruins.forEach(function (ru) { if (ru.t < ft) paintRuin(ru); });
  }
  function paintRuin(ru) {
    var T = terrain.canvas.width / rep.w, g = terrain.canvas.getContext('2d');
    var x = ru.x, y = ru.y, h = ru.h, R = (ru.id * 2654435761) >>> 0;
    var rnd = function () { R ^= R << 13; R >>>= 0; R ^= R >>> 17; R ^= R << 5; R >>>= 0; return R / 4294967296; };
    g.save();
    g.setTransform(T, 0, 0, T, x * T, y * T);
    g.globalAlpha = 1; g.globalCompositeOperation = 'source-over'; g.filter = 'none';
    var gr = g.createRadialGradient(0, 0, h * 0.2, 0, 0, h * 1.15);
    gr.addColorStop(0, 'rgba(38,26,18,.55)'); gr.addColorStop(0.7, 'rgba(48,34,22,.3)'); gr.addColorStop(1, 'rgba(48,34,22,0)');
    g.fillStyle = gr;
    g.fillRect(-h * 1.2, -h * 1.2, h * 2.4, h * 2.4);
    g.strokeStyle = 'rgba(30,20,12,.22)'; g.lineWidth = 0.06; g.setLineDash([0.3, 0.2]);
    g.strokeRect(-h * 0.85, -h * 0.85, h * 1.7, h * 1.7); g.setLineDash([]);
    g.fillStyle = 'rgba(22,15,10,.8)';
    [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(function (c) { g.fillRect(c[0] * h * 0.85 - 0.07, c[1] * h * 0.85 - 0.07, 0.14, 0.14); });
    g.lineWidth = 0.08; g.strokeStyle = 'rgba(26,18,12,.5)'; g.lineCap = 'round';
    for (var j = 0; j < 3 + Math.floor(rnd() * 3); j++) {
      var bx = (rnd() - 0.5) * h * 1.4, by = (rnd() - 0.5) * h * 1.4, ba = rnd() * Math.PI, bl = 0.3 + rnd() * h * 0.6;
      g.beginPath(); g.moveTo(bx - Math.cos(ba) * bl / 2, by - Math.sin(ba) * bl / 2); g.lineTo(bx + Math.cos(ba) * bl / 2, by + Math.sin(ba) * bl / 2); g.stroke();
    }
    g.restore();
  }
  function rankOf(n) { return n >= 9 ? 3 : n >= 5 ? 2 : n >= 2 ? 1 : 0; }
  var RANK_NAMES = ['', 'Blooded', 'Veteran', 'Hero of the basin'];
  // A unit of yours that goes up a rank (2, 5, 9 kills) says so in
  // live play: gold words rising off it and a short brass call. Kills
  // caught up after a jump or a reset, or more than 4 s of game time
  // old (a hidden tab catching up), are not called out.
  var rankSeen = { k: null, n: 0, last: null };
  function rankCallouts() {
    if (rankSeen.k !== kills) { rankSeen.k = kills; rankSeen.n = kills.log.length; return; }
    var log = kills.log, old = headTick - 4 * (rep.meta.tps || 20);
    if (!live) { rankSeen.n = log.length; return; }
    for (; rankSeen.n < log.length; rankSeen.n++) {
      var l = log[rankSeen.n];
      if (l.owner !== 1 || l.t < old || rankOf(l.n) <= rankOf(l.n - 1)) continue;
      fx.text(l.kx, l.ky - 1.0, kindName(l.kind) + ': ' + RANK_NAMES[rankOf(l.n)] + '!', '#ffd36a', 2.6);
      rankSeen.last = { id: l.id, rank: rankOf(l.n), t: l.t, x: l.kx, y: l.ky };
      cuePlay('rankUp', 0.8);
    }
  }
  function drawRanks(things) {
    if (!kills.n.size) return;
    var d = view.dpr;
    things.forEach(function (t) {
      var k = rep.kinds[t.e.kind];
      if (k.cat !== 'u' || t.mem) return;
      var rk = rankOf(kills.n.get(t.e.id) || 0);
      if (!rk) return;
      var r = unitDrawR(k), p = proj.toScreen(t.x / sub(), t.y / sub(), unitLift());
      var cw = Math.max(7 * d, r * 0.5), x = p.x - r - cw - 3 * d, y = p.y - r - Math.max(4, r * 0.5) - cw * 0.2;
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      for (var i = 0; i < rk; i++) {
        var yy = y + i * cw * 0.42;
        ctx.beginPath();
        ctx.moveTo(x, yy + cw * 0.45); ctx.lineTo(x + cw / 2, yy); ctx.lineTo(x + cw, yy + cw * 0.45);
        ctx.strokeStyle = 'rgba(15,10,6,.85)'; ctx.lineWidth = Math.max(3, cw * 0.36); ctx.stroke();
        ctx.strokeStyle = rk === 3 ? '#ffd86a' : '#e0a458'; ctx.lineWidth = Math.max(1.5, cw * 0.18); ctx.stroke();
      }
      ctx.lineCap = 'butt'; ctx.lineJoin = 'miter';
    });
  }

  function drawBar(d, k) {
    var e = d.e;
    if (e.hp >= k.hp && !(k.cat === 'b' && !e.built)) return;
    if (k.cat === 'b' && !e.built) return;  // the scaffold shows progress
    var x = d.x / sub(), y = d.y / sub(), p, w;
    if (k.cat === 'b') {
      p = proj.toScreen(x, y - k.size / 2, proj.isTop() ? 0 : bHeight(k, e) + 0.2);
      w = k.size * view.tile * 0.8;
      p.y -= Math.max(4, view.tile * 0.2);
    } else {
      var r = unitDrawR(k);
      p = proj.toScreen(x, y, unitLift());
      p.y -= r + Math.max(4, r * 0.5);
      w = 2 * r;
    }
    bar(p.x - w / 2, p.y, w, e.hp / k.hp, null);
  }

  function bar(x, y, w, f, color) {
    var h = Math.max(3 * view.dpr, view.tile * 0.12);
    ctx.fillStyle = 'rgba(15,10,6,.75)';
    ctx.fillRect(x - 1, y - 1, w + 2, h + 2);
    ctx.fillStyle = color || (f > 0.5 ? '#7bd35a' : f > 0.25 ? '#e6c229' : '#e5533d');
    ctx.fillRect(x, y, w * Math.max(0, Math.min(1, f)), h);
    ctx.fillStyle = 'rgba(255,255,255,.25)';
    ctx.fillRect(x, y, w * Math.max(0, Math.min(1, f)), Math.max(1, h * 0.35));
  }

  // Selection and hover rings, on the ground under each thing.
  function drawRings(byId, frame) {
    // Drop what is gone or out of sight: an enemy that walks into the
    // fog must not stay outlined and described (Peggy F4).
    selected = selected.filter(function (id) { return byId.has(id) && canSee(frame, fogView, byId.get(id).e); });
    var show = selected.slice();
    if (hoverId && show.indexOf(hoverId) < 0 && byId.has(hoverId) && canSee(frame, fogView, byId.get(hoverId).e)) show.push(hoverId);
    show.forEach(function (id) {
      var d = byId.get(id), e = d.e, k = rep.kinds[e.kind], hover = selected.indexOf(id) < 0;
      var col = k.cat === 'n' ? '#f4f1ea' : (live ? e.owner === 1 : true) ? '#ffe14d' : '#ff6b5a';
      if (live && e.owner && e.owner !== 1) col = civil(e.owner) ? CIVIL_COL : '#ff6b5a';
      var x = d.x / sub(), y = d.y / sub();
      proj.at(ctx, x, y, 0);
      ctx.globalAlpha = hover ? 0.45 : 1;
      ctx.strokeStyle = col;
      if (k.cat === 'u') {
        var r = unitDrawR(k) / view.tile * 0.95 + 0.06;
        ctx.fillStyle = col;
        ctx.globalAlpha = hover ? 0.1 : 0.16;
        ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = hover ? 0.45 : 1;
        ctx.lineWidth = Math.max(1.5 * view.dpr / view.tile, 0.05);
        ctx.setLineDash([r * 0.5, r * 0.28]);
        ctx.lineDashOffset = -animT * 0.5;
        ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.stroke();
        ctx.setLineDash([]);
      } else {
        // Corner brackets around the footprint.
        var h = k.size / 2 + 0.06, c = Math.min(0.45, k.size * 0.2);
        ctx.lineWidth = Math.max(2 * view.dpr / view.tile, 0.07);
        ctx.beginPath();
        [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(function (s) {
          ctx.moveTo(s[0] * h, s[1] * (h - c));
          ctx.lineTo(s[0] * h, s[1] * h);
          ctx.lineTo(s[0] * (h - c), s[1] * h);
        });
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    });
  }

  // Where each selected unit is headed: a dashed line and a marker.
  function drawOrders(byId) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    selected.forEach(function (id) {
      var d = byId.get(id);
      if (!d) return;
      var k = rep.kinds[d.e.kind], e = d.e;
      if (k.cat !== 'u') return;
      var p = scr(d.x, d.y), q = null, col = '#ffe14d';
      if (e.order === 1 || e.order === 6) q = scr((e.ox + 0.5) * sub(), (e.oy + 0.5) * sub());
      if (e.order === 6) col = '#ff9a4a';  // attack-move: orange
      else if (e.order === 1) { /* move */ }
      else if (e.target && byId.has(e.target)) {
        var td = byId.get(e.target);
        q = scr(td.x, td.y);
        if (e.order === 4) col = '#ff6b5a';
        else if (e.order === 2) col = '#bfe3ff';
      }
      if (!q) return;
      ctx.strokeStyle = col;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = Math.max(1, view.tile / 14);
      ctx.setLineDash([4 * view.dpr, 5 * view.dpr]);
      ctx.lineDashOffset = -animT * 12 * view.dpr;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      if (e.order === 1 || e.order === 6) {
        var s = Math.max(3 * view.dpr, view.tile * 0.15);
        ctx.strokeStyle = col;
        ctx.lineWidth = Math.max(1.5, view.tile / 12);
        ctx.beginPath();
        ctx.moveTo(q.x - s, q.y - s); ctx.lineTo(q.x + s, q.y + s);
        ctx.moveTo(q.x + s, q.y - s); ctx.lineTo(q.x - s, q.y + s);
        ctx.stroke();
      }
    });
  }

  // The light of the day: a gentle see-through wash that runs
  // through noon, a golden afternoon, dusk, a blue night and dawn, with
  // the clock of the match (Fx.dayTint); at night, lamps glow at the
  // finished buildings. Toggle: the Day button (opts.day).
  var lastTint = null;
  // Tilt view: behind the board, a sky that follows the time of day
  // (dusty by day, copper late, plum at dusk, deep blue with stars at
  // night) fading to the dark below. One gradient fill and, at night,
  // a few hundred tiny star rects.
  var SKY = [[0, 127, 100, 72], [0.25, 140, 116, 84], [0.45, 154, 90, 52], [0.55, 92, 47, 69],
             [0.68, 13, 19, 40], [0.82, 13, 19, 40], [0.92, 106, 60, 60], [1, 127, 100, 72]];
  var stars = null;
  // Dry lightning: on a night under a broken sky, every 8-25 s a far
  // bolt forks down the tilt view's sky (behind the board) and the
  // whole view flickers faintly; with sound on, thunder rolls in 1-3 s
  // later. Cosmetic; not with Reduce effects or prefers-reduced-motion.
  var bolt = { wait: 6, t: -1, pts: null, x: 0 };
  function boltLevel() {
    if (bolt.t < 0) return 0;
    var a = bolt.t;
    return a < 0.08 ? 1 : a < 0.16 ? 0.3 : a < 0.24 ? 0.85 : Math.max(0, 1 - (a - 0.24) / 0.5) * 0.4;
  }
  function updateBolt(dt) {
    if (!rep || !opts.day || lowFx() || !lastTint || lastTint.night < 0.6 || skyFor().kind !== 'broken' ||
        storm.lvl > 0.2 || (live ? livePaused : !playing) || reduceMotion) {
      bolt.t = -1;
      return;
    }
    if (bolt.t >= 0) { bolt.t += dt; if (bolt.t > 0.8) bolt.t = -1; return; }
    bolt.wait -= dt;
    if (bolt.wait > 0) return;
    bolt.wait = 8 + Math.random() * 17;
    bolt.t = 0;
    bolt.x = 0.1 + Math.random() * 0.8;
    // A jagged path down from the top with one fork, in screen fractions.
    var pts = [[bolt.x, 0]], x = bolt.x, y = 0;
    while (y < 0.3) { y += 0.02 + Math.random() * 0.03; x += (Math.random() - 0.5) * 0.03; pts.push([x, y]); }
    var fk = pts[Math.floor(pts.length / 2)], fork = [[fk[0], fk[1]]], fx2 = fk[0], fy = fk[1];
    for (var i = 0; i < 4; i++) { fy += 0.02 + Math.random() * 0.02; fx2 += 0.01 + Math.random() * 0.025; fork.push([fx2, fy]); }
    bolt.pts = [pts, fork];
    if (Sfx.isOn()) setTimeout(function () { Sfx.play('thunder', 0.8, (bolt.x - 0.5) * 1.2); }, 1000 + Math.random() * 2000);
  }
  function drawBolt() {
    var lv = boltLevel();
    if (lv <= 0 || !bolt.pts) return;
    var W = canvas.width, H = canvas.height, d = view.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    var g = ctx.createRadialGradient(bolt.x * W, H * 0.12, 0, bolt.x * W, H * 0.12, W * 0.45);
    g.addColorStop(0, 'rgba(190,200,255,' + (0.35 * lv).toFixed(3) + ')');
    g.addColorStop(1, 'rgba(190,200,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H * 0.6);
    ctx.lineJoin = 'round';
    bolt.pts.forEach(function (path, n) {
      ctx.beginPath();
      path.forEach(function (p, i) { if (i) ctx.lineTo(p[0] * W, p[1] * H); else ctx.moveTo(p[0] * W, p[1] * H); });
      ctx.strokeStyle = 'rgba(170,180,255,' + (0.35 * lv).toFixed(3) + ')';
      ctx.lineWidth = (n ? 3 : 5) * d; ctx.stroke();
      ctx.strokeStyle = 'rgba(245,245,255,' + lv.toFixed(3) + ')';
      ctx.lineWidth = (n ? 0.8 : 1.5) * d; ctx.stroke();
    });
  }
  function drawSky() {
    if (!opts.day) return;
    var tick = lightTick(Math.floor(headTick));
    var ph = Fx.dayTint(tick).phase, c = SKY[0];
    for (var i = 0; i < SKY.length - 1; i++) {
      var a = SKY[i], b = SKY[i + 1];
      if (ph >= a[0] && ph <= b[0]) {
        var f = (ph - a[0]) / (b[0] - a[0]);
        c = [0, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f, a[3] + (b[3] - a[3]) * f];
        break;
      }
    }
    var W = canvas.width, H = canvas.height;
    var g = ctx.createLinearGradient(0, 0, 0, H * 0.75);
    g.addColorStop(0, 'rgb(' + Math.round(c[1]) + ',' + Math.round(c[2]) + ',' + Math.round(c[3]) + ')');
    g.addColorStop(1, '#1c1611');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    drawBolt();
    var night = Math.max(0, 1 - Math.abs(ph - 0.75) / 0.12);
    if (night <= 0.02 || lowFx()) return;
    if (!stars) {
      stars = [];
      var R = 12345;
      for (var k = 0; k < 220; k++) {
        R = (R * 1103515245 + 12345) & 0x7fffffff; var x = R / 0x7fffffff;
        R = (R * 1103515245 + 12345) & 0x7fffffff; var y = R / 0x7fffffff;
        R = (R * 1103515245 + 12345) & 0x7fffffff; var m = R / 0x7fffffff;
        stars.push([x, y * y * 0.6, 0.4 + m * 1.2, m * 6.28]);
      }
    }
    var d = view.dpr;
    ctx.fillStyle = '#f4f0ff';
    stars.forEach(function (st) {
      ctx.globalAlpha = night * (1 - st[1] / 0.6) * (0.55 + 0.45 * Math.sin(animT * 1.7 + st[3]));
      var r = st[2] * d;
      ctx.fillRect(st[0] * W, st[1] * H, r, r);
    });
    ctx.globalAlpha = 1;
    if (nightOf()) {
      // A night map's moon, a little past full, high on the left.
      var mx = W * 0.18, my = H * 0.1, mr = 16 * d;
      var hg = ctx.createRadialGradient(mx, my, mr * 0.8, mx, my, mr * 5);
      hg.addColorStop(0, 'rgba(200,210,240,' + (0.22 * night).toFixed(3) + ')');
      hg.addColorStop(1, 'rgba(200,210,240,0)');
      ctx.fillStyle = hg;
      ctx.fillRect(mx - mr * 5, my - mr * 5, mr * 10, mr * 10);
      ctx.globalAlpha = night;
      ctx.fillStyle = '#e9ecf4';
      ctx.beginPath(); ctx.arc(mx, my, mr, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = 'rgba(150,160,185,.45)';
      [[-0.3, -0.2, 0.28], [0.25, 0.15, 0.2], [-0.05, 0.4, 0.14]].forEach(function (c) {
        ctx.beginPath(); ctx.arc(mx + c[0] * mr, my + c[1] * mr, c[2] * mr, 0, Math.PI * 2); ctx.fill();
      });
      ctx.globalAlpha = 1;
    }
  }
  // Weather: each match's seed picks clear sky, scattered clouds or a
  // broken sky, and cloud shadows drift across the ground with the
  // wind, over buildings and units alike. Their place is a function of
  // the match clock, so replays, scrubbing and highlight frames agree.
  // Each cloud is a soft sprite painted once. Gone at night (no sun to
  // cast them) and under a dust storm; Reduce effects keeps half.
  var sky = null;
  function skyFor() {
    if (sky && sky.rep === rep) return sky;
    var seed = (+rep.meta.seed || 1) >>> 0, h = (seed * 2246822519 + 3266489917) >>> 0;
    var rnd = function () { h ^= h << 13; h >>>= 0; h ^= h >>> 17; h ^= h << 5; h >>>= 0; return h / 4294967296; };
    var r = rnd(), kind = r < 0.4 ? 'clear' : r < 0.8 ? 'scattered' : 'broken';
    var per = kind === 'clear' ? 0 : kind === 'scattered' ? 2.5 : 4.5;
    var n = Math.round(per * rep.w * rep.h / 1600), M = 10, clouds = [];
    for (var i = 0; i < n; i++) {
      var c = { x: rnd() * (rep.w + 2 * M), y: rnd() * (rep.h + 2 * M), r: 6 + rnd() * 7, a: 0.12 + rnd() * 0.1 };
      var cv = document.createElement('canvas'), S = 96;
      cv.width = cv.height = S;
      var g = cv.getContext('2d');
      for (var b = 0; b < 6; b++) {
        var bx = S / 2 + (rnd() - 0.5) * S * 0.45, by = S / 2 + (rnd() - 0.5) * S * 0.3, br = S * (0.18 + rnd() * 0.16);
        var gr = g.createRadialGradient(bx, by, 0, bx, by, br);
        gr.addColorStop(0, 'rgba(28,18,10,.55)'); gr.addColorStop(0.6, 'rgba(28,18,10,.3)'); gr.addColorStop(1, 'rgba(28,18,10,0)');
        g.fillStyle = gr;
        g.fillRect(0, 0, S, S);
      }
      c.img = cv;
      clouds.push(c);
    }
    sky = { rep: rep, kind: kind, clouds: clouds, M: M, vx: 0.22 + rnd() * 0.12, vy: 0.05 + rnd() * 0.06 };
    return sky;
  }
  function drawClouds() {
    if (!rep) return;
    var k = skyFor();
    if (!k.clouds.length) return;
    var night = lastTint ? lastTint.night : 0;
    var lv = (1 - Math.min(1, night * 1.3)) * Math.max(0, 1 - storm.lvl * 1.5) * (lowFx() ? 0.5 : 1);
    if (lv < 0.05) return;
    var T = Math.floor(headTick) / (rep.meta.tps || 20), W = rep.w + 2 * k.M, H = rep.h + 2 * k.M;
    var rect = proj.visibleRect(rep.w, rep.h, 0);
    proj.ground(ctx);
    k.clouds.forEach(function (c) {
      var x = ((c.x + k.vx * T) % W + W) % W - k.M, y = ((c.y + k.vy * T) % H + H) % H - k.M;
      if (x + c.r < rect.x0 || x - c.r > rect.x1 || y + c.r < rect.y0 || y - c.r > rect.y1) return;
      ctx.globalAlpha = Math.min(1, c.a * 2.3 * lv);
      ctx.drawImage(c.img, x - c.r, y - c.r * 0.75, 2 * c.r, 1.5 * c.r);
    });
    ctx.globalAlpha = 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
  // Heat haze around noon: the air wobbles. Horizontal strips of the
  // picture slide a pixel or two on slow, rising waves; in tilt view
  // only the far part of the board (the top of the screen) shimmers,
  // the way distance does; overhead, the whole view, more faintly.
  // Cost: one copy of the band into hazeCanvas, then the strips back.
  // Off with Reduce effects, in a dust storm and away from noon.
  // The copy makes the browser finish drawing the frame so far: cheap
  // with a GPU, but 18-22 ms in software (Bill, round 2). So it times
  // itself, and with effects on Auto a machine where it costs more
  // than HAZE_BUDGET ms (on average, after a few frames) goes without
  // haze for the rest of the visit. Effects set to Full keep it.
  var hazeCanvas = null, hazeCost = 0, hazeN = 0, hazeOff = false, HAZE_BUDGET = 4;
  function hazeLevel() {
    if (!opts.day || !lastTint || lowFx() || (hazeOff && opts.fx === 'auto')) return 0;
    var d = Math.abs(lastTint.phase - 0.25);
    if (d > 0.11) return 0;
    var f = 1 - d / 0.11;
    return f * f * (3 - 2 * f) * Math.max(0, 1 - storm.lvl * 2);
  }
  function drawHaze() {
    var lv = hazeLevel();
    if (lv < 0.05 || snap) return;
    var t0 = performance.now();
    hazeStrips(lv);
    var c = performance.now() - t0;
    hazeN++;
    hazeCost = hazeN <= 3 ? c : hazeCost * 0.85 + c * 0.15;
    if (hazeN > 12 && hazeCost > HAZE_BUDGET && opts.fx === 'auto') hazeOff = true;
  }
  function hazeStrips(lv) {
    var W = canvas.width, H = canvas.height, d = view.dpr, top = proj.isTop();
    var bandH = Math.round(top ? H : H * 0.42), amp = (top ? 0.9 : 2.2) * d * lv;
    if (amp < 0.35) return;
    if (!hazeCanvas) hazeCanvas = document.createElement('canvas');
    if (hazeCanvas.width !== W || hazeCanvas.height !== bandH) { hazeCanvas.width = W; hazeCanvas.height = bandH; }
    var g = hazeCanvas.getContext('2d');
    g.clearRect(0, 0, W, bandH);
    g.drawImage(canvas, 0, 0, W, bandH, 0, 0, W, bandH);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    var sh = Math.max(3, Math.round((top ? 7 : 5) * d)), t = animT;
    for (var y = 0; y < bandH; y += sh) {
      // Stronger far away (top), fading toward the near edge of the band.
      var fade = top ? 1 : Math.pow(1 - y / bandH, 1.4);
      var dx = amp * fade * (Math.sin(y * 0.045 / d + t * 2.3) * 0.7 + Math.sin(y * 0.13 / d - t * 3.7) * 0.3);
      if (Math.abs(dx) < 0.2) continue;
      ctx.drawImage(hazeCanvas, 0, y, W, sh, dx, y, W, sh);
    }
    // A pale glare where the air is hottest (far off, in tilt).
    if (!top) {
      var gr = ctx.createLinearGradient(0, 0, 0, bandH);
      gr.addColorStop(0, 'rgba(255,248,225,' + (0.10 * lv).toFixed(3) + ')');
      gr.addColorStop(1, 'rgba(255,248,225,0)');
      ctx.fillStyle = gr;
      ctx.fillRect(0, 0, W, bandH);
    }
  }
  var phaseTest = null;  // test hook: a fixed time of day (0..1)
  // ------------------------------------------------- night maps
  // Dale's hooks: RTS_LOCAL.night = { dawnTick } live (null on day
  // maps), rep.night from the replay's "T 0 night dawn=N" line. On a
  // night map the light is pinned to deep night, then greys and warms
  // to dawn over the last 2 minutes before dawnTick (mission 4: 10:00
  // to 12:00, "grey in the east" at 10:00); after that the day runs on.
  // dawnTick 0 = night all match.
  var NIGHT_PH = 0.75, DAWN_PH = 0.95, DAWN_RAMP = 2400;
  function nightOf() {
    if (!rep) return null;
    var L = window.RTS_LOCAL;
    if (live && L && L.night) return L.night;
    return rep.night || null;
  }
  // The tick whose time of day Fx.dayTint shows for match tick t.
  function lightTick(t) {
    if (phaseTest !== null) return Math.round(phaseTest * 9600);
    var n = nightOf();
    if (!n) return t;
    var dawn = +n.dawnTick || 0;
    if (dawn <= 0) return Math.round(NIGHT_PH * 9600);
    var t0 = dawn - DAWN_RAMP;
    if (t <= t0) return Math.round(NIGHT_PH * 9600);
    if (t < dawn) return Math.round((NIGHT_PH + (DAWN_PH - NIGHT_PH) * (t - t0) / DAWN_RAMP) * 9600);
    return Math.round(DAWN_PH * 9600) + (t - dawn);
  }
  // The convoy now: null, or { ids, halted, since, pressOnAt, reason }.
  // Live: Dale's RTS_LOCAL.convoy; replays: the T lines up to the play
  // head.
  function convoyNow() {
    if (!rep) return null;
    var L = window.RTS_LOCAL;
    if (live) return L && L.convoy ? L.convoy : null;
    var log = rep.convoy;
    if (!log || !log.length) return null;
    var t = Math.floor(headTick), c = { ids: [], halted: false, since: 0, pressOnAt: 0, reason: '' };
    for (var i = 0; i < log.length && log[i].tick <= t; i++) {
      var e = log[i];
      if (e.ids) c.ids = e.ids;
      else { c.halted = e.halted; c.since = e.since; c.pressOnAt = e.pressOnAt; c.reason = e.reason; }
    }
    return c;
  }
  function bearerSet() {
    var c = convoyNow(), set = {};
    if (c && c.ids) c.ids.forEach(function (id) { set[id] = true; });
    return set;
  }
  // ------------------------------------------------------- dust storm
  // Dale's engine sets RTS_LOCAL.storm to 'off', 'warn' or 'on'. The
  // look eases in and out: warn = wind picks up (a few streaks); on =
  // a brown-out with sand bands sweeping across, blowing grit and dark
  // edges. Screen space, cheap: one tint, 3 bands, <= 140 streaks, one
  // cached vignette.
  var storm = { lvl: 0, wind: 0, t: 0, streaks: [], vig: null, vigW: 0, vigH: 0 };
  function stormTarget() {
    var s = window.RTS_LOCAL && window.RTS_LOCAL.storm;
    if (window.RTS_STORM_TEST) s = window.RTS_STORM_TEST;  // screenshots
    return s === 'on' ? 1 : s === 'warn' ? 0.25 : 0;
  }
  // How far the storm's colours lean to the night's grey-blue (0..1),
  // and a day colour mixed toward its night colour by that much.
  function stormNight() { return opts.day && lastTint ? Math.max(0, Math.min(1, lastTint.night || 0)) : 0; }
  function stormRgb(day, night, nt) {
    return day.map(function (v, i) { return Math.round(v + (night[i] - v) * nt); }).join(',');
  }
  function drawStorm() {
    var dt = drawDt, goal = stormTarget();
    var paused = live ? livePaused : !playing;
    storm.lvl += Math.max(-dt / 3, Math.min(dt / 3, goal - storm.lvl));
    storm.wind += Math.max(-dt / 2, Math.min(dt / 2, (goal > 0 ? 1 : 0) - storm.wind));
    if (storm.lvl < 0.01 && storm.wind < 0.01) { storm.streaks.length = 0; return; }
    if (!paused) storm.t += dt;
    var W = canvas.width, H = canvas.height, L = storm.lvl, d = view.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // At night the dust is lit by the moon, not the sun (Bill 4-9: a
    // night storm turned the screen daytime brown): every colour leans
    // to a grey-blue with the night, and the wash is thinner, so the
    // night tint under it still shows.
    var nt = stormNight();
    var nc = function (day, night) { return Math.round(day + (night - day) * nt); };
    var rgb = function (a, b) { return stormRgb(a, b, nt); };
    // Brown-out.
    if (L > 0.3) {
      var heavy = (L - 0.3) / 0.7;
      // One fill: a sandy wash (alpha a1) under a dark one (a2), merged
      // into the single colour they make together (software rendering
      // pays per full-screen fill).
      var a1 = 0.42 * heavy * (1 - 0.3 * nt), a2 = 0.16 * heavy, aa = a1 + a2 - a1 * a2;
      var mix = function (c1, c2) { return Math.round((c2 * a2 + c1 * a1 * (1 - a2)) / aa); };
      ctx.fillStyle = 'rgba(' + mix(nc(150, 78), nc(40, 12)) + ',' + mix(nc(100, 86), nc(24, 16)) + ',' + mix(nc(52, 104), nc(10, 28)) + ',' + aa.toFixed(3) + ')';
      ctx.fillRect(0, 0, W, H);
      // Sand bands sweeping across, skewed with the wind.
      for (var b = 0; b < (lowFx() ? 0 : 3); b++) {
        var span = W + H + 600 * d, x0 = ((storm.t * (140 + b * 55) * d + b * span / 3) % span) - 300 * d - H * 0.4;
        var bw = (180 + b * 90) * d;
        var g = ctx.createLinearGradient(x0, 0, x0 + bw, 0);
        var band = rgb([190, 140, 80], [110, 122, 146]);
        g.addColorStop(0, 'rgba(' + band + ',0)');
        g.addColorStop(0.5, 'rgba(' + band + ',' + (0.22 * heavy).toFixed(3) + ')');
        g.addColorStop(1, 'rgba(' + band + ',0)');
        ctx.save();
        ctx.setTransform(1, 0, -0.45, 1, H * 0.45, 0);
        ctx.fillStyle = g;
        ctx.fillRect(x0, 0, bw, H);
        ctx.restore();
      }
    }
    // Blowing grit: streaks from the left, a little downward.
    var want = Math.round((lowFx() ? 45 : 140) * Math.max(L, storm.wind * 0.2));
    while (storm.streaks.length < want) {
      storm.streaks.push({ x: Math.random() * W, y: Math.random() * H, v: (500 + Math.random() * 700) * d,
                           len: (14 + Math.random() * 30) * d, a: 0.15 + Math.random() * 0.35 });
    }
    if (storm.streaks.length > want) storm.streaks.length = want;
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(1, 1.2 * d);
    ctx.strokeStyle = 'rgba(' + rgb([235, 205, 160], [176, 188, 206]) + ',' + (0.5 * Math.max(L, 0.4) * (1 - 0.3 * nt)).toFixed(3) + ')';
    ctx.beginPath();
    storm.streaks.forEach(function (s) {
      if (!paused) {
        s.x += s.v * dt; s.y += s.v * 0.18 * dt;
        if (s.x > W + 40 * d || s.y > H + 40 * d) {
          if (Math.random() < 0.5) { s.x = -s.len; s.y = Math.random() * H; } else { s.x = Math.random() * W; s.y = -s.len; }
        }
      }
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(s.x - s.len, s.y - s.len * 0.18);
    });
    ctx.stroke();
    // Dark edges: you cannot see far.
    if (L > 0.3 && !lowFx()) {
      var vc = rgb([60, 36, 16], [14, 18, 32]), nb = Math.round(nt * 10);
      if (!storm.vig || storm.vigW !== W || storm.vigH !== H || storm.vigN !== nb) {
        storm.vigW = W; storm.vigH = H; storm.vigN = nb;
        storm.vig = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.25, W / 2, H / 2, Math.hypot(W, H) * 0.55);
        storm.vig.addColorStop(0, 'rgba(' + vc + ',0)');
        storm.vig.addColorStop(1, 'rgba(' + vc + ',1)');
      }
      ctx.globalAlpha = 0.6 * (L - 0.3) / 0.7;
      ctx.fillStyle = storm.vig;
      ctx.fillRect(0, 0, W, H);
      ctx.globalAlpha = 1;
    }
  }

  function drawDayTint(things) {
    lastTint = null;
    if (!opts.day) return;
    var dt = Fx.dayTint(lightTick(Math.floor(headTick)));
    lastTint = dt;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    var nm = nightOf() && dt.night > 0.05;
    if (nm) {
      // A night map is properly dark (deeper than the day cycle's night)
      // but moonlit: a faint cool sheen from the upper left where the
      // moon hangs keeps the ground and the road readable.
      var a = dt.night, W = canvas.width, H = canvas.height;
      ctx.fillStyle = 'rgba(' + Math.round(14 - 6 * a) + ',' + Math.round(22 - 8 * a) + ',' + Math.round(70 - 24 * a) + ',' +
        (dt.alpha + 0.2 * a).toFixed(3) + ')';
      ctx.fillRect(0, 0, W, H);
      ctx.globalCompositeOperation = 'lighter';
      var mg = ctx.createRadialGradient(W * 0.15, -H * 0.2, 0, W * 0.15, -H * 0.2, Math.max(W, H) * 1.1);
      mg.addColorStop(0, 'rgba(120,140,190,' + (0.09 * a).toFixed(3) + ')');
      mg.addColorStop(1, 'rgba(120,140,190,0)');
      ctx.fillStyle = mg;
      ctx.fillRect(0, 0, W, H);
      ctx.globalCompositeOperation = 'source-over';
      drawNightLights(things, a);
    } else if (dt.alpha > 0.005) {
      ctx.fillStyle = dt.col;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    if (phaseTest === null) drawEastGrey();
    if (dt.night < 0.08 || lowFx()) return;
    ctx.globalCompositeOperation = 'lighter';
    things.forEach(function (d) {
      var k = rep.kinds[d.e.kind];
      if (k.cat !== 'b' || !d.e.built) return;
      var x = d.x / sub(), y = d.y / sub(), p = proj.toScreen(x, y + k.size * 0.3, 0);
      var fl = 0.85 + 0.15 * Math.sin(animT * 9 + d.e.id) * Math.sin(animT * 5.3 + d.e.id * 2);
      var r = k.size * view.tile * 0.9 * fl;
      var g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
      g.addColorStop(0, 'rgba(255,170,80,' + (0.32 * dt.night).toFixed(3) + ')');
      g.addColorStop(1, 'rgba(255,120,40,0)');
      ctx.fillStyle = g;
      ctx.fillRect(p.x - r, p.y - r, 2 * r, 2 * r);
    });
    ctx.globalCompositeOperation = 'source-over';
  }

  // Night map lights for player 1 (the caravan): each bearer carries a
  // lantern on a pole (a warm pool of light and a bright flame), each
  // fighter a small torch. Raiders carry none: they wait in the dark.
  // Drawn after the tint, so they light the ground; cheap enough to
  // keep with Reduce effects (a few dozen gradients).
  // "Grey in the east": on a night map with a dawn, the sky over the
  // map's east edge pales first. Over the dawn ramp a cool grey light
  // with a warm rim grows from the screen side that faces map east
  // (whatever way the board is turned), then fades as the day comes.
  function drawEastGrey() {
    var n = nightOf(), dawn = n ? +n.dawnTick || 0 : 0;
    if (!dawn) return;
    var t = Math.floor(headTick), t0 = dawn - DAWN_RAMP, k;
    if (t <= t0 || t >= dawn + 1200) return;
    k = t < dawn ? Math.min(1, 2 * (t - t0) / DAWN_RAMP) : 1 - (t - dawn) / 1200;  // full by mid-ramp
    k = k * k * (3 - 2 * k);
    var a = proj.toScreen(cam.cx, cam.cy, 0), b = proj.toScreen(cam.cx + 1, cam.cy, 0);
    var dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy);
    if (L < 1e-6) return;
    dx /= L; dy /= L;
    var W = canvas.width, H = canvas.height, cx = W / 2, cy = H / 2;
    var R = Math.abs(dx) * W / 2 + Math.abs(dy) * H / 2;  // centre to the east edge
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    var g = ctx.createLinearGradient(cx + dx * R, cy + dy * R, cx - dx * R * 0.2, cy - dy * R * 0.2);
    g.addColorStop(0, 'rgba(255,196,160,' + (0.3 * k).toFixed(3) + ')');
    g.addColorStop(0.15, 'rgba(206,212,232,' + (0.24 * k).toFixed(3) + ')');
    g.addColorStop(1, 'rgba(206,212,232,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
  }
  function drawNightLights(things, a) {
    var bear = bearerSet(), d = view.dpr, T = view.tile;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    var lamps = [];
    things.forEach(function (o) {
      if (o.mem || o.e.owner !== 1) return;
      var k = rep.kinds[o.e.kind];
      if (k.cat !== 'u') return;
      var p = scr(o.x, o.y);
      if (p.x < -4 * T || p.y < -4 * T || p.x > canvas.width + 4 * T || p.y > canvas.height + 4 * T) return;
      var b = !!bear[o.e.id] || (!rep.convoy.length && !(window.RTS_LOCAL && window.RTS_LOCAL.convoy) && k.carry > 0);
      lamps.push({ p: p, b: b, id: o.e.id, up: (proj.isTop() || unitDrawR(k) < 6 * d ? unitDrawR(k) : figureH(k) * T) });
    });
    if (!lamps.length) return;
    ctx.globalCompositeOperation = 'lighter';
    lamps.forEach(function (l) {
      var fl = 0.88 + 0.12 * Math.sin(animT * 11 + l.id * 1.7) * Math.sin(animT * 6.1 + l.id);
      var r = (l.b ? 2.4 : 1.3) * T * fl, al = (l.b ? 0.2 : 0.1) * a;
      var g = ctx.createRadialGradient(l.p.x, l.p.y, 0, l.p.x, l.p.y, r);
      g.addColorStop(0, 'rgba(255,190,110,' + al.toFixed(3) + ')');
      g.addColorStop(0.45, 'rgba(255,150,70,' + (al * 0.45).toFixed(3) + ')');
      g.addColorStop(1, 'rgba(255,120,40,0)');
      ctx.fillStyle = g;
      ctx.fillRect(l.p.x - r, l.p.y - r, 2 * r, 2 * r);
    });
    ctx.globalCompositeOperation = 'source-over';
    // The flames: a lantern (a dark frame round a bright core) on a pole
    // over each bearer; a torch flicker by each fighter.
    lamps.forEach(function (l) {
      var fl = 0.85 + 0.15 * Math.sin(animT * 13 + l.id * 2.3);
      var s = Math.max(1.6 * d, T * (l.b ? 0.11 : 0.08));
      var x = l.p.x + (l.b ? l.up * 0.55 : l.up * 0.5), y = l.p.y - l.up * (l.b ? 1.05 : 0.8);
      ctx.globalAlpha = Math.min(1, a * 1.2);
      if (l.b) {
        ctx.strokeStyle = '#2a1d12';
        ctx.lineWidth = Math.max(1, s * 0.35);
        ctx.beginPath(); ctx.moveTo(l.p.x + l.up * 0.25, l.p.y - l.up * 0.2); ctx.lineTo(x, y - s * 1.4); ctx.stroke();
        ctx.fillStyle = '#3a2a1a';
        ctx.fillRect(x - s * 0.8, y - s * 1.1, s * 1.6, s * 2.2);
      }
      var g = ctx.createRadialGradient(x, y, 0, x, y, s * 1.6);
      g.addColorStop(0, '#fff6d8');
      g.addColorStop(0.5, 'rgba(255,200,110,' + (0.9 * fl).toFixed(3) + ')');
      g.addColorStop(1, 'rgba(255,140,50,0)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(x, y, s * 1.6, 0, Math.PI * 2); ctx.fill();
    });
    ctx.globalAlpha = 1;
  }

  function drawPaused() {
    var d = view.dpr, cx = canvas.width / 2, cy = canvas.height * 0.4;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.font = 'bold ' + Math.round(34 * d) + 'px Bahnschrift, "Segoe UI", sans-serif';
    var w = ctx.measureText('PAUSED').width + 70 * d;
    plate(cx - w / 2, cy - 32 * d, w, 64 * d, '#e0a458');
    ctx.fillStyle = '#ffe9a8';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('PAUSED', cx, cy);
    ctx.font = Math.round(13 * d) + 'px Bahnschrift, "Segoe UI", sans-serif';
    ctx.fillStyle = '#f1e6d2';
    ctx.fillText('Space or Resume to continue', cx, cy + 50 * d);
  }

  // A weathered metal plate: a dark panel with a rim, corner rivets.
  // ------------------------------------------------- objective marks
  // Mission marks (Dale's RTS_LOCAL.marks: [{ id, x, y, text }], tiles)
  // drawn in the HUD's brass: a pennant on a pole over a pulsing ring on
  // the ground with a label plate; off screen, an arrow at the edge of
  // the map view points the way (click it to glide there); a pip on the
  // minimap. Without the hook (an older engine) nothing changes.
  var markHits = [];
  function objMarks() {
    var L = window.RTS_LOCAL;
    if (!live || !L || !Array.isArray(L.marks)) return [];
    var out = L.marks.filter(function (m) { return m && typeof m === 'object' && isFinite(m.x) && isFinite(m.y); });
    if (out.length || L.marks.length === 0) L.canvasMarks = true;  // we draw them
    return out;
  }
  // A clan's flag (Dale's m.owner: the owner of the nearest building
  // within 3 tiles, 0 if none) flies that side's colour; others brass.
  function markColour(m) {
    var o = 0;
    try { o = +m.owner || 0; } catch (e) { o = 0; }
    return o > 1 && COLORS.p[o] ? COLORS.p[o] : '#e0a458';
  }
  function markLabel(m) {
    var t = String(m.text || '');
    return t.length > 28 ? t.slice(0, 27) + '…' : t;
  }
  function drawMarks() {
    markHits = [];
    var ms = objMarks();
    if (!ms.length) return;
    var d = view.dpr, W = canvas.width, H = canvas.height, pad = 34 * d;
    var pulse = (animT % 1.6) / 1.6;
    ctx.font = '600 ' + Math.round(12 * d) + 'px Bahnschrift, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ms.forEach(function (m) {
      var gx = m.x + 0.5, gy = m.y + 0.5;
      var p = proj.toScreen(gx, gy, 0);
      var on = p.x > pad && p.x < W - pad && p.y > pad && p.y < H - pad;
      if (on) {
        // Ground: two brass rings, the outer one spreading and fading.
        proj.ground(ctx);
        ctx.lineWidth = Math.max(0.04, 2 * d / view.tile);
        ctx.fillStyle = 'rgba(240,200,120,.14)';
        ctx.strokeStyle = 'rgba(240,200,120,.9)';
        ctx.beginPath(); ctx.arc(gx, gy, 0.75, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.strokeStyle = 'rgba(240,200,120,' + (0.7 * (1 - pulse)).toFixed(3) + ')';
        ctx.beginPath(); ctx.arc(gx, gy, 0.75 + pulse * 1.1, 0, Math.PI * 2); ctx.stroke();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        // Pole and pennant (screen space, so it always stands up).
        var h = Math.max(40 * d, view.tile * 1.4), bob = Math.sin(animT * 3) * 2 * d;
        var top = p.y - h + bob;
        ctx.strokeStyle = '#2a1d12';
        ctx.lineWidth = 3.5 * d;
        ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x, top); ctx.stroke();
        ctx.strokeStyle = '#d9b26a';
        ctx.lineWidth = 1.8 * d;
        ctx.stroke();
        var fw = 26 * d, fh = 16 * d, wv = Math.sin(animT * 5) * 2 * d;
        ctx.fillStyle = markColour(m);
        ctx.strokeStyle = '#2a1d12';
        ctx.lineWidth = 1.2 * d;
        ctx.beginPath();
        ctx.moveTo(p.x, top);
        ctx.quadraticCurveTo(p.x + fw * 0.5, top - 2 * d + wv, p.x + fw, top + wv * 0.5);
        ctx.lineTo(p.x + fw * 0.7, top + fh * 0.5 + wv * 0.3);
        ctx.lineTo(p.x + fw, top + fh + wv * 0.5);
        ctx.quadraticCurveTo(p.x + fw * 0.5, top + fh + 2 * d - wv, p.x, top + fh);
        ctx.closePath();
        ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#f0c878';
        ctx.beginPath(); ctx.arc(p.x, top, 2.6 * d, 0, Math.PI * 2); ctx.fill();
        // Label plate above the flag.
        var lab = markLabel(m);
        if (lab) {
          var tw = ctx.measureText(lab).width + 16 * d, th = 20 * d, ly = top - 8 * d - th;
          plateSmall(p.x - tw / 2, ly, tw, th);
          ctx.fillStyle = '#ffe2a8';
          ctx.fillText(lab, p.x, ly + th / 2 + 0.5 * d);
        }
        return;
      }
      // Off screen: an arrow on the edge of the view, pointing the way.
      var cx = W / 2, cy = H / 2, dx = p.x - cx, dy = p.y - cy;
      var k = Math.min(Math.abs((W / 2 - pad) / (dx || 1e-6)), Math.abs((H / 2 - pad) / (dy || 1e-6)));
      var ax = cx + dx * k, ay = cy + dy * k, ang = Math.atan2(dy, dx);
      var bounce = Math.sin(animT * 4) * 3 * d;
      ctx.save();
      ctx.translate(ax, ay);
      ctx.rotate(ang);
      ctx.translate(bounce, 0);
      ctx.fillStyle = 'rgba(26,19,14,.9)';
      ctx.beginPath(); ctx.arc(-6 * d, 0, 14 * d, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#d9b26a';
      ctx.lineWidth = 1.5 * d;
      ctx.stroke();
      ctx.fillStyle = markColour(m);
      ctx.beginPath();
      ctx.moveTo(14 * d, 0); ctx.lineTo(-2 * d, -9 * d); ctx.lineTo(2 * d, 0); ctx.lineTo(-2 * d, 9 * d);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
      // A small flag in the disc, and the label beside the arrow.
      ctx.fillStyle = '#f0c878';
      var fx0 = ax - Math.cos(ang) * 6 * d, fy0 = ay - Math.sin(ang) * 6 * d;
      ctx.fillRect(fx0 - 4 * d, fy0 - 6 * d, 1.5 * d, 12 * d);
      ctx.beginPath(); ctx.moveTo(fx0 - 2.5 * d, fy0 - 6 * d); ctx.lineTo(fx0 + 5 * d, fy0 - 3 * d); ctx.lineTo(fx0 - 2.5 * d, fy0); ctx.fill();
      var lab2 = markLabel(m);
      if (lab2) {
        var tw2 = ctx.measureText(lab2).width + 14 * d, th2 = 18 * d;
        var lx = Math.max(6 * d, Math.min(W - tw2 - 6 * d, ax - Math.cos(ang) * 46 * d - tw2 / 2));
        var ly2 = Math.max(6 * d, Math.min(H - th2 - 6 * d, ay - Math.sin(ang) * 46 * d - th2 / 2 + (Math.abs(Math.sin(ang)) < 0.5 ? 24 * d : 0)));
        plateSmall(lx, ly2, tw2, th2);
        ctx.fillStyle = '#ffe2a8';
        ctx.fillText(lab2, lx + tw2 / 2, ly2 + th2 / 2 + 0.5 * d);
      }
      markHits.push({ x: ax, y: ay, r: 20 * d, gx: gx, gy: gy });
    });
    ctx.textAlign = 'left';
  }
  function plateSmall(x, y, w, h) {
    var d = view.dpr;
    ctx.fillStyle = 'rgba(30,22,16,.92)';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = '#b08d57';
    ctx.lineWidth = 1.2 * d;
    ctx.strokeRect(x + 0.5 * d, y + 0.5 * d, w - d, h - d);
    ctx.fillStyle = '#e0a458';
    ctx.fillRect(x, y, 3 * d, h);
  }
  // A click on an edge arrow glides the camera to its mark.
  function markClick(p) {
    for (var i = 0; i < markHits.length; i++) {
      var h = markHits[i];
      if (Math.hypot(p.x - h.x, p.y - h.y) <= h.r) { glideTo(h.gx, h.gy); return true; }
    }
    return false;
  }
  function drawMiniMarks(s, ox, oy) {
    var ms = objMarks();
    if (!ms.length) return;
    var md = view.dpr, pulse = (animT % 1.6) / 1.6;
    ms.forEach(function (m) {
      var x = ox + (m.x + 0.5) * s, y = oy + (m.y + 0.5) * s;
      mctx.strokeStyle = 'rgba(240,200,120,' + (0.9 * (1 - pulse)).toFixed(3) + ')';
      mctx.lineWidth = 1.5 * md;
      mctx.beginPath(); mctx.arc(x, y, (3 + pulse * 7) * md, 0, Math.PI * 2); mctx.stroke();
      var mc = markColour(m);
      mctx.fillStyle = mc === '#e0a458' ? '#f0c878' : mc;
      mctx.strokeStyle = '#2a1d12';
      mctx.lineWidth = md;
      mctx.beginPath();
      mctx.moveTo(x, y - 4 * md); mctx.lineTo(x + 3.2 * md, y); mctx.lineTo(x, y + 4 * md); mctx.lineTo(x - 3.2 * md, y);
      mctx.closePath();
      mctx.fill(); mctx.stroke();
    });
  }
  function plate(x, y, w, h, rim) {
    var d = view.dpr;
    var g = ctx.createLinearGradient(0, y, 0, y + h);
    g.addColorStop(0, 'rgba(62,50,40,.94)');
    g.addColorStop(1, 'rgba(26,19,14,.94)');
    ctx.fillStyle = g;
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = rim;
    ctx.lineWidth = 2 * d;
    ctx.strokeRect(x + d, y + d, w - 2 * d, h - 2 * d);
    ctx.fillStyle = 'rgba(200,180,150,.6)';
    [[x + 7 * d, y + 7 * d], [x + w - 7 * d, y + 7 * d], [x + 7 * d, y + h - 7 * d], [x + w - 7 * d, y + h - 7 * d]].forEach(function (p) {
      ctx.beginPath(); ctx.arc(p[0], p[1], 2 * d, 0, Math.PI * 2); ctx.fill();
    });
  }

  // Rally points of the selected buildings: a dashed line and a flag.
  // Your idle salvagers wear a small "..." bubble that bobs, so they
  // stand out without opening the Idle button.
  function drawIdleMarks(byId) {
    if (!rep || rep.end) return;
    var d = view.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    idleWorkers().forEach(function (id) {
      var u = byId.get(id);
      if (!u) return;
      var k = rep.kinds[u.e.kind], p = scr(u.x, u.y);
      var up = proj.isTop() || unitDrawR(k) < 6 * d ? unitDrawR(k) * 1.1 : figureH(k) * view.tile + 2 * d;
      var bob = Math.sin(animT * 3 + id) * 2 * d;
      var x = p.x, y = p.y - up - 10 * d + bob, w = 22 * d, h = 13 * d;
      if (x < -20 || y < -20 || x > canvas.width + 20 || y > canvas.height + 20) return;
      ctx.globalAlpha = 0.75 + 0.25 * Math.sin(animT * 4 + id);
      ctx.fillStyle = 'rgba(40,28,16,.85)';
      ctx.strokeStyle = '#e0a458';
      ctx.lineWidth = Math.max(1, d);
      Art.roundRect(ctx, x - w / 2, y - h / 2, w, h, 4 * d);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x - 2.5 * d, y + h / 2 - 0.5 * d);
      ctx.lineTo(x, y + h / 2 + 3.5 * d);
      ctx.lineTo(x + 2.5 * d, y + h / 2 - 0.5 * d);
      ctx.fill();
      ctx.fillStyle = '#ffd08a';
      for (var i = -1; i <= 1; i++) {
        var a = Math.max(0, Math.sin(animT * 5 - i * 0.9 + id));
        ctx.beginPath();
        ctx.arc(x + i * 5.5 * d, y - a * 1.4 * d, 1.7 * d, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    });
  }

  // The caravan held up (convoyNow().halted): each bearer wears a
  // small halt plate (an amber-rimmed octagon with a bar, gently
  // pulsing), and a chip at the top of the map counts down to when the
  // bearers press on anyway. Live and in replays.
  var convoyChip = null;
  function drawConvoyMarks(byId) {
    var c = convoyNow(), on = !!(c && c.halted && !(rep.end && headTick >= rep.end.tick));
    if (c) rep.lastConvoy = c;  // the end card's escort medals (the hook may clear at the end)
    if (on) {
      var d = view.dpr;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      (c.ids || []).forEach(function (id) {
        var u = byId.get(id);
        if (!u) return;
        var k = rep.kinds[u.e.kind], p = scr(u.x, u.y);
        var up = proj.isTop() || unitDrawR(k) < 6 * d ? unitDrawR(k) * 1.1 : figureH(k) * view.tile + 2 * d;
        var x = p.x, y = p.y - up - 11 * d, r = 7.5 * d;
        if (x < -20 || y < -20 || x > canvas.width + 20 || y > canvas.height + 20) return;
        var pulse = 0.8 + 0.2 * Math.sin(animT * 4 + id);
        ctx.beginPath();
        for (var i = 0; i < 8; i++) {
          var an = Math.PI / 8 + i * Math.PI / 4;
          if (i) ctx.lineTo(x + Math.cos(an) * r, y + Math.sin(an) * r); else ctx.moveTo(x + Math.cos(an) * r, y + Math.sin(an) * r);
        }
        ctx.closePath();
        ctx.globalAlpha = pulse;
        ctx.fillStyle = '#a8352a';
        ctx.fill();
        ctx.strokeStyle = '#ffd08a';
        ctx.lineWidth = Math.max(1, 1.2 * d);
        ctx.stroke();
        ctx.fillStyle = '#fff1dc';
        ctx.fillRect(x - r * 0.55, y - r * 0.16, r * 1.1, r * 0.32);
        ctx.globalAlpha = 1;
      });
    }
    // Two lines (the reason can be long; one line ran under the
    // objectives box on a 1366 px window): the countdown, then why.
    var head = '', why = '';
    if (on) {
      var s = c.pressOnAt > 0 ? Math.max(0, Math.ceil((c.pressOnAt - Math.floor(headTick)) / (rep.meta.tps || 20))) : -1;
      head = 'Caravan halted' + (s >= 0 ? ' · pressing on in ' + s + ' s' : '');
      why = c.reason || '';
    }
    if (!convoyChip) {
      if (!head) return;
      convoyChip = el('div', { id: 'convoy-chip', role: 'status' }, '<b></b><span></span>');
      document.getElementById('stage').appendChild(convoyChip);
    }
    var b = convoyChip.firstChild, sp = convoyChip.lastChild;
    if (b.textContent !== head) b.textContent = head;
    if (sp.textContent !== why) { sp.textContent = why; sp.hidden = !why; }
    convoyChip.hidden = !head;
  }

  function drawRallies(byId, frame) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    selected.forEach(function (id) {
      var d = byId.get(id);
      if (!d || !d.e.rally || rep.kinds[d.e.kind].cat !== 'b') return;
      if (fogView && d.e.owner !== fogView) return;
      var t = view.tile, p0 = scr(d.x, d.y), ra = d.e.rally;
      var p1 = proj.toScreen(ra.x + 0.5, ra.y + 0.5, 0), x0 = p0.x, y0 = p0.y, x1 = p1.x, y1 = p1.y;
      ctx.strokeStyle = '#ffe14d';
      ctx.globalAlpha = 0.7;
      ctx.lineWidth = Math.max(1, t / 12);
      ctx.setLineDash([3 * view.dpr, 5 * view.dpr]);
      ctx.lineDashOffset = -animT * 10 * view.dpr;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      var h = Math.max(16 * view.dpr, t * 1.2), col = COLORS.p[d.e.owner] || '#ffe14d';
      // Ground ring, pulsing outward.
      var pr = (animT * 0.8) % 1;
      proj.at(ctx, ra.x + 0.5, ra.y + 0.5, 0);
      ctx.strokeStyle = col;
      ctx.lineWidth = 0.05;
      ctx.globalAlpha = 0.8 * (1 - pr);
      ctx.beginPath(); ctx.arc(0, 0, 0.2 + pr * 0.45, 0, Math.PI * 2); ctx.stroke();
      ctx.globalAlpha = 0.35;
      ctx.fillStyle = 'rgba(30,20,10,1)';
      ctx.beginPath(); ctx.ellipse(0.06, 0.06, 0.16, 0.1, 0, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      // Pole and knob.
      ctx.lineCap = 'round';
      ctx.lineWidth = Math.max(1.5, h / 14);
      ctx.strokeStyle = '#3b2c1e';
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x1, y1 - h); ctx.stroke();
      ctx.fillStyle = '#d8b46a';
      ctx.beginPath(); ctx.arc(x1, y1 - h, Math.max(1.5, h / 12), 0, Math.PI * 2); ctx.fill();
      // Cloth: top and bottom edges ripple as a travelling wave.
      var fw = h * 0.75, fh = h * 0.42, top = y1 - h * 0.95, N = 8, i, u, wy;
      var wave = function (u) { return Math.sin(u * 5.5 - animT * 7) * fh * 0.13 * u; };
      ctx.beginPath();
      ctx.moveTo(x1, top);
      for (i = 1; i <= N; i++) { u = i / N; ctx.lineTo(x1 + u * fw, top + wave(u) + u * fh * 0.08); }
      for (i = N; i >= 0; i--) {
        u = i / N; wy = top + fh + wave(u) - u * fh * 0.08;
        // A swallowtail notch at the free end.
        ctx.lineTo(x1 + u * fw - (i === N ? fw * 0.12 : 0), wy - (i === N ? fh * 0.5 : 0));
        if (i === N) ctx.lineTo(x1 + u * fw, wy);
      }
      ctx.closePath();
      var cg = ctx.createLinearGradient(x1, 0, x1 + fw, 0);
      cg.addColorStop(0, col);
      cg.addColorStop(1, Art.shade(col, 0.75));
      ctx.fillStyle = cg;
      ctx.fill();
      ctx.strokeStyle = 'rgba(20,12,6,.6)';
      ctx.lineWidth = Math.max(1, view.dpr * 0.8);
      ctx.stroke();
      // A light stripe across the cloth.
      ctx.strokeStyle = 'rgba(255,240,210,.55)';
      ctx.lineWidth = Math.max(1, fh * 0.12);
      ctx.beginPath();
      for (i = 0; i <= N - 1; i++) { u = i / N; ctx[i ? 'lineTo' : 'moveTo'](x1 + u * fw, top + fh * 0.5 + wave(u)); }
      ctx.stroke();
    });
  }

  function drawBanner(r) {
    var d = view.dpr, cx = canvas.width / 2, cy = canvas.height * 0.4;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.font = 'bold ' + Math.round(44 * d) + 'px Bahnschrift, "Segoe UI", sans-serif';
    var w1 = ctx.measureText(r.title).width;
    ctx.font = Math.round(17 * d) + 'px Bahnschrift, "Segoe UI", sans-serif';
    var w = Math.max(w1, ctx.measureText(r.detail).width) + 80 * d;
    plate(cx - w / 2, cy - 54 * d, w, 108 * d, r.color);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = r.color;
    ctx.font = 'bold ' + Math.round(44 * d) + 'px Bahnschrift, "Segoe UI", sans-serif';
    ctx.fillText(r.title, cx, cy - 14 * d);
    ctx.fillStyle = '#f1e6d2';
    ctx.font = Math.round(17 * d) + 'px Bahnschrift, "Segoe UI", sans-serif';
    ctx.fillText(r.detail, cx, cy + 28 * d);
  }

  // ------------------------------------------------------------ HUD, info
  function name(key) { return R.displayName(rep, key); }
  function kindName(i) { return rep.kinds[i] ? name(rep.kinds[i].key) : '?'; }
  function resName(i) { return name(rep.res[i] || ('res ' + i)); }

  // What a resource is for, from the data: who gives it, what costs it.
  var resTipCache = { rep: null, tips: [] };
  function resTip(r) {
    if (resTipCache.rep !== rep) {
      resTipCache = { rep: rep, tips: [] };
      for (var i = 0; i < 4; i++) {
        var from = [], uses = [];
        rep.kinds.forEach(function (k, ki) {
          if (k.cat === 'n' && k.resource === i && from.indexOf(kindName(ki)) < 0) from.push(kindName(ki));
          if (k.cat !== 'n' && k.cost && k.cost[i] > 0) uses.push(kindName(ki) + ' ' + k.cost[i]);
        });
        resTipCache.tips[i] = resName(i) + (from.length ? ': gathered at ' + from.join(', ') + '.' : '.') +
          (uses.length ? ' Pays for: ' + uses.join(', ') + '.' : '');
      }
    }
    return resTipCache.tips[r] || '';
  }
  // One floating tip for every [data-tip] in the HUD (the panel is
  // redrawn often, so the target is found from the pointer each move).
  var hudTip = null;
  document.addEventListener('mousemove', function (ev) {
    var t = ev.target && ev.target.closest ? ev.target.closest('[data-tip]') : null;
    if (!t) { if (hudTip) hudTip.hidden = true; return; }
    if (!hudTip) { hudTip = document.createElement('div'); hudTip.id = 'hud-tip'; document.body.appendChild(hudTip); }
    if (hudTip.textContent !== t.dataset.tip) hudTip.textContent = t.dataset.tip;
    hudTip.hidden = false;
    var w = hudTip.offsetWidth, h = hudTip.offsetHeight;
    var x = Math.min(innerWidth - w - 8, ev.clientX + 12), y = ev.clientY + 16;
    if (y + h > innerHeight - 4) y = ev.clientY - h - 10;
    hudTip.style.left = Math.max(4, x) + 'px';
    hudTip.style.top = y + 'px';
  });

  function fmtTime(ticks) {
    var s = Math.floor(ticks / (rep.meta.tps || 20));
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }

  var hudKey = '';
  // A mission with nobody on the other side yet (tutorial 1) gets no
  // "Player 2 (hidden by fog)" panel; it appears once that side has
  // anything at all (Bill CHECK 18).
  var sideSeen = { rep: null };
  function updateHud() {
    if (!rep) return;
    var fi = frameIndex(), fr = rep.frames[fi];
    var html = '';
    var np = rep.meta.players || 0;
    namesCheck();
    if (sideSeen.rep !== rep) sideSeen = { rep: rep };
    var quietSides = live && !!(window.RTS_LOCAL && RTS_LOCAL.mission);
    for (var p = 1; p <= np; p++) {
      var P = fr.players[p];
      if (!P) continue;
      var wk = 0, army = 0, bld = 0, hall = false, folk = civil(p) ? null : folkSet(p, fi), nfolk = 0;
      fr.ents.forEach(function (e) {
        if (e.owner !== p) return;
        var k = rep.kinds[e.kind];
        if (k.cat === 'b') { bld++; if (k.key === 'hq') hall = true; }
        else if (!folk || folk[e.id]) nfolk++;  // a civil side's people are all folk
        else if (k.carry > 0) wk++;
        else army++;
      });
      if (wk + army + bld + nfolk > 0) sideSeen[p] = true;
      if (quietSides && p !== 1 && !sideSeen[p]) continue;
      // A side seen once that has nothing left is out (Bill 4: a clan
      // wiped out in M5 still said "hidden by fog"), even if the sim
      // has not flagged it.
      // The winner is never "defeated" (Bill r5: M6's loss showed both
      // sides defeated, as the Iron Ferry had nothing left in the field).
      var out = !(rep.end && rep.end.winner === p) && (P.defeated || (p !== 1 && sideSeen[p] && wk + army + bld + nfolk === 0));
      html += '<div class="pl' + (fogView && p !== fogView ? ' slim' : '') + ' p' + p + '"><div class="name">' + esc(pName(p)) +
        (live && p === 1 ? ' (you)' : '') + (out ? (civil(p) ? ' <span class="kv">none left out there</span>' : ' <span class="defeated">defeated</span>') : '') + '</div>';
      // The rival's plan (AI personality) and its one-line hint.
      var sty = !out && !(live && p === 1) && aiStyleOf(p);
      var styHtml = !sty ? '' : '<div class="aistyle" data-tip="' + esc(sty.text) + '"><img alt="" src="' + modIcon('st-' + sty.id) + '"><span>' +
        esc(styleLine(p, sty)) + '<small>' + styleHint(sty.text) + '</small></span></div>';
      if (fogView && p !== fogView) {
        if (out) { html += '</div>'; continue; }
        // Under one player's fog the others' economy is hidden, live and
        // in replays (switch Fog to All to see everything).
        html = html.replace(/<\/div>$/, ' <span class="kv">(hidden by fog)</span></div>') + styHtml + '</div>';
        continue;
      }
      html += styHtml;
      html += '<div class="res">';
      for (var r = 0; r < 4; r++) html += '<span data-tip="' + esc(resTip(r)) + '"><img class="ri" alt="" src="' + Art.resourceIcon(r, 32) + '"><span class="kv">' + esc(resName(r)) + '</span> ' + P.stock[r] + '</span>';
      html += '</div>';
      // Pop: units / room (round 3, Peggy N6: "Pop 12/0" was hard to
      // read). Full: say what adds room.
      // A mission (or a replay) with no hall and no room (mission 4, 3-4,
      // a no-build escort): just the head count, no red "full" hint.
      var noRoom = !hall && P.cap === 0 && (!live || !!missionInfo());
      var full = live && p === 1 && !P.defeated && !rep.end && P.pop >= P.cap && !noRoom;  // no nag after the end (Bill 4-5)
      // More units than room (buildings lost, Bill 4): a quiet note,
      // not the red "full" nag.
      var over = full && P.pop > P.cap;
      html += '<div class="stats"><span class="st"><span class="kv" title="Units you have / room for units. ' + esc(name('shelter')) +
        's and the ' + esc(name('hq')) + ' add room.">Pop</span> ' + P.pop + (noRoom ? '' : ' of ' + P.cap + ' room') + '</span>' +
        // Over room with no building lost (Peggy: the armed twist starts
        // every side over its room): the usual full hint, not 'room lost'.
        (over ? (((rep.ledger ? matchStats()[p] : null) || {}).bLost > 0 ?
          ' <span class="poplost" data-tip="Buildings that gave room were lost. Your units stay; build more room to train again.">(room lost)</span>' :
          ' <span class="popfull">(' + esc(popFullHint(fr)) + ')</span>')
          : full ? ' <span class="popfull">(' + esc(popFullHint(fr)) + ')</span>' : '') +
        (nfolk && !wk ? '' : ' <span class="st"><span class="kv" data-tip="' + esc(name('worker')) + 's gather resources and build. Idle ones wear a ... bubble; the Idle button or . picks the next.">' + esc(name('worker')) + 's</span> ' + wk + '</span>') +
        (nfolk ? ' <span class="st"><span class="kv" data-tip="Folk who came over to this side. They walk with it but do not gather or build.">' + esc(folkName()) + '</span> ' + nfolk + '</span>' : '') +
        ' <span class="st"><span class="kv" data-tip="Fighters: every unit that does not gather.">Army</span> ' + army + '</span>' +
        ' <span class="st"><span class="kv" data-tip="Buildings standing, finished or not.">Bldg</span> ' + bld + '</span></div></div>';
    }
    var t = Math.floor(headTick);
    html += '<div class="kv">' + esc(String(rep.meta.map || '')) + ', seed ' + esc(String(rep.meta.seed)) +
      (rep.end ? ', ended at ' + fmtTime(rep.end.tick) + (rep.end.winner > 0 ? ' (' + (live && rep.end.winner === 1 ? 'you' : esc(pShort(rep.end.winner))) + ' won)' : '') : '') + '</div>';
    if (html !== hudKey) { $('hud').innerHTML = html; hudKey = html; $('hud').classList.toggle('many', np > 2); }
    $('clock').textContent = fmtTime(t) + '  t=' + t;
    if (!live) $('scrub').value = String(t);
    if (live) {
      updateStuck(rep.frames[rep.frames.length - 1]);
      checkAttack();
    }
    updateInfo(fr);
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
  }

  var infoKey = '';
  function updateInfo(fr) {
    var html;
    selected = selected.filter(function (id) {
      var e = fr.ents.get(id);
      return e && canSee(fr, fogView, e);
    });
    if (!selected.length) {
      html = live ? 'Click or drag to select your units. Right-click to act.' : 'Click a unit, building or resource.';
    } else if (selected.length > 1) {
      var counts = {}, fs = folkSet(1, frameIndex());
      selected.forEach(function (id) {
        var e = fr.ents.get(id);
        if (!e) return;
        // Rescued folk read as folk, not Salvagers (Bill r5).
        var key = fs[id] || civil(e.owner) ? 'folk' : e.kind;
        counts[key] = (counts[key] || 0) + 1;
      });
      html = '<table>' + Object.keys(counts).map(function (k) {
        return '<tr><td>' + esc(k === 'folk' ? folkName() : kindName(+k)) + '</td><td>' + counts[k] + '</td></tr>';
      }).join('') + '</table>';
    } else {
      var e = fr.ents.get(selected[0]);
      if (!e) { html = 'Gone.'; }
      else {
        var k = rep.kinds[e.kind];
        var isFolk = k.cat === 'u' && (civil(e.owner) || folkSet(e.owner, frameIndex())[e.id]);
        var rows = [['Name', isFolk ? esc(folkName()) : esc(name(k.key)) + ' <span class="kv">(' + esc(k.key) + ')</span>']];
        if (k.cat !== 'n') rows.push(['Owner', pName(e.owner), 'minor']);
        if (k.cat !== 'n') rows.push(['HP', e.hp + ' / ' + k.hp]);
        if (k.cat === 'u') {
          var o = R.ORDER_NAMES[e.order] || ('order ' + e.order);
          if (e.order === 1 || e.order === 6) o += ' to (' + e.ox + ', ' + e.oy + ')';
          else if (e.target) {
            var te = fr.ents.get(e.target);
            o += ' ' + (te ? esc(kindName(te.kind)) + (te.owner ? ' (P' + te.owner + ')' : '') : '#' + e.target);
          }
          if (e.queued) o += ' (+' + e.queued + ' queued)';
          rows.push(['Order', o]);
          if (k.carry > 0) rows.push(['Carrying', e.carry + ' / ' + k.carry + (e.carry ? ' ' + esc(resName(e.carryKind)) : '')]);
          var kn = kills.n.get(e.id) || 0;
          if (kn) rows.push(['Kills', kn + (rankOf(kn) ? ' <span class="kv">(' + RANK_NAMES[rankOf(kn)] + ')</span>' : '')]);
          if (k.attack > 0) rows.push(['Attack', k.attack + (k.range ? ', range ' + (k.range / sub()).toFixed(1) + ' tiles' : ', melee')]);
        } else if (k.cat === 'b') {
          if (!e.built) rows.push(['Building', Math.floor(100 * e.progress / Math.max(1, k.buildTicks)) + '%']);
          if (e.trainQ.length) rows.push(['Training', e.trainQ.map(function (q, i) {
            return esc(kindName(q.kind)) + (i === 0 ? ' (' + Math.ceil(q.ticksLeft / (rep.meta.tps || 20)) + ' s)' : '');
          }).join(', ')]);
          if (k.trains.length) rows.push(['Trains', k.trains.map(function (i) { return esc(kindName(i)); }).join(', ')]);
          if (k.dropMask) {
            var acc = [];
            for (var r = 0; r < 4; r++) if (k.dropMask & (1 << r)) acc.push(esc(resName(r)));
            rows.push(['Takes', acc.join(', ')]);
          }
        } else {
          rows.push(['Resource', esc(resName(k.resource))]);
          rows.push(['Left', e.amount]);
        }
        rows.push(['Tile', Math.floor(e.x / sub()) + ', ' + Math.floor(e.y / sub()), 'minor']);
        html = '<table>' + rows.map(function (r) { return '<tr' + (r[2] ? ' class="' + r[2] + '"' : '') + '><td>' + r[0] + '</td><td>' + r[1] + '</td></tr>'; }).join('') + '</table>';
        if (live && e.owner === 1 && k.cat === 'b' && e.built && k.trains.length) {
          html += '<div>' + k.trains.map(function (i, n) {
            var tk = rep.kinds[i], hk = HOTKEYS[n];
            return '<button data-train="' + i + '"' + (hk ? ' data-key="' + hk + '"' : '') +
              (affordable(tk) ? '' : ' class="short"') + '>' + (hk ? '<kbd>' + hk + '</kbd>' : '') + 'Train ' + esc(kindName(i)) +
              '<span class="cost">' + esc(costText(tk)) + '</span></button>';
          }).join(' ') + '</div>';
        }
        if (live && e.owner === 1 && k.cat === 'b' && e.built && k.canTrade && rep.trade) {
          html += tradePanelHtml(fr);
        }
      }
    }
    if (html !== infoKey) { $('info-body').innerHTML = html; infoKey = html; }
  }

  // Hotkeys for the Train and Build buttons, in button order. (S, H and
  // "." are taken: stop, home, idle worker.)
  var HOTKEYS = ['Q', 'W', 'E', 'R', 'T', 'Y'];

  function costText(k) {
    var parts = [];
    for (var r = 0; r < 4; r++) if (k.cost[r]) parts.push(k.cost[r] + ' ' + resName(r));
    return parts.length ? parts.join(', ') : 'free';
  }

  // ------------------------------------------------- Conversion Depot
  // Form state lives in JS, not the DOM, so the per-tick re-render of the
  // info panel never clears what the player picked. All controls are
  // buttons (no text input to lose focus), and clicks re-render in place.
  var tradeFrom = 0, tradeTo = 1, tradeLots = 1;
  // What a trade yields, matching the engine exactly (World::applyCommand,
  // CmdType::Trade): integer floor, no floating point.
  function tradeOut(from, to, lots) {
    var t = rep && rep.trade;
    if (!t || from === to) return 0;
    var inTot = lots * t.lot;
    return Math.floor(inTot * t.values[from] * (100 - t.fee) / (t.values[to] * 100));
  }
  function tradePanelHtml(fr) {
    var t = rep.trade, P = fr.players[1] || { stock: [0, 0, 0, 0] };
    if (tradeTo === tradeFrom) tradeTo = (tradeFrom + 1) % 4;
    function chips(sel, attr) {
      var s = '';
      for (var r = 0; r < 4; r++)
        s += '<button class="trade-chip' + (r === sel ? ' sel' : '') + '" ' + attr + '="' + r + '">' +
          esc(resName(r)) + '</button>';
      return s;
    }
    var maxLots = Math.floor(P.stock[tradeFrom] / t.lot);
    var inTot = tradeLots * t.lot, out = tradeOut(tradeFrom, tradeTo, tradeLots);
    var perLot = tradeOut(tradeFrom, tradeTo, 1);
    var ok = tradeFrom !== tradeTo && P.stock[tradeFrom] >= inTot && out >= 1;
    var h = '<div class="trade"><div class="trade-head">Conversion Depot <span class="kv">(' +
      t.fee + '% fee)</span></div>';
    h += '<div class="trade-row"><span class="trade-lbl">Give</span>' + chips(tradeFrom, 'data-trade-from') + '</div>';
    h += '<div class="trade-row"><span class="trade-lbl">Get</span>' + chips(tradeTo, 'data-trade-to') + '</div>';
    h += '<div class="trade-row"><span class="trade-lbl">Lots</span>' +
      '<button data-trade-lots="-1">&minus;</button><b class="trade-n">' + tradeLots + '</b>' +
      '<button data-trade-lots="1">+</button>' +
      '<button data-trade-lots="max" class="trade-max"' + (maxLots >= 1 ? '' : ' disabled') + '>Max</button>' +
      '<span class="kv">have ' + P.stock[tradeFrom] + ' ' + esc(resName(tradeFrom)) + '</span></div>';
    h += '<div class="trade-row trade-prev' + (ok ? '' : ' short') + '">' + inTot + ' ' + esc(resName(tradeFrom)) + ' &rarr; <b>' +
      out + '</b> ' + esc(resName(tradeTo)) + '</div>';
    h += '<div class="trade-row trade-rate"><span class="kv">' + t.lot + ' ' + esc(resName(tradeFrom)) +
      ' = ' + perLot + ' ' + esc(resName(tradeTo)) + ' per lot</span></div>';
    h += '<button data-trade-go="1"' + (ok ? '' : ' class="short"') + '>Convert</button></div>';
    return h;
  }
  function refreshInfo() { infoKey = ''; updateInfo(rep.frames[frameIndex()]); }

  $('info-body').addEventListener('click', function (ev) {
    if (!selected.length) return;
    var b = ev.target.closest('button[data-train]');
    if (b) {
      var kind = +b.getAttribute('data-train');
      if (!affordable(rep.kinds[kind])) {
        toast('Train ' + kindName(kind) + ': not enough resources (need ' + missingText(shortfall(rep.kinds[kind])) + ')');
        return;
      }
      send({ type: 'train', target: selected[0], kind: kind });
      return;
    }
    // Conversion Depot controls.
    var cf = ev.target.closest('button[data-trade-from]');
    if (cf) { tradeFrom = +cf.getAttribute('data-trade-from'); if (tradeTo === tradeFrom) tradeTo = (tradeFrom + 1) % 4; refreshInfo(); return; }
    var ct = ev.target.closest('button[data-trade-to]');
    if (ct) { var v = +ct.getAttribute('data-trade-to'); if (v !== tradeFrom) tradeTo = v; refreshInfo(); return; }
    var cl = ev.target.closest('button[data-trade-lots]');
    if (cl) {
      var d = cl.getAttribute('data-trade-lots');
      if (d === 'max') {
        var pm = rep.frames[frameIndex()].players[1];
        tradeLots = Math.max(1, Math.min(9999, pm ? Math.floor(pm.stock[tradeFrom] / rep.trade.lot) : 1));
      } else {
        tradeLots = Math.max(1, Math.min(9999, tradeLots + (+d)));
      }
      refreshInfo();
      return;
    }
    var cg = ev.target.closest('button[data-trade-go]');
    if (cg) {
      var fr = rep.frames[frameIndex()], P = fr.players[1] || { stock: [0, 0, 0, 0] };
      var inTot = tradeLots * rep.trade.lot, out = tradeOut(tradeFrom, tradeTo, tradeLots);
      if (tradeFrom === tradeTo) { toast('Pick two different resources to convert.'); return; }
      if (out < 1) { toast('That trade is too small to yield any ' + resName(tradeTo) + '.'); return; }
      if (P.stock[tradeFrom] < inTot) {
        toast('Convert: not enough ' + resName(tradeFrom) + ' (need ' + (inTot - P.stock[tradeFrom]) + ' more)');
        return;
      }
      send({ type: 'trade', target: selected[0], x: tradeFrom, y: tradeTo, kind: tradeLots });
      toast('Converted ' + inTot + ' ' + resName(tradeFrom) + ' into ' + out + ' ' + resName(tradeTo) + '.');
      return;
    }
  });

  // ---------------------------------------------------------- build panel
  function updateBuildPanel() {
    var sec = $('build');
    if (!live || !rep) { sec.hidden = true; return; }
    var fr = rep.frames[frameIndex()];
    var hasWorker = selected.some(function (id) {
      var e = fr.ents.get(id);
      return e && e.owner === 1 && rep.kinds[e.kind].canBuild;
    });
    sec.hidden = !hasWorker;
    if (!hasWorker) { placing = -1; return; }
    var box = $('build-buttons');
    var n = 0;
    var html = rep.kinds.map(function (k, i) {
      if (k.cat !== 'b') return '';
      var hk = HOTKEYS[n++];
      return '<button data-build="' + i + '"' + (hk ? ' data-key="' + hk + '"' : '') +
        (affordable(k) ? '' : ' class="short"') + '>' + (hk ? '<kbd>' + hk + '</kbd>' : '') + esc(name(k.key)) +
        '<span class="cost">' + esc(costText(k)) + '</span></button>';
    }).join('');
    if (box.getAttribute('data-html') !== html) {
      box.setAttribute('data-html', html);
      box.innerHTML = html;
    }
    $('build-hint').textContent = placing >= 0
      ? 'Placing ' + kindName(placing) + ' (' + costText(rep.kinds[placing]) + '): left-click to place, right-click or Esc to cancel.'
      : 'Pick a building, then click where it goes.';
  }

  $('build-buttons').addEventListener('click', function (ev) {
    var b = ev.target.closest('button[data-build]');
    if (!b) return;
    var kind = +b.getAttribute('data-build');
    if (!affordable(rep.kinds[kind])) {
      toast(kindName(kind) + ': not enough resources (need ' + missingText(shortfall(rep.kinds[kind])) + ')');
      return;
    }
    placing = kind;
    updateBuildPanel();
  });

  function ghostTile() {
    var k = rep.kinds[placing], s = toSub(mouse.x, mouse.y);
    return {
      x: Math.round(s.x / sub() - k.size / 2),
      y: Math.round(s.y / sub() - k.size / 2)
    };
  }

  // Why the building being placed cannot go at tile g (null if it can),
  // judged only from what player 1 can see: a hidden enemy building
  // must not turn the ghost red (Peggy F5). If one is there, the sim
  // refuses the order and the player is told.
  // placeBlocks lists what is in the way ([x, y, w, h] in tiles) so
  // the ghost can mark it (Bill CHECK 19: the one-tile resource rings
  // next to the HQ were easy to miss).
  var placeBlocks = [];
  function placeProblem(g) {
    var k = rep.kinds[placing], fr = rep.frames[frameIndex()], why = null, wet = null;
    placeBlocks = [];
    for (var y = g.y; y < g.y + k.size; y++)
      for (var x = g.x; x < g.x + k.size; x++) {
        if (x < 0 || y < 0 || x >= rep.w || y >= rep.h) return 'outside the map';
        if (!fr.exp[1][y * rep.w + x]) why = 'not explored yet';
        else if (rep.terrain[y * rep.w + x] !== 0) { wet = 'rock or water in the way'; placeBlocks.push([x, y, 1, 1]); }
      }
    if (why) { placeBlocks = []; return why; }
    if (wet) return wet;
    fr.ents.forEach(function (e) {
      var ek = rep.kinds[e.kind];
      if (ek.cat === 'u' || !canSee(fr, 1, e)) return;
      var ex = Math.round(e.x / sub() - ek.size / 2), ey = Math.round(e.y / sub() - ek.size / 2);
      if (ex < g.x + k.size && g.x < ex + ek.size && ey < g.y + k.size && g.y < ey + ek.size) {
        placeBlocks.push([ex, ey, ek.size, ek.size]);
        if (!why) why = (ek.cat === 'n' ? 'a ' + kindName(e.kind) : 'a building') + ' is in the way';
      }
    });
    return why;
  }

  function drawGhost() {
    var k = rep.kinds[placing], g = ghostTile();
    var why = placeProblem(g), ok = !why;
    // The building itself, see-through, then a green or red footprint.
    proj.at(ctx, g.x + k.size / 2, g.y + k.size / 2, 0);
    ctx.globalAlpha = 0.5;
    Art.drawBuilding(ctx, roleOf(k), k.size, { team: team(1), built: true, progress: 1, hp: 1, t: animT, id: 1 });
    ctx.globalAlpha = 1;
    proj.ground(ctx);
    ctx.fillStyle = ok ? 'rgba(120,220,120,.28)' : 'rgba(230,80,60,.4)';
    ctx.fillRect(g.x, g.y, k.size, k.size);
    ctx.strokeStyle = ok ? '#8fe08f' : '#ff7a6a';
    ctx.lineWidth = Math.max(0.04, 1.5 * view.dpr / view.tile);
    ctx.setLineDash([0.25, 0.12]);
    ctx.lineDashOffset = -animT * 0.4;
    ctx.strokeRect(g.x, g.y, k.size, k.size);
    ctx.setLineDash([]);
    // What is in the way: a bright pulsing frame and a cross on it.
    if (placeBlocks.length) {
      var pulse = 0.65 + 0.35 * Math.sin(animT * 6);
      ctx.strokeStyle = 'rgba(255,70,50,' + pulse.toFixed(2) + ')';
      ctx.lineWidth = Math.max(0.06, 2.5 * view.dpr / view.tile);
      ctx.beginPath();
      placeBlocks.forEach(function (b) {
        var i = 0.08;
        ctx.rect(b[0] + i, b[1] + i, b[2] - 2 * i, b[3] - 2 * i);
        ctx.moveTo(b[0] + 0.25, b[1] + 0.25); ctx.lineTo(b[0] + b[2] - 0.25, b[1] + b[3] - 0.25);
        ctx.moveTo(b[0] + b[2] - 0.25, b[1] + 0.25); ctx.lineTo(b[0] + 0.25, b[1] + b[3] - 0.25);
      });
      ctx.stroke();
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // Why not, said right under the footprint, on a solid plate in big
    // enough type to read over busy ground (Bill: hard to read).
    if (why && typeof why === 'string') {
      var d = view.dpr, p = proj.toScreen(g.x + k.size / 2, g.y + k.size, 0);
      ctx.font = '600 ' + Math.round(14 * d) + 'px Bahnschrift, "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      why = why.charAt(0).toUpperCase() + why.slice(1);
      var tw = ctx.measureText(why).width + 20 * d, ty = p.y + 18 * d;
      ctx.fillStyle = 'rgba(0,0,0,.35)';
      Art.roundRect(ctx, p.x - tw / 2 + 2 * d, ty - 11 * d + 2 * d, tw, 22 * d, 4 * d);
      ctx.fill();
      ctx.fillStyle = '#3a120c';
      Art.roundRect(ctx, p.x - tw / 2, ty - 11 * d, tw, 22 * d, 4 * d);
      ctx.fill();
      ctx.strokeStyle = '#ff7a6a';
      ctx.lineWidth = Math.max(1, 1.5 * d);
      ctx.stroke();
      ctx.fillStyle = '#fff1ec';
      ctx.fillText(why, p.x, ty + 0.5 * d);
    }
  }

  // ------------------------------------------------------------ picking
  // Everything under the cursor, best first: units (nearest centre to
  // the cursor first) before the building or resource they stand on.
  function pickAll(px_, py_) {
    var cur = currentEntities(), fr = cur.frame, s = toSub(px_, py_);
    var slack = 3 * view.dpr / view.tile * sub();  // a few pixels of grace
    var hits = [];
    cur.list.forEach(function (d) {
      if (!canSee(fr, fogView, d.e)) return;
      var k = rep.kinds[d.e.kind], dx = s.x - d.x, dy = s.y - d.y, dist = Math.sqrt(dx * dx + dy * dy);
      if (k.cat === 'u') {
        if (dist > Math.max(k.radius, unitDrawR(k) / view.tile * sub()) + slack) {
          // Tilted, the standing figure is a target too: a box above the feet.
          var fh = proj.isTop() ? 0 : figureH(k) * view.tile;
          if (!fh || fh < 14 * view.dpr) return;
          var ft = proj.toScreen(d.x / sub(), d.y / sub(), 0);
          if (Math.abs(px_ - ft.x) > fh * 0.3 || py_ > ft.y + 3 * view.dpr || py_ < ft.y - fh) return;
          dist = Math.abs(px_ - ft.x) / view.tile * sub();
        }
        hits.push({ e: d.e, key: dist - 1e9 });  // units win over what they stand on
      } else {
        var half = k.size * sub() / 2;
        if (Math.abs(dx) > half || Math.abs(dy) > half) {
          // Tilted, a building's roof stands above its footprint: test
          // the point under the cursor at roof height too.
          if (proj.isTop() || k.cat !== 'b') return;
          var g2 = proj.toGround(px_, py_ + bHeight(k, d.e) * proj.tile * proj.h);
          if (Math.abs(g2.x * sub() - d.x) > half || Math.abs(g2.y * sub() - d.y) > half) return;
        }
        hits.push({ e: d.e, key: dist });
      }
    });
    hits.sort(function (a, b) { return a.key - b.key || a.e.id - b.e.id; });
    return hits.map(function (h) { return h.e; });
  }
  function pickAt(px_, py_) { return pickAll(px_, py_)[0] || null; }

  // A click selects the unit nearest the cursor; clicking again on the
  // same spot steps to the next unit under it (crowds at a resource).
  var lastClick = null;
  function pickForClick(px_, py_) {
    var all = pickAll(px_, py_);
    if (!all.length) { lastClick = null; return null; }
    var same = lastClick && Math.abs(lastClick.x - px_) <= 4 * view.dpr && Math.abs(lastClick.y - py_) <= 4 * view.dpr &&
      Date.now() - lastClick.t < 3000 && selected.length === 1;
    var pick = all[0];
    if (same) {
      var units = all.filter(function (e) { return rep.kinds[e.kind].cat === 'u'; });
      var i = units.findIndex(function (e) { return e.id === selected[0]; });
      if (i >= 0 && units.length > 1) pick = units[(i + 1) % units.length];
    }
    lastClick = { x: px_, y: py_, t: Date.now() };
    return pick;
  }

  canvas.addEventListener('contextmenu', function (ev) { ev.preventDefault(); });

  canvas.addEventListener('mousedown', function (ev) {
    if (!rep) return;
    hideGoal();
    if ((ev.button === 1 && (ev.altKey || ev.shiftKey)) || (ev.button === 0 && ev.altKey && placing < 0)) {
      ev.preventDefault();
      var o = canvasPos(ev);
      orbitDrag = { x: o.x, y: o.y, b: ev.button };
      canvas.classList.add('orbiting');
      return;
    }
    if (ev.button === 1) {  // middle button: drag the map
      ev.preventDefault();
      var q = canvasPos(ev);
      panDrag = { x: q.x, y: q.y };
      return;
    }
    var p = canvasPos(ev);
    if (ev.button === 0 && placing < 0 && markClick(p)) return;
    if (ev.button === 2) {
      if (amove) { amove = false; return; }
      if (placing >= 0) { placing = -1; updateBuildPanel(); return; }
      if (live) rightClick(p, ev.shiftKey);
      return;
    }
    if (ev.button !== 0) return;
    if (live && amove) {
      attackMove(p, ev.shiftKey);
      if (!ev.shiftKey) amove = false;
      return;
    }
    if (live && placing >= 0) {
      var g = ghostTile();
      var builders = ownSelected().filter(function (e) { return rep.kinds[e.kind].canBuild; });
      var why = placeProblem(g);
      if (!why && !affordable(rep.kinds[placing]))
        why = 'not enough resources (need ' + missingText(shortfall(rep.kinds[placing])) + ')';
      if (why) {  // stay in placing mode so the player can try elsewhere
        toast('Cannot build ' + kindName(placing) + ' there: ' + why +
          (why === 'not explored yet' ? '. Build where the map is uncovered, or send a unit to look first.' : ''));
        return;
      }
      if (builders.length) {
        send({ type: 'build', units: builders.map(function (e) { return e.id; }), kind: placing, x: g.x, y: g.y, queue: ev.shiftKey });
      }
      if (!ev.shiftKey) placing = -1;
      updateBuildPanel();
      return;
    }
    drag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  });

  window.addEventListener('mousemove', function (ev) {
    var p = canvasPos(ev);
    mouse.x = p.x; mouse.y = p.y;
    var r = canvas.getBoundingClientRect();
    mouse.in = ev.clientX >= r.left && ev.clientX < r.right && ev.clientY >= r.top && ev.clientY < r.bottom;
    if (drag) { drag.x1 = p.x; drag.y1 = p.y; }
    if (panDrag) { panBy(panDrag.x - p.x, panDrag.y - p.y); panDrag.x = p.x; panDrag.y = p.y; }
    if (orbitDrag) {
      var k = 1 / (240 * view.dpr);
      orbitBy((p.x - orbitDrag.x) * k * 1.6, (orbitDrag.y - p.y) * k);
      orbitDrag.x = p.x; orbitDrag.y = p.y;
    }
    if (miniDrag) miniLook(ev);
  });

  window.addEventListener('mouseup', function (ev) {
    if (orbitDrag && ev.button === orbitDrag.b) { orbitDrag = null; canvas.classList.remove('orbiting'); return; }
    if (ev.button === 1) panDrag = null;
    if (ev.button === 0) miniDrag = false;
    if (!drag || ev.button !== 0) return;
    var d = drag, before = selected.join();
    drag = null;
    var small = Math.abs(d.x1 - d.x0) < 5 * view.dpr && Math.abs(d.y1 - d.y0) < 5 * view.dpr;
    if (small) {
      var e = pickForClick(d.x0, d.y0);
      if (ev.shiftKey && e) {
        var i = selected.indexOf(e.id);
        if (i >= 0) selected.splice(i, 1); else selected.push(e.id);
      } else if (ev.detail >= 2 && e && live && e.owner === 1 && rep.kinds[e.kind].cat === 'u') {
        // A double-click on your unit: every one of that kind on screen.
        selected = sameKindOnScreen(e);
      } else {
        selected = e ? [e.id] : [];
        // A unit of yours clicked on alone answers now and then.
        if (e && e.owner === 1 && rep.kinds[e.kind].cat === 'u' && before !== String(e.id) && Math.random() < 0.4) barkFor([e], 'select');
      }
    } else {
      var a = toSub(Math.min(d.x0, d.x1), Math.min(d.y0, d.y1));
      var b = toSub(Math.max(d.x0, d.x1), Math.max(d.y0, d.y1));
      var want = live ? 1 : 0;
      var cur = currentEntities(), picked = [];
      cur.list.forEach(function (dd) {
        var k = rep.kinds[dd.e.kind];
        if (k.cat !== 'u' || !canSee(cur.frame, fogView, dd.e)) return;
        if (want && dd.e.owner !== want) return;
        if (dd.x >= a.x && dd.x <= b.x && dd.y >= a.y && dd.y <= b.y) picked.push(dd.e.id);
      });
      selected = ev.shiftKey ? selected.concat(picked.filter(function (id) { return selected.indexOf(id) < 0; })) : picked;
    }
    if (selected.length && selected.join() !== before) { Sfx.play('select'); selectPop(before); }
    updateBuildPanel();
  });
  // Your units of e's kind that are on screen (double-click).
  function sameKindOnScreen(e) {
    var out = [], W = canvas.width, H = canvas.height;
    currentEntities().list.forEach(function (dd) {
      if (dd.e.owner !== 1 || dd.e.kind !== e.kind) return;
      var p = scr(dd.x, dd.y);
      if (p.x >= 0 && p.y >= 0 && p.x <= W && p.y <= H) out.push(dd.e.id);
    });
    return out.length ? out : [e.id];
  }
  // Every fighting unit of yours, anywhere (the , key).
  function selectArmy() {
    if (!live || !rep) return;
    var before = selected.join(), fr = rep.frames[rep.frames.length - 1], bear = bearerSet(), out = [];
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (e.owner === 1 && k.cat === 'u' && !(k.carry > 0) && !bear[e.id]) out.push(e.id);
    });
    if (!out.length) { toast('No army to select', 'info'); return; }
    selected = out;
    if (selected.join() !== before) { Sfx.play('select'); selectPop(before); }
    updateBuildPanel();
  }
  // Newly selected units flash a small ring that spreads and fades
  // (up to 16 of them), so a selection is felt as well as seen.
  function selectPop(before) {
    if (lowFx()) return;
    var was = {}, n = 0;
    String(before || '').split(',').forEach(function (id) { was[id] = true; });
    var cur = currentEntities(), by = new Map();
    cur.list.forEach(function (dd) { by.set(dd.e.id, dd); });
    selected.forEach(function (id) {
      if (was[id] || n >= 16) return;
      var dd = by.get(id);
      if (!dd) return;
      var k = rep.kinds[dd.e.kind];
      fx.ring(dd.x / sub(), dd.y / sub(), k.cat === 'b' ? k.size * 0.7 : 0.55, '255,225,77', 0.3);
      n++;
    });
  }

  function ownSelected() {
    var fr = rep.frames[frameIndex()];
    return selected.map(function (id) { return fr.ents.get(id); })
      .filter(function (e) { return e && e.owner === 1 && rep.kinds[e.kind].cat === 'u'; });
  }

  function ownBuildings() {
    var fr = rep.frames[frameIndex()];
    return selected.map(function (id) { return fr.ents.get(id); })
      .filter(function (e) { return e && e.owner === 1 && rep.kinds[e.kind].cat === 'b'; });
  }

  // Barks (pass 16): a unit answers an order with a short line in a
  // speech bubble over its head and a chirp in its own voice (workers
  // middle, Breakers low, Slingers and Outriders high). One unit of the
  // selection answers, at most one bark every 2 s, and the same line
  // is not said twice running. Live play only; Reduce effects keeps
  // the chirp but not the bubble.
  var BARKS = {
    worker: { move: ['On my way.', 'Heading out.', 'Right you are.', 'Going.'],
              gather: ["I'll haul it.", 'Scrap is scrap.', 'Digging in.', 'Filling the sacks.'],
              build: ["Hammer's ready.", "I'll raise it.", 'Nails and rope.'],
              attack: ['With a wrench?', 'If I must!', 'Hold my sack.'] },
    melee:  { move: ['Marching.', 'Boots moving.', 'Aye.'],
              attack: ['Break them!', 'For the Basin!', 'Charge!', 'Into the dust!'] },
    ranged: { move: ['Keeping my range.', 'Moving up.', 'Stones ready.'],
              attack: ['Loosing!', 'In my sights.', 'Let them fly!'] },
    fast:   { move: ['Riding!', 'Swift as dust.', 'On the wind.'],
              attack: ['Run them down!', 'Hooves and fury!', 'After them!'] },
    other:  { move: ['Moving.'], attack: ['Attacking.'] },
    // Folk who have just joined you (M7).
    // A clan coming over to you (M9).
    turn: ['We march with you now.', 'Our spears are yours.', 'Show us the enemy.'],
    join: ["We're with you!", 'Take us home!', 'Thank the rain you came!', 'Lead on, we follow.'],
    // Clicked on alone (now and then): a word back.
    select: { worker: ['Yes?', 'Need a hand?', 'Sacks are empty.', 'What wants doing?'],
              melee: ['Ready.', 'Point me at them.', 'Waiting on you.'],
              ranged: ['Eyes open.', 'Sling ready.', 'Say where.'],
              fast: ['Saddled.', 'Restless.', 'Where to?'] }
  };
  // Bill 4-7: a bark could come every 2 s (9-19 a minute for a busy
  // player) and got samey. Now at least 6 s apart and at most 4 in any
  // minute; a gather order (the commonest) barks one time in three.
  // Story barks (folk joining, a side turning) always speak.
  var bark = null, barkLast = '', barkAt = 0, barkTimes = [];
  function barkFor(units, order) {
    if (!live || !units.length) return;
    var now = Date.now(), story = order === 'join' || order === 'turn';
    while (barkTimes.length && now - barkTimes[0] > 60000) barkTimes.shift();
    if (!story) {
      if (now - barkAt < 6000 || barkTimes.length >= 4) return;
      if (order === 'gather' && Math.random() > 0.34) return;
    }
    barkTimes.push(now);
    var u = units[Math.floor(Math.random() * units.length)], k = rep.kinds[u.kind] || {};
    var key = String(k.key || '').replace(/_.*$/, ''), set = BARKS[key] || BARKS.other;
    var lines = order === 'select' ? BARKS.select[key] : order === 'join' ? BARKS.join : order === 'turn' ? BARKS.turn : set[order] || set.move;
    if (!lines) return;
    var line = lines[Math.floor(Math.random() * lines.length)];
    if (line === barkLast && lines.length > 1) line = lines[(lines.indexOf(line) + 1) % lines.length];
    barkLast = line; barkAt = now;
    bark = { id: u.id, text: line, t0: now, sel: order === 'select' };
    Sfx.play(key === 'melee' ? 'barkLow' : key === 'worker' ? 'barkMid' : 'barkHigh', 0.8);
  }
  function drawBark(byId) {
    if (!bark) return;
    var age = (Date.now() - bark.t0) / 1000, u = byId.get(bark.id);
    if (age > 1.8 || !u || lowFx()) { if (age > 1.8 || !u) bark = null; return; }
    var d = view.dpr, k = rep.kinds[u.e.kind], p = scr(u.x, u.y);
    var up = proj.isTop() || unitDrawR(k) < 6 * d ? unitDrawR(k) * 1.1 : figureH(k) * view.tile + 2 * d;
    var pop = Math.min(1, age / 0.12), fade = age > 1.5 ? 1 - (age - 1.5) / 0.3 : 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.font = 'italic 600 ' + Math.round(12 * d) + 'px Bahnschrift, "Segoe UI", sans-serif';
    var tw = ctx.measureText(bark.text).width + 14 * d, th = 20 * d;
    var x = p.x, y = p.y - up - 8 * d - age * 6 * d;
    ctx.save();
    ctx.globalAlpha = fade;
    ctx.translate(x, y);
    ctx.scale(0.6 + 0.4 * pop, 0.6 + 0.4 * pop);
    // A paper bubble with a tail down to the speaker.
    ctx.fillStyle = 'rgba(250,240,220,.95)';
    ctx.strokeStyle = '#2a1d12';
    ctx.lineWidth = 1.3 * d;
    var bx = -tw / 2, by = -th - 6 * d, r = 6 * d;
    ctx.beginPath();
    ctx.moveTo(bx + r, by);
    ctx.lineTo(bx + tw - r, by); ctx.quadraticCurveTo(bx + tw, by, bx + tw, by + r);
    ctx.lineTo(bx + tw, by + th - r); ctx.quadraticCurveTo(bx + tw, by + th, bx + tw - r, by + th);
    ctx.lineTo(4 * d, by + th); ctx.lineTo(-2 * d, 0); ctx.lineTo(-4 * d, by + th);
    ctx.lineTo(bx + r, by + th); ctx.quadraticCurveTo(bx, by + th, bx, by + th - r);
    ctx.lineTo(bx, by + r); ctx.quadraticCurveTo(bx, by, bx + r, by);
    ctx.closePath();
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#2a1d12';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(bark.text, 0, by + th / 2 + 0.5 * d);
    ctx.restore();
  }
  // The first lesson's coach (pass 16): a brand-new player may not
  // know which button does what. In Tutorial 1, until you first select
  // a unit, a small drawn mouse with its left button lit bobs over
  // your Salvager ("Left-click"); then, until you first give an order,
  // one with the right button lit bobs by the flag ("Right-click").
  // Gone for the rest of the lesson once each is done.
  var coach = { selected: false, commanded: false };
  function drawCoach(byId) {
    var L = window.RTS_LOCAL;
    if (!L || L.mission !== 'tutorial_1' || coach.commanded || introOpen || livePaused) return;
    if (!coach.selected && ownSelected().length) coach.selected = true;
    var d = view.dpr, at = null, right = coach.selected;
    if (!right) {
      byId.forEach(function (u) {
        if (!at && u.e.owner === 1 && rep.kinds[u.e.kind].cat === 'u') at = scr(u.x, u.y);
      });
      if (at) at = { x: at.x, y: at.y - 34 * d };
    } else {
      var ms = objMarks();
      if (ms.length) {
        var q = proj.toScreen(ms[0].x + 0.5, ms[0].y + 0.5, 0);
        at = { x: q.x - 46 * d, y: q.y - 10 * d };
      }
    }
    if (!at || at.x < 0 || at.y < 0 || at.x > canvas.width || at.y > canvas.height) return;
    var bob = Math.sin(animT * 4) * 4 * d, x = at.x, y = at.y + bob, w = 16 * d, h = 24 * d, r = 8 * d;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,.5)';
    ctx.shadowBlur = 6 * d;
    ctx.beginPath();
    ctx.moveTo(x - w / 2, y - h / 2 + r);
    ctx.quadraticCurveTo(x - w / 2, y - h / 2, x, y - h / 2);
    ctx.quadraticCurveTo(x + w / 2, y - h / 2, x + w / 2, y - h / 2 + r);
    ctx.lineTo(x + w / 2, y + h / 2 - r);
    ctx.quadraticCurveTo(x + w / 2, y + h / 2, x, y + h / 2);
    ctx.quadraticCurveTo(x - w / 2, y + h / 2, x - w / 2, y + h / 2 - r);
    ctx.closePath();
    ctx.fillStyle = '#f1e6d2';
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = '#2a1d12';
    ctx.lineWidth = 1.4 * d;
    ctx.stroke();
    // The lit button, blinking.
    var on = (animT % 0.8) < 0.5;
    ctx.save();
    ctx.clip();
    ctx.fillStyle = on ? '#e0a458' : '#c9b48f';
    ctx.fillRect(right ? x : x - w / 2, y - h / 2, w / 2, h * 0.42);
    ctx.restore();
    ctx.beginPath();
    ctx.moveTo(x, y - h / 2); ctx.lineTo(x, y - h / 2 + h * 0.42);
    ctx.moveTo(x - w / 2, y - h / 2 + h * 0.42); ctx.lineTo(x + w / 2, y - h / 2 + h * 0.42);
    ctx.stroke();
    var lab = right ? 'Right-click the flag' : 'Left-click';
    ctx.font = '600 ' + Math.round(12 * d) + 'px Bahnschrift, "Segoe UI", sans-serif';
    var tw = ctx.measureText(lab).width + 14 * d, th = 20 * d, lx = right ? x - tw - w : x - tw / 2, ly = right ? y - th / 2 : y - h / 2 - th - 6 * d;
    plateSmall(lx, ly, tw, th);
    ctx.fillStyle = '#ffe2a8';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(lab, lx + tw / 2, ly + th / 2 + 0.5 * d);
  }
  // Where a right-click order goes: a shrinking marker and a click.
  function cmdMark(col, x, y) {
    fx.marker(x, y, col);
    Sfx.play('command');
  }
  // Attack-move: every selected unit of yours walks to the tile and
  // fights what it sees on the way (workers just walk; Dale's engine).
  function attackMove(p, queue) {
    var units = ownSelected().filter(function (e) { return rep.kinds[e.kind].cat === 'u'; });
    var s = toSub(p.x, p.y), tx = Math.floor(s.x / sub()), ty = Math.floor(s.y / sub());
    if (!units.length || tx < 0 || ty < 0 || tx >= rep.w || ty >= rep.h) return;
    coach.commanded = true;
    send({ type: 'attackmove', units: units.map(function (e) { return e.id; }), x: tx, y: ty, queue: queue });
    barkFor(units, 'attack');
    cmdMark('255,140,74', s.x / sub(), s.y / sub());
  }
  // The pointer while attack-move is armed: a red-orange sight ring
  // round the cursor and a small plate saying what a click does.
  function drawAmoveCursor() {
    if (!amove || !mouse.in) return;
    if (!ownSelected().some(function (e) { return rep.kinds[e.kind].cat === 'u'; })) { amove = false; return; }
    var d = view.dpr, x = mouse.x, y = mouse.y, r = 11 * d, pulse = 0.5 + 0.5 * Math.sin(animT * 6);
    ctx.save();
    ctx.lineWidth = 2 * d;
    ctx.strokeStyle = 'rgba(0,0,0,.55)';
    ctx.beginPath(); ctx.arc(x, y, r + d, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = 'rgba(255,' + Math.round(120 + 40 * pulse) + ',74,.95)';
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke();
    // Four ticks pointing in, like a sight.
    [[1, 0], [-1, 0], [0, 1], [0, -1]].forEach(function (o) {
      ctx.beginPath();
      ctx.moveTo(x + o[0] * (r + 5 * d), y + o[1] * (r + 5 * d));
      ctx.lineTo(x + o[0] * (r - 4 * d), y + o[1] * (r - 4 * d));
      ctx.stroke();
    });
    var lab = 'Attack-move: left-click where to go';
    ctx.font = '600 ' + Math.round(12 * d) + 'px Bahnschrift, "Segoe UI", sans-serif';
    var tw = ctx.measureText(lab).width + 14 * d, th = 20 * d;
    var lx = Math.min(canvas.width - tw - 4 * d, x + r + 8 * d), ly = Math.max(4 * d, y - r - th - 2 * d);
    plateSmall(lx, ly, tw, th);
    ctx.fillStyle = '#ffd0a8';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(lab, lx + tw / 2, ly + th / 2 + 0.5 * d);
    ctx.restore();
  }
  function rightClick(p, queue) {
    var units = ownSelected();
    if (units.length) coach.commanded = true;
    if (!units.length) {
      // Buildings selected: right-click sets where new units go (on a
      // resource, new workers gather it); on the building, clears it.
      var bs = ownBuildings();
      if (!bs.length) return;
      var s0 = toSub(p.x, p.y), t0 = pickAt(p.x, p.y);
      var rx = Math.floor(s0.x / sub()), ry = Math.floor(s0.y / sub());
      if (rx < 0 || ry < 0 || rx >= rep.w || ry >= rep.h) return;
      var nodeId = t0 && rep.kinds[t0.kind].cat === 'n' ? t0.id : 0;
      send({ type: 'rally', units: bs.map(function (e) { return e.id; }), x: rx, y: ry, target: nodeId });
      cmdMark('255,225,77', rx + 0.5, ry + 0.5);
      var onSelf = bs.some(function (b) { return t0 && t0.id === b.id; });
      toast(onSelf ? 'Rally point cleared' : nodeId ? 'Rally point set: new workers will gather that ' + kindName(t0.kind)
        : 'Rally point set: new units will go there', 'info');
      return;
    }
    var ids = units.map(function (e) { return e.id; });
    var t = pickAt(p.x, p.y) || pickMem(p.x, p.y), s = toSub(p.x, p.y);
    var tx = Math.floor(s.x / sub()), ty = Math.floor(s.y / sub());
    if (t) {
      var k = rep.kinds[t.kind];
      if (k.cat === 'n') {
        var gatherers = units.filter(function (e) { return rep.kinds[e.kind].carry > 0; });
        if (gatherers.length) send({ type: 'gather', units: gatherers.map(function (e) { return e.id; }), target: t.id, queue: queue });
        var others = units.filter(function (e) { return rep.kinds[e.kind].carry <= 0; });
        if (others.length) send({ type: 'move', units: others.map(function (e) { return e.id; }), x: tx, y: ty, queue: queue });
        barkFor(gatherers.length ? gatherers : others, gatherers.length ? 'gather' : 'move');
        cmdMark('190,230,255', t.x / sub(), t.y / sub());
        return;
      }
      if (t.owner && t.owner !== 1 && civil(t.owner)) {
        send({ type: 'move', units: ids, x: Math.floor(t.x / sub()), y: Math.floor(t.y / sub()), queue: queue });
        barkFor(units, 'move');
        cmdMark('228,220,200', t.x / sub(), t.y / sub());
        return;
      }
      if (t.owner && t.owner !== 1) {
        send({ type: 'attack', units: ids, target: t.id, queue: queue });
        barkFor(units, 'attack');
        cmdMark('255,90,74', t.x / sub(), t.y / sub());
        return;
      }
      if (t.owner === 1 && k.cat === 'b' && !t.built) {
        var bs = units.filter(function (e) { return rep.kinds[e.kind].canBuild; });
        if (bs.length) {
          send({ type: 'build', units: bs.map(function (e) { return e.id; }), target: t.id, queue: queue });
          barkFor(bs, 'build');
          cmdMark('255,200,90', t.x / sub(), t.y / sub());
          return;
        }
      }
    }
    if (tx < 0 || ty < 0 || tx >= rep.w || ty >= rep.h) return;
    var fr = rep.frames[frameIndex()];
    if (rep.terrain[ty * rep.w + tx] !== 0 && fr.exp[1][ty * rep.w + tx])
      toast('Cannot stand there; moving as close as possible', 'info');
    send({ type: 'move', units: ids, x: tx, y: ty, queue: queue });
    barkFor(units, 'move');
    cmdMark('160,240,140', s.x / sub(), s.y / sub());
  }

  // Keyboard-only play: while a dialog is open (the title, a mission's
  // intro, the end card, the journal, the roll, the campaign end), Tab
  // and Shift+Tab go round its own buttons instead of wandering off to
  // the bar and panels behind it. The topmost open one wins.
  var FOCUSABLE = 'button, a[href], select, input, textarea, summary, [tabindex]:not([tabindex="-1"])';
  function openDialog() {
    var ds = [].filter.call(document.querySelectorAll('[role="dialog"]'), function (d) {
      return !d.hidden && d.getClientRects().length > 0;
    });
    return ds[ds.length - 1] || null;
  }
  function trapTab(ev) {
    if (ev.key !== 'Tab' || ev.altKey || ev.ctrlKey || ev.metaKey) return;
    var d = openDialog();
    if (!d) return;
    var list = [].filter.call(d.querySelectorAll(FOCUSABLE), function (x) {
      return !x.disabled && x.getClientRects().length > 0 && !x.closest('[hidden]');
    });
    if (!list.length) return;
    var i = list.indexOf(document.activeElement), n = list.length;
    if (i < 0) { ev.preventDefault(); list[ev.shiftKey ? n - 1 : 0].focus(); }
    else if (!ev.shiftKey && i === n - 1) { ev.preventDefault(); list[0].focus(); }
    else if (ev.shiftKey && i === 0) { ev.preventDefault(); list[n - 1].focus(); }
  }
  document.addEventListener('keydown', trapTab, true);

  window.addEventListener('keydown', function (ev) {
    if (ev.target.tagName === 'INPUT' || ev.target.tagName === 'SELECT') return;
    if (ev.key === ' ') { togglePlay(); ev.preventDefault(); }
    if (ev.key === 'Escape') {
      if (amove) { amove = false; return; }  // Esc first drops attack-move, keeps the selection
      placing = -1; selected = []; updateBuildPanel();
    }
    if (live && ev.key === '.') nextIdle();
    // Attack-move (Dale's command 8): A, then left-click the ground.
    // The units walk there and fight what they meet on the way.
    if (live && (ev.key === 'a' || ev.key === 'A') && !ev.ctrlKey && !ev.altKey && !ev.metaKey &&
        !document.querySelector('#info-body button[data-key="A"]')) {
      if (ownSelected().some(function (e) { return rep.kinds[e.kind].cat === 'u'; }) && !rep.end) {
        amove = true; placing = -1; updateBuildPanel();
      }
      ev.preventDefault();
    }
    if (live && ev.key === ',') selectArmy();
    // Train / Build hotkeys: a selected building's Train buttons first,
    // else the Build buttons of a selected worker.
    if (live && !ev.ctrlKey && !ev.altKey && !ev.metaKey && /^[a-zA-Z]$/.test(ev.key)) {
      var K = ev.key.toUpperCase();
      var btn = document.querySelector('#info-body button[data-key="' + K + '"]') ||
        (!$('build').hidden && document.querySelector('#build-buttons button[data-key="' + K + '"]'));
      if (btn) { btn.click(); ev.preventDefault(); }
    }
    // Control groups: Ctrl+N (or Alt+N) stores the selection, Shift+N
    // adds to it, N selects it, N twice quickly looks at it.
    var dg = /^Digit([1-9])$/.exec(ev.code || '');
    if (live && dg) {
      var g = +dg[1];
      if (ev.ctrlKey || ev.altKey || ev.metaKey) {
        ev.preventDefault();
        setGroup(g, ownSelectedIds(), false);
      } else if (ev.shiftKey) {
        setGroup(g, ownSelectedIds(), true);
      } else {
        recallGroup(g);
      }
    }
    if (/^Arrow/.test(ev.key)) { keysHeld[ev.key] = true; ev.preventDefault(); }
    if (ev.key === '+' || ev.key === '=') zoomAt(1.25, canvas.width / 2, canvas.height / 2);
    if (ev.key === '-' || ev.key === '_') zoomAt(0.8, canvas.width / 2, canvas.height / 2);
    if (live && (ev.key === 'h' || ev.key === 'H')) lookHome();
    if (live && (ev.key === 'j' || ev.key === 'J')) jumpToAlert();
    if (live && (ev.key === 's' || ev.key === 'S')) {
      var ids = ownSelected().map(function (e) { return e.id; });
      if (ids.length) send({ type: 'stop', units: ids });
    }
  });

  // -------------------------------------------------------- idle workers
  // The convoy's bearers walk on their own (Dale's script): never idle.
  // Rescued folk (M7, no hall) are not Salvagers: never idle (Bill r5).
  function idleWorkers() {
    var fr = rep.frames[rep.frames.length - 1], out = [], bear = bearerSet(), folk = folkSet(1);
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (e.owner === 1 && k.cat === 'u' && k.carry > 0 && e.order === 0 && !e.queued && !bear[e.id] && !folk[e.id]) out.push(e.id);
    });
    return out.sort(function (a, b) { return a - b; });
  }
  var idleKey = '';
  function updateIdle() {
    if (!live || !rep) return;
    // Over once the sim ends, the mission ends or the card is up.
    var L = window.RTS_LOCAL, over = !!rep.end || !!(L && L.missionEnd) || !!document.getElementById('endcard');
    var n = idleWorkers().length, key = n + (over ? 'e' : '');
    if (key === idleKey) return;
    idleKey = key;
    var b = $('idle');
    b.textContent = 'Idle ' + name('worker') + 's: ' + n;
    // No glow once the match is over (Bill 4-11).
    b.classList.toggle('has', n > 0 && !over);
  }
  // Select the next idle worker after the one selected now.
  function nextIdle() {
    if (!rep) return;
    var ids = idleWorkers();
    if (!ids.length) { toast('No idle ' + name('worker') + 's', 'info'); return; }
    var cur = selected.length === 1 ? selected[0] : -1;
    var next = ids.filter(function (id) { return id > cur; })[0];
    selected = [next !== undefined ? next : ids[0]];
    updateBuildPanel();
  }
  $('idle').onclick = nextIdle;

  window.addEventListener('keyup', function (ev) { if (/^Arrow/.test(ev.key)) keysHeld[ev.key] = false; });
  // Losing the mouse or the focus stops every kind of panning (round 3,
  // Peggy N4: leaving the window from a map edge kept the view drifting,
  // because the last position seen was on the edge).
  function mouseGone() { mouse.in = false; }
  window.addEventListener('blur', function () {
    keysHeld = {}; panDrag = null; orbitDrag = null; miniDrag = false; mouseGone();
  });
  document.addEventListener('mouseout', function (ev) { if (!ev.relatedTarget) mouseGone(); });
  document.documentElement.addEventListener('mouseleave', mouseGone);
  canvas.addEventListener('mouseleave', mouseGone);
  document.addEventListener('visibilitychange', function () { if (document.hidden) mouseGone(); });

  // ------------------------------------------------------ control groups
  var groups = {};   // number -> entity ids
  var lastRecall = { g: 0, t: 0 };
  function ownSelectedIds() {
    var fr = rep.frames[frameIndex()];
    return selected.filter(function (id) { var e = fr.ents.get(id); return e && e.owner === 1; });
  }
  function aliveIds(ids) {
    var fr = rep.frames[rep.frames.length - 1];
    return ids.filter(function (id) { return fr.ents.has(id); });
  }
  function setGroup(g, ids, add) {
    if (!rep) return;
    var list = add ? aliveIds(groups[g] || []) : [];
    ids.forEach(function (id) { if (list.indexOf(id) < 0) list.push(id); });
    groups[g] = list;
    if (!list.length) delete groups[g];
    toast(list.length ? 'Group ' + g + ': ' + list.length + (list.length === 1 ? ' unit or building' : ' units and buildings') : 'Group ' + g + ' cleared', 'info');
    updateGroupsLabel();
  }
  function recallGroup(g) {
    if (!rep || !groups[g]) return;
    var ids = aliveIds(groups[g]);
    groups[g] = ids;
    if (!ids.length) { delete groups[g]; updateGroupsLabel(); return; }
    selected = ids.slice();
    var now = Date.now();
    if (lastRecall.g === g && now - lastRecall.t < 450) {
      // Twice: look at the group (its average position).
      var fr = rep.frames[rep.frames.length - 1], x = 0, y = 0;
      ids.forEach(function (id) { var e = fr.ents.get(id); x += e.x; y += e.y; });
      lookAt(x / ids.length / sub(), y / ids.length / sub());
    }
    lastRecall = { g: g, t: now };
    updateBuildPanel();
  }
  var groupsKey = '';
  function updateGroupsLabel() {
    if (!live || !rep) return;
    var parts = [];
    Object.keys(groups).sort().forEach(function (g) {
      var n = aliveIds(groups[g]).length;
      if (n) parts.push('<b>' + g + '</b>:' + n);
    });
    // "Groups" drops on narrow screens (CSS), so the bar stays one row.
    var html = parts.length ? '<span class="gl">Groups </span>' + parts.join(' ') : '';
    if (html !== groupsKey) {
      groupsKey = html;
      $('groups').innerHTML = html;
      $('groups').hidden = !html;
      $('groups').title = parts.length ? 'Control groups (Ctrl+number sets, number recalls): ' + parts.join(' ').replace(/<\/?b>/g, '') : '';
    }
  }

  // Centre on player 1's main building (live start, H key), else on
  // player 1's units.
  function lookHome() {
    if (!rep) return;
    var fr = rep.frames[rep.frames.length - 1], home = null;
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (!home && e.owner === 1 && k.cat === 'b' && roleOf(k) === 'hq') home = e;
    });
    if (home) { lookAt(home.x / sub(), home.y / sub()); return; }
    // No hall (mission 4, Bill 3-5): the middle of your units.
    var x = 0, y = 0, c = 0;
    fr.ents.forEach(function (e) {
      if (e.owner === 1 && rep.kinds[e.kind].cat === 'u') { x += e.x; y += e.y; c++; }
    });
    if (c) lookAt(x / c / sub(), y / c / sub());
  }

  // ------------------------------------------------------------ controls
  var livePaused = false;
  function setLivePaused(p) {
    livePaused = p;
    $('play').textContent = p ? 'Resume' : 'Pause';
  }
  // The match is over: Pause and Concede mean nothing now, so they go
  // (Peggy, web review). New match stays.
  var endSounded = false;
  // ------------------------------------------------------------ history
  // Live play used to keep every frame (each holds its own entity map:
  // about 2 KB in a 4-player match; Bill's 19-hour stalemate held 1.5
  // GB). Now a ledger folds each frame into what the end card needs as
  // it arrives (stats, kills, falls, the timeline, the largest army),
  // and frames older than HIST.full seconds are thinned to keyframes:
  // one per HIST.midGap seconds, and one per HIST.oldGap seconds past
  // HIST.mid. Replays opened from a file keep every frame (no ledger).
  var HIST = { full: 5 * 60, mid: 60 * 60, midGap: 2, oldGap: 6, every: 500, samples: 2400 };
  function statsInit(np) {
    var S = [];
    for (var p = 0; p <= np; p++) S.push({ gathered: 0, trained: 0, built: 0, lost: 0, bLost: 0, out: 0 });
    return { S: S, seen: new Map(), np: np };
  }
  function statsFirst(st, first) {
    first.ents.forEach(function (e) { st.seen.set(e.id, { start: true, built: !!e.built }); });
  }
  function statsStep(st, a, b) {
    var S = st.S, seen = st.seen, np = st.np;
    for (var q = 1; q <= np; q++) {
      if (!a.players[q] || !b.players[q]) continue;
      if (b.players[q].defeated && !S[q].out) S[q].out = b.tick;
      for (var r = 0; r < 4; r++) {
        var dlt = b.players[q].stock[r] - a.players[q].stock[r];
        if (dlt > 0) S[q].gathered += dlt;
      }
    }
    b.ents.forEach(function (e) {
      var k = rep.kinds[e.kind], s = seen.get(e.id), P = S[e.owner];
      if (!s) {
        s = { start: false, built: false };
        seen.set(e.id, s);
        if (k.cat === 'u' && P && !spawnedId(e.id)) P.trained++;
      }
      if (k.cat === 'b' && e.built && !s.built) { s.built = true; if (!s.start && P) P.built++; }
    });
    a.ents.forEach(function (e) {
      if (b.ents.has(e.id) || !S[e.owner]) return;
      var k = rep.kinds[e.kind];
      if (k.cat === 'u') S[e.owner].lost++;
      else if (k.cat === 'b') S[e.owner].bLost++;
    });
  }
  // Units and buildings that fell between two frames (the highlights).
  // ruins (optional): finished buildings that fell, for the scars.
  function deathsStep(out, a, b, ruins) {
    var S = sub();
    a.ents.forEach(function (e) {
      if (b.ents.has(e.id)) return;
      var k = rep.kinds[e.kind], c = k.cat;
      if (ruins && c === 'b' && e.built) ruins.push({ t: a.tick, id: e.id, x: e.x / S, y: e.y / S, h: k.size / 2 });
      if (!e.owner) return;
      if (c === 'u' || c === 'b') out.push({ t: a.tick, x: e.x / S, y: e.y / S, owner: e.owner, b: c === 'b', kind: e.kind });
    });
  }
  // The middle of the thickest bunch of points (within 8 tiles of the
  // one with the most company). The plain average of an army split in
  // two lies on the empty ground between them (Bill 4-12, the prints).
  function bunchMiddle(pts) {
    if (!pts.length) return { x: rep.w / 2, y: rep.h / 2 };
    var best = -1, bi = 0, R2 = 64, i, j;
    for (i = 0; i < pts.length; i++) {
      var c = 0;
      for (j = 0; j < pts.length; j++) {
        var dx = pts[j][0] - pts[i][0], dy = pts[j][1] - pts[i][1];
        if (dx * dx + dy * dy <= R2) c++;
      }
      if (c > best) { best = c; bi = i; }
    }
    var sx = 0, sy = 0, n = 0;
    for (j = 0; j < pts.length; j++) {
      var ex = pts[j][0] - pts[bi][0], ey = pts[j][1] - pts[bi][1];
      if (ex * ex + ey * ey <= R2) { sx += pts[j][0]; sy += pts[j][1]; n++; }
    }
    return { x: sx / n, y: sy / n };
  }
  // One side's workers in one frame: count and middle.
  function workersAt(f, p) {
    var pts = [], S = sub();
    f.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (e.owner !== p || k.cat !== 'u' || !(k.carry > 0)) return;
      pts.push([e.x / S, e.y / S]);
    });
    var m = bunchMiddle(pts);
    return { n: pts.length, x: m.x, y: m.y };
  }
  // One side's army (or base) in one frame: count and middle.
  function sideAt(f, p, wantB) {
    var pts = [], S = sub();
    f.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (e.owner !== p || (wantB ? k.cat !== 'b' : (k.cat !== 'u' || k.carry > 0))) return;
      pts.push([e.x / S, e.y / S]);
    });
    var m = bunchMiddle(pts);
    return { n: pts.length, x: m.x, y: m.y };
  }
  // Timeline counts for every side in one frame.
  function countsAt(b, np) {
    var c = [];
    for (var p = 0; p <= np; p++) c.push({ army: 0, workers: 0, bldg: 0 });
    b.ents.forEach(function (e) {
      var C = c[e.owner], k = rep.kinds[e.kind];
      if (!C || !k) return;
      if (k.cat === 'u') { if (k.canBuild) C.workers++; else C.army++; }
      else if (k.cat === 'b' && e.built) C.bldg++;
    });
    return c;
  }
  function newLedger() {
    var np = rep.meta.players || 2, tps = rep.meta.tps || 20;
    return { upto: -1, stats: statsInit(np), kills: { n: new Map(), log: [] }, deaths: [],
             ruins: [], rescue: newRescue(), tl: { t: [], c: [], g: [] }, gap: tps, next: 0, peak: null, peakNext: 0, sinceThin: 0 };
  }
  function ledgerSample(L, b) {
    var np = L.stats.np, g = [];
    for (var p = 0; p <= np; p++) g.push(L.stats.S[p].gathered);
    L.tl.t.push(b.tick); L.tl.c.push(countsAt(b, np)); L.tl.g.push(g);
    if (L.tl.t.length > HIST.samples) {
      // Keep every other sample (and the newest), at twice the gap.
      ['t', 'c', 'g'].forEach(function (k) {
        var a = L.tl[k], o = [];
        for (var i = 0; i < a.length; i += 2) o.push(a[i]);
        if ((a.length - 1) % 2) o.push(a[a.length - 1]);
        L.tl[k] = o;
      });
      L.gap *= 2;
    }
    L.next = b.tick + L.gap;
  }
  // Fold the frames that are complete into the ledger. The newest frame
  // is still being filled while the match runs; at the end it is done.
  function ledgerFeed() {
    var L = rep && rep.ledger;
    if (!L) return;
    var fr = rep.frames, to = rep.end ? fr.length - 1 : fr.length - 2, tps = rep.meta.tps || 20;
    if (L.upto < 0 && to >= 0) {
      statsFirst(L.stats, fr[0]);
      ledgerSample(L, fr[0]);
      L.peak = null; L.peakNext = fr[0].tick;
      L.upto = 0;
    }
    for (var i = L.upto + 1; i <= to; i++) {
      var a = fr[i - 1], b = fr[i];
      statsStep(L.stats, a, b);
      creditKills(fr, i - 1, i, L.kills);
      rescueStep(a, b, L.rescue);
      deathsStep(L.deaths, a, b, L.ruins);
      if (b.tick >= L.next || (rep.end && i === fr.length - 1)) ledgerSample(L, b);
      // The largest army of yours, looked at about every 5 s.
      if (b.tick >= L.peakNext) {
        var s = sideAt(b, 1, false);
        if (!L.peak || s.n > L.peak.n) L.peak = { n: s.n, t: b.tick, x: s.x, y: s.y };
        L.peakNext = b.tick + 5 * tps;
      }
      L.sinceThin++;
    }
    if (to > L.upto) L.upto = to;
    thinFrames();
  }
  // Drop old frames down to keyframes, every HIST.every new frames,
  // never past what the ledger has folded in. The veterans and the
  // ruins come from the ledger in live play, so only fx holds a frame
  // index; it moves down with the frames.
  function thinFrames() {
    var L = rep && rep.ledger, fr = rep && rep.frames, tps = rep && (rep.meta.tps || 20);
    if (!L || fr.length < 3 || L.sinceThin < HIST.every) return 0;
    L.sinceThin = 0;
    var newest = fr[fr.length - 1].tick, lim = L.upto;
    var keep = [fr[0]], lastT = fr[0].tick, i;
    for (i = 1; i < lim && fr[i].tick < newest - HIST.full * tps; i++) {
      var age = newest - fr[i].tick, gap = (age > HIST.mid * tps ? HIST.oldGap : HIST.midGap) * tps;
      if (fr[i].tick - lastT >= gap) { keep.push(fr[i]); lastT = fr[i].tick; }
    }
    var gone = i - keep.length, cut = i;
    if (!gone) return 0;
    for (; i < fr.length; i++) keep.push(fr[i]);
    for (i = 0; i < keep.length; i++) fr[i] = keep[i];
    fr.length = keep.length;
    L.upto -= gone;
    // fx is always near the newest frame; if not (a hidden tab), it
    // starts over, as after a jump.
    if (observedIdx >= 0) observedIdx = observedIdx >= cut ? observedIdx - gone : -1;
    return gone;
  }
  // ---------------------------------------------------------- end card
  // Stats for each player from the frames we have: gathered (rises in
  // stock), units trained, buildings raised, units and buildings lost.
  function matchStats() {
    if (rep.ledger) { ledgerFeed(); return rep.ledger.stats.S; }
    var st = statsInit(rep.meta.players || 2);
    statsFirst(st, rep.frames[0]);
    for (var i = 1; i < rep.frames.length; i++) statsStep(st, rep.frames[i - 1], rep.frames[i]);
    return st.S;
  }
  // Every fall credited over the whole match (medals, top fighter).
  function allKills() {
    if (rep.ledger) { ledgerFeed(); return rep.ledger.kills; }
    var K = { n: new Map(), log: [] };
    creditKills(rep.frames, 0, rep.frames.length - 1, K);
    return K;
  }
  function spawnedId(id) {
    var s = window.RTS_LOCAL && window.RTS_LOCAL.spawned;
    if (!s) return false;
    return typeof s.has === 'function' ? s.has(id) : (Array.isArray(s) && s.indexOf(id) >= 0);
  }
  // -------------------------------------------------------------- medals
  // Small honours on the end card for one side (you in live play; the
  // winner, or Player 1, in a replay), each earned from what the frames
  // show. Drawn in code: a brass or steel disc on a ribbon with a mark.
  var MEDALS = {
    swift: { name: 'Swift', mark: 'clock', metal: 'gold', rib: ['#c8553d', '#f0d6a6'] },
    untouched: { name: 'Untouched', mark: 'shield', metal: 'gold', rib: ['#3f7cac', '#f0d6a6'] },
    prospector: { name: 'Prospector', mark: 'drop', metal: 'brass', rib: ['#4aa3d8', '#1f5f86'] },
    ironwall: { name: 'Iron Wall', mark: 'wall', metal: 'steel', rib: ['#7d7a73', '#3e3a35'] },
    warlord: { name: 'Warlord', mark: 'blades', metal: 'brass', rib: ['#8f4a26', '#e0a458'] },
    comeback: { name: 'Comeback', mark: 'arrow', metal: 'gold', rib: ['#7d9a3b', '#f0d6a6'] },
    everydrop: { name: 'Every Drop', mark: 'drop', metal: 'gold', rib: ['#e0a458', '#1f2a4a'] },
    giantkiller: { name: 'Giant Killer', mark: 'star', metal: 'gold', rib: ['#9b3324', '#1b140e'] },
    veteran: { name: 'Veteran', mark: 'chevrons', metal: 'steel', rib: ['#c9a032', '#5a4630'] },
    // Not earned in a match: the title's plaque for the whole campaign.
    campaign: { name: 'The Long Well', mark: 'drop', metal: 'gold', rib: ['#4aa3d8', '#c8553d'] },
    campaign2: { name: 'The Wet Season', mark: 'drop', metal: 'steel', rib: ['#3f6f8c', '#e4dcc8'] }
  };
  function isEscort() {
    var L = window.RTS_LOCAL;
    return !!rep.lastConvoy || (live ? !!(L && L.convoy) : !!(rep.convoy && rep.convoy.length));
  }
  // The escort's own numbers for the end card: { through ("4 of 6"),
  // felled, lost }.
  function escortStats(p) {
    var b0 = 0, c = convoyNow() || rep.lastConvoy, S0 = matchStats()[p] || {}, felled = 0;
    rep.frames[0].ents.forEach(function (e) { if (e.owner === p && rep.kinds[e.kind].carry > 0) b0++; });
    allKills().log.forEach(function (l) { if (l.owner === p) felled++; });
    var left = c && c.ids ? Math.min(b0, c.ids.length) : 0;
    return { through: rep.end && rep.end.winner === p ? left + ' of ' + b0 : '0 of ' + b0,
             felled: felled, lost: Math.max(0, (S0.lost || 0) - (b0 - left)) };
  }
  function earnMedals(p) {
    if (!rep || !rep.end || !rep.frames.length) return [];
    var S = matchStats(), np = rep.meta.players || 2, out = [], won = rep.end.winner === p;
    var tps = rep.meta.tps || 20, mins = rep.end.tick / tps / 60;
    var others = [];
    for (var q = 1; q <= np; q++) if (q !== p && S[q]) others.push(q);
    var cols = [p].concat(others), T = timelineData(cols);
    if (won && mins < 12) out.push(['swift', 'Won in ' + fmtTime(rep.end.tick)]);
    // An escort (mission 4, Bill 3-13): no buildings and a shrinking
    // guard by design, so no building or army medals; Every Drop when
    // every bearer came through.
    if (isEscort()) {
      var b0 = 0, c = convoyNow() || rep.lastConvoy;
      rep.frames[0].ents.forEach(function (e) { if (e.owner === p && rep.kinds[e.kind].carry > 0) b0++; });
      if (won && c && c.ids && b0 > 0 && c.ids.length >= b0) out.push(['everydrop', 'Every bearer came through: ' + b0 + ' of ' + b0]);
      var K0 = allKills(), best0 = 0;
      K0.log.forEach(function (l) { if (l.owner === p && l.n >= 9 && l.n > best0) best0 = l.n; });
      if (best0) out.push(['veteran', 'A fighter with ' + best0 + ' kills']);
      return out;
    }
    // Untouched needs someone who could have touched you (Bill 4-11: a
    // lesson with no enemy gave it): a rival side, not civilians, that
    // had units or buildings at some point.
    var foe = others.some(function (q) {
      if (civil(q)) return false;
      if (S[q].trained + S[q].built + S[q].lost + S[q].bLost > 0) return true;
      var any = false;
      rep.frames[0].ents.forEach(function (e) { if (e.owner === q && rep.kinds[e.kind].cat !== 'n') any = true; });
      return any;
    });
    // ... and a building of yours to keep (Bill r5: M7 has none).
    var hadB = S[p].built > 0;
    if (!hadB) rep.frames[0].ents.forEach(function (e) { if (e.owner === p && rep.kinds[e.kind].cat === 'b') hadB = true; });
    if (won && foe && hadB && S[p].bLost === 0) out.push(['untouched', 'Won without losing a building']);
    if (S[p].gathered >= 3000 && others.every(function (q) { return S[p].gathered > S[q].gathered; }))
      out.push(['prospector', 'Gathered the most: ' + S[p].gathered]);
    if (mins >= 10 && !S[p].out && S[p].lost > 0 && others.every(function (q) { return S[p].lost * 2 <= S[q].lost; }))
      out.push(['ironwall', 'Lost ' + S[p].lost + ' units, half as many as anyone']);
    var peak = 0;
    T.army[p].forEach(function (v) { if (v > peak) peak = v; });
    if (peak >= 20) out.push(['warlord', 'An army of ' + peak + ' at its height']);
    // Comeback: after five minutes, your army was under half the
    // strongest rival's at some point, with that rival at 6 or more.
    if (won) {
      for (var i = 0; i < T.t.length; i++) {
        if (T.t[i] < 5 * 60 * tps) continue;
        var rival = 0;
        others.forEach(function (q) { rival = Math.max(rival, T.army[q][i]); });
        if (rival >= 6 && T.army[p][i] * 2 < rival) { out.push(['comeback', 'Won from ' + T.army[p][i] + ' against ' + rival]); break; }
      }
    }
    var L = window.RTS_LOCAL;
    if (live && p === 1 && won && L && +L.ai === 3 && !missionInfo()) out.push(['giantkiller', 'Beat the Hard AI']);
    // A unit of yours with 9 or more kills, counted over the whole
    // match (as the highlights' top fighter).
    var K = allKills(), best = 0;
    K.log.forEach(function (l) { if (l.owner === p && l.n >= 9 && l.n > best) best = l.n; });
    if (best) out.push(['veteran', 'A fighter with ' + best + ' kills']);
    return out;
  }
  var medalArt = {};
  function medalIcon(key) {
    if (medalArt[key]) return medalArt[key];
    var M = MEDALS[key], d = 2, c = document.createElement('canvas');
    c.width = 40 * d; c.height = 56 * d;
    var g = c.getContext('2d');
    g.scale(d, d);
    // Ribbon: two tails in the medal's colours.
    g.fillStyle = M.rib[0];
    g.beginPath(); g.moveTo(9, 0); g.lineTo(20, 0); g.lineTo(24, 26); g.lineTo(15, 24); g.closePath(); g.fill();
    g.fillStyle = M.rib[1];
    g.beginPath(); g.moveTo(20, 0); g.lineTo(31, 0); g.lineTo(25, 24); g.lineTo(16, 26); g.closePath(); g.fill();
    g.fillStyle = 'rgba(0,0,0,.25)'; g.fillRect(9, 0, 22, 2);
    // Disc.
    var metal = { gold: ['#fff0c0', '#e0b04a', '#8a5a1c'], brass: ['#f4d9a0', '#c48a3c', '#6b4520'], steel: ['#f2f2ee', '#a8a296', '#4e4b46'] }[M.metal];
    var cx = 20, cy = 38, R = 15;
    g.fillStyle = 'rgba(0,0,0,.35)'; g.beginPath(); g.arc(cx + 1, cy + 2, R, 0, Math.PI * 2); g.fill();
    var gr = g.createRadialGradient(cx - 5, cy - 6, 1, cx, cy, R);
    gr.addColorStop(0, metal[0]); gr.addColorStop(0.6, metal[1]); gr.addColorStop(1, metal[2]);
    g.fillStyle = gr; g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.fill();
    g.strokeStyle = metal[2]; g.lineWidth = 1.2; g.beginPath(); g.arc(cx, cy, R - 2.5, 0, Math.PI * 2); g.stroke();
    // Mark, struck into the metal (dark with a light edge below).
    g.save(); g.translate(cx, cy);
    [[0.8, 'rgba(255,250,235,.55)'], [0, metal[2]]].forEach(function (pass) {
      g.save(); g.translate(0, pass[0]);
      g.fillStyle = g.strokeStyle = pass[1]; g.lineWidth = 1.8; g.lineCap = 'round'; g.lineJoin = 'round';
      var mk = M.mark;
      g.beginPath();
      if (mk === 'clock') { g.arc(0, 0, 7, 0, Math.PI * 2); g.moveTo(0, 0); g.lineTo(0, -5); g.moveTo(0, 0); g.lineTo(4, 2); g.stroke(); }
      else if (mk === 'shield') { g.moveTo(0, -7); g.lineTo(6, -4.5); g.quadraticCurveTo(6, 4, 0, 7.5); g.quadraticCurveTo(-6, 4, -6, -4.5); g.closePath(); g.fill(); }
      else if (mk === 'drop') { g.moveTo(0, -8); g.quadraticCurveTo(7, 1, 4.5, 5); g.arc(0, 3, 5, 0.5, Math.PI - 0.5); g.quadraticCurveTo(-7, 1, 0, -8); g.fill(); }
      else if (mk === 'wall') { for (var r = 0; r < 3; r++) for (var k = 0; k < 3 - (r % 2); k++) g.rect(-7 + k * 5 + (r % 2) * 2.5, -6 + r * 4.4, 4, 3.4); g.fill(); }
      else if (mk === 'blades') { g.moveTo(-6, 6); g.lineTo(6, -6); g.moveTo(6, 6); g.lineTo(-6, -6); g.moveTo(-7, 2); g.lineTo(-2, 7); g.moveTo(7, 2); g.lineTo(2, 7); g.stroke(); }
      else if (mk === 'arrow') { g.moveTo(-6, 5); g.lineTo(-1, 0); g.lineTo(2, 3); g.lineTo(7, -4); g.moveTo(3, -4); g.lineTo(7, -4); g.lineTo(7, 0); g.stroke(); }
      else if (mk === 'star') { for (var s = 0; s < 10; s++) { var a = -Math.PI / 2 + s * Math.PI / 5, rr = s % 2 ? 3.2 : 7.5; if (s) g.lineTo(Math.cos(a) * rr, Math.sin(a) * rr); else g.moveTo(Math.cos(a) * rr, Math.sin(a) * rr); } g.closePath(); g.fill(); }
      else if (mk === 'chevrons') { for (var v = 0; v < 3; v++) { g.moveTo(-6, -3 + v * 4); g.lineTo(0, -7 + v * 4); g.lineTo(6, -3 + v * 4); } g.stroke(); }
      g.restore();
    });
    g.restore();
    medalArt[key] = c.toDataURL();
    return medalArt[key];
  }
  function medalsHtml(p) {
    var list;
    try { list = earnMedals(p); } catch (e) { list = []; }
    if (!list.length) return '';
    return '<div class="ec-medals" role="list" aria-label="Medals">' + (live ? '' : '<span class="ec-medals-who">' + esc(pName(p)) + '</span>') + list.map(function (m, i) {
      var M = MEDALS[m[0]];
      return '<div class="ec-medal" role="listitem" style="animation-delay:' + (0.4 + i * 0.18).toFixed(2) + 's" title="' + esc(m[1]) + '">' +
        '<img alt="" src="' + medalIcon(m[0]) + '"><b>' + M.name + '</b><small>' + esc(m[1]) + '</small></div>';
    }).join('') + '</div>';
  }
  // ------------------------------------------------------------- journal
  // A field journal of your matches in this browser (localStorage, the
  // last 60): each live match that ends writes a line (where, against
  // whom, how it went, how long, what you gathered, your biggest army).
  // The title's Journal shows totals, records and the latest entries.
  var JOURNAL_KEY = 'rts.journal', JOURNAL_MAX = 60;
  function journalLoad() {
    try { var j = JSON.parse(localStorage.getItem(JOURNAL_KEY) || '[]'); return Array.isArray(j) ? j : []; } catch (e) { return []; }
  }
  // A mission's own end (Dale's RTS_LOCAL.missionEnd: won or not) comes
  // just after the end frame: wait for it a little (Bill 5-6: mission
  // losses and concedes were logged as "No winner" from rep.end.winner).
  function journalWrite(tries) {
    if (!live || !rep || !rep.end) return;
    var L = window.RTS_LOCAL || {}, S = matchStats(), mi = missionInfo(), np = rep.meta.players || 2;
    var me = mi && L.missionEnd && typeof L.missionEnd === 'object' ? L.missionEnd : null;
    if (mi && !me && (tries || 0) < 12) { setTimeout(function () { try { journalWrite((tries || 0) + 1); } catch (e) { if (window.console) console.warn("journal: " + e.message); } }, 250); return; }
    var tl = timelineData([1]), army = 0;
    tl.army[1].forEach(function (v) { if (v > army) army = v; });
    var pn = placeName(rep.meta.map), w = rep.end.winner;
    var entry = {
      at: Date.now(),
      where: mi ? String(mi.title || L.mission) : pn ? pn.name : mapTitle(),
      kind: mi ? (mi.tut ? 'lesson' : 'mission') : /^random:/.test(rep.meta.map || '') ? (np > 2 ? np + '-way' : 'random') : 'skirmish',
      daily: !!(L.dailyMap && (function () { try { return L.dailyMap().spec === rep.meta.map; } catch (e) { return false; } })()),
      ai: +L.ai || 0,
      res: me ? (me.won ? 'won' : conceded(1) ? 'conceded' : 'lost') :
        w === 1 ? 'won' : w > 1 ? (conceded(1) ? 'conceded' : 'lost') : conceded(1) ? 'conceded' : 'none',
      ticks: rep.end.tick, tps: rep.meta.tps || 20,
      gathered: S[1] ? S[1].gathered : 0, trained: S[1] ? S[1].trained : 0, lost: S[1] ? S[1].lost : 0, army: army,
      medals: earnMedals(1).map(function (m) { return m[0]; }),
      mod: (mapMod() || {}).id || '',
      challenge: ''
    };
    var ch = !mi ? challengeMatch() : null;
    if (ch) {
      entry.challenge = ch.date;
      chRecord(ch, w === 1, rep.end.tick / (rep.meta.tps || 20), +L.ai || 0);
    }
    var j = journalLoad();
    j.push(entry);
    while (j.length > JOURNAL_MAX) j.shift();
    try { localStorage.setItem(JOURNAL_KEY, JSON.stringify(j)); } catch (e) { /* no storage */ }
    if (!mi) keepPostcard(entry.at);
  }
  // The postcard album: every match but a mission leaves its postcard
  // in the journal as data, not a picture (localStorage rts.cards, the
  // last 60, oldest dropped first): what the card says, the map packed
  // as runs, and where things stood at the end. About 1 to 3 KB each.
  // The card is drawn again from it when it is opened. A full or
  // missing storage is quietly skipped.
  var CARDS_KEY = 'rts.cards', CARDS_MAX = 60;
  function cardsLoad() {
    try {
      var a = JSON.parse(localStorage.getItem(CARDS_KEY) || '[]');
      return Array.isArray(a) ? a.filter(function (d) { return d && typeof d === 'object' && d.w > 0 && d.h > 0 && typeof d.t === 'string'; }) : [];
    } catch (e) { return []; }
  }
  function keepPostcard(at) {
    try {
      var D = cardData();
      if (!D) return;
      D.at = at;
      var a = cardsLoad();
      a.push(D);
      while (a.length > CARDS_MAX) a.shift();
      for (var tries = 0; tries < 8 && a.length; tries++) {
        try { localStorage.setItem(CARDS_KEY, JSON.stringify(a)); return; } catch (e) { a.splice(0, Math.max(1, a.length >> 3)); }
      }
    } catch (e) { if (window.console) console.warn('postcard: ' + e.message); }
  }
  // A postcard from the album, drawn again big, with Save picture.
  function showPostcard(k) {
    var D = cardsLoad()[k];
    if (!D) return;
    var lb = el('div', { id: 'jr-card', role: 'dialog', 'aria-label': 'Postcard: ' + D.where },
      '<div class="pc-inner"><div class="pc-img"></div>' +
      '<div class="pr-btns"><span class="pc-n">' + (cardsLoad().length - k) + ' of ' + cardsLoad().length + ' &middot; &larr; &rarr; to leaf through</span><button id="pc-save" class="primary">Save picture</button><button id="pc-back">Back</button></div></div>');
    ($('journal') || document.body).appendChild(lb);
    var close = function () { lb.remove(); window.removeEventListener('keydown', esc1, true); var b = document.querySelector('.jr-pc[data-k="' + k + '"]'); if (b) b.focus(); };
    // Esc closes; the arrow keys leaf through the album as the strip
    // lies (newest on the left, so Right is older).
    var esc1 = function (ev) {
      if (ev.key === 'Escape') { ev.stopPropagation(); ev.preventDefault(); close(); return; }
      var to = ev.key === 'ArrowLeft' ? k + 1 : ev.key === 'ArrowRight' ? k - 1 : -1;
      if (to >= 0 && to < cardsLoad().length) {
        ev.stopPropagation(); ev.preventDefault();
        lb.remove(); window.removeEventListener('keydown', esc1, true);
        showPostcard(to);
      }
    };
    window.addEventListener('keydown', esc1, true);
    $('pc-back').onclick = close;
    lb.onclick = function (ev) { if (ev.target === lb) close(); };
    var cv = null;
    drawCard(D).then(function (c) {
      if (!c || !lb.isConnected) return;
      cv = c;
      c.setAttribute('role', 'img');
      c.setAttribute('aria-label', 'Postcard: ' + D.where + ', ' + D.res);
      lb.querySelector('.pc-img').appendChild(c);
    }).catch(function (e) { if (window.console) console.warn('postcard: ' + e.message); });
    $('pc-save').onclick = function () { if (cv) saveCanvas(cv, cardFile(D)); };
    $('pc-save').focus();
    Sfx.play('ui');
  }
  // A small picture of a postcard's map for the album strip: one pixel
  // per half tile, buildings in their side's colour.
  var thumbMemo = {};
  function cardThumb(D) {
    var key = D.at + ':' + D.w + 'x' + D.h;
    if (thumbMemo[key]) return thumbMemo[key];
    var T = unpackTerrain(D.t, D.w * D.h), c = document.createElement('canvas');
    c.width = D.w * 2; c.height = D.h * 2;
    var g = c.getContext('2d'), col = ['#c4a274', '#6e5440', '#3f7c9a'];
    for (var y = 0; y < D.h; y++) for (var x = 0; x < D.w; x++) { g.fillStyle = col[T[y * D.w + x]] || col[0]; g.fillRect(x * 2, y * 2, 2, 2); }
    (D.e || []).forEach(function (e) {
      if (e[0] !== 1) return;
      var z = Math.max(3, (e[4] || 2) * 2);
      g.fillStyle = COLORS.p[e[1]] || '#888';
      g.fillRect(e[2] - z / 2, e[3] - z / 2, z, z);
    });
    thumbMemo[key] = c.toDataURL();
    return thumbMemo[key];
  }
  function jTime(e) {
    var s = Math.floor(e.ticks / (e.tps || 20));
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }
  // The journal's album: the postcards, newest first, a little askew.
  // Never stops the journal opening: a bad entry is skipped.
  function albumHtml() {
    var a;
    try { a = cardsLoad(); } catch (e) { return ''; }
    if (!a.length) return '';
    var out = [];
    a.forEach(function (D, k) {
      try {
        var tilt = ((k * 37) % 7 - 3) * 0.8;
        out.push('<button class="jr-pc ' + (D.won ? 'won' : 'lost') + '" data-k="' + k + '" style="transform:rotate(' + tilt.toFixed(1) + 'deg)" title="' +
          esc(D.where + ' \u00b7 ' + D.res + ' \u00b7 ' + D.day) + '"><img alt="' + esc(D.where) + '" src="' + cardThumb(D) + '">' +
          '<small>' + esc(String(D.day).slice(5).replace('-', '/')) + '</small></button>');
      } catch (e) { /* skip it */ }
    });
    if (!out.length) return '';
    return '<div class="jr-album" aria-label="Postcards"><span>Postcards (' + out.length + ') &middot; click one to open it' +
      ' <button id="jr-sheet" class="link" title="Every postcard on one sheet, saved as a picture">Print the album</button></span><div>' +
      out.reverse().join('') + '</div></div>';
  }
  // The whole album on one sheet of paper (a PNG): four postcards to a
  // row, newest first, each with its map, place, date, result and the
  // day's twist badge. Drawn from the stored data alone.
  function albumSheet() {
    var a = cardsLoad().slice().reverse();
    if (!a.length) return Promise.resolve(null);
    var ids = [];
    a.forEach(function (D) { if (D.mod && ids.indexOf(D.mod) < 0) ids.push(D.mod); });
    return Promise.all(ids.map(function (id) { return scLoad(modIcon(id)); })).then(function (ims) {
      var badge = {};
      ids.forEach(function (id, i) { badge[id] = ims[i]; });
      var COLS = 4, CW = 380, CH = 300, GAP = 26, M = 60, TOP = 150;
      var rows = Math.ceil(a.length / COLS);
      var c = document.createElement('canvas');
      c.width = M * 2 + COLS * CW + (COLS - 1) * GAP;
      c.height = TOP + rows * (CH + GAP) - GAP + M;
      var g = c.getContext('2d'), rnd = scRand(a.length * 977 + (a[0].seed || 7));
      var gr = g.createLinearGradient(0, 0, 0, c.height);
      gr.addColorStop(0, '#efe4cc'); gr.addColorStop(1, '#e1d1b0');
      g.fillStyle = gr; g.fillRect(0, 0, c.width, c.height);
      for (var i = 0; i < c.width * c.height / 900; i++) {
        g.fillStyle = rnd() < 0.5 ? 'rgba(120,90,50,.06)' : 'rgba(255,255,240,.09)';
        g.fillRect(rnd() * c.width, rnd() * c.height, 1 + rnd() * 2, 1 + rnd() * 2);
      }
      g.fillStyle = '#2b2a4a'; g.textBaseline = 'alphabetic'; g.textAlign = 'left';
      g.font = '700 46px ' + SC_HAND;
      g.fillText('Field postcards', M, 88);
      g.font = '600 18px ' + SC_TYPE; g.fillStyle = 'rgba(70,45,25,.7)';
      var won = a.filter(function (D) { return D.won; }).length;
      g.fillText('SALVAGE BASIN \u00b7 ' + a.length + (a.length === 1 ? ' MATCH' : ' MATCHES') + ' \u00b7 ' + won + ' WON \u00b7 ' +
        a[a.length - 1].day + ' TO ' + a[0].day, M, 122);
      a.forEach(function (D, k) {
        var x = M + (k % COLS) * (CW + GAP), y = TOP + Math.floor(k / COLS) * (CH + GAP);
        g.save();
        g.translate(x + CW / 2, y + CH / 2); g.rotate((rnd() - 0.5) * 0.03); g.translate(-CW / 2, -CH / 2);
        g.shadowColor = 'rgba(40,25,10,.35)'; g.shadowBlur = 10; g.shadowOffsetY = 4;
        g.fillStyle = '#fbf8f0'; g.fillRect(0, 0, CW, CH);
        g.shadowColor = 'transparent';
        // The map, in tile colours, with the buildings and people.
        var mw = CW - 28, mh = 190, T = unpackTerrain(D.t, D.w * D.h), sc = Math.min(mw / D.w, mh / D.h);
        var ox = 14 + (mw - D.w * sc) / 2, oy = 14 + (mh - D.h * sc) / 2;
        g.fillStyle = '#3a2c20'; g.fillRect(14, 14, mw, mh);
        var col = ['#c9a878', '#6e5440', '#3f7c9a'];
        for (var ty = 0; ty < D.h; ty++) for (var tx = 0; tx < D.w; tx++) {
          g.fillStyle = col[T[ty * D.w + tx]] || col[0];
          g.fillRect(ox + tx * sc, oy + ty * sc, Math.ceil(sc), Math.ceil(sc));
        }
        (D.e || []).forEach(function (e) {
          var ex = ox + e[2] / 2 * sc, ey = oy + e[3] / 2 * sc;
          if (e[0] === 1) {
            var z = Math.max(4, (e[4] || 2) * sc);
            g.fillStyle = COLORS.p[e[1]] || '#888'; g.fillRect(ex - z / 2, ey - z / 2, z, z);
            g.strokeStyle = 'rgba(20,12,6,.8)'; g.lineWidth = 1; g.strokeRect(ex - z / 2, ey - z / 2, z, z);
          } else if (e[0] === 2) {
            g.fillStyle = COLORS.p[e[1]] || '#888'; g.beginPath(); g.arc(ex, ey, Math.max(1.4, sc * 0.3), 0, Math.PI * 2); g.fill();
          }
        });
        var vg = g.createLinearGradient(14, 14, 14 + mw, 14 + mh);
        vg.addColorStop(0, 'rgba(255,214,150,.14)'); vg.addColorStop(1, 'rgba(70,35,10,.18)');
        g.fillStyle = vg; g.fillRect(14, 14, mw, mh);
        // The writing.
        var line = function (text, size, weight, yy, colr) {
          var sz = size;
          do { g.font = (weight || '') + ' ' + sz + 'px ' + SC_HAND; sz -= 1; } while (g.measureText(text).width > CW - 90 && sz > 11);
          g.fillStyle = colr || '#2b2a4a'; g.fillText(text, 16, yy);
        };
        line(String(D.where), 24, '700', 236);
        line(String(D.res), 18, '700', 262, D.won ? '#1f5a2a' : '#7a2a1c');
        g.font = '600 13px ' + SC_TYPE; g.fillStyle = 'rgba(70,45,25,.75)';
        g.fillText(String(D.day) + ' \u00b7 ' + String(D.what || '') + (D.medals && D.medals.length ? ' \u00b7 ' + D.medals.length +
          (D.medals.length === 1 ? ' medal' : ' medals') : ''), 16, 286, CW - 90);
        if (D.mod && badge[D.mod]) g.drawImage(badge[D.mod], CW - 70, CH - 72, 56, 56);
        g.restore();
      });
      return c;
    });
  }
  function showJournal() {
    if ($('journal')) { $('journal').remove(); return; }
    var j = journalLoad(), AI = ['', 'Easy', 'Normal', 'Hard'];
    var matches = j.filter(function (e) { return e.kind !== 'lesson' && e.kind !== 'mission'; });
    var wins = matches.filter(function (e) { return e.res === 'won'; });
    // The current and best run of wins (missions and lessons skipped).
    var run = 0, best = 0;
    matches.forEach(function (e) { run = e.res === 'won' ? run + 1 : 0; if (run > best) best = run; });
    var top = function (list, f, low) {
      var b = null;
      list.forEach(function (e) { if (b === null || (low ? f(e) < f(b) : f(e) > f(b))) b = e; });
      return b;
    };
    var fast = top(wins, function (e) { return e.ticks / (e.tps || 20); }, true);
    var rich = top(matches, function (e) { return e.gathered; });
    var big = top(matches, function (e) { return e.army; });
    var rec = function (label, e, val) {
      return '<div class="jr-rec"><span>' + label + '</span><b>' + (e ? val(e) : '&mdash;') + '</b>' +
        (e ? '<small>' + esc(e.where) + ' &middot; ' + new Date(e.at).toLocaleDateString() + '</small>' : '<small>not yet</small>') + '</div>';
    };
    var byAi = [1, 2, 3].map(function (a) {
      var m = matches.filter(function (e) { return e.ai === a; }), w = m.filter(function (e) { return e.res === 'won'; }).length;
      return '<td>' + (m.length ? w + ' of ' + m.length : '&mdash;') + '</td>';
    }).join('');
    var RES = { won: 'Won', lost: 'Lost', conceded: 'Conceded', none: 'No winner' };
    var rows = j.slice(-8).reverse().map(function (e) {
      return '<tr class="jr-' + e.res + '"><td>' + new Date(e.at).toLocaleDateString() + '</td><td>' + esc(e.where) +
        (e.daily ? ' <i class="jr-daily">today\'s map</i>' : '') +
        (e.challenge ? ' <i class="jr-daily jr-ch">challenge</i>' : '') +
        (e.mod && MOD_NAMES[e.mod] ? ' <i class="jr-mod">' + esc(MOD_NAMES[e.mod][0]) + '</i>' : '') + '</td><td>' +
        (e.kind === 'lesson' || e.kind === 'mission' ? e.kind : (AI[e.ai] ? AI[e.ai] + ' AI' : 'AI') + (e.kind === 'skirmish' ? '' : ', ' + e.kind)) +
        '</td><td>' + (e.res === 'lost' && (e.kind === 'mission' || e.kind === 'lesson') ? 'Mission failed' : RES[e.res]) + '</td><td>' + jTime(e) + '</td></tr>';
    }).join('');
    var tc = todayChallenge(), cst = chStreak(tc ? tc.date : '');
    var chAll = chLoad(), chDays = Object.keys(chAll).length;
    // The last two weeks of challenges: a strip of days, each with its
    // twist's badge, a tick when won, a ring when only tried; today last.
    var chStrip = '';
    if (chDays && tc) {
      var WD = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
      for (var di = 13; di >= 0; di--) {
        var day = isoBack(tc.date, di), cr = chAll[day], pd = day.split('-').map(Number);
        var wd = WD[new Date(pd[0], pd[1] - 1, pd[2]).getDay()];
        var st2 = cr ? (cr.won ? 'won' : 'tried') : 'none';
        var tip = day + ': ' + (cr ? (MOD_NAMES[cr.mod] ? MOD_NAMES[cr.mod][0] + ', ' : '') +
          (cr.won ? 'won in ' + mmss(cr.best) : 'tried ' + cr.tries + (cr.tries === 1 ? ' time' : ' times')) : 'not played');
        chStrip += '<div class="jr-day ' + st2 + (di === 0 ? ' today' : '') + '" title="' + esc(tip) + '"><small>' + wd + '</small>' +
          (cr && cr.mod ? '<img alt="" src="' + modIcon(cr.mod) + '">' : '<i></i>') + '<b>' + pd[2] + '</b></div>';
      }
      chStrip = '<div class="jr-cal" aria-label="Daily challenges, the last two weeks"><span>Daily challenges</span><div>' + chStrip + '</div></div>';
    }
    var p = el('div', { id: 'journal', role: 'dialog', 'aria-label': 'Field journal' },
      '<div class="jr-inner"><h3>Field journal</h3>' +
      (j.length ? '<div class="jr-tot"><div><b>' + matches.length + '</b><span>matches</span></div><div><b>' + wins.length +
        '</b><span>won</span></div><div><b>' + run + '</b><span>win run now</span></div><div><b>' + best + '</b><span>best run</span></div>' +
        (chDays ? '<div class="jr-chs" title="Daily challenges won on days in a row; best ' + cst.best + '"><b>' + cst.now +
          '</b><span>challenge streak</span></div>' : '') + '</div>' +
        chStrip + albumHtml() +
        '<table class="jr-ai"><tr><th></th><th>Easy</th><th>Normal</th><th>Hard</th></tr><tr><td>Won</td>' + byAi + '</tr></table>' +
        '<div class="jr-recs">' +
        rec('Fastest win', fast, jTime) +
        rec('Most gathered', rich, function (e) { return e.gathered; }) +
        rec('Biggest army', big, function (e) { return e.army; }) + '</div>' +
        '<table class="jr-log"><tr><th>Date</th><th>Where</th><th>Against</th><th>Result</th><th>Time</th></tr>' + rows + '</table>'
        : '<p class="jr-empty">Nothing written yet. Every match you finish is noted here: where it was, against whom, how it went, and your records.</p>') +
      '<div class="jr-btns">' + (j.length ? '<button id="jr-clear" class="link">Tear out the pages</button>' : '') +
      '<button id="jr-close">Close</button></div></div>');
    ($('title') || document.body).appendChild(p);
    // Closing gives focus back to what opened it (Peggy: Esc left it on
    // the page).
    var opener = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
    var shut = function () { p.remove(); var b = opener && opener.isConnected ? opener : $('title-journal'); if (b) b.focus(); };
    $('jr-close').onclick = shut;
    Array.prototype.forEach.call(p.querySelectorAll('.jr-pc'), function (b) {
      b.onclick = function () { showPostcard(+b.dataset.k); };
    });
    if ($('jr-sheet')) $('jr-sheet').onclick = function () {
      var b = $('jr-sheet');
      albumSheet().then(function (c) {
        if (c) saveCanvas(c, 'salvage-basin-postcards-' + new Date().toISOString().slice(0, 10) + '.png', function () {
          if (b.isConnected) { b.textContent = 'Album saved'; setTimeout(function () { if (b.isConnected) b.textContent = 'Print the album'; }, 2000); }
        });
      }).catch(function (e) { if (window.console) console.warn('album: ' + e.message); });
    };
    if ($('jr-clear')) $('jr-clear').onclick = function () {
      if (!confirm('Clear the journal? This cannot be undone.')) return;
      try { localStorage.removeItem(JOURNAL_KEY); localStorage.removeItem(CH_KEY); localStorage.removeItem(CARDS_KEY); } catch (e) { /* */ }
      p.remove(); showJournal();
    };
    p.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') { ev.stopPropagation(); shut(); } });
    $('jr-close').focus();
  }
  // ------------------------------------------------------------ timeline
  // The end card's Timeline: how each side grew over the match, one
  // measure at a time (army, salvagers, resources gathered so far,
  // standing buildings), one line per side in its team colour with its
  // name at the line's end, and a crosshair that reads out every side
  // at the time under the pointer.
  var TL_MEASURES = [
    { key: 'army', label: 'Army', tip: 'Fighting units alive' },
    { key: 'workers', label: 'Salvagers', tip: 'Workers alive' },
    { key: 'gathered', label: 'Gathered', tip: 'Resources gathered so far' },
    { key: 'bldg', label: 'Buildings', tip: 'Buildings standing' }
  ];
  function timelineData(cols) {
    if (rep.ledger) return ledgerTimeline(cols);
    var n = rep.frames.length, step = Math.max(1, Math.ceil(n / 240)), out = { t: [] }, run = {};
    TL_MEASURES.forEach(function (m) { out[m.key] = {}; cols.forEach(function (p) { out[m.key][p] = []; }); });
    cols.forEach(function (p) { run[p] = 0; });
    for (var i = 0; i < n; i++) {
      var b = rep.frames[i];
      if (i > 0) {
        var a = rep.frames[i - 1];
        cols.forEach(function (p) {
          if (!a.players[p] || !b.players[p]) return;
          for (var r = 0; r < 4; r++) { var d = b.players[p].stock[r] - a.players[p].stock[r]; if (d > 0) run[p] += d; }
        });
      }
      if (i % step && i !== n - 1) continue;
      var c = {};
      cols.forEach(function (p) { c[p] = { army: 0, workers: 0, bldg: 0 }; });
      b.ents.forEach(function (e) {
        var C = c[e.owner], k = rep.kinds[e.kind];
        if (!C || !k) return;
        if (k.cat === 'u') { if (k.canBuild) C.workers++; else C.army++; }
        else if (k.cat === 'b' && e.built) C.bldg++;
      });
      out.t.push(b.tick);
      cols.forEach(function (p) {
        out.army[p].push(c[p].army); out.workers[p].push(c[p].workers);
        out.bldg[p].push(c[p].bldg); out.gathered[p].push(run[p]);
      });
    }
    return out;
  }
  // The same from the live ledger's samples: at most 240, the last one
  // at the final frame (so Gathered ends at the table's number).
  function ledgerTimeline(cols) {
    ledgerFeed();
    var tl = rep.ledger.tl, n = tl.t.length, step = Math.max(1, Math.ceil(n / 240)), out = { t: [] };
    TL_MEASURES.forEach(function (m) { out[m.key] = {}; cols.forEach(function (p) { out[m.key][p] = []; }); });
    for (var i = 0; i < n; i++) {
      if (i % step && i !== n - 1) continue;
      out.t.push(tl.t[i]);
      cols.forEach(function (p) {
        var c = tl.c[i][p] || { army: 0, workers: 0, bldg: 0 };
        out.army[p].push(c.army); out.workers[p].push(c.workers);
        out.bldg[p].push(c.bldg); out.gathered[p].push(tl.g[i][p] || 0);
      });
    }
    return out;
  }
  function buildTimeline(box, cols) {
    var D = timelineData(cols), cur = 'army', hover = -1;
    var who = function (p) { return live && p === 1 ? 'You' : pName(p); };
    box.innerHTML = '<div class="tl-seg" role="radiogroup" aria-label="Measure">' + TL_MEASURES.map(function (m) {
      return '<button class="seg" role="radio" data-k="' + m.key + '" title="' + m.tip + '">' + m.label + '</button>';
    }).join('') + '</div><div class="tl-plot"><canvas></canvas><div class="tl-tip" hidden></div></div>' +
      '<div class="tl-legend">' + cols.map(function (p) {
        return '<span><i style="background:' + COLORS.p[p] + '"></i>' + who(p) + '</span>';
      }).join('') + '</div>';
    var cv = box.querySelector('canvas'), tip = box.querySelector('.tl-tip');
    var segs = Array.prototype.slice.call(box.querySelectorAll('.seg'));
    var geo = null;
    function nice(v) {
      if (v <= 5) return 5;
      var e = Math.pow(10, Math.floor(Math.log10(v))), f = v / e;
      return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * e;
    }
    function draw() {
      segs.forEach(function (b) { b.setAttribute('aria-checked', b.dataset.k === cur ? 'true' : 'false'); });
      var r = cv.getBoundingClientRect(), d = window.devicePixelRatio || 1;
      var W = Math.max(1, Math.round(r.width * d)), H = Math.max(1, Math.round(r.height * d));
      if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
      var g = cv.getContext('2d');
      g.setTransform(d, 0, 0, d, 0, 0);
      var w = W / d, h = H / d, L = 36, R = 64, T = 8, B = 20;
      g.clearRect(0, 0, w, h);
      var series = D[cur], max = 0;
      cols.forEach(function (p) { series[p].forEach(function (v) { if (v > max) max = v; }); });
      var top = nice(max), t0 = D.t[0], t1 = D.t[D.t.length - 1] || 1;
      var X = function (i) { return L + (D.t[i] - t0) / Math.max(1, t1 - t0) * (w - L - R); };
      var Y = function (v) { return T + (1 - v / top) * (h - T - B); };
      geo = { X: X, L: L, R: R, w: w };
      // Recessive grid and axis labels.
      g.font = '10px Consolas, monospace'; g.fillStyle = 'rgba(232,214,186,.55)';
      g.strokeStyle = 'rgba(232,214,186,.1)'; g.lineWidth = 1;
      g.textAlign = 'right'; g.textBaseline = 'middle';
      for (var k = 0; k <= 4; k++) {
        var v = top * k / 4, y = Math.round(Y(v)) + 0.5;
        g.beginPath(); g.moveTo(L, y); g.lineTo(w - R, y); g.stroke();
        g.fillText(v >= 1000 ? (v / 1000).toFixed(v % 1000 ? 1 : 0) + 'k' : String(Math.round(v)), L - 6, y);
      }
      g.textAlign = 'center'; g.textBaseline = 'top';
      var mins = (t1 - t0) / ((rep.meta.tps || 20) * 60), every = mins > 40 ? 10 : mins > 16 ? 5 : mins > 6 ? 2 : 1;
      for (var mm = 0; mm * (rep.meta.tps || 20) * 60 <= t1 - t0; mm += every) {
        var tx = L + mm * (rep.meta.tps || 20) * 60 / Math.max(1, t1 - t0) * (w - L - R);
        g.fillText(mm + 'm', tx, h - B + 5);
      }
      // Lines: 2 px, team colour; the name at the end of each line.
      var ends = [];
      cols.forEach(function (p) {
        var s = series[p];
        g.strokeStyle = COLORS.p[p]; g.lineWidth = 2; g.lineJoin = 'round'; g.lineCap = 'round';
        g.beginPath();
        for (var i = 0; i < s.length; i++) { if (i) g.lineTo(X(i), Y(s[i])); else g.moveTo(X(i), Y(s[i])); }
        g.stroke();
        ends.push({ p: p, y: Y(s[s.length - 1]), v: s[s.length - 1] });
      });
      // End labels, nudged apart so they never sit on each other.
      ends.sort(function (a, b) { return a.y - b.y; });
      for (var e = 1; e < ends.length; e++) if (ends[e].y - ends[e - 1].y < 12) ends[e].y = ends[e - 1].y + 12;
      g.textAlign = 'left'; g.textBaseline = 'middle'; g.font = '11px Bahnschrift, "Segoe UI", sans-serif';
      ends.forEach(function (o) {
        g.fillStyle = COLORS.p[o.p]; g.beginPath(); g.arc(w - R + 6, o.y, 3, 0, Math.PI * 2); g.fill();
        g.fillStyle = 'rgba(242,223,191,.9)'; g.fillText(who(o.p), w - R + 13, o.y);
      });
      // Crosshair.
      if (hover >= 0) {
        var hx = Math.round(X(hover)) + 0.5;
        g.strokeStyle = 'rgba(242,223,191,.45)'; g.lineWidth = 1;
        g.beginPath(); g.moveTo(hx, T); g.lineTo(hx, h - B); g.stroke();
        cols.forEach(function (p) {
          var y2 = Y(series[p][hover]);
          g.fillStyle = '#1e1712'; g.beginPath(); g.arc(hx, y2, 5, 0, Math.PI * 2); g.fill();
          g.fillStyle = COLORS.p[p]; g.beginPath(); g.arc(hx, y2, 3.5, 0, Math.PI * 2); g.fill();
        });
      }
    }
    function showTip(i, px) {
      if (i < 0) { tip.hidden = true; return; }
      var m = TL_MEASURES.filter(function (x) { return x.key === cur; })[0];
      tip.innerHTML = '<b>' + fmtTime(D.t[i]) + '</b> &middot; ' + m.tip + cols.map(function (p) {
        return '<div><i style="background:' + COLORS.p[p] + '"></i>' + who(p) + '<span>' + D[cur][p][i] + '</span></div>';
      }).join('');
      tip.hidden = false;
      var plotW = cv.getBoundingClientRect().width;
      tip.style.left = Math.min(plotW - tip.offsetWidth - 4, Math.max(4, px + 12)) + 'px';
    }
    cv.addEventListener('mousemove', function (ev) {
      if (!geo) return;
      var x = ev.clientX - cv.getBoundingClientRect().left, best = -1, bd = 1e9;
      for (var i = 0; i < D.t.length; i++) { var dd = Math.abs(geo.X(i) - x); if (dd < bd) { bd = dd; best = i; } }
      if (x < geo.L - 12 || x > geo.w - geo.R + 12) best = -1;
      hover = best; draw(); showTip(best, x);
    });
    cv.addEventListener('mouseleave', function () { hover = -1; draw(); showTip(-1); });
    segs.forEach(function (b) { b.onclick = function () { cur = b.dataset.k; draw(); if (hover >= 0) showTip(hover, geo.X(hover)); Sfx.play('ui'); }; });
    box.draw = draw;
    box.pick = function (k, i) { cur = k; hover = i === undefined ? -1 : i; draw(); if (hover >= 0) showTip(hover, geo.X(hover)); };
    draw();
  }
  // ---------------------------------------------------------- highlights
  // The end card's contact sheet: a strip of frames from the match
  // (the first light, first blood, the biggest battle, a dust storm,
  // the army at its largest, the last stand), found in the frames,
  // drawn by the same renderer at that moment, and marked with a grease
  // pencil on the best one. Click a frame for a big print you can save
  // (replays: or watch from there).
  // The storm is logged at the newest frame's tick, not the play head:
  // the engine's storm flag is the sim's now, and on a fast clock (or a
  // tab catching up) the play head can be minutes behind it.
  var stormLog = [], stormWas = false;
  function logStorm() {
    var on = stormTarget() === 1;
    if (live && rep && on && !stormWas) stormLog.push(rep.frames[rep.frames.length - 1].tick);
    stormWas = on;
  }
  function highlights() {
    var fr = rep.frames, tps = rep.meta.tps || 20, L = rep.ledger;
    var me = live ? 1 : (rep.end && rep.end.winner > 0 ? rep.end.winner : 1);
    var deaths = [], out = [];
    if (L) { ledgerFeed(); deaths = L.deaths; }
    else for (var i = 1; i < fr.length; i++) deathsStep(deaths, fr[i - 1], fr[i]);
    var endT = rep.end ? rep.end.tick : fr[fr.length - 1].tick;
    var clampT = function (t) { return Math.max(fr[0].tick, Math.min(endT, Math.round(t))); };
    // First light: the home base, a few seconds in.
    var f0 = fr[R.frameAt(rep, fr[0].tick + 5 * tps)], home = sideAt(f0, me, true);
    if (home.n) out.push({ t: f0.tick, x: home.x, y: home.y, label: 'First light', note: isEscort() ? 'the caravan sets out' : live ? 'your camp' : pName(me) + "'s camp" });
    // The biggest battle: most falls within 30 s and 12 tiles.
    var W = 30 * tps, best = null;
    deaths.forEach(function (d, k) {
      var c = [];
      for (var j = k; j < deaths.length && deaths[j].t <= d.t + W; j++)
        if (Math.hypot(deaths[j].x - d.x, deaths[j].y - d.y) <= 12) c.push(deaths[j]);
      if (!best || c.length > best.length) best = c;
    });
    var battle = null;
    if (best && best.length >= 4) {
      var mid = best[Math.floor(best.length / 2)], cx = 0, cy = 0;
      best.forEach(function (d) { cx += d.x; cy += d.y; });
      battle = { t: clampT(mid.t - tps), x: cx / best.length, y: cy / best.length, label: 'Biggest battle',
                 note: best.length + ' fell', keeper: true, t0: best[0].t, t1: best[best.length - 1].t };
      out.push(battle);
    }
    // First blood (unless it opened the biggest battle).
    var fb = deaths.filter(function (d) { return !d.b; })[0];
    if (fb && !(battle && fb.t >= battle.t0 - 10 * tps && fb.t <= battle.t1))
      out.push({ t: clampT(fb.t - 2 * tps), x: fb.x, y: fb.y, label: 'First blood', note: (live && fb.owner === 1 ? 'your ' : pShort(fb.owner) + ' ') + kindName(fb.kind) });
    // A dust storm (live play logs them as they come).
    if (stormLog.length) {
      // Over your camp; with no buildings (an escort, a camp lost), over
      // your people; with no one left, not a moment.
      var st = clampT(stormLog[0] + 4 * tps), sf = fr[R.frameAt(rep, st)], base = sideAt(sf, me, true);
      if (!base.n) base = sideAt(sf, me, false);
      if (!base.n) base = workersAt(sf, me);
      if (base.n) out.push({ t: st, x: base.x, y: base.y, label: 'Dust storm', note: 'over ' + (isEscort() ? 'the caravan' : live ? 'your camp' : 'the camp'), storm: true });
    }
    // The army at its largest (sampled about every 5 s).
    var gap = fr[1] ? Math.max(1, fr[1].tick - fr[0].tick) : 1;
    var step = Math.max(1, Math.round(5 * tps / gap)), peak = L ? L.peak : null;
    for (var q = 0; !L && q < fr.length; q += step) {
      var s = sideAt(fr[q], me, false);
      if (!peak || s.n > peak.n) peak = { n: s.n, t: fr[q].tick, x: s.x, y: s.y };
    }
    // An army at its largest at the start (an escort, a rescue with a
    // fixed band, 0:00 or within 10 s) is not a moment.
    if (peak && peak.n >= 5 && !isEscort() && peak.t - rep.frames[0].tick > 10 * tps && !(battle && Math.abs(peak.t - battle.t) < 20 * tps))
      out.push({ t: peak.t, x: peak.x, y: peak.y, label: live ? 'Your army at its largest' : 'Largest army', note: peak.n + ' strong' });
    // The last stand: the last building to fall near the end.
    var lb = null;
    deaths.forEach(function (d) { if (d.b && d.t > endT - 40 * tps) lb = d; });
    if (lb && !(battle && Math.abs(lb.t - battle.t) < 10 * tps))
      out.push({ t: clampT(lb.t - 2 * tps), x: lb.x, y: lb.y, label: live && lb.owner === 1 ? 'The last stand' : rep.end && lb.owner !== rep.end.winner ? 'The final blow' : 'Last building down', note: kindName(lb.kind) + ' falls' });
    // The top fighter: the unit with the most kills (4 or more), at
    // its last one.
    var K = allKills();
    var top = null;
    K.log.forEach(function (l) { if (!top || l.n > top.n) top = l; });
    if (top && top.n >= 4)
      out.push({ t: clampT(top.t - tps), x: top.x, y: top.y, label: 'Top fighter',
                 note: (live && top.owner === 1 ? 'your ' : pShort(top.owner) + ' ') + kindName(top.kind) + ', ' + top.n + ' kills' });
    out.sort(function (a, b) { return a.t - b.t; });
    if (!battle && out.length) out[out.length - 1].keeper = true;
    // At most six frames: drop the plainest ones first.
    var order = ['First light', 'Largest army', 'Your army at its largest', 'First blood', 'Last building down'];
    while (out.length > 6) {
      var drop = -1;
      order.forEach(function (lab) { if (drop < 0) out.forEach(function (m, i) { if (drop < 0 && m.label === lab) drop = i; }); });
      out.splice(drop < 0 ? 0 : drop, 1);
    }
    // A moment that happened out of your sight (two rivals fighting in
    // the fog of a free-for-all, a mission's far corner) would print as
    // fogged, empty ground: the match is over, so those are drawn with
    // the fog lifted.
    if (fogView) out.forEach(function (m) {
      var f = fr[R.frameAt(rep, m.t)], near = 0, seen = 0, S = sub();
      f.ents.forEach(function (e) {
        if (rep.kinds[e.kind].cat === 'n' || Math.hypot(e.x / S - m.x, e.y / S - m.y) > 6) return;
        near++;
        if (canSee(f, fogView, e)) seen++;
      });
      if (near && !seen) m.reveal = true;
    });
    return out;
  }
  // Draw the match as it was at moment m, centred there, into a new
  // canvas of w x h device pixels (a crop of the main canvas, drawn by
  // draw() itself). The live view is put back as it was. tiles: how
  // many tiles across the picture shows. Each call changes the zoom
  // twice, so the sprite cache refills: fine for a handful of frames.
  var snap = null;
  function renderMoment(m, w, h, tiles) {
    var keep = { head: headTick, cx: cam.cx, cy: cam.cy, zoom: cam.zoom, photo: photo, mini: miniWait, dt: drawDt,
                 st: window.RTS_STORM_TEST, kn: kills.n, lvl: storm.lvl, wind: storm.wind, sel: selected, inn: mouse.in, pl: placing, fog: fogView };
    var out = document.createElement('canvas');
    out.width = w; out.height = h;
    snap = m;
    try {
      headTick = m.t; cam.cx = m.x; cam.cy = m.y;
      if (m.reveal) fogView = 0;
      // The crop: about 2.2 thumbnails wide (or all of the canvas).
      var sw = Math.min(canvas.width, w * Math.max(1, canvas.width / w / 2.2)), sh = sw * h / w;
      if (sh > canvas.height) { sh = canvas.height; sw = sh * w / h; }
      var fit = Math.max(1e-3, Math.min(canvas.width / rep.w, canvas.height / rep.h));
      cam.zoom = sw / tiles / fit;
      applyCam();
      photo = photo || { snap: true };
      miniWait = 1e9; drawDt = 0; selected = []; mouse.in = false; placing = -1;
      window.RTS_STORM_TEST = m.storm ? 'on' : 'off';
      storm.lvl = storm.wind = m.storm ? 1 : 0;
      ruinsAt(m.t);
      // Chevrons as they were then, too.
      var ft = rep.frames[R.frameAt(rep, m.t)].tick, n = new Map();
      kills.log.forEach(function (l) { if (l.t < ft) n.set(l.id, l.n); });
      kills.n = n;
      draw();
      out.getContext('2d').drawImage(canvas, (canvas.width - sw) / 2, (canvas.height - sh) / 2, sw, sh, 0, 0, w, h);
    } finally {
      snap = null;
      fogView = keep.fog;
      kills.n = keep.kn;
      ruinsAt(null);
      headTick = keep.head; cam.cx = keep.cx; cam.cy = keep.cy; cam.zoom = keep.zoom; photo = keep.photo;
      miniWait = keep.mini; drawDt = keep.dt; selected = keep.sel; mouse.in = keep.inn; placing = keep.pl;
      storm.lvl = keep.lvl; storm.wind = keep.wind;
      if (keep.st === undefined) delete window.RTS_STORM_TEST; else window.RTS_STORM_TEST = keep.st;
      applyCam();
    }
    return out;
  }
  // A unit's pose in a snapshot, without touching fx's animation state:
  // it faces where it goes next and strides if it moves.
  function snapPose(e, x, y, face) {
    var nx = rep.frames[R.frameAt(rep, snap.t) + 1], n = nx && nx.ents.get(e.id);
    var dx = n ? n.x / sub() - x : 0, dy = n ? n.y / sub() - y : 0, mv = Math.hypot(dx, dy) > 0.02;
    return { facing: mv ? Math.atan2(dy, dx) : (face !== null ? face : Math.PI / 2 + (e.id % 4) * 0.7),
             walk: (e.id * 1.7) % 6.3, moving: mv, swing: face !== null ? 0.6 : 0 };
  }
  function buildReel(card) {
    if (!rep || !canvas.width) return;
    var ms = highlights();
    if (ms.length < 2) return;
    var box = el('div', { 'class': 'ec-reel', role: 'group', 'aria-label': 'Highlights' },
      '<div class="ec-reel-head"><span>Highlights</span><small>click a frame for a print</small></div><div class="ec-strip"></div>');
    card.querySelector('table').insertAdjacentElement('afterend', box);
    var strip = box.querySelector('.ec-strip'), d = view.dpr, small = innerHeight < 880;
    var tw = Math.round((small ? 112 : 140) * d), th = Math.round(tw * 0.62);
    ms.forEach(function (m, i) {
      var f = el('button', { 'class': 'ec-frame' + (m.keeper ? ' keeper' : ''), title: m.label + ' (' + fmtTime(m.t) + ')' },
        '<span class="ec-shot" style="width:' + tw / d + 'px;height:' + th / d + 'px"></span><span class="ec-cap"><b>' +
        esc(m.label) + '</b><i>' + fmtTime(m.t) + ' &middot; ' + esc(m.note) + '</i></span><span class="ec-num">' + (i + 1) + 'A</span>');
      f.onclick = function () { openPrint(m); };
      strip.appendChild(f);
      // One frame per task, so the card stays smooth while they come.
      setTimeout(function () {
        if (!$('endcard')) return;
        var c = renderMoment(m, tw, th, 11);
        c.style.width = tw / d + 'px'; c.style.height = th / d + 'px';
        f.querySelector('.ec-shot').appendChild(c);
      }, 250 + i * 90);
    });
  }
  function openPrint(m) {
    var W = canvas.width, H = canvas.height, d = view.dpr;
    var c = renderMoment(m, W, H, 20);
    var g = c.getContext('2d'), bw = Math.round(Math.min(W, H) * 0.035);
    g.fillStyle = '#16100b';
    g.fillRect(0, 0, W, bw); g.fillRect(0, H - bw, W, bw); g.fillRect(0, 0, bw, H); g.fillRect(W - bw, 0, bw, H);
    g.strokeStyle = 'rgba(240,200,120,.55)'; g.lineWidth = Math.max(1, d);
    g.strokeRect(bw + 0.5, bw + 0.5, W - 2 * bw - 1, H - 2 * bw - 1);
    g.font = Math.round(bw * 0.42) + 'px Bahnschrift, "Segoe UI", sans-serif';
    g.fillStyle = 'rgba(240,200,120,.8)'; g.textBaseline = 'middle';
    var pn = placeName(rep.meta.map);
    g.textAlign = 'left';
    g.fillText('SALVAGE BASIN  \u00b7  ' + (pn ? pn.name.toUpperCase() + '  \u00b7  ' : '') + m.label.toUpperCase(), bw * 1.2, H - bw / 2);
    g.textAlign = 'right'; g.fillText(fmtTime(m.t) + '  ·  ' + m.note, W - bw * 1.2, H - bw / 2);
    var lb = el('div', { id: 'ec-print', role: 'dialog', 'aria-label': m.label },
      '<div class="pr-img"></div><div class="pr-btns"><button id="pr-save" class="primary">Save picture</button>' +
      (live ? '' : '<button id="pr-watch">Watch from here</button>') + '<button id="pr-back">Back</button></div>');
    c.style.width = '100%'; c.style.height = 'auto';
    lb.querySelector('.pr-img').appendChild(c);
    $('stage').appendChild(lb);
    var close = function () { lb.remove(); window.removeEventListener('keydown', esc1, true); };
    var esc1 = function (ev) { if (ev.key === 'Escape') { ev.stopPropagation(); close(); } };
    window.addEventListener('keydown', esc1, true);
    $('pr-back').onclick = close;
    lb.onclick = function (ev) { if (ev.target === lb) close(); };
    $('pr-save').onclick = function () {
      c.toBlob(function (b) {
        if (!b) return;
        var a = document.createElement('a');
        a.href = URL.createObjectURL(b);
        a.download = 'salvage-basin-' + m.label.toLowerCase().replace(/[^a-z]+/g, '-') + '-' + fmtTime(m.t).replace(':', 'm') + 's.png';
        document.body.appendChild(a); a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
        Sfx.play('ui');
      }, 'image/png');
    };
    if ($('pr-watch')) $('pr-watch').onclick = function () {
      close();
      if ($('endcard')) $('endcard').remove();
      headTick = Math.max(rep.frames[0].tick, m.t - 5 * (rep.meta.tps || 20));
      playing = true; $('play').textContent = 'Pause';
      lookAt(m.x, m.y);
    };
    $('pr-save').focus();
    Sfx.play('ui');
  }

  // ------------------------------------------------- highlights reel
  // Replays: "Play the highlights" runs the end card's moments in match
  // order, like a short cut of the match: for each, the play head jumps
  // 4 s before it, the camera cuts there, and it plays at 1.5x to 3 s
  // after, under a caption ("2 of 6 - First blood - 3:12"). A moment
  // out of the chosen fog view is shown with the fog lifted. Esc,
  // Pause, a scrub or a jump stops it; at the end the end card comes
  // back. Speed and fog are put back as they were.
  var reel = null;
  function startReel() {
    if (!rep || !rep.frames.length || (live && !rep.end)) return false;
    var ms;
    try { ms = highlights().slice().sort(function (a, b) { return a.t - b.t; }); } catch (e) { ms = []; }
    if (ms.length < 2) return false;
    if ($('endcard')) $('endcard').remove();
    if ($('ec-print')) $('ec-print').remove();
    directorOff();
    reel = { list: ms, i: -1, until: 0, speed: speed, fog: fogView, head: 0, zoom: cam.zoom };
    if (!$('reel-chip')) $('stage').appendChild(el('div', { id: 'reel-chip', role: 'status' }, ''));
    // The goal box and the story lines would talk over the moments.
    document.body.classList.add('reeling');
    reelNext();
    return true;
  }
  function reelNext() {
    if (!reel) return;
    reel.i++;
    var tps = rep.meta.tps || 20, last = rep.frames[rep.frames.length - 1].tick;
    if (reel.i >= reel.list.length) { stopReel(true); return; }
    var m = reel.list[reel.i];
    fogView = m.reveal ? 0 : reel.fog;
    syncFogMenu();
    headTick = Math.max(rep.frames[0].tick, m.t - 4 * tps);
    reel.until = Math.min(last, m.t + 3 * tps);
    reel.head = headTick;
    speed = 1.5;
    playing = true;
    $('play').textContent = 'Pause';
    // Close enough to see who is there: about 26 tiles across.
    var fit = Math.max(1e-3, Math.min(canvas.width / rep.w, canvas.height / rep.h));
    cam.zoom = Math.max(reel.zoom, canvas.width / 26 / fit);
    applyCam();
    lookAt(m.x, m.y);
    // A quick dip to black between moments, like a cut in a film (none
    // with reduced motion).
    if (!reduceMotion) {
      var dip = $('reel-dip') || $('stage').appendChild(el('div', { id: 'reel-dip', 'aria-hidden': 'true' }, ''));
      dip.classList.remove('go');
      void dip.offsetWidth;
      dip.classList.add('go');
    }
    var chip = $('reel-chip');
    if (chip) {
      chip.innerHTML = '<i></i>Highlights ' + (reel.i + 1) + ' of ' + reel.list.length + ' &middot; <b>' + esc(m.label) + '</b>' +
        '<span> &middot; ' + fmtTime(m.t) + (m.note ? ' &middot; ' + esc(m.note) : '') + ' &middot; Esc stops</span>';
      chip.classList.remove('fresh');
      void chip.offsetWidth;
      chip.classList.add('fresh');
    }
  }
  function stopReel(done) {
    if (!reel) return;
    var r = reel;
    reel = null;
    // Live: back to the end of the match (the live view shows the
    // newest frame).
    if (live) { headTick = rep.frames[rep.frames.length - 1].tick; playing = false; }
    speed = r.speed;
    fogView = r.fog;
    syncFogMenu();
    if ($('reel-chip')) $('reel-chip').remove();
    if ($('reel-dip')) $('reel-dip').remove();
    document.body.classList.remove('reeling');
    if (done) {
      cam.zoom = r.zoom;
      applyCam();
      playing = false;
      $('play').textContent = 'Play';
      if (rep && rep.end) setTimeout(function () { if (!reel && !$('endcard')) showEndCard(); }, 600);
    }
  }
  // Each frame: on to the next moment when this one has played out;
  // stop when the viewer took over (paused, scrubbed or jumped).
  function updateReel() {
    if (!reel) return;
    if (headTick >= reel.until || headTick >= rep.frames[rep.frames.length - 1].tick) { reelNext(); return; }
    if (!playing || headTick < reel.head - 1) { stopReel(false); return; }
    reel.head = headTick;
  }
  window.addEventListener('keydown', function (ev) {
    if (reel && ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); stopReel(false); }
  }, true);

  var endCardShown = false, replayCardFor = null;
  // The top bar at the end says what the card says. The end frame comes
  // in just before the engine knows the mission's own end (won or lost;
  // Bill 4-2: "Mission over - No winner" over MISSION FAILED), so this
  // runs again on the next turn, at the card, and on later messages.
  function endStatus() {
    var st = $('live-status');
    if (!live || !st || !rep || !rep.end) return;
    var full = gameOverText(rep.end.winner);
    st.textContent = missionInfo() ? result(rep.end.winner).title : full;
    st.title = full;
  }
  // Objectives with a running count, from RTS_LOCAL.objectives: [{ label,
  // n, of }]. The label: "Scrap for the weir" when the line names one,
  // else "<Resource> brought home" by the resource it names.
  function countedObjectives() {
    var L = window.RTS_LOCAL, out = [];
    (L && Array.isArray(L.objectives) ? L.objectives : []).forEach(function (o) {
      var t = String(o && o.text || ''), m = /(\d+)\s*\/\s*(\d+)/.exec(t);
      if (!m) return;
      var res = '';
      for (var r = 0; r < 4 && !res; r++) if (new RegExp('\\b' + resName(r) + '\\b', 'i').test(t)) res = resName(r);
      var label = /\bweir\b/i.test(t) ? (res || 'Scrap') + ' for the weir' : (res || 'Count') + (res ? ' brought home' : '');
      out.push({ label: label, n: +m[1], of: +m[2] });
    });
    return out;
  }
  // A mission end card's buttons and story line, from plain inputs (so
  // a test can try every case): { mi, won, canStart, arcEnd, arcDone,
  // arcName, moreToCome } -> { btns, arcLine }. The last mission of a
  // story arc won (Dale's RTS_LOCAL.arcEnd), and with it that story
  // (arcDone): its ending first, then "Begin the next story" only if
  // there is a next mission (Bill r5: with none, the old text swap
  // dropped a stray label between two buttons). The last mission built
  // so far of an unfinished arc says so (moreToCome).
  // Side p started with a worker or a building (anything to run an
  // economy with).
  function hadEconomy(p) {
    var any = false;
    rep.frames[0].ents.forEach(function (e) {
      var k = e.owner === p && rep.kinds[e.kind];
      if (k && (k.cat === 'b' || k.carry > 0)) any = true;
    });
    return any;
  }
  function missionButtons(o) {
    var mi = o.mi, won = !!o.won, story = won && !mi.tut && o.arcEnd;
    var ending = story && o.arcDone, next = won && !!mi.next && !!o.canStart;
    var nextText = story ? 'Begin the next story' : mi.nextLabel;
    var btns = (ending ? '<button id="ec-story" class="primary">The end of the story</button>' : '') +
      (next ? '<button id="ec-next"' + (ending ? '' : ' class="primary"') + '>' + esc(nextText) + '</button>' : '') +
      '<button id="ec-again"' + (ending || next ? '' : ' class="primary"') + '>' +
      (won ? (mi.tut ? 'Replay lesson' : 'Replay mission') : 'Try again') + '</button>' +
      '<button id="ec-title">Back to title</button>';
    var arcLine = '';
    if (story) arcLine = '<p class="ec-arc">' + esc(o.arcName ? 'The ' + o.arcName + ' story is complete.' : 'This story is complete.') + '</p>';
    else if (won && !mi.tut && o.moreToCome) arcLine = '<p class="ec-arc">' + esc(String(o.moreToCome)) + '</p>';
    return { btns: btns, arcLine: arcLine };
  }
  function showEndCard() {
    if (!rep || !rep.end || $('endcard')) return;
    var r = result(rep.end.winner), S = matchStats(), np = rep.meta.players || 2;
    var mi = missionInfo();
    // The status line was set when the end frame came in, maybe before
    // the mission's own end (won or lost) arrived: say the same as the
    // card. A mission's line is long, so just the title there (the top
    // bar would wrap to two rows).
    endStatus();
    // A mission: only your column (the other side is the script's).
    var cols = [];
    for (var c = 1; c <= (mi ? 1 : np); c++) cols.push(c);
    // Free-for-all: columns in finishing order, with a Place row.
    var places = null;
    if (!mi && np > 2) {
      cols.sort(function (a, b) {
        var oa = a === rep.end.winner ? Infinity : (S[a].out || rep.end.tick + 1);
        var ob = b === rep.end.winner ? Infinity : (S[b].out || rep.end.tick + 1);
        return ob - oa || a - b;
      });
      places = {};
      cols.forEach(function (p, i) { places[p] = i + 1; });
    }
    var win = live ? rep.end.winner === 1 : rep.end.winner > 0;
    var card = document.createElement('div');
    card.id = 'endcard';
    card.className = win ? 'win' : 'lose';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', r.title);
    var rows = [['Resources gathered', 'gathered'], ['Units trained', 'trained'], ['Buildings raised', 'built'],
                ['Units lost', 'lost', 1], ['Buildings lost', 'bLost', 1]];  // 1: more is not better
    // An escort (mission 4) gathers, trains and builds nothing: say what
    // it did instead. The bearers who came through, raiders felled, and
    // the escort lost.
    var escort = isEscort() && cols.length === 1 ? escortStats(cols[0]) : null;
    if (escort) {
      rows = [['Bearers through', 'through'], ['Raiders felled', 'felled'], ['Escort lost', 'lost', 1]];
    }
    // A rescue (M7): who came over, who is still with you, who was
    // taken; and the fighters lost (not counting the rescued).
    var rescue = !escort && cols.length === 1 && cols[0] === 1 && isRescueMission() ? rescueTally() : null;
    if (rescue && rescue.joined.size + rescue.taken.size > 0) {
      var lastFr = rep.frames[rep.frames.length - 1], alive = 0, felled = 0;
      rescue.joined.forEach(function (id) { if (lastFr.ents.has(id)) alive++; });
      allKills().log.forEach(function (l) { if (l.owner === 1) felled++; });
      escort = { joined: rescue.joined.size, alive: alive, taken: rescue.taken.size, felled: felled,
                 lost: Math.max(0, ((S[1] || {}).lost || 0) - (rescue.joined.size - alive)) };
      rows = [['Folk brought over', 'joined'], ['With you at the end', 'alive'], ['Taken by raiders', 'taken', 1],
              ['Raiders felled', 'felled'], ['Fighters lost', 'lost', 1]];
    }
    // A mission with no economy (M8: an army only, no Salvagers and no
    // buildings at the start) says nothing about gathering, training or
    // building (Bill r5: three rows of 0).
    var s0 = S[cols[0]] || {};
    if (mi && !escort && cols.length === 1 && !s0.gathered && !s0.trained && !s0.built && !hadEconomy(cols[0])) rows = rows.slice(3);
    var head = '<tr><th></th>';
    cols.forEach(function (p) {
      head += '<th><span class="sw" style="background:' + COLORS.p[p] + '"></span>' +
        (live && p === 1 ? 'You' : esc(pName(p))) + '</th>';
    });
    var body = rows.map(function (row) {
      var best = 0;
      var V = function (q) { return (escort || S[q])[row[1]]; };
      cols.forEach(function (p2) { best = Math.max(best, V(p2)); });
      var tr = '<tr><td>' + row[0] + '</td>';
      cols.forEach(function (p3) {
        tr += '<td' + (cols.length > 1 && V(p3) === best && best > 0 && !row[2] ? ' class="top"' : '') + '>' + V(p3) + '</td>';
      });
      return tr + '</tr>';
    }).join('');
    if (places) {
      var ord = ['', '1st', '2nd', '3rd', '4th'];
      body = '<tr><td>Place</td>' + cols.map(function (p) {
        return '<td' + (places[p] === 1 ? ' class="top"' : '') + '>' + ord[places[p]] +
          (S[p].out ? '<small> out ' + fmtTime(S[p].out) + '</small>' : '') + '</td>';
      }).join('') + '</tr>' + body;
    }
    // A counted objective (M6's weir, Dale's {gathered} tag: "...: 412/800
    // (3:10 left)") gets its own row, "Scrap for the weir 412 of 800".
    // A loss also says how close it came, under the detail line (Bill
    // r5: "Scrap for the weir: 620 of 800").
    var closeLine = '';
    if (mi && live && cols.length === 1) countedObjectives().forEach(function (c) {
      body = '<tr><td>' + esc(c.label) + '</td><td' + (c.n >= c.of ? ' class="top"' : '') + '>' + c.n + ' of ' + c.of + '</td></tr>' + body;
      if (rep.end.winner !== 1 && c.n < c.of) closeLine += '<p class="ec-near">' + esc(c.label) + ': <b>' + c.n + '</b> of ' + c.of + '</p>';
    });
    if (mi && mi.objs[1]) body = '<tr><td>Objectives done</td><td>' + mi.objs[0] + ' of ' + mi.objs[1] + '</td></tr>' + body;
    var L = window.RTS_LOCAL;
    var canStart = !!(L && typeof L.startMatch === 'function');
    var won = rep.end.winner === 1, btns, arcLine = '';
    if (mi) {
      if (won) card.classList.add('mission');
      var arcN = arcOfMission(mi.id), arcName = (L && L.arcName) || (ARCS[arcN] ? ARCS[arcN].name : '');
      var mb = missionButtons({ mi: mi, won: won, canStart: canStart, arcEnd: !!(L && L.arcEnd),
        arcDone: !!(arcN && arcDone(arcN)), arcName: arcName, moreToCome: L && L.moreToCome });
      btns = mb.btns;
      arcLine = mb.arcLine;
    } else {
      btns = (live ? '<button id="ec-again" class="primary">Play again</button>' : '') +
        (live && canStart ? '<button id="ec-random">New random map</button>' : '') +
        // Back to the title, its Journal, challenge card and campaign (Peggy:
        // only a mission's card had it).
        (live ? '<button id="ec-title">Back to title</button>' : '') +
        (rep.frames.length >= 10 ? '<button id="ec-reel"' + (live ? '' : ' class="primary"') + ' title="The match\'s best moments, one after another">Play the highlights</button>' : '');
    }
    var place = !mi && placeName(rep.meta.map);
    var mod = !mi && mapMod(), chNow = !mi && live ? challengeMatch() : null, modLine = '';
    if (mod) {
      modLine = '<p class="ec-mod"><img alt="" src="' + modIcon(mod.id) + '"><span><b>' + esc(mod.name) + '</b> &middot; ' + esc(mod.text) + '</span></p>';
      if (chNow) {
        var cs = chStreak(chNow.date);
        modLine += '<p class="ec-ch ' + (won ? 'won' : 'lost') + '">Today\'s challenge: <b>' + (won ? 'won' : 'lost') + '</b>' +
          (cs.now ? ' <span class="nowrap">&middot; Challenge streak ' + streakText(cs.now) + '</span>' : '') + '</p>';
      }
      if (live && /^https?:$/.test(location.protocol)) btns += '<button id="ec-share" title="A link to this map and its twist, for anyone">Copy link</button>';
    }
    // A postcard of the match to keep (any live match but a mission).
    if (live && !mi) btns += '<button id="ec-card" title="A postcard of this match, saved as a picture">Save card</button>';
    // The rivals' plans (AI personalities): "Their plan: Raiders".
    for (var sp = 1; sp <= (rep.meta.players || 2); sp++) {
      var sst = !(live && sp === 1) && aiStyleOf(sp);
      if (sst) modLine += '<p class="ec-mod ec-plan"><img alt="" src="' + modIcon('st-' + sst.id) + '"><span>' +
        ((rep.meta.players || 2) > 2 || !live ? esc(pShort(sp)) + "'s plan: " : 'Their plan: ') + '<b>' + esc(sst.name) + '</b> &middot; ' + esc(sst.text) + '</span></p>';
    }
    card.innerHTML = '<div class="ec-inner">' + (mi ? '<p class="ec-kicker">' + esc(mi.title) + '</p>' :
      place ? '<p class="ec-kicker">' + esc(place.name) + '</p>' : '') +
      '<h2>' + esc(r.title) + '</h2><p class="ec-detail">' + esc(r.detail) + '</p>' + closeLine + arcLine + modLine +
      '<p class="ec-time">Match time ' + fmtTime(rep.end.tick) + '</p>' +
      medalsHtml(live ? 1 : rep.end.winner > 0 ? rep.end.winner : 1) +
      (rep.frames.length >= 10 ? '<div class="ec-tabs" role="tablist"><button role="tab" data-v="scores" aria-selected="true">Scores</button>' +
        '<button role="tab" data-v="timeline" aria-selected="false">Timeline</button></div>' : '') +
      '<div id="ec-scores"><table>' + head + '</tr>' + body + '</table></div><div id="ec-timeline" hidden></div><div class="ec-btns">' + btns +
      '<button id="ec-close">Look at the map</button></div></div>';
    $('stage').appendChild(card);
    buildReel(card);
    Array.prototype.forEach.call(card.querySelectorAll('.ec-tabs button'), function (tb) {
      tb.onclick = function () { ecView(card, cols, tb.dataset.v); };
    });
    $('ec-close').onclick = function () { card.remove(); };
    if ($('ec-again')) $('ec-again').onclick = mi && canStart ?
      function () { L.startMatch({ kind: 'tutorial', mission: mi.id }); } :
      function () { post('new', function () { location.reload(); }); };
    if ($('ec-next')) $('ec-next').onclick = function () { L.startMatch({ kind: 'tutorial', mission: mi.next }); };
    if ($('ec-title')) $('ec-title').onclick = function () { card.remove(); showTitle(); };
    if ($('ec-story')) $('ec-story').onclick = function () { showCampaignEnd(arcOfMission(mi.id)); };
    if ($('ec-random')) $('ec-random').onclick = function () { L.startMatch({ kind: 'random', style: 'any', sym: 'any' }); };
    if ($('ec-card')) $('ec-card').onclick = function () { saveShareCard($('ec-card')); };
    if ($('ec-reel')) $('ec-reel').onclick = function () { if (!startReel()) toast('Not enough moments in this match for highlights', 'info'); };
    if ($('ec-share')) $('ec-share').onclick = function () {
      // The whole spec: it plays this map and twist on any day (a
      // ?map=challenge link would be a different one tomorrow).
      var b = $('ec-share'), spec = (L && L.map) || rep.meta.map;
      var url = location.origin + location.pathname + '?map=' + spec + (L && L.ai ? '&ai=' + (+L.ai) : '');
      var done = function () { b.textContent = 'Link copied'; setTimeout(function () { if (b.isConnected) b.textContent = 'Copy link'; }, 2000); };
      var fail = function () { toast('Link: ' + url, 'info'); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, fail); else fail();
      Sfx.play('ui');
    };
    // Focus the main button without scrolling to it: on a short screen
    // a tall card scrolls, and the title must stay in view (Bill r5).
    var fb = $('ec-story') || $('ec-next') || $('ec-again') || $('ec-close');
    if (fb) { try { fb.focus({ preventScroll: true }); } catch (e) { fb.focus(); } }
    var inner = card.querySelector('.ec-inner');
    if (inner) inner.scrollTop = 0;
  }
  // ------------------------------------------------------- share card
  // A postcard of a finished live match, drawn in code, to save as a
  // PNG (3:2, like a 6x4 print): on the left a taped print of the basin
  // as it stood at the end (every side's buildings and people, no fog:
  // the match is over), on the right the stamp (the day's twist, or a
  // crop of the basin), a postmark with the date, and the result
  // written on the lines: where, what, how long, against whom, the
  // challenge streak and the medals. cardData() is everything the card
  // needs (the journal keeps it); drawCard(D) resolves to the canvas.
  var SC_W = 1500, SC_H = 1000;
  var SC_HAND = '"Segoe Print", "Bradley Hand", "Comic Sans MS", cursive';
  var SC_TYPE = 'Bahnschrift, "Segoe UI", sans-serif';
  // The map as runs: "<kind><count base 36>," (0 sand, 1 rock, 2 water).
  function packTerrain(t) {
    var out = '', i = 0;
    while (i < t.length) {
      var v = t[i], n = 1;
      while (i + n < t.length && t[i + n] === v) n++;
      out += v + n.toString(36) + ',';
      i += n;
    }
    return out;
  }
  function unpackTerrain(str, len) {
    var t = new Uint8Array(len), i = 0;
    String(str).split(',').forEach(function (r) {
      if (!r) return;
      var v = +r[0], n = parseInt(r.slice(1), 36) || 0;
      for (var k = 0; k < n && i < len; k++) t[i++] = v > 2 ? 0 : v;
    });
    return t;
  }
  function cardData() {
    if (!rep || !rep.end || !rep.terrain) return null;
    var L = window.RTS_LOCAL || {}, np = rep.meta.players || 2, w = rep.end.winner, t = fmtTime(rep.end.tick);
    var place = placeName(rep.meta.map), mod = mapMod(), ch = challengeMatch();
    var daily = false;
    try { daily = !!(L.dailyMap && L.dailyMap().spec === rep.meta.map); } catch (e) { daily = false; }
    var AI = ['', 'Easy', 'Normal', 'Hard'], ai = AI[+L.ai || 0] || '';
    var res = w === 1 ? 'Won in ' + t : w > 1 ? (conceded(1) ? 'Conceded at ' + t : 'Lost at ' + t) : 'No winner at ' + t;
    var what = ch ? 'Daily challenge' : daily ? 'Today\'s map' : /^random:/.test(rep.meta.map || '') ?
      (np > 2 ? np + '-way free-for-all' : 'Random map') : 'Skirmish';
    var day = ch ? ch.date : '';
    if (!day) {
      var d = new Date();
      day = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
    }
    var medals = [];
    try { medals = earnMedals(1); } catch (e) { medals = []; }
    // Where things stood: [cat (0 resource, 1 building, 2 unit), owner
    // or resource, x and y in half tiles, size]; at most 160 people.
    var fr = rep.frames[rep.frames.length - 1], S = sub(), ents = [], units = [];
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (!k) return;
      var x = Math.round(e.x / S * 2), y = Math.round(e.y / S * 2);
      if (k.cat === 'n') ents.push([0, k.resource | 0, x, y]);
      else if (k.cat === 'b') ents.push([1, e.owner, x, y, k.size || 2]);
      else units.push([2, e.owner, x, y]);
    });
    var step = Math.max(1, units.length / 160);
    for (var u = 0; u < units.length; u += step) ents.push(units[Math.floor(u)]);
    return { v: 1, where: place ? place.name : mapTitle(), sub: place ? place.sub : '', what: what,
             mod: mod ? mod.id : '', modName: mod ? mod.name : '', res: res, won: w === 1,
             foe: (np > 2 ? (np - 1) + ' rivals' : 'the AI') + (ai ? ', ' + ai : ''), day: day,
             streak: ch ? chStreak(ch.date).now : 0, medals: medals.slice(0, 5).map(function (m) { return m[0]; }),
             seed: (rep.end.tick * 31 + (rep.meta.seed || 7)) >>> 0, w: rep.w, h: rep.h, t: packTerrain(rep.terrain), e: ents };
  }
  function cardFile(D) {
    return 'salvage-basin-' + D.day + '-' + String(D.where).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '.png';
  }
  function scLoad(src) {
    return new Promise(function (ok) {
      var im = new Image();
      im.onload = function () { ok(im); };
      im.onerror = function () { ok(null); };
      im.src = src;
    });
  }
  // A seeded wobble, so the same match gives the same card.
  function scRand(seed) {
    var s = seed >>> 0 || 1;
    return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  }
  function shareCard() { return drawCard(cardData()); }
  function drawCard(D) {
    if (!D) return Promise.resolve(null);
    var medals = (D.medals || []).filter(function (k) { return MEDALS[k]; });
    var srcs = [D.mod ? modIcon(D.mod) : ''].concat(medals.map(function (k) { return medalIcon(k); }));
    return Promise.all(srcs.map(function (s) { return s ? scLoad(s) : null; })).then(function (ims) {
      var c = document.createElement('canvas');
      c.width = SC_W; c.height = SC_H;
      var g = c.getContext('2d'), rnd = scRand(D.seed || 7);
      var tr = Art.buildTerrain(D.w, D.h, unpackTerrain(D.t, D.w * D.h));
      g.lineCap = 'round'; g.lineJoin = 'round';
      scPaper(g, rnd);
      scPrint(g, D, tr);
      // The divider down the back of the card, as on a real postcard.
      g.strokeStyle = 'rgba(90,60,30,.35)'; g.lineWidth = 2;
      g.beginPath(); g.moveTo(930, 120); g.lineTo(930, 900); g.stroke();
      scStamp(g, ims[0], D, tr);
      scPostmark(g, D);
      scWriting(g, D, medals, ims.slice(1));
      return c;
    });
  }
  function scPaper(g, rnd) {
    var gr = g.createRadialGradient(SC_W * 0.45, SC_H * 0.4, 100, SC_W / 2, SC_H / 2, SC_W * 0.75);
    gr.addColorStop(0, '#f3ead6'); gr.addColorStop(0.7, '#e9dcbf'); gr.addColorStop(1, '#d6c29c');
    g.fillStyle = gr; g.fillRect(0, 0, SC_W, SC_H);
    // Grain and a few foxing spots.
    for (var i = 0; i < 2600; i++) {
      g.fillStyle = rnd() < 0.5 ? 'rgba(120,90,50,.07)' : 'rgba(255,255,240,.10)';
      g.fillRect(rnd() * SC_W, rnd() * SC_H, 1 + rnd() * 2, 1 + rnd() * 2);
    }
    for (var k = 0; k < 7; k++) {
      var x = rnd() * SC_W, y = rnd() * SC_H, r = 4 + rnd() * 10;
      var sp = g.createRadialGradient(x, y, 0, x, y, r);
      sp.addColorStop(0, 'rgba(150,100,40,.12)'); sp.addColorStop(1, 'rgba(150,100,40,0)');
      g.fillStyle = sp; g.fillRect(x - r, y - r, r * 2, r * 2);
    }
    // A worn edge.
    g.strokeStyle = 'rgba(110,80,45,.35)'; g.lineWidth = 3; g.strokeRect(14, 14, SC_W - 28, SC_H - 28);
    g.strokeStyle = 'rgba(110,80,45,.18)'; g.lineWidth = 1; g.strokeRect(26, 26, SC_W - 52, SC_H - 52);
  }
  // The basin at the end of the match, on a print with a white border,
  // a little askew, taped at two corners.
  function scPrint(g, D, tr) {
    var W = D.w, H = D.h;
    var box = { w: 790, h: 680 }, s = Math.min(box.w / W, box.h / H);
    var iw = Math.round(W * s), ih = Math.round(H * s), bd = 24;
    var cx = 80 + box.w / 2, cy = 100 + box.h / 2 + 10;
    g.save();
    g.translate(cx, cy);
    g.rotate(-0.022);
    // Shadow, then the print's paper.
    g.shadowColor = 'rgba(40,25,10,.45)'; g.shadowBlur = 22; g.shadowOffsetX = 6; g.shadowOffsetY = 9;
    g.fillStyle = '#fbf8f0';
    g.fillRect(-iw / 2 - bd, -ih / 2 - bd, iw + bd * 2, ih + bd * 2 + 26);
    g.shadowColor = 'transparent';
    g.save();
    g.beginPath(); g.rect(-iw / 2, -ih / 2, iw, ih); g.clip();
    g.translate(-iw / 2, -ih / 2);
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(tr.canvas, 0, 0, iw, ih);
    var dot = function (x, y, r, fill) {
      g.fillStyle = fill; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
      g.strokeStyle = 'rgba(20,12,6,.75)'; g.lineWidth = Math.max(1, r * 0.35); g.stroke();
    };
    // Resources first, then buildings, then people on top.
    [0, 1, 2].forEach(function (cat) {
      (D.e || []).forEach(function (e) {
        if (e[0] !== cat) return;
        var x = e[2] / 2 * s, y = e[3] / 2 * s;
        if (cat === 0) {
          var rr = Math.max(3, s * 0.5);
          g.fillStyle = COLORS.res[e[1]] || '#ccc';
          g.strokeStyle = 'rgba(20,12,6,.6)'; g.lineWidth = 1.2;
          g.beginPath(); g.moveTo(x, y - rr); g.lineTo(x + rr, y); g.lineTo(x, y + rr); g.lineTo(x - rr, y); g.closePath();
          g.fill(); g.stroke();
        } else if (cat === 1) {
          var z = Math.max(8, (e[4] || 2) * s);
          g.fillStyle = 'rgba(20,12,6,.35)'; g.fillRect(x - z / 2 + 3, y - z / 2 + 4, z, z);
          g.fillStyle = COLORS.p[e[1]] || '#888';
          g.strokeStyle = 'rgba(20,12,6,.9)'; g.lineWidth = 2;
          g.fillRect(x - z / 2, y - z / 2, z, z); g.strokeRect(x - z / 2, y - z / 2, z, z);
          // A roof ridge, lit from the upper left.
          g.strokeStyle = 'rgba(255,240,210,.45)'; g.lineWidth = 1.5;
          g.beginPath(); g.moveTo(x - z / 2 + 3, y - z / 2 + 3); g.lineTo(x + z / 2 - 3, y - z / 2 + 3); g.stroke();
        } else {
          dot(x, y, Math.max(2.4, s * 0.3), COLORS.p[e[1]] || '#888');
        }
      });
    });
    // A warm print: low sun from the left, a soft vignette.
    var wash = g.createLinearGradient(0, 0, iw, ih);
    wash.addColorStop(0, 'rgba(255,214,150,.16)'); wash.addColorStop(1, 'rgba(70,35,10,.20)');
    g.fillStyle = wash; g.fillRect(0, 0, iw, ih);
    var vg = g.createRadialGradient(iw / 2, ih / 2, Math.min(iw, ih) * 0.35, iw / 2, ih / 2, Math.max(iw, ih) * 0.72);
    vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(30,15,5,.38)');
    g.fillStyle = vg; g.fillRect(0, 0, iw, ih);
    g.restore();
    // Tape on the two top corners.
    [[-iw / 2 - bd + 6, -ih / 2 - bd + 4, -0.6], [iw / 2 + bd - 6, -ih / 2 - bd + 4, 0.6]].forEach(function (t) {
      g.save(); g.translate(t[0], t[1]); g.rotate(t[2]);
      g.fillStyle = 'rgba(236,226,196,.78)'; g.fillRect(-46, -15, 92, 30);
      g.strokeStyle = 'rgba(150,130,90,.25)'; g.lineWidth = 1; g.strokeRect(-46, -15, 92, 30);
      g.restore();
    });
    g.restore();
  }
  // The stamp: perforated, the twist's badge (or a crop of the basin)
  // in a dark frame, the twist's name below.
  function scStamp(g, badge, D, tr) {
    var x = 1210, y = 70, w = 200, h = 240, r = 7;
    var modName = D.modName || (MOD_NAMES[D.mod] ? MOD_NAMES[D.mod][0] : D.mod);
    g.save();
    g.translate(x + w / 2, y + h / 2); g.rotate(0.03); g.translate(-w / 2, -h / 2);
    g.shadowColor = 'rgba(40,25,10,.3)'; g.shadowBlur = 6; g.shadowOffsetY = 2;
    g.fillStyle = '#fbf6ea'; g.fillRect(0, 0, w, h);
    g.shadowColor = 'transparent';
    // Perforations: bites out of the edge in the card's colour.
    g.fillStyle = '#ece0c4';
    for (var px = 0; px <= w; px += 20) { g.beginPath(); g.arc(px, 0, r, 0, Math.PI * 2); g.arc(px, h, r, 0, Math.PI * 2); g.fill(); }
    for (var py = 0; py <= h; py += 20) { g.beginPath(); g.arc(0, py, r, 0, Math.PI * 2); g.arc(w, py, r, 0, Math.PI * 2); g.fill(); }
    var ix = 18, iy = 18, iw = w - 36, ih = h - 76;
    var bg = g.createLinearGradient(0, iy, 0, iy + ih);
    bg.addColorStop(0, '#2c3a48'); bg.addColorStop(0.55, '#7a5a3a'); bg.addColorStop(1, '#3a2818');
    g.fillStyle = bg; g.fillRect(ix, iy, iw, ih);
    if (badge) {
      g.drawImage(badge, ix + iw / 2 - 64, iy + ih / 2 - 64, 128, 128);
    } else {
      // No twist: a crop from the middle of the basin.
      var cw = tr.canvas.width * 0.3, chh = cw * ih / iw;
      g.drawImage(tr.canvas, (tr.canvas.width - cw) / 2, (tr.canvas.height - chh) / 2, cw, chh, ix, iy, iw, ih);
    }
    g.strokeStyle = '#c48a3c'; g.lineWidth = 3; g.strokeRect(ix, iy, iw, ih);
    g.fillStyle = '#5a3a20'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = '600 19px ' + SC_TYPE;
    g.fillText((D.mod ? modName : 'Salvage Basin').toUpperCase(), w / 2, h - 38, w - 30);
    g.font = '15px ' + SC_TYPE;
    g.fillText(D.mod ? 'the day\'s twist' : 'basin post', w / 2, h - 17);
    g.restore();
  }
  // A round postmark with the date, over the stamp's corner, and wavy
  // cancellation lines running off to the left.
  function scPostmark(g, D) {
    var x = 1185, y = 300, R = 78;
    var ink = 'rgba(52,30,70,.62)';
    g.save();
    g.translate(x, y); g.rotate(-0.18);
    g.strokeStyle = ink; g.fillStyle = ink;
    g.lineWidth = 3; g.beginPath(); g.arc(0, 0, R, 0, Math.PI * 2); g.stroke();
    g.lineWidth = 2; g.beginPath(); g.arc(0, 0, R - 24, 0, Math.PI * 2); g.stroke();
    // The name around the ring.
    g.font = '600 17px ' + SC_TYPE; g.textAlign = 'center'; g.textBaseline = 'middle';
    var ring = 'SALVAGE BASIN  \u2022  BASIN POST  \u2022  ';
    var step = (Math.PI * 2) / ring.length;
    for (var i = 0; i < ring.length; i++) {
      g.save(); g.rotate(-Math.PI / 2 + i * step); g.translate(0, -(R - 12)); g.fillText(ring[i], 0, 0); g.restore();
    }
    var MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    var dt = String(D.day).split('-');
    g.font = '700 22px ' + SC_TYPE; g.fillText(+dt[2] + ' ' + (MON[+dt[1] - 1] || ''), 0, -9);
    g.font = '600 18px ' + SC_TYPE; g.fillText(dt[0], 0, 15);
    g.restore();
    g.save();
    g.strokeStyle = ink; g.lineWidth = 2.6;
    for (var k = 0; k < 4; k++) {
      var yy = y - 33 + k * 22;
      g.beginPath();
      for (var xx = x - 105; xx >= 960; xx -= 4) {
        var yw = yy + Math.sin((xx + k * 9) / 15) * 5;
        if (xx === x - 105) g.moveTo(xx, yw); else g.lineTo(xx, yw);
      }
      g.stroke();
    }
    g.restore();
  }
  // The writing on the right: the place, what it was, the result, the
  // rivals, the streak, and the medals pinned along the bottom.
  function scWriting(g, D, keys, medals) {
    var x = 975, w = 450, modName = D.modName || (MOD_NAMES[D.mod] ? MOD_NAMES[D.mod][0] : D.mod);
    g.save();
    g.textAlign = 'left'; g.textBaseline = 'alphabetic';
    // Ruled lines to write on.
    g.strokeStyle = 'rgba(90,60,30,.28)'; g.lineWidth = 1.5;
    var lines = [470, 540, 600, 660, 720];
    lines.forEach(function (ly) { g.beginPath(); g.moveTo(x, ly); g.lineTo(x + w, ly); g.stroke(); });
    var ink = '#2b2a4a';
    g.fillStyle = ink;
    var fit = function (text, size, weight, y, col) {
      var s = size;
      do { g.font = (weight || '') + ' ' + s + 'px ' + SC_HAND; s -= 2; } while (g.measureText(text).width > w && s > 14);
      g.fillStyle = col || ink;
      g.fillText(text, x + 4, y - 9);
    };
    fit(String(D.where), 44, '700', lines[0]);
    fit(D.what + (D.mod ? ' \u00b7 ' + modName : ''), 26, '', lines[1]);
    fit(String(D.res), 34, '700', lines[2], D.won ? '#1f5a2a' : '#7a2a1c');
    fit('against ' + D.foe, 26, '', lines[3]);
    if (D.streak) fit('Challenge streak: ' + streakText(D.streak), 26, '', lines[4]);
    else if (D.sub) { g.font = '18px ' + SC_TYPE; g.fillStyle = 'rgba(60,40,25,.7)'; g.fillText(D.sub, x + 4, lines[4] - 10, w); }
    // Medals in a row, ribbons up.
    medals.forEach(function (im, i) {
      if (!im) return;
      var mx = x + 6 + i * 86, my = 748;
      g.save();
      g.shadowColor = 'rgba(40,25,10,.35)'; g.shadowBlur = 5; g.shadowOffsetY = 3;
      g.drawImage(im, mx, my, 60, 84);
      g.restore();
      g.font = '600 13px ' + SC_TYPE; g.fillStyle = '#4a3420'; g.textAlign = 'center';
      g.fillText(MEDALS[keys[i]].name, mx + 30, my + 102, 84);
      g.textAlign = 'left';
    });
    // Along the bottom edge.
    g.font = '600 16px ' + SC_TYPE; g.fillStyle = 'rgba(70,45,25,.6)';
    g.fillText('SALVAGE BASIN \u00b7 FIELD POSTCARD', 80, 930);
    g.textAlign = 'right';
    g.fillText(String(D.day), SC_W - 80, 930);
    g.restore();
  }
  function saveCanvas(c, name, done) {
    c.toBlob(function (b) {
      if (!b) { toast('Could not make the card', 'info'); return; }
      var a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      if (done) done();
    }, 'image/png');
    Sfx.play('ui');
  }
  function saveShareCard(btn) {
    var D = cardData();
    drawCard(D).then(function (c) {
      if (!c) return;
      saveCanvas(c, cardFile(D), function () {
        if (btn && btn.isConnected) {
          btn.textContent = 'Card saved';
          setTimeout(function () { if (btn.isConnected) btn.textContent = 'Save card'; }, 2000);
        }
      });
    });
  }
  // Scores or Timeline on the end card (the timeline is built the
  // first time it is asked for).
  function ecView(card, cols, v) {
    Array.prototype.forEach.call(card.querySelectorAll('.ec-tabs button'), function (tb) {
      tb.setAttribute('aria-selected', tb.dataset.v === v ? 'true' : 'false');
    });
    var tl = $('ec-timeline'), sc = $('ec-scores');
    if (!sc.hidden) sc.dataset.h = sc.offsetHeight;
    sc.hidden = v !== 'scores';
    tl.hidden = v !== 'timeline';
    // Same height as the table, so the card does not jump.
    if (v === 'timeline') {
      tl.style.height = Math.max(170, Math.min(300, +sc.dataset.h || 0)) + 'px';
      if (!tl.draw) buildTimeline(tl, cols); else tl.draw();
    }
    Sfx.play('ui');
  }
  function liveOver() {
    if ($('watching')) $('watching').remove();
    endStatus();
    setTimeout(endStatus, 0);
    setTimeout(endStatus, 600);
    syncFogMenu();
    if (!endSounded && rep && rep.end) {
      endSounded = true;
      Sfx.play(rep.end.winner === 1 ? 'victory' : 'defeat');
      try { journalWrite(); } catch (e) { if (window.console) console.warn('journal: ' + e.message); }
    }
    // The end card, after the last building has had time to fall.
    // Headless test browsers skip it (it would cover the map they
    // click on); RtsViewer.showEndCard() shows it for screenshots.
    if (!endCardShown && rep && rep.end && !navigator.webdriver && !/HeadlessChrome/.test(navigator.userAgent)) {
      endCardShown = true;
      setTimeout(showEndCard, 1800);
    }
    $('play').hidden = true;
    if ($('concede')) $('concede').hidden = true;
  }
  function togglePlay() {
    if (live) {
      if (rep && rep.end) return;
      setLivePaused(!livePaused);
      post(livePaused ? 'pause' : 'go');
      return;
    }
    if (!rep) return;
    var last = rep.frames[rep.frames.length - 1].tick;
    if (!playing && headTick >= last) headTick = rep.frames[0].tick;
    playing = !playing;
    $('play').textContent = playing ? 'Pause' : 'Play';
  }
  $('play').onclick = togglePlay;
  // Replays: the end card (stats and highlights) on demand.
  (function () {
    var b = el('button', { id: 'summary-btn', title: 'Match summary: results and highlights' }, 'Summary');
    b.hidden = true;
    b.onclick = function () { if (rep && rep.end && !$('endcard')) showEndCard(); };
    $('clock').insertAdjacentElement('afterend', b);
  })();
  $('speed').onchange = function () { speed = +$('speed').value; };
  $('scrub').oninput = function () { headTick = +$('scrub').value; };
  $('fog').onchange = function () { fogView = +$('fog').value; syncFogMenu(); };

  function tick(now) {
    var dt = lastTime ? Math.min(0.25, (now - lastTime) / 1000) : 0;
    lastTime = now;
    if (rep) {
      var last = rep.frames[rep.frames.length - 1].tick;
      var tps = rep.meta.tps || 20;
      if (live && !reel) {
        // Stay one frame behind the newest so there is something to
        // interpolate toward; catch up if far behind.
        var every = rep.meta.every || 2;
        headTick += dt * tps;
        if (headTick > last) headTick = last;
        if (headTick < last - 4 * every) headTick = last - every;
      } else if (playing) {
        headTick += dt * tps * speed;
        if (headTick >= last) {
          headTick = last;
          playing = false;
          $('play').textContent = 'Play';
          // A replay played through to its end: the summary card, once
          // per replay (not in test browsers; the Summary button anyway).
          if (rep.end && replayCardFor !== rep && !navigator.webdriver && !/HeadlessChrome/.test(navigator.userAgent)) {
            replayCardFor = rep;
            setTimeout(showEndCard, 1200);
          }
        }
      }
      updateHud();
      if (live) updateBuildPanel();
      ageToasts();
      ageGoal();
      updatePan(dt);
      updateTurn(dt);
      updateGlide(dt);
      updateReel();
      updateDirector(dt);
      updateBolt(dt);
      ambWait -= dt;
      if (ambWait <= 0 && Sfx.isOn() && Sfx.ambience) {
        ambWait = 0.25;
        var stormNow = stormTarget(), paused = live ? livePaused : !playing;
        Sfx.ambience({ wind: stormNow === 0.25 ? 1 : 0.3, storm: stormNow === 1 ? 1 : 0,
                       night: opts.day && lastTint && !paused ? lastTint.night : 0,
                       birds: !paused && !(rep && rep.end) && (!opts.day || !lastTint || lastTint.night < 0.15) ? 1 : 0 });
      }
      storyCues();
      soundHint();
      updateGroupsLabel();
      updateIdle();
      updateTip();
      observeFrames();
      logStorm();
      modChip();
      updateKills();
      rankCallouts();
    }
    animT += dt;
    drawDt = dt;
    watchSpeed(dt);
    fx.update(dt);
    if (rep && terrain) {
      fx.ambient((live || playing) ? dt * (live ? 1 : Math.min(speed, 4)) : 0, {
        on: opts.life, w: rep.w, h: rep.h, wind: 0.5,
        open: function (x, y) {
          var tx = Math.floor(x), ty = Math.floor(y);
          return tx >= 0 && ty >= 0 && tx < rep.w && ty < rep.h && rep.terrain[ty * rep.w + tx] === 0;
        }
      });
    }
    var t0 = performance.now();
    draw();
    perf.push(performance.now() - t0);
    drawPhotoFrame(false);
    playFxSounds();
    updateShake();
    requestAnimationFrame(tick);
  }
  // Draw times of the last 120 frames, ms (RtsViewer.perf()).
  var perf = { ms: [], push: function (v) { this.ms.push(v); if (this.ms.length > 120) this.ms.shift(); } };

  // Let fx.js see each step from one frame to the next, so it can show
  // hits, deaths and deliveries. A jump (scrubbing, a reload) resets
  // the effects instead of replaying a burst of old events.
  function observeFrames() {
    var fi = frameIndex();
    if (observedIdx < 0 || fi < observedIdx || fi - observedIdx > 8) {
      if (observedIdx >= 0 && fi !== observedIdx) fx.reset(true);
      observedIdx = fi;
      return;
    }
    var info = {
      kinds: rep.kinds, sub: sub(), team: team, roleOf: roleOf,
      nameOf: kindName, mine: function (e) { return live ? e.owner === 1 : (speed <= 4 && (!fogView || e.owner === fogView)); },
      see: null
    };
    for (var i = observedIdx; i < fi; i++) {
      var b = rep.frames[i + 1];
      info.see = function (e) { return canSee(b, fogView, e); };
      fx.observe(rep.frames[i], b, info);
      convertsIn(rep.frames[i], b);
    }
    observedIdx = fi;
  }
  // A group changing sides (M7's "do convert": folk joining you, or
  // taken by the raiders): a soft ring and dust on each one that you
  // can see, and per group (within 6 tiles) one line rising from under
  // the group, clear of the bark ("Field folk join us!"), a chime and,
  // live, a bark of thanks from one of them. Hook: RtsViewer.joins()
  // lists the last 10.
  var joins = [];
  // Rescue tally for the end card (M7): civilians that came over to
  // player 1, and those another side took. Live: the ledger counts it
  // frame by frame; a replay: one pass over its frames when asked.
  function newRescue() { return { joined: new Set(), taken: new Set() }; }
  function rescueStep(a, b, R) {
    b.ents.forEach(function (e) {
      var o = a.ents.get(e.id);
      if (o && o.owner !== e.owner && o.owner && e.owner && civil(o.owner)) (e.owner === 1 ? R.joined : R.taken).add(e.id);
    });
  }
  var rescueScan = { rep: null, R: null };
  function rescueTally() {
    if (rep.ledger) { ledgerFeed(); return rep.ledger.rescue; }
    if (rescueScan.rep !== rep) {
      var R = newRescue();
      for (var i = 1; i < rep.frames.length; i++) rescueStep(rep.frames[i - 1], rep.frames[i], R);
      rescueScan = { rep: rep, R: R };
    }
    return rescueScan.R;
  }
  // Folk that came over to side p and cannot work (p has no hall, as in
  // M7): { id: true }, else {}. They read "Field folk", not Salvagers,
  // and are never idle workers (Bill r5). The ledger lags a frame, so
  // the newest change is looked at directly too.
  function folkSet(p, i) {
    var set = {};
    if (!rep || !rep.frames.length) return set;
    if (i === undefined) i = rep.frames.length - 1;
    var fr = rep.frames[i];
    var hall = false;
    fr.ents.forEach(function (e) { if (e.owner === p && rep.kinds[e.kind] && rep.kinds[e.kind].key === 'hq') hall = true; });
    if (hall) return set;
    var civ = false;
    for (var q = 2; q <= (rep.meta.players || 0); q++) if (civil(q)) civ = true;
    if (!civ) return set;
    var R = rescueTally();
    (p === 1 ? R.joined : R.taken).forEach(function (id) { set[id] = true; });
    var a = i > 0 ? rep.frames[i - 1] : null;
    if (a) fr.ents.forEach(function (e) {
      var o = a.ents.get(e.id);
      if (e.owner === p && o && o.owner !== p && civil(o.owner)) set[e.id] = true;
    });
    return set;
  }
  function folkName() {
    for (var q = 2; q <= (rep.meta.players || 0); q++) if (civil(q)) return pName(q);
    return 'Field folk';
  }
  function convertsIn(a, b) {
    var S = sub(), groups = [];
    b.ents.forEach(function (e) {
      var o = a.ents.get(e.id);
      if (!o || o.owner === e.owner || !o.owner || !e.owner) return;
      if (!canSee(b, fogView, e) && !canSee(a, fogView, o)) return;
      var x = e.x / S, y = e.y / S, g = null;
      for (var i = 0; i < groups.length && !g; i++) {
        var q = groups[i];
        if (q.from === o.owner && q.to === e.owner && Math.abs(q.x / q.n - x) < 6 && Math.abs(q.y / q.n - y) < 6) g = q;
      }
      if (!g) groups.push(g = { from: o.owner, to: e.owner, x: 0, y: 0, n: 0, ymax: -1e9, ents: [] });
      g.x += x; g.y += y; g.n++; g.ents.push(e); g.ymax = Math.max(g.ymax, y);
      fx.ring(x, y, 0.8, e.owner === 1 ? '240,230,190' : '255,140,120', 0.9);
      fx.dust(x, y, 4, 0.5);
    });
    // A whole side turning (M9's Rust Gate) makes many groups at once:
    // words on the largest group of each kind of change only, one chime
    // and one bark per frame.
    var me = live ? 1 : fogView || 1, cued = false, said = {};
    groups.sort(function (p, q) { return q.n - p.n; });
    groups.forEach(function (g) {
      var x = g.x / g.n, y = g.y / g.n, mineNow = g.to === me, good = mineNow;
      var who = pName(g.from), unnamed = /^Player \d+$/.test(who), line;
      if (mineNow) line = unnamed ? (g.n > 1 ? g.n + ' join us!' : 'One joins us!') : who + (g.n > 1 ? ' join us!' : ' joins us!');
      else if (g.from === me) line = 'Lost to ' + pName(g.to) + '!';
      else if (civil(g.from)) line = 'Taken by ' + pName(g.to);
      else line = (unnamed ? 'They' : who) + ' side with ' + pName(g.to);
      if (!said[g.from + '>' + g.to]) fx.text(x, g.ymax + 0.9, line, good ? '#c8f0a0' : '#ff9b84', 2.6);
      said[g.from + '>' + g.to] = 1;
      joins.push({ from: g.from, to: g.to, n: g.n, t: b.tick, x: x, y: y, line: line });
      if (joins.length > 10) joins.shift();
      if (!cued && (live || (playing && speed <= 8))) cuePlay(good ? 'join' : 'taken', 0.85);
      if (!cued && live && g.to === 1) { barkAt = 0; barkFor(g.ents.filter(function (e) { return rep.kinds[e.kind].cat === 'u'; }), civil(g.from) ? 'join' : 'turn'); }
      cued = true;
    });
  }

  // Sounds for what fx saw, louder near the middle of the view and
  // panned left or right; things off screen are not heard.
  var shakeT = 0, shaking = false;
  var reduceMotion = motionPref();
  function updateShake() {
    if (shakeT > 0) {
      shakeT = Math.max(0, shakeT - drawDt);
      var amp = 6 * shakeT / 0.4;
      canvas.style.transform = 'translate(' + ((Math.random() - 0.5) * amp).toFixed(1) + 'px,' +
        ((Math.random() - 0.5) * amp).toFixed(1) + 'px)';
      shaking = true;
    } else if (shaking) { canvas.style.transform = ''; shaking = false; }
  }
  // Story cues (pass 16): sounds for what the story does, not what
  // fx saw. The caravan halting and pressing on (live and replays),
  // first light (the day cycle passing dawn, or a night map's dawn
  // ramp), and in live play the raiders' horn, a new story line and an
  // objective done or failed (RTS_LOCAL.storyLog and .objectives). A
  // jump in a replay, a pause or fast play resyncs without a sound.
  // RtsViewer.cues() lists what was cued (tests; Sfx may be off).
  var cue = { tick: -1, halted: null, ph: -1, log: -1, objs: null, heard: [] };
  function cuePlay(name, gain) {
    cue.heard.push(name);
    if (cue.heard.length > 40) cue.heard.shift();
    Sfx.play(name, gain === undefined ? 0.9 : gain);
  }
  function storyCues() {
    if (!rep || !rep.frames.length) return;
    var t = Math.floor(headTick), tps = rep.meta.tps || 20, L = window.RTS_LOCAL;
    var go = cue.tick >= 0 && t >= cue.tick && (live ? !livePaused : playing && speed <= 8 && t - cue.tick < 3 * tps) &&
      !(rep.end && t > rep.end.tick + tps);
    cue.tick = t;
    // Fords: the tide turning, and the 20 s warning starting.
    updateFordChip();
    updateZoneChip();
    placeToasts();
    var fds = fordsNow(), fl = {}, fw = {};
    (fds || []).forEach(function (f) {
      fl[f.id] = !!f.flooded;
      if (go && cue.fl && cue.fl[f.id] !== undefined && cue.fl[f.id] !== fl[f.id]) cuePlay(fl[f.id] ? 'tideRise' : 'tideFall');
      var left = f.nextTick > 0 ? (f.nextTick - t) / tps : -1;
      fw[f.id] = !f.flooded && left >= 0 && left <= FORD_WARN;
      if (go && fw[f.id] && cue.fw && cue.fw[f.id] === false) cuePlay('tideWarn');
    });
    cue.fl = fl; cue.fw = fw;
    var c = convoyNow(), h = !!(c && c.halted);
    if (go && cue.halted !== null && h !== cue.halted) cuePlay(h ? 'halt' : 'pressOn');
    cue.halted = h;
    var ph = (lightTick(t) % 9600) / 9600;
    if (go && opts.day && cue.ph >= 0 && cue.ph < 0.93 && ph >= 0.93 && ph - cue.ph < 0.1) cuePlay('dawn', 0.8);
    cue.ph = ph;
    if (!live || !L) return;
    var log = Array.isArray(L.storyLog) ? L.storyLog : [];
    if (cue.log >= 0 && log.length > cue.log) {
      var fresh = log.slice(cue.log).join(' ');
      // "A horn from the ledge!", "sounding the war horns"; not the
      // runner's "they will sound the horn", nor "No horn sounds".
      if (/\bA horn\b|\bwar horns?\b/.test(fresh)) cuePlay('hornCall', 1);
      else cuePlay('storyMsg', 0.7);
      if (/\braiders? (at|on|near) our\b/i.test(fresh)) raidAlert();
    }
    cue.log = log.length;
    var objs = Array.isArray(L.objectives) ? L.objectives : [], now = {};
    objs.forEach(function (o) {
      now[o.id] = o.state;
      if (cue.objs && cue.objs[o.id] === 0 && o.state === 1) cuePlay('objDone');
      if (cue.objs && cue.objs[o.id] === 0 && o.state === 2) cuePlay('objFail');
    });
    cue.objs = now;
  }
  // Sound starts off (no autoplay), so a first-time player may never
  // know there is any (Bill 4): once, 4 s into the first live match,
  // while the choice has never been made, a toast says how to turn it
  // on. Remembered in localStorage rts.soundHint.
  var soundHinted = false;
  function soundHint() {
    if (soundHinted || !live || titleOpen || introOpen || livePaused || !rep || rep.end) return;
    if (headTick - rep.frames[0].tick < 4 * (rep.meta.tps || 20)) return;
    soundHinted = true;
    try {
      if (localStorage.getItem('rts.sound') !== null || localStorage.getItem('rts.soundHint')) return;
      localStorage.setItem('rts.soundHint', '1');
    } catch (e) { return; }
    if (Sfx.isOn()) return;
    toast('This game has sound: press M, or the speaker button at the top, to turn it on.', 'info');
    var t = toastList[toastList.length - 1];
    if (t) t.until = Date.now() + 9000;
  }
  var sndCap = {}, SND_GAP = { gather: 1.5, deliver: 2 };
  function playFxSounds() {
    var ev = fx.events;
    if (!ev.length) return;
    // A building falling on screen shakes the view a little.
    if ((live || playing) && speed <= 8 && !reduceMotion) {
      ev.forEach(function (e) {
        if (e.type !== 'collapse') return;
        var p = proj.toScreen(e.x, e.y, 0);
        if (p.x < 0 || p.y < 0 || p.x > canvas.width || p.y > canvas.height) return;
        shakeT = Math.max(shakeT, 0.4);
      });
    }
    if (Sfx.isOn() && (live || playing) && speed <= 8) {
      var nowS = performance.now() / 1000;
      ev.forEach(function (e) {
        // Gather and drop-off ticks, the most frequent sounds (Bill 4-7:
        // 100-200 a minute with 12 workers), share a rate cap: about
        // 40 gathers and 30 drop-offs a minute at most, on screen only.
        var cap = /^gather/.test(e.type) ? 'gather' : e.type === 'deliver' ? 'deliver' : '';
        if (cap && nowS - (sndCap[cap] || 0) < SND_GAP[cap]) return;
        var p = proj.toScreen(e.x, e.y, 0);
        var mx = canvas.width * 0.15, my = canvas.height * 0.15;
        if (p.x < -mx || p.y < -my || p.x > canvas.width + mx || p.y > canvas.height + my) return;
        var pan = (p.x / canvas.width) * 2 - 1;
        var gain = 0.35 + 0.65 * Math.min(1, (cam.zoom - 1) / 2 + 0.35);
        if (cap) sndCap[cap] = nowS;
        Sfx.play(e.type, gain, pan * 0.7);
      });
    }
    ev.length = 0;
  }

  // Help is folded away (round 3, Peggy N7: it made the side panel
  // scroll and cut off its bottom at 1400 x 860). Open or closed is
  // remembered.
  var helpBox = $('help-box');
  try { helpBox.open = localStorage.getItem('rts.helpOpen') === '1'; } catch (e) { /* no storage */ }
  helpBox.addEventListener('toggle', function () {
    try { localStorage.setItem('rts.helpOpen', helpBox.open ? '1' : '0'); } catch (e) { /* no storage */ }
  });
  $('help').innerHTML = window.RTS_LIVE
    ? '<b>Goal:</b> destroy every enemy unit and building.<br>Hover over anything on the map for its name.<br><b>Play:</b> left-click or drag to select your units; right-click ground to move, a resource to gather, an enemy to attack, your unfinished building to help build. Shift queues. S stops. A then left-click the ground attack-moves: they walk there and fight whatever they meet on the way (Esc or right-click cancels). "." or the Idle button picks the next idle worker; "," selects your whole army. Double-click a unit for all of its kind on screen. Click again on a crowd for the next unit in it. Wheel or +/- zooms; arrow keys, the middle mouse button, the screen edges or the minimap move around; H goes home. Q W E R T: the Train or Build buttons (the letter is on each button). Ctrl+1-9 (or Alt+1-9) stores the selection as a group, Shift+number adds to it, the number selects it, twice looks at it. With a building selected, right-click sets its rally point. With a worker selected, pick a building on the right and click to place it. Select a building to train units. <b>Ending:</b> with "End it when they&rsquo;re beaten" on (the title, under Opponent), a beaten computer player makes a last stand, then concedes (skirmish and random maps); off, you find the stragglers. <b>View:</b> V tilts the board, [ and ] turn it; Alt+drag (or Shift+middle-drag) swings the camera around freely, Alt+wheel turns. P is photo mode.'
    : 'Hover over anything on the map for its name.<br><b>Keys:</b> space plays or pauses. Click to select; shift-click adds. Fog shows what one player could see. Wheel or +/- zooms; arrow keys, the middle mouse button or the minimap move around. <b>View:</b> V tilts the board, [ and ] turn it; Alt+drag (or Shift+middle-drag) swings the camera around freely, Alt+wheel turns. P is photo mode.';

  // ---------------------------------------------------------- view tools
  // Top bar, right side: a speaker button (sound, off by default) and a
  // View menu (daylight, tilt view, turning the board). Each choice is
  // remembered. (Hank: the separate buttons crowded the bar.)
  var SPEAKER = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2 6h3l4-3v10l-4-3H2z" fill="currentColor"/>' +
    '<path class="waves" d="M11 5.5q1.6 2.5 0 5M12.8 3.8q3 4.2 0 8.4" stroke="currentColor" fill="none" stroke-width="1.3"/>' +
    '<path class="cross" d="M11 6l4 4M15 6l-4 4" stroke="currentColor" stroke-width="1.4"/></svg>';
  function el(tag, attrs, html) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    if (html !== undefined) e.innerHTML = html;
    return e;
  }
  function soundLabel() {
    var b = $('sound-btn');
    if (!b) return;
    b.classList.toggle('on', Sfx.isOn());
    b.classList.toggle('muted', !Sfx.isOn());
    b.title = (Sfx.isOn() ? 'Sound is on' : 'Sound is off') + ' (M). Off by default.';
    b.setAttribute('aria-pressed', Sfx.isOn() ? 'true' : 'false');
    if ($('title-sound')) $('title-sound').textContent = Sfx.isOn() ? 'Sound: on' : 'Sound: off';
  }
  function toggleSound() { Sfx.setOn(!Sfx.isOn()); soundLabel(); }
  function toggleDay() {
    opts.day = !opts.day;
    try { localStorage.setItem('rts.day', opts.day ? '1' : '0'); } catch (e) { /* */ }
    viewMenuState();
  }
  function toggleLife() {
    opts.life = !opts.life;
    try { localStorage.setItem('rts.life', opts.life ? '1' : '0'); } catch (e) { /* */ }
    viewMenuState();
  }
  function setTextSize(n) {
    opts.text = n;
    opts.big = n > 1;
    try { localStorage.setItem('rts.text', String(n)); localStorage.setItem('rts.big', opts.big ? '1' : '0'); } catch (e) { /* */ }
    applyTeamColours();
    resize();
  }
  // The View menu's Reduce motion: an explicit choice, kept; a choice
  // that matches the system again goes back to following it.
  function setMotion(on) {
    var sys = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
    opts.motion = on === sys ? 'auto' : on ? 'on' : 'off';
    try { localStorage.setItem('rts.motion', opts.motion); } catch (e) { /* */ }
    reduceMotion = motionPref();
    if (reduceMotion) { shakeT = 0; bolt.t = -1; }
    document.documentElement.classList.toggle('calm-ui', reduceMotion);
  }
  function viewMenuState() {
    if ($('life-btn')) $('life-btn').setAttribute('aria-checked', opts.life ? 'true' : 'false');
    if ($('dir-btn')) $('dir-btn').setAttribute('aria-checked', director ? 'true' : 'false');
    if ($('day-btn')) $('day-btn').setAttribute('aria-checked', opts.day ? 'true' : 'false');
    if ($('tilt-btn')) $('tilt-btn').setAttribute('aria-checked', opts.tilt && !leavingTilt ? 'true' : 'false');
    var preset = !opts.tilt || leavingTilt ? 'top' : cam.pitchTo === PITCH.low ? 'low' : 'tilted';
    Array.prototype.forEach.call(document.querySelectorAll('#view-menu .preset button'), function (b) {
      b.classList.toggle('on', b.dataset.p === preset);
    });
    if ($('fx-btn')) $('fx-btn').setAttribute('aria-checked', lowFx() ? 'true' : 'false');
    if ($('cb-btn')) $('cb-btn').setAttribute('aria-checked', opts.cb ? 'true' : 'false');
    if ($('motion-btn')) $('motion-btn').setAttribute('aria-checked', reduceMotion ? 'true' : 'false');
    Array.prototype.forEach.call(document.querySelectorAll('#view-menu .textsize button'), function (b) {
      b.classList.toggle('on', +b.dataset.t === opts.text);
      b.setAttribute('aria-pressed', +b.dataset.t === opts.text ? 'true' : 'false');
    });
    if ($('view-btn')) $('view-btn').classList.toggle('on', opts.tilt);
  }
  function initViewTools() {
    var box = $('view-tools');
    var sb = el('button', { id: 'sound-btn', 'class': 'tool icon' }, SPEAKER);
    sb.onclick = function () { toggleSound(); sb.blur(); };
    box.appendChild(sb);
    soundLabel();
    var vb = el('button', { id: 'view-btn', 'class': 'tool', 'aria-haspopup': 'true', title: 'View options' }, 'View &#x25BE;');
    var menu = el('div', { id: 'view-menu', role: 'menu' });
    menu.hidden = true;
    var item = function (id, text, key, fn) {
      var b = el('button', { id: id, role: 'menuitemcheckbox', 'class': 'mi' },
                 '<span class="box"></span>' + text + '<kbd>' + key + '</kbd>');
      b.onclick = function (ev) { ev.stopPropagation(); fn(); viewMenuState(); };
      menu.appendChild(b);
      return b;
    };
    item('day-btn', 'Day and night', 'N', toggleDay);
    item('tilt-btn', 'Tilt view (2.5D)', 'V', function () { setTilt(!opts.tilt); });
    item('life-btn', 'Wildlife and dust devils', 'L', toggleLife);
    item('dir-btn', 'Director camera', 'C', toggleDirector);
    item('fx-btn', 'Reduce effects (faster)', '', function () {
      opts.fx = lowFx() ? 'full' : 'low';
      try { localStorage.setItem('rts.fx', opts.fx); } catch (e) { /* */ }
    });
    item('cb-btn', 'Colour-blind team colours', '', function () {
      opts.cb = !opts.cb;
      try { localStorage.setItem('rts.cb', opts.cb ? '1' : '0'); } catch (e) { /* */ }
      applyTeamColours();
    });
    item('motion-btn', 'Reduce motion', '', function () { setMotion(!reduceMotion); });
    var ts = el('div', { 'class': 'turn preset textsize' }, '<span>Text size</span>');
    [[1, 'Normal'], [2, 'Large'], [3, 'Larger']].forEach(function (t) {
      var b = el('button', { 'data-t': t[0], title: t[1] + ' text in the panels, bars and cards' }, t[1]);
      b.onclick = function (ev) { ev.stopPropagation(); setTextSize(t[0]); viewMenuState(); };
      ts.appendChild(b);
    });
    menu.appendChild(ts);
    var pb = el('button', { id: 'photo-btn', role: 'menuitem', 'class': 'mi' }, '<span class="box cam"></span>Photo mode<kbd>P</kbd>');
    pb.onclick = function (ev) { ev.stopPropagation(); menu.hidden = true; togglePhoto(); };
    menu.appendChild(pb);
    var pre = el('div', { 'class': 'turn preset' }, '<span>Camera</span>');
    [['top', 'Overhead'], ['tilted', 'Tilted'], ['low', 'Low']].forEach(function (p) {
      var b = el('button', { 'data-p': p[0], title: p[1] + ' view' }, p[1]);
      b.onclick = function (ev) { ev.stopPropagation(); cameraPreset(p[0]); viewMenuState(); };
      pre.appendChild(b);
    });
    menu.appendChild(pre);
    var turn = el('div', { 'class': 'turn' }, '<span>Turn the board</span>');
    [['turn-l', '&#x27F2;', -1, '['], ['turn-r', '&#x27F3;', 1, ']']].forEach(function (t) {
      var b = el('button', { id: t[0], title: 'Turn ' + (t[2] < 0 ? 'left' : 'right') + ' (' + t[3] + ')' }, t[1]);
      b.onclick = function (ev) { ev.stopPropagation(); turnBy(t[2]); viewMenuState(); };
      turn.appendChild(b);
    });
    menu.appendChild(turn);
    vb.onclick = function (ev) { ev.stopPropagation(); menu.hidden = !menu.hidden; vb.blur(); };
    document.addEventListener('click', function (ev) { if (!menu.contains(ev.target)) menu.hidden = true; });
    // Esc closes the menu (Bill CHECK 17) and does nothing else: the
    // capture phase runs before the map's own Esc (deselect).
    window.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape' || menu.hidden) return;
      menu.hidden = true;
      ev.stopPropagation();
      ev.preventDefault();
    }, true);
    box.appendChild(vb);
    box.appendChild(menu);
    viewMenuState();
  }
  // ------------------------------------------------------- photo mode
  // For screenshots worth keeping: every panel and message steps
  // aside, the match holds still (live: paused; it resumes on leaving
  // if it was running), and a small bar gives a rule-of-thirds grid, a
  // time-of-day slider, an optional film border, and Save picture (the
  // map as a PNG, framing included). Pan, zoom, tilt and turn as usual.
  var photo = null;
  function togglePhoto() {
    if (!rep) return;
    if (photo) { leavePhoto(); return; }
    var film = 0;
    try { film = Math.max(0, Math.min(FILMS.length - 1, Math.floor(+localStorage.getItem('rts.film')) || 0)); } catch (e) { /* */ }
    photo = { wasPaused: live ? livePaused : !playing, grid: false, border: false, phase: phaseTest, film: film, mini: false };
    if (live && !livePaused) { post('pause'); setLivePaused(true); }
    if (!live && playing) togglePlay();
    document.body.classList.add('photo');
    var dayNow = Fx.dayTint(lightTick(Math.floor(headTick))).phase;
    var bar = el('div', { id: 'photo-bar' },
      '<b>Photo mode</b>' +
      '<label title="Time of day">Light <input type="range" id="photo-light" min="0" max="1000" value="' + Math.round(dayNow * 1000) + '"></label>' +
      '<label title="Film: how the picture is developed">Film <select id="photo-film">' +
        FILMS.map(function (f, i) { return '<option value="' + i + '">' + f.name + '</option>'; }).join('') + '</select></label>' +
      '<button id="photo-mini" title="Miniature: a tilt-shift blur above and below a sharp band">Miniature</button>' +
      '<button id="photo-grid" title="Rule-of-thirds grid (not saved)">Grid</button>' +
      '<button id="photo-border" title="A film border, saved with the picture">Border</button>' +
      '<button id="photo-save" class="primary">Save picture</button>' +
      '<button id="photo-roll" title="This session\'s pictures: a contact sheet">Roll <span>' + rollLoad().length + '</span></button>' +
      '<button id="photo-exit" title="Leave photo mode (P or Esc)">Done</button>');
    document.body.appendChild(bar);
    $('photo-light').oninput = function () { phaseTest = +this.value / 1000; if (!opts.day) { opts.day = true; viewMenuState(); } };
    $('photo-grid').onclick = function () { photo.grid = !photo.grid; this.classList.toggle('on', photo.grid); };
    $('photo-film').value = String(photo.film);
    $('photo-film').onchange = function () { photo.film = +this.value; try { localStorage.setItem('rts.film', this.value); } catch (e) { /* */ } };
    $('photo-mini').onclick = function () { photo.mini = !photo.mini; this.classList.toggle('on', photo.mini); };
    $('photo-border').onclick = function () { photo.border = !photo.border; this.classList.toggle('on', photo.border); };
    $('photo-save').onclick = savePhoto;
    $('photo-roll').onclick = function () { if ($('photo-sheet')) closeRoll(); else openRoll(); };
    $('photo-exit').onclick = leavePhoto;
    resize();
  }
  function leavePhoto() {
    if (!photo) return;
    var p = photo;
    photo = null;
    phaseTest = p.phase;
    document.body.classList.remove('photo');
    if ($('photo-bar')) $('photo-bar').remove();
    closeRoll();
    if (live && !p.wasPaused && !(rep && rep.end)) { post('go'); setLivePaused(false); }
    if (!live && !p.wasPaused) togglePlay();
    resize();
  }
  // Drawn over the map in photo mode: the film border (saved) and the
  // grid (screen only: the PNG is taken from a frame drawn without it).
  // Film looks for photo mode: CSS filters on a copy of the frame, a
  // vignette, and grain for the old stocks. Names are generic, not
  // any maker's film.
  var FILMS = [
    { name: 'Natural' },
    { name: 'Warm slide', f: 'sepia(0.22) saturate(1.3) contrast(1.07) brightness(1.03)', vig: 0.28 },
    { name: 'Vivid', f: 'saturate(1.6) contrast(1.14)', vig: 0.2 },
    { name: 'Faded print', f: 'contrast(0.84) saturate(0.68) brightness(1.08) sepia(0.18)', vig: 0.18, lift: 0.07, grain: 0.1 },
    { name: 'Silver', f: 'grayscale(1) contrast(1.22) brightness(1.03)', vig: 0.35, grain: 0.14 },
    { name: 'Cyanotype', f: 'grayscale(1) sepia(1) hue-rotate(170deg) saturate(1.6) brightness(0.95) contrast(1.1)', vig: 0.3 }
  ];
  var lookCanvas = null, grainCanvas = null;
  function drawLook() {
    var F = FILMS[photo.film] || FILMS[0];
    if (!F.f && !photo.mini) return;
    var W = canvas.width, H = canvas.height;
    if (!lookCanvas) lookCanvas = document.createElement('canvas');
    if (lookCanvas.width !== W || lookCanvas.height !== H) { lookCanvas.width = W; lookCanvas.height = H; }
    var g = lookCanvas.getContext('2d');
    g.clearRect(0, 0, W, H);
    g.drawImage(canvas, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (F.f) { ctx.filter = F.f; ctx.drawImage(lookCanvas, 0, 0); ctx.filter = 'none'; }
    if (photo.mini) {
      // Tilt-shift: a sharp band through the middle third, then bands
      // blurred more and more toward the top and bottom edges.
      if (F.f) { g.clearRect(0, 0, W, H); g.drawImage(canvas, 0, 0); }
      var d = view.dpr, steps = [[0.4, 0.7], [0.37, 1.4], [0.33, 2.2], [0.28, 3.2], [0.22, 4.4], [0.15, 6], [0.08, 8]];
      steps.forEach(function (st) {
        var band = H * st[0];
        ctx.filter = 'blur(' + (st[1] * d) + 'px)';
        ctx.save(); ctx.beginPath(); ctx.rect(0, 0, W, band); ctx.rect(0, H - band, W, band); ctx.clip();
        ctx.drawImage(lookCanvas, 0, 0);
        ctx.restore();
      });
      ctx.filter = 'none';
    }
    if (F.lift) { ctx.fillStyle = 'rgba(255,244,226,' + F.lift + ')'; ctx.fillRect(0, 0, W, H); }
    if (F.vig) {
      var vg = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.35, W / 2, H / 2, Math.hypot(W, H) / 2);
      vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,' + F.vig + ')');
      ctx.fillStyle = vg; ctx.fillRect(0, 0, W, H);
    }
    if (F.grain) {
      if (!grainCanvas) {
        grainCanvas = document.createElement('canvas');
        grainCanvas.width = grainCanvas.height = 160;
        var gg = grainCanvas.getContext('2d'), im = gg.createImageData(160, 160), R = 99;
        for (var i = 0; i < im.data.length; i += 4) {
          R = (R * 1103515245 + 12345) & 0x7fffffff;
          var v = (R >> 8) & 255;
          im.data[i] = im.data[i + 1] = im.data[i + 2] = v; im.data[i + 3] = 255;
        }
        gg.putImageData(im, 0, 0);
      }
      ctx.globalAlpha = F.grain;
      ctx.globalCompositeOperation = 'overlay';
      var pat = ctx.createPattern(grainCanvas, 'repeat'), ox = Math.floor(animT * 37) % 160, oy = Math.floor(animT * 53) % 160;
      ctx.translate(-ox, -oy);
      ctx.fillStyle = pat; ctx.fillRect(ox, oy, W, H);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
    }
  }
  function drawPhotoFrame(forSave) {
    if (!photo || photo.snap) return;
    var W = canvas.width, H = canvas.height, d = view.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    drawLook();
    if (photo.border) {
      var bw = Math.round(Math.min(W, H) * 0.035);
      ctx.fillStyle = '#16100b';
      ctx.fillRect(0, 0, W, bw); ctx.fillRect(0, H - bw, W, bw);
      ctx.fillRect(0, 0, bw, H); ctx.fillRect(W - bw, 0, bw, H);
      ctx.strokeStyle = 'rgba(240,200,120,.55)';
      ctx.lineWidth = Math.max(1, d);
      ctx.strokeRect(bw + 0.5, bw + 0.5, W - 2 * bw - 1, H - 2 * bw - 1);
      ctx.font = Math.round(bw * 0.42) + 'px Bahnschrift, "Segoe UI", sans-serif';
      ctx.fillStyle = 'rgba(240,200,120,.75)';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      var pn = placeName(rep.meta.map);
      ctx.fillText('SALVAGE BASIN' + (pn ? '  \u00b7  ' + pn.name.toUpperCase() : ''), bw * 1.2, H - bw / 2);
      ctx.textAlign = 'right';
      ctx.fillText(fmtTime(Math.floor(headTick)), W - bw * 1.2, H - bw / 2);
    }
    if (photo.grid && !forSave) {
      ctx.strokeStyle = 'rgba(255,240,210,.35)';
      ctx.lineWidth = Math.max(1, d);
      ctx.beginPath();
      [1, 2].forEach(function (i) {
        ctx.moveTo(W * i / 3, 0); ctx.lineTo(W * i / 3, H);
        ctx.moveTo(0, H * i / 3); ctx.lineTo(W, H * i / 3);
      });
      ctx.stroke();
    }
  }
  function savePhoto() {
    // One clean frame (no grid, no hover, no selection marks), then the
    // canvas as a PNG.
    var keepSel = selected, keepIn = mouse.in;
    selected = []; mouse.in = false;
    draw();
    drawPhotoFrame(true);
    selected = keepSel; mouse.in = keepIn;
    rollAdd();
    var name = 'salvage-basin-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.png';
    canvas.toBlob(function (b) {
      if (!b) { toast('Could not make the picture', 'info'); return; }
      var a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      Sfx.play('ui');
    }, 'image/png');
  }

  // ------------------------------------------------ the roll (contact sheet)
  // Every picture saved in photo mode this session is kept as a small
  // JPEG in sessionStorage (it survives New match, which reloads the
  // page, and goes when the tab closes). Roll opens the strip: click a
  // frame to ring it in grease pencil as a keeper, Sheet lays them all
  // out as one contact sheet (film strips with sprocket holes and edge
  // numbers on a paper print) to save as a PNG.
  var ROLL_KEY = 'rts.roll', ROLL_MAX = 12, ROLL_W = 480;
  var rollMem = null;
  function rollLoad() {
    if (rollMem) return rollMem;
    rollMem = [];
    try { rollMem = JSON.parse(sessionStorage.getItem(ROLL_KEY) || '[]') || []; } catch (e) { rollMem = []; }
    return rollMem;
  }
  function rollStore() {
    var r = rollLoad();
    for (;;) {
      try { sessionStorage.setItem(ROLL_KEY, JSON.stringify(r)); return; } catch (e) {
        if (r.length <= 1) return;  // too big even alone: keep it in memory only
        r.shift();
      }
    }
  }
  function rollAdd() {
    var W = canvas.width, H = canvas.height;
    if (!W || !H) return;
    var c = document.createElement('canvas');
    c.width = ROLL_W; c.height = Math.max(1, Math.round(ROLL_W * H / W));
    var g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(canvas, 0, 0, c.width, c.height);
    var pn = rep && placeName(rep.meta.map);
    var r = rollLoad();
    r.push({ src: c.toDataURL('image/jpeg', 0.86), place: pn ? pn.name : mapTitle(), t: fmtTime(Math.floor(headTick)),
      film: (FILMS[photo && photo.film] || FILMS[0]).name, keep: false, at: Date.now() });
    while (r.length > ROLL_MAX) r.shift();
    rollStore();
    if ($('photo-roll')) {
      var b = $('photo-roll');
      b.querySelector('span').textContent = r.length;
      b.classList.remove('wind'); void b.offsetWidth; b.classList.add('wind');
    }
    if ($('photo-sheet')) openRoll();
  }
  function mapTitle() {
    var m = rep && String(rep.meta.map || '');
    m = m && m.replace(/^.*[\\/]/, '').replace(/\.\w+$/, '').replace(/[_-]+/g, ' ');
    return m ? m.charAt(0).toUpperCase() + m.slice(1) : 'Salvage Basin';
  }
  function closeRoll() {
    if ($('photo-sheet')) $('photo-sheet').remove();
    if ($('ps-print')) $('ps-print').remove();
    if ($('photo-roll')) $('photo-roll').classList.remove('on');
  }
  function openRoll() {
    if ($('photo-sheet')) $('photo-sheet').remove();
    var r = rollLoad();
    var frames = r.map(function (f, i) {
      return '<button class="ps-frame' + (f.keep ? ' keeper' : '') + '" data-i="' + i + '" title="Ring it as a keeper (click again to rub it out)">' +
        '<span class="ps-num">' + (i + 1) + 'A</span><img alt="" src="' + f.src + '">' +
        '<span class="ps-cap"><b>' + esc(f.place) + '</b><i>' + esc(f.t) + ' · ' + esc(f.film) + '</i></span></button>';
    }).join('');
    var p = el('div', { id: 'photo-sheet', role: 'dialog', 'aria-label': 'The roll: pictures saved this session' },
      '<div class="ps-head"><b>The roll</b><small>' + (r.length ? r.length + ' of ' + ROLL_MAX + ' frames · click a frame to ring a keeper' :
        'Empty. Every Save picture adds a frame here.') + '</small></div>' +
      (r.length ? '<div class="ps-strip">' + frames + '</div>' : '') +
      '<div class="ps-btns">' + (r.length ? '<button id="ps-sheet" class="primary">Contact sheet</button><button id="ps-clear">Clear roll</button>' : '') +
      '<button id="ps-close">Close</button></div>');
    document.body.appendChild(p);
    if ($('photo-roll')) $('photo-roll').classList.add('on');
    Array.prototype.forEach.call(p.querySelectorAll('.ps-frame'), function (b) {
      b.onclick = function () {
        var f = r[+b.getAttribute('data-i')];
        f.keep = !f.keep;
        b.classList.toggle('keeper', f.keep);
        rollStore();
        Sfx.play('ui');
      };
    });
    $('ps-close').onclick = closeRoll;
    if ($('ps-clear')) $('ps-clear').onclick = function () {
      r.length = 0; rollStore();
      if ($('photo-roll')) $('photo-roll').querySelector('span').textContent = '0';
      openRoll();
    };
    if ($('ps-sheet')) $('ps-sheet').onclick = showSheet;
  }
  // Load every frame, then paint the sheet; cb(canvas).
  function buildSheet(cb) {
    var r = rollLoad().slice(), left = r.length, imgs = [];
    if (!left) { cb(null); return; }
    r.forEach(function (f, i) {
      var im = new Image();
      im.onload = im.onerror = function () { imgs[i] = im; if (--left === 0) cb(paintSheet(r, imgs)); };
      im.src = f.src;
    });
  }
  function paintSheet(r, imgs) {
    var n = r.length, cols = n <= 3 ? n : n <= 4 ? 2 : n <= 9 ? 3 : 4, rows = Math.ceil(n / cols);
    var FW = 360, FH = 225, GAP = 14, EDGE = 34, M = 48, HEAD = 92, STRIP = FH + 2 * EDGE, SGAP = 22, FOOT = 46;
    var W = M * 2 + cols * FW + (cols - 1) * GAP + 2 * GAP, H = HEAD + rows * STRIP + (rows - 1) * SGAP + FOOT + M / 2;
    var c = document.createElement('canvas');
    c.width = W; c.height = H;
    var g = c.getContext('2d');
    // Paper: warm white with a faint tooth and a darker edge.
    g.fillStyle = '#efe7d8'; g.fillRect(0, 0, W, H);
    var R = 7;
    for (var k = 0; k < 2600; k++) {
      R = (R * 1103515245 + 12345) & 0x7fffffff;
      var x = R % W; R = (R * 1103515245 + 12345) & 0x7fffffff;
      g.fillStyle = (R & 1) ? 'rgba(120,96,64,.06)' : 'rgba(255,255,255,.25)';
      g.fillRect(x, R % H, 2, 1);
    }
    var vg = g.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.3, W / 2, H / 2, Math.hypot(W, H) / 2);
    vg.addColorStop(0, 'rgba(90,64,36,0)'); vg.addColorStop(1, 'rgba(90,64,36,.16)');
    g.fillStyle = vg; g.fillRect(0, 0, W, H);
    // Heading, in the hand of whoever printed it.
    g.fillStyle = '#2a1f16'; g.textBaseline = 'alphabetic'; g.textAlign = 'left';
    g.font = '600 30px Bahnschrift, "Segoe UI", sans-serif';
    g.fillText('SALVAGE BASIN', M, 52);
    var hw = g.measureText('SALVAGE BASIN').width;
    g.font = '400 18px Bahnschrift, "Segoe UI", sans-serif';
    g.fillStyle = '#6b5640';
    g.fillText('CONTACT SHEET  ·  ' + n + (n === 1 ? ' FRAME' : ' FRAMES'), M + hw + 18, 52);
    g.textAlign = 'right';
    var d = new Date(r[r.length - 1].at || Date.now());
    g.fillText(d.toISOString().slice(0, 10), W - M, 52);
    g.fillStyle = 'rgba(42,31,22,.5)'; g.fillRect(M, 66, W - 2 * M, 1.5);
    // Strips.
    for (var row = 0; row < rows; row++) {
      var y0 = HEAD + row * (STRIP + SGAP), inRow = Math.min(cols, n - row * cols);
      var sw = inRow * FW + (inRow - 1) * GAP + 2 * GAP, sx = M;
      g.save();
      g.shadowColor = 'rgba(40,24,10,.35)'; g.shadowBlur = 8; g.shadowOffsetY = 3;
      g.fillStyle = '#17120d'; g.fillRect(sx, y0, sw, STRIP);
      g.restore();
      g.fillStyle = '#efe7d8';
      for (var hx = sx + 9; hx < sx + sw - 14; hx += 22) {
        roundRect(g, hx, y0 + 5, 12, 9, 2); roundRect(g, hx, y0 + STRIP - 14, 12, 9, 2);
      }
      for (var ci = 0; ci < inRow; ci++) {
        var i = row * cols + ci, f = r[i], im = imgs[i];
        var fx0 = sx + GAP + ci * (FW + GAP), fy0 = y0 + EDGE;
        g.fillStyle = '#050403'; g.fillRect(fx0, fy0, FW, FH);
        if (im && im.width) {
          var s = Math.max(FW / im.width, FH / im.height), dw = im.width * s, dh = im.height * s;
          g.save(); g.beginPath(); g.rect(fx0, fy0, FW, FH); g.clip();
          g.drawImage(im, fx0 + (FW - dw) / 2, fy0 + (FH - dh) / 2, dw, dh);
          g.restore();
        }
        // Edge print: frame number above, place and time below.
        g.font = '11px Consolas, monospace'; g.fillStyle = '#d98f3c'; g.textAlign = 'left'; g.textBaseline = 'middle';
        g.fillText('▸ ' + (i + 1) + 'A', fx0 + 2, y0 + 24);
        g.textAlign = 'right'; g.fillStyle = 'rgba(217,143,60,.55)';
        g.fillText('SALVAGE BASIN', fx0 + FW - 2, y0 + 24);
        g.textAlign = 'left'; g.fillStyle = 'rgba(240,214,166,.85)';
        g.fillText(clip(g, f.place + '  ·  ' + f.t + '  ·  ' + f.film, FW - 4), fx0 + 2, y0 + STRIP - 24);
        if (f.keep) greaseRing(g, fx0 + FW / 2, fy0 + FH / 2, FW / 2 + 5, FH / 2 + 8, i);
      }
    }
    // Footer note in pencil.
    var keepers = r.filter(function (f) { return f.keep; }).length;
    g.font = 'italic 15px "Segoe Print", "Comic Sans MS", cursive'; g.fillStyle = 'rgba(70,56,44,.8)';
    g.textAlign = 'left'; g.textBaseline = 'alphabetic';
    g.fillText(keepers ? keepers + (keepers === 1 ? ' keeper' : ' keepers') + ' ringed' : 'no keepers ringed yet', M, H - M / 2 - 4);
    return c;
  }
  function roundRect(g, x, y, w, h, rr) {
    g.beginPath();
    g.moveTo(x + rr, y); g.arcTo(x + w, y, x + w, y + h, rr); g.arcTo(x + w, y + h, x, y + h, rr);
    g.arcTo(x, y + h, x, y, rr); g.arcTo(x, y, x + w, y, rr); g.closePath(); g.fill();
  }
  function clip(g, s, w) {
    if (g.measureText(s).width <= w) return s;
    while (s.length > 1 && g.measureText(s + '…').width > w) s = s.slice(0, -1);
    return s + '…';
  }
  // A grease-pencil ring: two loose passes that do not quite close.
  function greaseRing(g, cx, cy, rx, ry, seed) {
    g.save();
    g.lineCap = 'round'; g.lineJoin = 'round';
    for (var pass = 0; pass < 2; pass++) {
      var a0 = -2.2 + pass * 0.35 + (seed % 3) * 0.2, len = Math.PI * 2 + 0.45, wob = 0.03 + pass * 0.015;
      g.strokeStyle = pass ? 'rgba(214,52,36,.55)' : 'rgba(214,52,36,.88)';
      g.lineWidth = pass ? 3 : 5;
      g.beginPath();
      for (var s = 0; s <= 64; s++) {
        var a = a0 + len * s / 64, wv = 1 + wob * Math.sin(a * 3 + seed + pass) + 0.02 * Math.sin(a * 7 + pass * 2);
        var x = cx + Math.cos(a) * rx * wv, y = cy + Math.sin(a) * ry * wv - 3 * Math.sin(a * 0.5);
        if (s) g.lineTo(x, y); else g.moveTo(x, y);
      }
      g.stroke();
    }
    g.restore();
  }
  function showSheet() {
    buildSheet(function (c) {
      if (!c) return;
      if ($('ps-print')) $('ps-print').remove();
      var o = el('div', { id: 'ps-print', role: 'dialog', 'aria-label': 'Contact sheet' },
        '<div class="pr-img"></div><div class="pr-btns"><button id="ps-save" class="primary">Save sheet</button>' +
        '<button id="ps-back">Back to the roll</button></div>');
      c.style.width = '100%'; c.style.height = 'auto';
      o.querySelector('.pr-img').appendChild(c);
      o.querySelector('.pr-img').style.maxWidth = 'min(100%, calc((100vh - 120px) * ' + (c.width / c.height).toFixed(3) + '))';
      document.body.appendChild(o);
      $('ps-back').onclick = function () { o.remove(); };
      $('ps-save').onclick = function () {
        c.toBlob(function (b) {
          if (!b) { toast('Could not make the sheet', 'info'); return; }
          var a = document.createElement('a');
          a.href = URL.createObjectURL(b);
          a.download = 'salvage-basin-contact-sheet-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.png';
          document.body.appendChild(a); a.click();
          setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
          Sfx.play('ui');
        }, 'image/png');
      };
    });
  }
  window.addEventListener('keydown', function (ev) {
    if (ev.target.tagName === 'INPUT' || ev.target.tagName === 'SELECT' || ev.ctrlKey || ev.altKey || ev.metaKey) return;
    if (titleOpen) return;
    if (ev.key === 'p' || ev.key === 'P') togglePhoto();
    if (photo && ev.key === 'Escape') { if ($('ps-print')) $('ps-print').remove(); else if ($('photo-sheet')) closeRoll(); else leavePhoto(); }
    if (ev.key === 'm' || ev.key === 'M') toggleSound();
    if (ev.key === 'n' || ev.key === 'N') toggleDay();
    if (ev.key === 'l' || ev.key === 'L') toggleLife();
    if (ev.key === 'c' || ev.key === 'C') toggleDirector();
    if (ev.key === 'v' || ev.key === 'V') { setTilt(!opts.tilt); viewMenuState(); }
    if (ev.key === '[') turnBy(-1);
    if (ev.key === ']') turnBy(1);
  });

  // --------------------------------------------------------- title screen
  // Live play opens on a title screen, once per browser tab (New match
  // and the Map menu reload the page and go straight in). The match
  // waits, paused, behind it. Choices: Skirmish (the hand-made map),
  // Random map (with a style), Tutorial (when the engine side offers
  // one: RTS_LOCAL.tutorials()), Replays (web build). Automated browsers
  // (navigator.webdriver, headless Chrome) and ?notitle skip it, and
  // ?title=1 forces it (screenshots); so the smoke tests drive
  // the match directly.
  var titleOpen = false;
  function wantTitle() {
    if (window.RTS_LIVE && /[?&]title=1/.test(location.search)) return true;  // screenshots
    if (!window.RTS_LIVE || navigator.webdriver || /HeadlessChrome/.test(navigator.userAgent) || /[?&]notitle\b/.test(location.search)) return false;
    if (/[?&]map=/.test(location.search)) return false;  // a shared map link: just play it
    try { if (sessionStorage.getItem('rts.titleSeen') === '1') return false; } catch (e) { /* */ }
    return true;
  }
  function showTitle() {
    titleOpen = true;
    var L = window.RTS_LOCAL || null;
    var all = L && typeof L.tutorials === 'function' ? (L.tutorials() || []) : [];
    // Lessons and campaign missions get a row each.
    var tuts = all.filter(function (m) { return !/^campaign/.test(m.id); });
    var camp = all.filter(function (m) { return /^campaign/.test(m.id); });
    var canStart = !!(L && typeof L.startMatch === 'function');
    var canRandom = canStart || !!(L && $('map-button'));
    var curMap = L ? (L.map || '') : '';
    var daily = null;
    try { daily = canStart && typeof L.dailyMap === 'function' ? L.dailyMap() : null; } catch (e) { daily = null; }
    var chal = canStart ? todayChallenge() : null;
    if (chal && !chal.mod) chal.mod = modOf(chal.spec);
    if (chal && !chal.mod) chal = null;
    // Opponent skill (Dale's RTS_LOCAL.ai: 1 easy, 2 normal, 3 hard).
    var hasAi = !!(L && L.ai !== undefined && canStart);
    var hasPlayers = !!(L && L.players !== undefined && canStart);
    var aiNow = hasAi ? (+L.ai || 2) : 2, aiPick = aiNow;
    // After a match has ended (an end card's Back to title), the same
    // choice starts it again instead of going back to the finished one.
    var over = !!(rep && rep.end);
    var hasMop = !!(L && L.mopUp !== undefined && canStart), mopNow = !!(L && L.mopUp), mopPick = mopNow;
    var t = el('div', { id: 'title', role: 'dialog', 'aria-label': 'Salvage Basin' });
    t.innerHTML =
      '<canvas id="title-bg"></canvas>' +
      '<div class="title-inner">' +
      '<h1>Salvage Basin</h1>' +
      '<p class="tag">Water is power. Scrap is everything else.</p>' +
      '<div class="title-menu">' +
      '<button id="title-skirmish" class="big">Skirmish<small>The hand-made basin, you against the computer' + forcedPlan() + '</small></button>' +
      (canRandom ? '<div class="row"><button id="title-random" class="big">Random map<small>A new basin every match</small></button>' +
        '<select id="title-style" title="Map style"><option value="any">Any style</option><option value="basin">Open basin</option>' +
        '<option value="canyon">Canyon</option><option value="lakes">Dry lakes</option></select>' +
        (hasPlayers ? '<select id="title-players" title="Players"><option value="2">1 rival</option>' +
          '<option value="3">3-way free-for-all</option><option value="4">4-way free-for-all</option></select>' : '') +
        '</div>' : '') +
      (daily || chal ? '<div class="row daily-row">' : '') +
      (daily ? '<button id="title-daily" class="big daily">Today\'s map' +
        (placeName(daily.spec) ? ':<span class="td-place" title="' + esc(placeName(daily.spec).name) + '">' + esc(placeName(daily.spec).name) + '</span>' : '') +
        '<small>' + (chal ? 'The same for everyone' : 'A new basin each day, the same for everyone') +
        (daily.date ? (chal ? '<span class="td-date">' : ' <span class="nowrap">&middot; ') + esc(String(daily.date)) + '</span>' : '') + '</small></button>' : '') +
      (chal ? '<button id="title-challenge" class="big"><img class="ch-icon" alt="" src="' + modIcon(chal.mod.id) + '"><span class="ch-kick">Daily challenge</span>' + esc(chal.mod.name) + '<small>' + esc(chal.mod.text) + '</small>' +
        '<small class="ch-rec">' + chTitleLine(chal) + '</small></button>' : '') +
      (daily || chal ? '</div>' : '') +
      (tuts.length ? '<div class="row"><button id="title-tutorial" class="big">Tutorial<small id="title-tut-blurb"></small></button>' +
        '<select id="title-mission" title="Lesson">' + tuts.map(function (m, i) {
          return '<option value="' + i + '">' + (m.done ? '✓ ' : '') + esc(m.title || m.id) + '</option>';
        }).join('') + '</select></div>' : '') +
      (camp.length ? '<div class="row"><button id="title-campaign" class="big">Campaign<small id="title-camp-blurb"></small></button>' +
        '<select id="title-cmission" title="Mission">' + camp.map(function (m, i) {
          // Grouped by story (value stays the index into camp).
          var a = arcOfMission(m.id), pa = i ? arcOfMission(camp[i - 1].id) : -1, o = '';
          if (a !== pa && ARCS[a]) o += (i && ARCS[pa] ? '</optgroup>' : '') + '<optgroup label="The ' + esc(ARCS[a].name) + '">';
          o += '<option value="' + i + '">' + (m.done ? '✓ ' : '') + esc(m.title || m.id) + '</option>';
          return o + (i === camp.length - 1 && ARCS[a] ? '</optgroup>' : '');
        }).join('') + '</select></div>' : '') +
      (camp.length && (arcDone(1) || arcDone(2)) ? '<div class="plaques">' + [1, 2].filter(function (a) { return arcDone(a); }).map(function (a) {
        return '<button id="title-camp' + (a === 1 ? '' : a) + '-done" class="camp-plaque" title="The end of the story, again">' +
          '<img alt="" src="' + medalIcon(a === 1 ? 'campaign' : 'campaign2') + '"><span>The ' + esc(ARCS[a].name) + ' complete<small>' +
          esc(ARCS[a].head) + '</small></span></button>';
      }).join('') + '</div>' : '') +
      (hasAi ? '<div class="row ai-pick" role="radiogroup" aria-label="Opponent"><span>Opponent</span>' +
        [[1, 'Easy'], [2, 'Normal'], [3, 'Hard']].map(function (a) {
          return '<button class="seg" role="radio" data-ai="' + a[0] + '">' + a[1] + '</button>';
        }).join('') + '</div>' : '') +
      // Mop-up (Dale): a beaten computer player concedes instead of
      // hiding its last units. Off by default; remembered by the engine.
      (hasMop ? '<div class="row mop-pick"><label title="A beaten computer player makes a last stand, then concedes, and the match ends (off: you find the stragglers). Skirmish and random maps.">' +
        '<input type="checkbox" id="title-mopup"' + (mopPick ? ' checked' : '') + '> End it when they\'re beaten</label></div>' : '') +
      '<div class="row small">' +
      (L ? '<a href="replays.html" id="title-replays">Watch replays</a>' : '') +
      '<button id="title-sound" class="link"></button>' +
      '<button id="title-journal" class="link">Journal</button>' +
      '<button id="title-help" class="link">How to play</button></div>' +
      '<div id="title-howto" hidden>' + esc('Gather Water, Scrap, Salt and Crops with your Salvagers; build a Lean-to for room and a Muster Yard for fighters; destroy every enemy unit and building.') +
      '<br>Left-click or drag selects. Right-click moves, gathers, attacks or builds. Q W E R T: the buttons on the right.</div>' +
      '</div></div>' +
      '<p id="title-tip" aria-live="off"></p>' +
      '<div class="title-foot">An original game in progress. Art drawn in code; sound synthesised.</div>';
    document.body.appendChild(t);
    soundLabel();
    if ($('title-players') && +L.players > 2) $('title-players').value = String(L.players);
    if (curMap && $('title-style')) {
      var m = /^random:(\w+):/.exec(curMap);
      if (m) $('title-style').value = m[1];
    }
    var aiOpt = function () { var o = hasAi ? { ai: aiPick } : {}; if (hasMop) o.mopUp = mopPick; return o; };
    if ($('title-mopup')) $('title-mopup').onchange = function () { mopPick = this.checked; Sfx.play('ui'); };
    var aiSegs = Array.prototype.slice.call(t.querySelectorAll('.ai-pick .seg'));
    var aiShow = function () {
      aiSegs.forEach(function (b) { b.setAttribute('aria-checked', +b.dataset.ai === aiPick ? 'true' : 'false'); });
      // Normal plays no plan (Peggy): no plan badge then.
      var pl = t.querySelector('#title-skirmish .plan');
      if (pl) pl.hidden = hasAi && aiPick === 2;
    };
    aiSegs.forEach(function (b) { b.onclick = function () { aiPick = +b.dataset.ai; aiShow(); Sfx.play('ui'); }; });
    aiShow();
    if ($('title-daily')) $('title-daily').onclick = function () {
      if (!over && curMap === daily.spec && (!hasAi || aiPick === aiNow) && mopPick === mopNow) { leaveTitle(true); return; }
      leaveTitle();
      if (L.startMatch(Object.assign({ kind: 'daily' }, aiOpt())) === false) leaveTitle(true);
    };
    if ($('title-challenge')) $('title-challenge').onclick = function () {
      if (!over && curMap === chal.spec && (!hasAi || aiPick === aiNow) && mopPick === mopNow) { leaveTitle(true); return; }
      leaveTitle();
      if (L.startMatch(Object.assign({ kind: 'challenge' }, aiOpt())) === false) leaveTitle(true);
    };
    $('title-skirmish').onclick = function () {
      if (canStart && ((hasAi && aiPick !== aiNow) || mopPick !== mopNow)) {
        leaveTitle();
        if (L.startMatch(Object.assign({ kind: 'skirmish' }, aiOpt())) === false) leaveTitle(true);
        return;
      }
      if ((curMap || over) && canStart) { leaveTitle(); if (L.startMatch({ kind: 'skirmish' }) === false) leaveTitle(true); return; }
      if (curMap && $('map-button')) {
        leaveTitle(true);
        $('map-button').click();
        var sk = document.querySelector('#map-menu input[value=skirmish]');
        if (sk) sk.checked = true;
        return;
      }
      leaveTitle(true);
    };
    if ($('title-random')) $('title-random').onclick = function () {
      var style = $('title-style').value;
      if (canStart) {
        leaveTitle();
        var np = hasPlayers ? +$('title-players').value : 2;
        L.startMatch(Object.assign({ kind: 'random', style: style, sym: 'any', seed: Math.floor(Math.random() * 1000000) },
          np > 2 ? { players: np } : {}, aiOpt()));
        return;
      }
      // Until RTS_LOCAL.startMatch exists: the Map menu does it.
      leaveTitle(true);
      $('map-button').click();
      var r = document.querySelector('#map-menu input[value=random]');
      if (r) r.checked = true;
      if ($('mm-style')) $('mm-style').value = style;
      if ($('mm-roll')) $('mm-roll').click();
    };
    if ($('title-tutorial')) {
      var tutBlurb = function () { $('title-tut-blurb').textContent = tuts[+$('title-mission').value].blurb || 'Learn the basics'; };
      // Start on the first lesson not finished yet.
      var firstOpen = tuts.findIndex(function (m) { return !m.done; });
      if (firstOpen > 0) $('title-mission').value = String(firstOpen);
      $('title-mission').onchange = tutBlurb;
      tutBlurb();
      $('title-tutorial').onclick = function () {
        var m = tuts[+$('title-mission').value];
        if (!over && L.mission === m.id) { leaveTitle(true); return; }
        leaveTitle();
        L.startMatch({ kind: 'tutorial', mission: m.id });
      };
    }
    if ($('title-campaign')) {
      var campBlurb = function () { $('title-camp-blurb').textContent = camp[+$('title-cmission').value].blurb || 'The story'; };
      var firstCamp = camp.findIndex(function (m) { return !m.done; });
      if (firstCamp > 0) $('title-cmission').value = String(firstCamp);
      $('title-cmission').onchange = campBlurb;
      campBlurb();
      $('title-campaign').onclick = function () {
        var m = camp[+$('title-cmission').value];
        if (!over && L.mission === m.id) { leaveTitle(true); return; }
        leaveTitle();
        L.startMatch({ kind: 'tutorial', mission: m.id });
      };
    }
    $('title-sound').onclick = toggleSound;
    $('title-journal').onclick = showJournal;
    // Each finished story's plaque brings its ending back; an ending not
    // yet seen opens once by itself (the later story first).
    var unseen = 0;
    [1, 2].forEach(function (a) {
      var b = $('title-camp' + (a === 1 ? '' : a) + '-done');
      if (!b) return;
      b.onclick = function () { showCampaignEnd(a); };
      var seen = '1';
      try { seen = localStorage.getItem(ARCS[a].seen); } catch (e) { /* */ }
      if (seen !== '1') unseen = a;
    });
    if (unseen) setTimeout(function () { if (titleOpen) showCampaignEnd(unseen); }, 700);
    $('title-help').onclick = function () { $('title-howto').hidden = !$('title-howto').hidden; };
    firstRunHint(tuts);
    titleTips();
    if (daily) todayPreview(daily);
    var bg = $('title-bg'), g = bg.getContext('2d'), wellOn = titleSky(camp.length > 0 && arcDone(1), chal);
    (function frame(now) {
      if (!titleOpen) return;
      var r = bg.getBoundingClientRect(), d = window.devicePixelRatio || 1;
      if (bg.width !== Math.round(r.width * d) || bg.height !== Math.round(r.height * d)) {
        bg.width = Math.round(r.width * d);
        bg.height = Math.round(r.height * d);
      }
      // Reduce motion: the scene holds still (one moment of it).
      Art.drawTitleScene(g, bg.width, bg.height, reduceMotion ? 40 : now / 1000, wellOn);
      requestAnimationFrame(frame);
    })(performance.now());
    $('title-skirmish').focus();
  }
  // The title's sky: today's twist sets the weather (a dust storm
  // coming for squalls, still air for calm, a white-hot sky for
  // drought), and after dark on your clock (21:00 to 5:00) it is the
  // moonlit scene. ?titlewx=<twist>&titlenight=0|1 for screenshots.
  var titleSkyNow = null;
  function titleSky(well, chal) {
    var o = { well: !!well, weather: chal && chal.mod ? chal.mod.id : '', night: false };
    var hr = new Date().getHours();
    o.night = hr >= 21 || hr < 5;
    var m = /[?&]titlewx=(\w*)/.exec(location.search), n = /[?&]titlenight=([01])/.exec(location.search);
    if (m) o.weather = m[1];
    if (n) o.night = n[1] === '1';
    titleSkyNow = o;
    return o;
  }
  // A tip under the title menu, a new one every 8 seconds.
  var TIPS = [
    'Springs refill slowly. Holding one is worth a fight.',
    'Dust storms cut sight and slow everyone: cover for a raid, or a reason to stay home.',
    'Right-click a building you saw earlier, even in the fog, to send an attack at it.',
    '"." picks the next idle Salvager. H looks at home.',
    'Ctrl+1 to 9 keeps a group; press the number to get it back, twice to look at it.',
    'A, then left-click the ground: your fighters walk there and take on anything they meet on the way.',
    'P is photo mode. Every picture you save goes on the Roll, and the Roll prints a contact sheet.',
    'V tilts the board. Alt+drag swings the camera all the way around.',
    'Today\'s map is the same basin for everyone, all day.',
    'Veterans earn chevrons at 2, 5 and 9 kills.',
    'The Journal keeps every match you finish, and your records.',
    'Lean-tos give room for more people. Watch Pop before you train.',
    'Outriders need Crops from a Dry Garden. Hover a resource in your panel to see what it pays for.'
  ];
  function titleTips() {
    var p = $('title-tip');
    if (!p) return;
    var i = Math.floor(Math.random() * TIPS.length);
    var show = function () {
      if (!titleOpen || !$('title-tip')) return;
      p.classList.remove('in'); void p.offsetWidth;
      p.innerHTML = '<b>Tip</b> ' + esc(TIPS[i % TIPS.length]);
      p.classList.add('in');
      i++;
      setTimeout(show, 8000);
    };
    show();
  }
  // A brand-new player (no lesson won yet) sees a small chalked note
  // beside the Tutorial button on their first three title screens. It
  // goes for good once a lesson is started, or with its x.
  var HINT_KEY = 'rts.newHint';
  function firstRunHint(tuts) {
    var tb = $('title-tutorial');
    if (!tb || !tuts.length || tuts.some(function (m) { return m.done; })) return;
    var n = 0;
    try { n = +localStorage.getItem(HINT_KEY) || 0; } catch (e) { n = 0; }
    if (n >= 3 && !/[?&]hint=1/.test(location.search)) return;
    try { localStorage.setItem(HINT_KEY, String(n + 1)); } catch (e) { /* */ }
    var row = tb.parentNode;
    row.classList.add('has-hint');
    tb.classList.add('hint-glow');
    var h = el('div', { id: 'title-hint', role: 'note' },
      '<span>New here? Start with the <b>Tutorial</b>: ' + (['', 'one short lesson', 'two short lessons', 'three short lessons', 'four short lessons', 'five short lessons'][tuts.length] || tuts.length + ' short lessons') + ', a few minutes each.</span>' +
      '<svg class="th-arrow" viewBox="0 0 60 26" aria-hidden="true"><path d="M2 18 C 18 24, 34 22, 52 10" />' +
      '<path d="M43 7 L 53 9.5 L 48 18" /></svg>' +
      '<button class="th-x" title="Hide this tip" aria-label="Hide this tip">×</button>');
    row.appendChild(h);
    var off = function () {
      try { localStorage.setItem(HINT_KEY, '9'); } catch (e) { /* */ }
      h.remove(); tb.classList.remove('hint-glow');
    };
    h.querySelector('.th-x').onclick = off;
    tb.addEventListener('click', off);
  }
  // Today's map on the title: a little postcard of the day's basin
  // (terrain, the four resources, the starting camps) in the corner of
  // the button. The map comes from a second, short-lived engine worker
  // that starts the daily match, reads its header and first frame, and
  // is closed; nothing touches the match waiting behind the title.
  function todayPreview(daily) {
    var btn = $('title-daily');
    if (!btn || typeof Worker !== 'function' || !window.RtsReplay) return;
    var w;
    try { w = new Worker('local-worker.js'); } catch (e) { return; }
    var out = '', done = false;
    var stop = function () { done = true; try { w.terminate(); } catch (e) { /* */ } };
    var timer = setTimeout(stop, 8000);
    w.onmessage = function (ev) {
      var m = ev.data;
      if (done || m.type !== 'out') return;
      out += m.text;
      // Blocks: "@H" (the header) and "@K tick" (a key frame), each
      // ended by "@.".
      var hm = /(?:^|\n)@H[^\n]*\n([\s\S]*?)\n@\.\n/.exec(out), km = /(?:^|\n)@K[^\n]*\n([\s\S]*?)\n@\.\n/.exec(out);
      if (!hm || !km) return;
      clearTimeout(timer);
      stop();
      var pr;
      try { pr = RtsReplay.parse(hm[1] + '\n' + km[1] + '\n'); } catch (e) { return; }
      if (!pr.terrain || !pr.frames.length || !titleOpen || !$('title-daily')) return;
      paintPostcard(btn, pr, daily);
    };
    w.onerror = function (ev) { if (ev.preventDefault) ev.preventDefault(); clearTimeout(timer); stop(); };
    w.postMessage({ type: 'start', gen: 1, seed: daily.seed >>> 0, map: daily.spec, ai: 0, flags: '', ais: '' });
  }
  function paintPostcard(btn, pr, daily) {
    // Drawn at 2.4x so it stays sharp when it grows on hover.
    var d = (window.devicePixelRatio || 1) * 2.4, CW = 104, CH = Math.round(CW * Math.min(0.8, Math.max(0.5, pr.h / pr.w)));
    var c = document.createElement('canvas');
    c.id = 'title-postcard';
    c.width = CW * d; c.height = CH * d;
    var g = c.getContext('2d');
    var tr = Art.buildTerrain(pr.w, pr.h, pr.terrain);
    var s = Math.max(c.width / pr.w, c.height / pr.h), ox = (c.width - s * pr.w) / 2, oy = (c.height - s * pr.h) / 2;
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(tr.canvas, ox, oy, s * pr.w, s * pr.h);
    var sb = pr.meta.sub || 256;
    var fr = pr.frames[0];
    // Low sun from the left: a warm wash and a vignette.
    var wash = g.createLinearGradient(0, 0, c.width, c.height);
    wash.addColorStop(0, 'rgba(255,214,150,.16)'); wash.addColorStop(1, 'rgba(60,30,10,.22)');
    g.fillStyle = wash; g.fillRect(0, 0, c.width, c.height);
    fr.ents.forEach(function (e) {
      var k = pr.kinds[e.kind];
      if (!k) return;
      var x = ox + (e.x / sb) * s, y = oy + (e.y / sb) * s;
      if (k.cat === 'n') {
        var rr = Math.max(1.4 * d, s * 0.55);
        g.fillStyle = COLORS.res[k.resource] || '#ccc';
        g.strokeStyle = 'rgba(20,12,6,.7)'; g.lineWidth = 0.7 * d;
        g.beginPath(); g.moveTo(x, y - rr); g.lineTo(x + rr, y); g.lineTo(x, y + rr); g.lineTo(x - rr, y); g.closePath();
        g.fill(); g.stroke();
      } else if (k.cat === 'b') {
        var z = Math.max(4 * d, k.size * s);
        g.fillStyle = COLORS.p[e.owner] || '#888';
        g.strokeStyle = 'rgba(20,12,6,.9)'; g.lineWidth = d;
        g.fillRect(x - z / 2, y - z / 2, z, z); g.strokeRect(x - z / 2, y - z / 2, z, z);
      }
    });
    // A postmark in the corner: the day.
    var pm = 15 * d, px = c.width - pm - 3 * d, py = pm + 3 * d;
    g.strokeStyle = 'rgba(60,24,12,.55)'; g.lineWidth = 1.1 * d;
    g.beginPath(); g.arc(px, py, pm, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.arc(px, py, pm - 3 * d, 0, Math.PI * 2); g.stroke();
    g.fillStyle = 'rgba(60,24,12,.7)'; g.font = '600 ' + (6.5 * d) + 'px Bahnschrift, "Segoe UI", sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    var dt = String(daily.date || '').split('-');
    if (dt.length === 3) {
      var MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
      g.fillText(+dt[2] + ' ' + (MON[+dt[1] - 1] || ''), px, py - 2.5 * d);
      g.fillText(dt[0], px, py + 4.5 * d);
    }
    btn.classList.add('has-card');
    btn.appendChild(c);
    btn.title = 'Today\'s map: ' + pr.w + ' x ' + pr.h + ' tiles';
  }
  // --------------------------------------------------- mission intro
  // Before a lesson or a campaign mission: a briefing card with the
  // mission's place in the set, its story line and the objectives, over
  // a little dusk scene. The match waits, paused, until Begin (Enter).
  // Not in headless test browsers (as the title), nor under the title.
  var introOpen = false;
  function wantIntro() {
    var L = window.RTS_LOCAL;
    if (!L || !L.mission || titleOpen || $('intro')) return false;
    if (/[?&]intro=1/.test(location.search)) return true;  // screenshots
    return !navigator.webdriver && !/HeadlessChrome/.test(navigator.userAgent) && !/[?&]nointro\b/.test(location.search);
  }
  function showIntro() {
    var L = window.RTS_LOCAL, list = [];
    try { list = L.tutorials() || []; } catch (e) { list = []; }
    var tut = /^tutorial/.test(L.mission);
    var set = list.filter(function (m) { return /^tutorial/.test(m.id) === tut; });
    var i = -1;
    set.forEach(function (m, k) { if (m.id === L.mission) i = k; });
    if (i < 0) return;
    var m = set[i], name = String(m.title || '').replace(/^[^:]*:\s*/, '');
    introOpen = true;
    post('pause');
    setLivePaused(true);
    var card = el('div', { id: 'intro', role: 'dialog', 'aria-label': m.title });
    card.innerHTML = '<div class="in-inner"><canvas id="intro-bg"></canvas>' +
      '<p class="in-kicker">' + (tut ? 'Tutorial &middot; lesson ' : 'Campaign &middot; mission ') + (i + 1) + ' of ' + set.length +
      (m.done ? ' &middot; <span class="in-done">won before</span>' : '') + '</p>' +
      '<h2>' + esc(name || m.title) + '</h2>' +
      '<p class="in-story">' + esc(m.blurb || '') + '</p>' +
      '<div id="intro-brief"></div><div id="intro-objs"></div>' +
      '<div class="in-btns"><button id="intro-go" class="primary">' + (tut ? 'Start the lesson' : 'Begin') + '</button>' +
      '<button id="intro-title">Back to title</button></div></div>';
    $('stage').appendChild(card);
    var objs = function () {
      // The opening story lines too: they would scroll past behind the
      // card. All of them (missions 4 and 5 add a line per mission won
      // before); with many, the picture above gets shorter to fit.
      var sl = Array.isArray(L.storyLog) ? L.storyLog.slice(0, 10) : [];
      $('intro-brief').innerHTML = sl.map(function (t) { return '<p>' + esc(t) + '</p>'; }).join('');
      card.classList.toggle('many', sl.length > 3);
      var o = Array.isArray(L.objectives) ? L.objectives : [];
      $('intro-objs').innerHTML = o.length ? '<h3>Objectives</h3><ul>' + o.map(function (x) {
        return '<li>' + esc(x.text) + '</li>';
      }).join('') + '</ul>' : '';
    };
    objs();
    var objTimer = setInterval(function () { if (!introOpen) { clearInterval(objTimer); return; } objs(); }, 400);
    var close = function (go) {
      introOpen = false;
      document.removeEventListener('keydown', onKey, true);
      card.classList.add('fade');
      setTimeout(function () { card.remove(); }, 400);
      if (go) { post('go'); setLivePaused(false); Sfx.play('ui'); }
    };
    // Enter or Space presses the focused button (Peggy: on "Back to
    // title" it started the mission); with focus elsewhere it begins.
    // Esc means Back to title.
    var onKey = function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault(); ev.stopPropagation();
        var f = document.activeElement;
        if (f && f.tagName === 'BUTTON' && card.contains(f)) f.click(); else close(true);
      } else if (ev.key === 'Escape') {
        ev.preventDefault(); ev.stopPropagation();
        $('intro-title').click();
      }
    };
    document.addEventListener('keydown', onKey, true);
    $('intro-go').onclick = function () { close(true); };
    $('intro-title').onclick = function () { close(false); showTitle(); };
    $('intro-go').focus();
    var bg = $('intro-bg'), g = bg.getContext('2d');
    (function frame(now) {
      if (!introOpen) return;
      var r = bg.getBoundingClientRect(), d = window.devicePixelRatio || 1;
      if (bg.width !== Math.round(r.width * d) || bg.height !== Math.round(r.height * d)) {
        bg.width = Math.max(1, Math.round(r.width * d));
        bg.height = Math.max(1, Math.round(r.height * d));
      }
      Art.drawTitleScene(g, bg.width, bg.height, now / 1000 + (tut ? 0 : 40), nightOf() ? { night: true } : undefined);
      requestAnimationFrame(frame);
    })(performance.now());
  }
  // ---------------------------------------------------- campaign done
  // Every mission of a story won: the title gets that story's plaque,
  // and its ending is shown once (the plaque, or the last mission's end
  // card, brings it back): the first rain at the Long Well (arc 1,
  // Art.drawRainScene) or the sluice gates shut in late light (arc 2,
  // Art.drawSluiceScene), and the missions won with what came of each.
  // Seen once: localStorage rts.campSeen, rts.camp2Seen.
  function campaignList() {
    var L = window.RTS_LOCAL, all = [];
    try { all = L && typeof L.tutorials === 'function' ? (L.tutorials() || []) : []; } catch (e) { all = []; }
    return all.filter(function (m) { return /^campaign/.test(m.id); });
  }
  // The story arcs (Dale's MISSIONS arc numbers; tutorials() does not
  // carry them, so by mission number). Each ending has its own scene,
  // words, and a line for what came of each mission (from the maps'
  // winning lines).
  var ARCS = {
    1: { name: 'Long Well', from: 1, to: 5, scene: 'drawRainScene', seen: 'rts.campSeen',
         head: 'The Long Well runs again',
         story: 'The first rain came a month later. The Green Hollow keeps its springs, the Salt Road is open, ' +
           'the Three Springs run clear, and Lantern Rock lights its lamps for every caravan. Nobody in the basin goes thirsty this year.',
         came: ['The Green Hollow keeps its springs', 'The Salt Road is open', 'The Three Springs run clear',
                'Lantern Rock lights its lamps', 'The Long Well runs again'] },
    2: { name: 'Wet Season', from: 6, to: 10, scene: 'drawSluiceScene', seen: 'rts.camp2Seen',
         head: 'The Channel keeps to its bed',
         story: 'The gates are shut and the Iron Ferry\'s hall is ash. The water goes where the basin needs it: ' +
           'to the Long Well, the Green Hollow and the fields. The Wet Season is over.',
         came: ['The weir holds the flood off our fields', 'The field folk sleep dry on the Ridge',
                'The rafts burned to the waterline', 'The Market Stones are a market again', 'The sluice gates are ours'] }
  };
  function arcOfMission(id) {
    var n = +String(id || '').split('_')[1];
    for (var a in ARCS) if (n >= ARCS[a].from && n <= ARCS[a].to) return +a;
    return 0;
  }
  function arcList(a) {
    return campaignList().filter(function (m) { return arcOfMission(m.id) === a; });
  }
  function arcDone(a) {
    var L = window.RTS_LOCAL;
    if (L && typeof L.arcDone === 'function') { try { return !!L.arcDone(a); } catch (e) { return false; } }
    if (a === 1 && L && typeof L.campaignDone === 'function') { try { return !!L.campaignDone(); } catch (e) { return false; } }
    var c = arcList(a);
    return c.length > 0 && c.every(function (m) { return m.done; });
  }
  function showCampaignEnd(arc) {
    if ($('camp-end')) return;
    arc = ARCS[arc] ? arc : 1;
    var A = ARCS[arc], camp = arcList(arc), open = true;
    try { localStorage.setItem(A.seen, '1'); } catch (e) { /* */ }
    var p = el('div', { id: 'camp-end', role: 'dialog', 'aria-label': 'The ' + A.name + ' story complete', 'class': 'arc' + arc },
      '<div class="ce-inner"><canvas id="ce-bg"></canvas>' +
      '<p class="ce-kicker">The ' + esc(A.name) + ' &middot; story complete</p><h2>' + esc(A.head) + '</h2>' +
      '<p class="ce-story">' + esc(A.story) + '</p>' +
      '<ol class="ce-list">' + camp.map(function (m, i) {
        return '<li><span class="ce-tick">&#10003;</span>' + esc(String(m.title || m.id).replace(/^[^:]*:\s*/, '')) +
          (A.came[i] ? '<small>' + esc(A.came[i]) + '</small>' : '') + '</li>';
      }).join('') + '</ol>' +
      '<p class="ce-thanks">Thank you for playing. The basin is still out there: try a random map, or today\'s.</p>' +
      '<div class="ce-btns"><button id="ce-close" class="primary">Close</button></div></div>');
    ($('title') || $('stage')).appendChild(p);
    var close = function () { open = false; p.remove(); };
    $('ce-close').onclick = close;
    p.onclick = function (ev) { if (ev.target === p) close(); };
    p.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') { ev.stopPropagation(); close(); } });
    $('ce-close').focus();
    Sfx.play('ui');
    var bg = $('ce-bg'), g = bg.getContext('2d'), t0 = performance.now();
    (function frame(now) {
      if (!open) return;
      var r = bg.getBoundingClientRect(), d = window.devicePixelRatio || 1;
      if (bg.width !== Math.round(r.width * d) || bg.height !== Math.round(r.height * d)) {
        bg.width = Math.max(1, Math.round(r.width * d));
        bg.height = Math.max(1, Math.round(r.height * d));
      }
      Art[A.scene](g, bg.width, bg.height, (now - t0) / 1000 + 3);
      if (!reduceMotion) requestAnimationFrame(frame);
    })(performance.now());
  }
  // Close the title. go: start the clock (the match was held paused).
  function leaveTitle(go) {
    titleOpen = false;
    try { sessionStorage.setItem('rts.titleSeen', '1'); } catch (e) { /* */ }
    var t = $('title');
    if (t) { t.classList.add('fade'); setTimeout(function () { t.remove(); }, 450); }
    if (go) { post('go'); setLivePaused(false); Sfx.play('ui'); }
    setTimeout(showPlaceTitle, 300);
  }

  // -------------------------------------------------------------- start
  applyTeamColours();
  initViewTools();
  speed = +$('speed').value;
  resize();
  // The live server answers samples.js with "window.RTS_LIVE = true".
  if (window.RTS_LIVE) {
    startLive();
    if (wantTitle()) {
      // After the local engine has put its buttons in the top bar.
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', showTitle);
      else showTitle();
    }
  } else {
    initSamples();
  }
  requestAnimationFrame(tick);

  // Read-only hook for tests (tests/viewer/live_smoke.js): state, and
  // where a sim position is on screen (CSS pixels, page coordinates).
  window.RtsViewer = {
    state: function () {
      return { rep: rep, live: live, selected: selected.slice(), headTick: headTick, placing: placing,
               toasts: toastList.map(function (t) { return t.el.textContent; }),
               mouseIn: mouse.in,
               stuck: !$('stuck').hidden ? $('stuck-text').textContent : '',
               goal: $('goal').hidden ? '' : $('goal').textContent,
               tip: $('tip').hidden ? '' : $('tip').textContent,
               legend: $('legend-body').textContent,
               paused: livePaused,
               groups: JSON.parse(JSON.stringify(groups)),
               cam: { zoom: cam.zoom, cx: cam.cx, cy: cam.cy, tile: view.tile / view.dpr },
               idle: live && rep ? idleWorkers() : [],
               popHint: (document.querySelector('.popfull') || {}).textContent || '',
               conceded: iConceded,
               result: rep && rep.end ? gameOverText(rep.end.winner) : '' };
    },
    showEndCard: showEndCard,
    missionButtons: missionButtons,
    // A message from the engine glue (local-engine.js: a map link that
    // was not understood); ms keeps it up longer than the usual 4 s.
    toast: function (text, kind, ms) {
      toast(text, kind || 'info');
      var t = toastList.filter(function (x) { return x.text === text; })[0];
      if (t && ms) t.until = Date.now() + ms;
    },
    weather: function () { return rep ? { kind: skyFor().kind, clouds: skyFor().clouds.length } : null; },
    placeName: function (spec) { return placeName(spec || (rep && rep.meta.map)); },
    matchStats: function () { return rep ? matchStats() : null; },
    toPage: function (subX, subY) {
      var r = canvas.getBoundingClientRect();
      var p = scr(subX, subY);
      return { x: r.left + p.x / view.dpr, y: r.top + p.y / view.dpr };
    },
    // Test hooks (round 4): the Pop hint for the latest frame; the
    // under-attack check on the latest frame against a copy of it with
    // player 1's entity `id` given `hp` (throttle included); reset it.
    popFullHint: function () { return popFullHint(rep.frames[rep.frames.length - 1]); },
    // Live history (pass 14): { full, mid, midGap, oldGap, every } in
    // seconds/frames changes the thinning; returns frames kept, the
    // ledger's place and samples.
    history: function (o) {
      if (o) Object.keys(o).forEach(function (k) { if (k in HIST) HIST[k] = +o[k]; });
      var L = rep && rep.ledger;
      return { frames: rep ? rep.frames.length : 0, first: rep && rep.frames[0].tick,
               last: rep && rep.frames[rep.frames.length - 1].tick,
               ledger: L ? { upto: L.upto, samples: L.tl.t.length, gap: L.gap, deaths: L.deaths.length, kills: L.kills.log.length } : null };
    },
    attackCheck: function (id, hp, dt) {
      var fr = rep.frames[rep.frames.length - 1], ents = new Map();
      fr.ents.forEach(function (e, k) { ents.set(k, e); });
      var prev = { tick: fr.tick, ents: ents };
      var now = { tick: fr.tick + (dt || 0), ents: new Map(ents) };
      var e = ents.get(id);
      now.ents.set(id, Object.assign({}, e, { hp: hp }));
      return underAttack(prev, now);
    },
    attackReset: function () { attackNextTick = -1; },
    // Look-and-feel hooks (Boomhauer): move the camera ({ x, y, zoom,
    // tilt, angle } in tiles / radians), the last draw times in ms, and
    // the effect counts.
    frameFlag: function (x, y) { return frameFlag(x, y); },
    camera: function (o) {
      if (o.tilt !== undefined) setTilt(o.tilt, true);
      if (o.angle !== undefined) { cam.angle = cam.angleTo = o.angle; }
      if (o.zoom !== undefined) cam.zoom = o.zoom;
      if (o.day !== undefined) opts.day = !!o.day;
      if (o.life !== undefined) opts.life = !!o.life;
      if (o.phase !== undefined) phaseTest = o.phase;
      if (o.fx !== undefined) opts.fx = o.fx;
      if (o.photo !== undefined && !!o.photo !== !!photo) togglePhoto();
      if (o.photoGrid !== undefined && photo) photo.grid = !!o.photoGrid;
      if (o.photoBorder !== undefined && photo) photo.border = !!o.photoBorder;
      if (o.film !== undefined && photo) { photo.film = o.film; if ($('photo-film')) $('photo-film').value = String(o.film); }
      if (o.mini !== undefined && photo) { photo.mini = !!o.mini; if ($('photo-mini')) $('photo-mini').classList.toggle('on', photo.mini); }
      if (o.sprites !== undefined) { spritesOn = !!o.sprites; sprites.clear(); rockKey = ''; }
      if (o.prof !== undefined) prof = o.prof ? { frames: 0, ms: {} } : null;
      if (o.cb !== undefined) { opts.cb = !!o.cb; applyTeamColours(); }
      if (o.big !== undefined) { opts.big = !!o.big; opts.text = opts.big ? Math.max(2, opts.text) : 1; applyTeamColours(); resize(); }
      if (o.text !== undefined) setTextSize(o.text);
      if (o.motion !== undefined) setMotion(!!o.motion);
      if (o.birds) fx.feedBirds(o.birds[0], o.birds[1]);
      lookAt(o.x !== undefined ? o.x : cam.cx, o.y !== undefined ? o.y : cam.cy);
      if (o.goalCheck) goalClearOfHome();
      if (o.director !== undefined && !!o.director !== !!director) toggleDirector();
      if (o.bolt) { bolt.wait = 0; }
      return { zoom: cam.zoom, cx: cam.cx, cy: cam.cy, angle: cam.angle, mode: proj.mode, motion: reduceMotion, text: opts.text };
    },
    // Photo roll hooks: { add } takes a picture (no download), { keep: i }
    // rings frame i, { open }, { sheet } shows the contact sheet,
    // { clear }; returns the frame count.
    roll: function (o) {
      o = o || {};
      if (o.clear) { rollLoad().length = 0; rollStore(); }
      if (o.add && photo) { draw(); drawPhotoFrame(true); rollAdd(); }
      if (o.keep !== undefined && rollLoad()[o.keep]) { rollLoad()[o.keep].keep = true; rollStore(); }
      if (o.open) openRoll();
      if (o.sheet) showSheet();
      return rollLoad().length;
    },
    cues: function () { return cue.heard.slice(); },
    // The last rank-up called out live: { id, rank, t, x, y } (tests).
    rankUp: function () { return rankSeen.last || null; },
    joins: function () { return joins.slice(); },
    // The last alert's place ({ x, y, raid, n } or null; tests).
    alert: function () { return lastAlert; },
    civil: function (p) { return civil(p); },
    rescue: function () { var R = rep ? rescueTally() : newRescue(); return { joined: R.joined.size, taken: R.taken.size }; },
    fords: function () { return fordsState(); },
    zones: function () { return zonesState(); },
    coach: function () { return { selected: coach.selected, commanded: coach.commanded }; },
    bark: function () { return bark ? { id: bark.id, text: bark.text } : null; },
    // Medals for side p (test hook); { all: true } shows every medal on
    // an open end card (screenshots).
    medals: function (p, o) {
      if (o && o.all && $('endcard')) {
        var box = $('endcard').querySelector('.ec-medals') || $('endcard').querySelector('.ec-time');
        var html = '<div class="ec-medals">' + Object.keys(MEDALS).map(function (k) {
          return '<div class="ec-medal"><img alt="" src="' + medalIcon(k) + '"><b>' + MEDALS[k].name + '</b><small>sample</small></div>';
        }).join('') + '</div>';
        box.insertAdjacentHTML('afterend', html);
        if (box.classList.contains('ec-medals')) box.remove();
      }
      return earnMedals(p || 1);
    },
    perf: function () { return perf.ms.slice(); },
    titleSky: function () { return titleSkyNow; },
    // Open replay text on the replays page (test hook; not live).
    openReplay: function (text, label) { if (live) return false; loadText(String(text), label || 'test replay'); return !!rep; },
    // Highlights reel (test hook): { start } / { stop }; returns where
    // it is: { i, n, label, until } or null.
    reel: function (o) {
      if (o && o.start) startReel();
      if (o && o.stop) stopReel(false);
      return reel ? { i: reel.i, n: reel.list.length, label: reel.list[reel.i] ? reel.list[reel.i].label : '', until: reel.until, speed: speed } : null;
    },
    // The album (test hook): each postcard's size in storage; { open: k }
    // opens one as the journal does.
    postcards: function (o) {
      if (o && o.open !== undefined) showPostcard(o.open);
      if (o && o.sheet) return albumSheet().then(function (c) { return c ? { w: c.width, h: c.height, url: o.url ? c.toDataURL('image/png') : '' } : null; });
      return cardsLoad().map(function (c) { return { at: c.at, where: c.where, res: c.res, day: c.day, bytes: JSON.stringify(c).length, ents: (c.e || []).length }; });
    },
    // The end card's postcard (test hook): its size, what it says, and
    // a data URL when asked ({ url: true }).
    shareCard: function (o) {
      return shareCard().then(function (c) {
        if (!c) return null;
        var I = cardData();
        return { w: c.width, h: c.height, where: I.where, what: I.what, res: I.res, foe: I.foe, day: I.day,
                 streak: I.streak, mod: I.mod, medals: I.medals, bytes: JSON.stringify(I).length,
                 url: o && o.url ? c.toDataURL('image/png') : '' };
      });
    },
    // The end card's moments (test hook), each with what its picture
    // holds: things in sight within 6 tiles of the middle, the frame
    // drawn, and how far its tick is from the moment.
    highlights: function () {
      if (!rep) return [];
      return highlights().map(function (m) {
        var f = rep.frames[R.frameAt(rep, m.t)], near = 0, seen = 0, S = sub();
        f.ents.forEach(function (e) {
          if (rep.kinds[e.kind].cat === 'n' || Math.hypot(e.x / S - m.x, e.y / S - m.y) > 6) return;
          near++;
          if (canSee(f, fogView, e)) seen++;
        });
        return { label: m.label, t: m.t, x: +m.x.toFixed(1), y: +m.y.toFixed(1), frameT: f.tick, near: near, seen: seen, fog: fogView, reveal: !!m.reveal };
      });
    },
    laps: function () {
      if (!prof) return null;
      var o = { frames: prof.frames };
      Object.keys(prof.ms).forEach(function (k) { o[k] = +(prof.ms[k] / Math.max(1, prof.frames)).toFixed(2); });
      return o;
    },
    memory: function () { return Array.from(memB.keys()); },
    kills: function () { return Array.from(kills.n.entries()).sort(function (a, b) { return b[1] - a[1]; }); },
    fxCounts: function () { return { parts: fx.parts.length, shots: fx.shots.length, decals: fx.decals.length, anim: fx.anim.size,
      devils: fx.devils.map(function (d) { return [+d.x.toFixed(1), +d.y.toFixed(1)]; }),
      carrion: fx.carrion.map(function (c) { return [+c.x.toFixed(1), +c.y.toFixed(1), c.heat, c.birds.length]; }) }; },
    // The toast text for one @V note line (test hook).
    noteText: function (line) {
      var f = line.trim().split(/\s+/).map(Number);
      return noteText(f[0], f[1], f[2], f[3], f[4], f.slice(5, 9));
    }
  };
})();
