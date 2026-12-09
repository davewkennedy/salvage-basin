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
  var mouse = { x: 0, y: 0, in: false };
  var drag = null;          // live: {x0, y0, x1, y1} in canvas px
  var view = { tile: 8, ox: 0, oy: 0, dpr: 1 };
  var terrainCanvas = null;

  var COLORS = {
    p: [null, '#c8553d', '#3f7cac', '#7d9a3b', '#9b59b6', '#d4a017', '#1abc9c', '#e67e22', '#7f8c8d'],
    res: ['#4aa3d8', '#a8714a', '#f4f1ea', '#7aa33c'],
    resDark: ['#1f5f86', '#4a2c18', '#a89f8f', '#3e5c18'],
    unexplored: '#140f0b',
    outline: '#1b140e'
  };

  var $ = function (id) { return document.getElementById(id); };
  var canvas = $('map'), ctx = canvas.getContext('2d');

  // ------------------------------------------------------------- loading
  function showMsg(text) {
    var m = $('msg');
    m.textContent = text;
    m.hidden = !text;
  }

  // Short messages over the map (failed commands, units that gave up).
  // The same text again within a few seconds refreshes the old message
  // instead of stacking a copy.
  var toastList = [];
  // A toast; the same text again while it is up adds to its count
  // ("(x3)") instead of stacking (round 3, Peggy N3). n: how many at once.
  function toast(text, kind, n) {
    var box = $('toasts'), now = Date.now();
    n = n || 1;
    var old = toastList.filter(function (t) { return t.text === text; })[0];
    if (old) {
      old.count += n;
      old.el.textContent = text + ' (x' + old.count + ')';
      old.until = now + 4000;
      old.el.classList.remove('fade');
      return;
    }
    var el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = n > 1 ? text + ' (x' + n + ')' : text;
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
    resize();
    updateBuildPanel();
    buildLegend();
  }

  // Map key: the four resource symbols (drawn by drawNode, so they match
  // the map) with their names, and the player colours.
  function iconURL(kindIndex) {
    var k = rep.kinds[kindIndex], c = document.createElement('canvas');
    c.width = c.height = 44;
    var oldCtx = ctx, oldView = view;
    ctx = c.getContext('2d');
    view = { tile: 40 / k.size, ox: 2, oy: 2, dpr: 1 };
    try {
      drawNode({ e: { x: k.size * sub() / 2, y: k.size * sub() / 2 } }, k);
    } finally {
      ctx = oldCtx;
      view = oldView;
    }
    return c.toDataURL();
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
      pl.push('<span class="sw" style="background:' + COLORS.p[p] + '"></span>Player ' + p + (live && p === 1 ? ' (you)' : ''));
    html += '<div class="row kv">' + pl.join(' ') + '</div>';
    $('legend-body').innerHTML = html;
  }

  // Hover text for whatever is under the mouse (only what the current
  // fog view can see).
  function tipText(e) {
    var k = rep.kinds[e.kind], t = esc(kindName(e.kind));
    if (k.cat === 'n') return t + ' <span class="kv">' + esc(resName(k.resource)) + ', ' + e.amount + ' left</span>';
    var who = e.owner === 1 && live ? 'yours' : 'Player ' + e.owner;
    var extra = [who];
    if (k.cat === 'u') {
      extra.push(R.ORDER_NAMES[e.order] || '');
      if (e.carry) extra.push('carrying ' + e.carry + ' ' + resName(e.carryKind));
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
    if (!rep || !mouse.in || drag) { tip.hidden = true; tipKey = ''; return; }
    var e = pickAt(mouse.x, mouse.y);
    if (!e) { tip.hidden = true; tipKey = ''; return; }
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
      var s = list[+sel.value];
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

  $('file').onchange = function (ev) {
    var f = ev.target.files[0];
    if (!f) return;
    var rd = new FileReader();
    rd.onload = function () { loadText(String(rd.result), f.name); };
    rd.onerror = function () { showMsg('Could not read ' + f.name); };
    rd.readAsText(f);
  };

  // ---------------------------------------------------------------- live
  function startLive() {
    live = true;
    fogView = 1;
    $('fog').value = '1';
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
        headTick = r.frames[r.frames.length - 1].tick;
        setupReplay();
        playing = true;
        showGoal();
        cam.zoom = 2;  // live: start close to your base, units readable
        lookHome();
      }
      $('scrub').max = String(r.frames[r.frames.length - 1].tick);
      st.textContent = r.end ? gameOverText(r.end.winner) : 'Live: you are Player 1';
      if (r.end) liveOver();
    };
    es.addEventListener('note', function (ev) { showNotes(ev.data); });
    // The server says whether the clock runs, also right after a reload
    // (the button used to say Pause while the match was paused).
    es.addEventListener('clock', function (ev) { setLivePaused(ev.data === 'paused'); });
    es.onerror = function () {
      st.textContent = rep && rep.end ? gameOverText(rep.end.winner) : 'Disconnected (is the server running?)';
    };
  }

  // 'note' events: player 1's rejected commands and units that gave up,
  // one per line: type cmd reason unit target a b c d (see rts_live.cpp).
  var CMD_VERB = ['Move', 'Stop', 'Gather', 'Attack', 'Build', 'Train'];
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
      case 4: return 'Cannot build there: ' + (PLACE_WHY[a[0]] || 'blocked');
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
  function result(w) {
    if (live) {
      if (w === 1) return { title: 'Victory!', detail: 'You destroyed every enemy unit and building.', color: '#8fe08f' };
      if (w > 1 && conceded(1)) return { title: 'Defeat', detail: 'You conceded.', color: '#ff7a6a' };
      if (w > 1) return { title: 'Defeat', detail: 'Player ' + w + ' destroyed all your units and buildings.', color: '#ff7a6a' };
      return { title: 'Match over', detail: 'No winner.', color: '#ffe9a8' };
    }
    if (w > 0) return { title: 'Player ' + w + ' wins', detail: 'Every unit and building of the other side is gone.', color: COLORS.p[w] || '#ffe9a8' };
    return { title: 'No winner', detail: 'The match hit its time limit with both sides standing.', color: '#ffe9a8' };
  }
  // Player p conceded: this page sent it (the live stream carries no
  // commands), or a saved replay lists it.
  var iConceded = false;
  function conceded(p) {
    return (live && p === 1 && iConceded) ||
      rep.commands.some(function (c) { return c.player === p && c.type === 7; });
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
  function updateStuck(fr) {
    var why = live && rep && !rep.end && !stuckDismissed ? cannotRecover(fr) : '';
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
  var ATTACK_QUIET = 400, attackPrev = null, attackNextTick = -1;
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
    return bld ? 'Your base is under attack! (' + kindName(bld.kind) + ')'
               : 'Your units are under attack!';
  }
  function checkAttack() {
    var fr = rep.frames[rep.frames.length - 1];
    if (attackPrev && fr !== attackPrev && !rep.end) {
      var text = underAttack(attackPrev, fr);
      if (text) toast(text, 'alert');
    }
    attackPrev = fr;
  }
  $('stuck-new').onclick = function () { post('new', function () { location.reload(); }); };
  $('stuck-keep').onclick = function () { $('stuck').hidden = true; stuckDismissed = true; };

  function gameOverText(w) {
    var r = result(w);
    return r.title + ' — ' + r.detail;
  }

  // The goal, shown when a match or replay starts; it fades after a
  // while or at the first click on the map.
  var goalUntil = 0;
  function showGoal() {
    var g = $('goal');
    var np = rep && rep.meta.players || 2;
    g.innerHTML = live
      ? '<b>Goal: destroy every enemy unit and building.</b><br>You are Player 1 (red). Gather resources, build, train an army, and attack.<br>You lose if all of yours are destroyed.'
      : '<b>Replay: ' + np + ' AI players.</b><br>Goal of the match: destroy every enemy unit and building.';
    g.hidden = false;
    g.classList.remove('fade');
    goalUntil = Date.now() + (live ? 12000 : 6000);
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
  function applyCam() {
    var fit = Math.max(1e-3, Math.min(canvas.width / rep.w, canvas.height / rep.h));
    cam.zoom = Math.max(1, Math.min(ZOOM_MAX, cam.zoom));
    view.tile = fit * cam.zoom;
    var vw = canvas.width / view.tile, vh = canvas.height / view.tile;
    cam.cx = vw >= rep.w ? rep.w / 2 : Math.max(vw / 2, Math.min(rep.w - vw / 2, cam.cx));
    cam.cy = vh >= rep.h ? rep.h / 2 : Math.max(vh / 2, Math.min(rep.h - vh / 2, cam.cy));
    view.ox = canvas.width / 2 - cam.cx * view.tile;
    view.oy = canvas.height / 2 - cam.cy * view.tile;
  }
  // Zoom by factor f keeping the map point under canvas pixel (px, py)
  // where it is.
  function zoomAt(f, px_, py_) {
    if (!rep) return;
    var tx = (px_ - view.ox) / view.tile, ty = (py_ - view.oy) / view.tile;
    cam.zoom *= f;
    applyCam();
    cam.cx = (canvas.width / 2 - (px_ - tx * view.tile)) / view.tile;
    cam.cy = (canvas.height / 2 - (py_ - ty * view.tile)) / view.tile;
    applyCam();
  }
  function lookAt(tx, ty) {
    cam.cx = tx;
    cam.cy = ty;
    applyCam();
  }
  function panBy(dxPx, dyPx) {
    cam.cx += dxPx / view.tile;
    cam.cy += dyPx / view.tile;
    applyCam();
  }
  canvas.addEventListener('wheel', function (ev) {
    if (!rep) return;
    ev.preventDefault();
    var p = canvasPos(ev);
    zoomAt(ev.deltaY < 0 ? 1.25 : 0.8, p.x, p.y);
  }, { passive: false });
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
    mctx.drawImage(terrainCanvas, ox, oy, s * rep.w, s * rep.h);
    if (fogView) {
      var vis = frame.vis[fogView], exp = frame.exp[fogView];
      for (var y = 0; y < rep.h; y++)
        for (var x = 0; x < rep.w; x++) {
          var i = y * rep.w + x;
          if (vis[i]) continue;
          mctx.fillStyle = exp[i] ? 'rgba(20,14,10,.55)' : COLORS.unexplored;
          mctx.fillRect(ox + x * s, oy + y * s, Math.ceil(s), Math.ceil(s));
        }
    }
    list.forEach(function (d) {
      if (!canSee(frame, fogView, d.e)) return;
      var k = rep.kinds[d.e.kind], x = ox + d.x / sub() * s, y = oy + d.y / sub() * s;
      if (k.cat === 'n') {
        mctx.fillStyle = COLORS.res[k.resource] || '#ccc';
        mctx.fillRect(x - s * 0.4, y - s * 0.4, s * 0.8, s * 0.8);
      } else {
        mctx.fillStyle = COLORS.p[d.e.owner] || '#888';
        var z = k.cat === 'b' ? k.size * s : Math.max(2 * view.dpr, s * 0.9);
        mctx.fillRect(x - z / 2, y - z / 2, z, z);
      }
    });
    // Camera rectangle.
    var x0 = (0 - view.ox) / view.tile, y0 = (0 - view.oy) / view.tile;
    var x1 = (canvas.width - view.ox) / view.tile, y1 = (canvas.height - view.oy) / view.tile;
    x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(rep.w, x1); y1 = Math.min(rep.h, y1);
    mctx.strokeStyle = '#ffe9a8';
    mctx.lineWidth = Math.max(1, view.dpr);
    mctx.strokeRect(ox + x0 * s, oy + y0 * s, (x1 - x0) * s, (y1 - y0) * s);
    mini.dataset.s = String(s);
    mini.dataset.ox = String(ox);
    mini.dataset.oy = String(oy);
  }
  var miniDrag = false;
  function miniLook(ev) {
    var r = mini.getBoundingClientRect(), s = +mini.dataset.s || 1;
    var x = ((ev.clientX - r.left) * view.dpr - (+mini.dataset.ox || 0)) / s;
    var y = ((ev.clientY - r.top) * view.dpr - (+mini.dataset.oy || 0)) / s;
    lookAt(x, y);
  }
  mini.addEventListener('mousedown', function (ev) {
    if (!rep || ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    miniDrag = true;
    miniLook(ev);
  });
  mini.addEventListener('contextmenu', function (ev) { ev.preventDefault(); });

  function sub() { return rep.meta.sub || 256; }
  function sx(subX) { return view.ox + subX / sub() * view.tile; }
  function sy(subY) { return view.oy + subY / sub() * view.tile; }
  function toSub(px, py) {
    return { x: (px - view.ox) / view.tile * sub(), y: (py - view.oy) / view.tile * sub() };
  }
  function canvasPos(ev) {
    var r = canvas.getBoundingClientRect();
    return { x: (ev.clientX - r.left) * view.dpr, y: (ev.clientY - r.top) * view.dpr };
  }

  // ------------------------------------------------------------- terrain
  function hash2(x, y) {
    var h = (x * 374761393 + y * 668265263) | 0;
    h = (h ^ (h >>> 13)) * 1274126177 | 0;
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }

  function buildTerrain() {
    var T = 8;  // pixels per tile in the cached layer
    terrainCanvas = document.createElement('canvas');
    terrainCanvas.width = rep.w * T;
    terrainCanvas.height = rep.h * T;
    var g = terrainCanvas.getContext('2d');
    for (var y = 0; y < rep.h; y++)
      for (var x = 0; x < rep.w; x++) {
        var t = rep.terrain[y * rep.w + x], n = hash2(x, y);
        if (t === 0) {
          var v = Math.round(n * 14) - 7;
          g.fillStyle = 'rgb(' + (214 + v) + ',' + (186 + v) + ',' + (140 + v) + ')';
          g.fillRect(x * T, y * T, T, T);
          if (n > 0.86) {  // scattered pebbles
            g.fillStyle = 'rgba(120,90,60,.35)';
            g.fillRect(x * T + 2 + Math.floor(n * 30) % 4, y * T + 3, 1, 1);
          }
        } else if (t === 1) {
          g.fillStyle = '#6e5646';
          g.fillRect(x * T, y * T, T, T);
          g.fillStyle = '#8a6d58';
          g.fillRect(x * T, y * T, T, 2);
          g.fillStyle = '#4e3c30';
          g.fillRect(x * T, y * T + T - 1, T, 1);
        } else {
          g.fillStyle = n > 0.5 ? '#5a9aa8' : '#5494a2';
          g.fillRect(x * T, y * T, T, T);
        }
      }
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

  // ----------------------------------------------------------------- draw
  function draw() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#1c1611';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (!rep) return;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(terrainCanvas, view.ox, view.oy, view.tile * rep.w, view.tile * rep.h);
    var cur = currentEntities(), frame = cur.frame;
    var byId = new Map();
    cur.list.forEach(function (d) { byId.set(d.e.id, d); });
    var order = { n: 0, b: 1, u: 2 };
    cur.list.sort(function (a, b) { return order[rep.kinds[a.e.kind].cat] - order[rep.kinds[b.e.kind].cat]; });
    cur.list.forEach(function (d) {
      if (!canSee(frame, fogView, d.e)) return;
      var k = rep.kinds[d.e.kind];
      if (k.cat === 'n') drawNode(d, k);
      else if (k.cat === 'b') drawBuilding(d, k);
    });
    if (fogView) drawFog(frame);
    cur.list.forEach(function (d) {
      var k = rep.kinds[d.e.kind];
      if (k.cat === 'u' && canSee(frame, fogView, d.e)) drawUnit(d, k);
    });
    drawSelection(byId, frame);
    if (placing >= 0 && mouse.in) drawGhost();
    if (drag) {
      ctx.strokeStyle = '#ffe9a8';
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.min(drag.x0, drag.x1), Math.min(drag.y0, drag.y1),
                     Math.abs(drag.x1 - drag.x0), Math.abs(drag.y1 - drag.y0));
    }
    drawRallies(byId, frame);
    drawMinimap(frame, cur.list);
    if (rep.end && Math.floor(headTick) >= rep.end.tick) drawBanner(result(rep.end.winner));
    else if (live && livePaused) drawPaused();
  }

  function drawFog(frame) {
    var p = fogView, t = view.tile;
    var vis = frame.vis[p], exp = frame.exp[p];
    for (var y = 0; y < rep.h; y++)
      for (var x = 0; x < rep.w; x++) {
        var i = y * rep.w + x;
        if (vis[i]) continue;
        ctx.fillStyle = exp[i] ? 'rgba(20,14,10,.5)' : COLORS.unexplored;
        ctx.fillRect(Math.floor(view.ox + x * t), Math.floor(view.oy + y * t), Math.ceil(t) + 1, Math.ceil(t) + 1);
      }
  }

  function px(v) { return Math.max(1, v); }

  function drawNode(d, k) {
    var t = view.tile, s = k.size * t;
    var x = sx(d.e.x), y = sy(d.e.y), r = s * 0.42, res = k.resource;
    ctx.lineWidth = px(t / 10);
    ctx.strokeStyle = COLORS.resDark[res] || '#000';
    ctx.fillStyle = COLORS.res[res] || '#ccc';
    ctx.beginPath();
    if (res === 0) {            // spring: round pool
      ctx.arc(x, y, r, 0, Math.PI * 2);
    } else if (res === 1) {     // wreck heap: jagged pile
      ctx.moveTo(x - r, y + r * 0.8);
      ctx.lineTo(x - r * 0.5, y - r * 0.4);
      ctx.lineTo(x - r * 0.1, y + r * 0.1);
      ctx.lineTo(x + r * 0.3, y - r * 0.9);
      ctx.lineTo(x + r, y + r * 0.8);
      ctx.closePath();
    } else if (res === 2) {     // salt pan: flat diamond
      ctx.moveTo(x, y - r * 0.7);
      ctx.lineTo(x + r, y);
      ctx.lineTo(x, y + r * 0.7);
      ctx.lineTo(x - r, y);
      ctx.closePath();
    } else {                    // dry garden: clump of three
      ctx.arc(x - r * 0.45, y + r * 0.25, r * 0.45, 0, Math.PI * 2);
      ctx.moveTo(x + r * 0.9, y + r * 0.25);
      ctx.arc(x + r * 0.45, y + r * 0.25, r * 0.45, 0, Math.PI * 2);
      ctx.moveTo(x + r * 0.45, y - r * 0.4);
      ctx.arc(x, y - r * 0.4, r * 0.45, 0, Math.PI * 2);
    }
    ctx.fill();
    ctx.stroke();
  }

  function shade(hex, f) {
    var n = parseInt(hex.slice(1), 16);
    var r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    return 'rgb(' + Math.round(r * f) + ',' + Math.round(g * f) + ',' + Math.round(b * f) + ')';
  }

  function drawBuilding(d, k) {
    var t = view.tile, e = d.e, s = k.size * t;
    var x0 = sx(e.x) - s / 2, y0 = sy(e.y) - s / 2, pc = COLORS.p[e.owner] || '#888';
    var inset = Math.max(1, t * 0.08);
    ctx.globalAlpha = e.built ? 1 : 0.45;
    ctx.fillStyle = shade(pc, 0.72);
    ctx.fillRect(x0 + inset, y0 + inset, s - 2 * inset, s - 2 * inset);
    ctx.globalAlpha = 1;
    ctx.lineWidth = px(t / 8);
    ctx.strokeStyle = COLORS.outline;
    if (!e.built) ctx.setLineDash([Math.max(2, t / 3), Math.max(2, t / 4)]);
    ctx.strokeRect(x0 + inset, y0 + inset, s - 2 * inset, s - 2 * inset);
    ctx.setLineDash([]);
    // Role glyph in the player's colour.
    var cx = x0 + s / 2, cy = y0 + s / 2, g = s * 0.28;
    ctx.fillStyle = pc;
    ctx.strokeStyle = pc;
    ctx.lineWidth = px(t / 5);
    var role = roleOf(k);
    ctx.beginPath();
    if (role === 'hq') {                    // keep: square with a tower dot
      ctx.fillRect(cx - g, cy - g, 2 * g, 2 * g);
      ctx.fillStyle = '#f1e6d2';
      ctx.beginPath();
      ctx.arc(cx, cy, g * 0.45, 0, Math.PI * 2);
      ctx.fill();
    } else if (role === 'shelter') {        // roof
      ctx.moveTo(cx - g * 1.2, cy + g * 0.6);
      ctx.lineTo(cx, cy - g);
      ctx.lineTo(cx + g * 1.2, cy + g * 0.6);
      ctx.closePath();
      ctx.fill();
    } else if (role === 'depot') {          // stacked bars
      for (var i = -1; i <= 1; i++) ctx.fillRect(cx - g, cy + i * g * 0.7 - g * 0.2, 2 * g, g * 0.4);
    } else if (role === 'trainer') {        // crossed blades
      ctx.moveTo(cx - g, cy - g); ctx.lineTo(cx + g, cy + g);
      ctx.moveTo(cx + g, cy - g); ctx.lineTo(cx - g, cy + g);
      ctx.stroke();
    }
    if (!e.built && k.buildTicks > 0) bar(x0 + inset, y0 + s - inset - Math.max(2, t * 0.3), s - 2 * inset, e.progress / k.buildTicks, '#e0a458');
    else if (e.hp < k.hp) bar(x0 + inset, y0 - Math.max(3, t * 0.35), s - 2 * inset, e.hp / k.hp, null);
  }

  function roleOf(k) {
    if (k.trains.some(function (i) { return rep.kinds[i] && rep.kinds[i].carry > 0; })) return 'hq';
    if (k.trains.length) return 'trainer';
    if (k.dropMask) return 'depot';
    if (k.pop > 0) return 'shelter';
    return '';
  }

  function unitShape(k) {
    if (k.carry > 0) return 'circle';           // worker
    if (k.range > 0) return 'triangle';         // ranged
    if (k.key.indexOf('fast') === 0) return 'diamond';
    return 'square';                            // melee and others
  }

  // Drawn unit size in canvas px: well above the body radius so units
  // read at a glance (round 2: they were about 4 px across at the
  // whole-map scale), with a floor for small zoom levels.
  function unitDrawR(k) {
    var t = view.tile, body = k.radius / sub() * t;
    return Math.max(5 * view.dpr, body * (k.carry > 0 ? 1.6 : 1.9));
  }
  function unitPath(shape, x, y, r) {
    ctx.beginPath();
    if (shape === 'circle') {
      ctx.arc(x, y, r * 0.85, 0, Math.PI * 2);
    } else if (shape === 'triangle') {
      ctx.moveTo(x, y - r);
      ctx.lineTo(x + r * 0.95, y + r * 0.75);
      ctx.lineTo(x - r * 0.95, y + r * 0.75);
      ctx.closePath();
    } else if (shape === 'diamond') {
      ctx.moveTo(x, y - r * 1.1);
      ctx.lineTo(x + r * 1.1, y);
      ctx.lineTo(x, y + r * 1.1);
      ctx.lineTo(x - r * 1.1, y);
      ctx.closePath();
    } else {
      ctx.rect(x - r * 0.8, y - r * 0.8, r * 1.6, r * 1.6);
    }
  }
  function drawUnit(d, k) {
    var t = view.tile, e = d.e;
    var x = sx(d.x), y = sy(d.y);
    var r = unitDrawR(k);
    var pc = COLORS.p[e.owner] || '#888';
    var shape = unitShape(k);
    ctx.fillStyle = pc;
    ctx.strokeStyle = COLORS.outline;
    ctx.lineWidth = Math.max(1, r / 4);
    unitPath(shape, x, y, r);
    ctx.fill();
    ctx.stroke();
    // A light inner ring: units must not read as resources (player 2's
    // blue Salvagers looked like Seep Springs).
    ctx.strokeStyle = 'rgba(255,248,232,.85)';
    ctx.lineWidth = Math.max(1, r / 7);
    unitPath(shape, x, y, r * 0.62);
    ctx.stroke();
    if (e.carry > 0) {
      ctx.fillStyle = COLORS.res[e.carryKind] || '#fff';
      ctx.beginPath();
      ctx.arc(x + r * 0.6, y - r * 0.6, Math.max(1.5, r * 0.4), 0, Math.PI * 2);
      ctx.fill();
    }
    if (e.hp < k.hp) bar(x - r, y - r - Math.max(3, r * 0.6), 2 * r, e.hp / k.hp, null);
  }

  function bar(x, y, w, f, color) {
    var h = Math.max(2, view.tile * 0.22);
    ctx.fillStyle = 'rgba(0,0,0,.6)';
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = color || (f > 0.5 ? '#6fcf50' : f > 0.25 ? '#e6c229' : '#e5533d');
    ctx.fillRect(x, y, w * Math.max(0, Math.min(1, f)), h);
  }

  function drawSelection(byId, frame) {
    // Drop what is gone or out of sight: an enemy that walks into the
    // fog must not stay outlined and described (Peggy F4).
    selected = selected.filter(function (id) { return byId.has(id) && canSee(frame, fogView, byId.get(id).e); });
    selected.forEach(function (id) {
      var d = byId.get(id), k = rep.kinds[d.e.kind], t = view.tile;
      var x = sx(d.x), y = sy(d.y);
      ctx.strokeStyle = '#ffe14d';
      ctx.lineWidth = Math.max(1.5, t / 8);
      ctx.beginPath();
      if (k.cat === 'u') ctx.arc(x, y, unitDrawR(k) + Math.max(2, t / 8), 0, Math.PI * 2);
      else ctx.rect(x - k.size * t / 2 - 2, y - k.size * t / 2 - 2, k.size * t + 4, k.size * t + 4);
      ctx.stroke();
      // Where it is headed.
      var e = d.e, tx = null, ty = null, col = '#ffe14d';
      if (e.order === 1) { tx = sx((e.ox + 0.5) * sub()); ty = sy((e.oy + 0.5) * sub()); }
      else if (e.target && byId.has(e.target)) {
        var td = byId.get(e.target);
        tx = sx(td.x); ty = sy(td.y);
        if (e.order === 4) col = '#ff6b5a';
      }
      if (tx !== null && k.cat === 'u') {
        ctx.strokeStyle = col;
        ctx.globalAlpha = 0.6;
        ctx.lineWidth = Math.max(1, t / 12);
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(tx, ty);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      }
    });
  }

  function drawPaused() {
    var d = view.dpr, cx = canvas.width / 2, cy = canvas.height * 0.4;
    ctx.font = 'bold ' + Math.round(34 * d) + 'px Segoe UI, sans-serif';
    var w = ctx.measureText('PAUSED').width + 50 * d;
    ctx.fillStyle = 'rgba(10,6,4,.7)';
    ctx.fillRect(cx - w / 2, cy - 30 * d, w, 60 * d);
    ctx.fillStyle = '#ffe9a8';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('PAUSED', cx, cy);
    ctx.font = Math.round(13 * d) + 'px Segoe UI, sans-serif';
    ctx.fillText('Space or Resume to continue', cx, cy + 44 * d);
  }

  // Rally points of the selected buildings: a dashed line and a flag.
  function drawRallies(byId, frame) {
    selected.forEach(function (id) {
      var d = byId.get(id);
      if (!d || !d.e.rally || rep.kinds[d.e.kind].cat !== 'b') return;
      if (fogView && d.e.owner !== fogView) return;
      var t = view.tile, x0 = sx(d.x), y0 = sy(d.y), ra = d.e.rally;
      var x1 = view.ox + (ra.x + 0.5) * t, y1 = view.oy + (ra.y + 0.5) * t;
      ctx.strokeStyle = '#ffe14d';
      ctx.globalAlpha = 0.7;
      ctx.lineWidth = Math.max(1, t / 12);
      ctx.setLineDash([3, 5]);
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      var h = Math.max(10, t * 1.1);
      ctx.lineWidth = Math.max(1.5, t / 8);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x1, y1 - h);
      ctx.stroke();
      ctx.fillStyle = COLORS.p[d.e.owner] || '#ffe14d';
      ctx.beginPath();
      ctx.moveTo(x1, y1 - h);
      ctx.lineTo(x1 + h * 0.7, y1 - h * 0.78);
      ctx.lineTo(x1, y1 - h * 0.55);
      ctx.closePath();
      ctx.fill();
    });
  }

  function drawBanner(r) {
    var d = view.dpr, cx = canvas.width / 2, cy = canvas.height * 0.4;
    ctx.font = 'bold ' + Math.round(40 * d) + 'px Segoe UI, sans-serif';
    var w1 = ctx.measureText(r.title).width;
    ctx.font = Math.round(17 * d) + 'px Segoe UI, sans-serif';
    var w = Math.max(w1, ctx.measureText(r.detail).width) + 60 * d;
    ctx.fillStyle = 'rgba(10,6,4,.82)';
    ctx.fillRect(cx - w / 2, cy - 48 * d, w, 96 * d);
    ctx.strokeStyle = r.color;
    ctx.lineWidth = 2 * d;
    ctx.strokeRect(cx - w / 2, cy - 48 * d, w, 96 * d);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = r.color;
    ctx.font = 'bold ' + Math.round(40 * d) + 'px Segoe UI, sans-serif';
    ctx.fillText(r.title, cx, cy - 14 * d);
    ctx.fillStyle = '#f1e6d2';
    ctx.font = Math.round(17 * d) + 'px Segoe UI, sans-serif';
    ctx.fillText(r.detail, cx, cy + 26 * d);
  }

  // ------------------------------------------------------------ HUD, info
  function name(key) { return R.displayName(rep, key); }
  function kindName(i) { return rep.kinds[i] ? name(rep.kinds[i].key) : '?'; }
  function resName(i) { return name(rep.res[i] || ('res ' + i)); }

  function fmtTime(ticks) {
    var s = Math.floor(ticks / (rep.meta.tps || 20));
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }

  var hudKey = '';
  function updateHud() {
    if (!rep) return;
    var fr = rep.frames[frameIndex()];
    var html = '';
    var np = rep.meta.players || 0;
    for (var p = 1; p <= np; p++) {
      var P = fr.players[p];
      if (!P) continue;
      var wk = 0, army = 0, bld = 0;
      fr.ents.forEach(function (e) {
        if (e.owner !== p) return;
        var k = rep.kinds[e.kind];
        if (k.cat === 'b') bld++;
        else if (k.carry > 0) wk++;
        else army++;
      });
      html += '<div class="pl p' + p + '"><div class="name">Player ' + p +
        (live && p === 1 ? ' (you)' : '') + (P.defeated ? ' <span class="defeated">defeated</span>' : '') + '</div>';
      if (fogView && p !== fogView) {
        // Under one player's fog the others' economy is hidden, live and
        // in replays (switch Fog to All to see everything).
        html = html.replace(/<\/div>$/, ' <span class="kv">(hidden by fog)</span></div>') + '</div>';
        continue;
      }
      html += '<div class="res">';
      for (var r = 0; r < 4; r++) html += '<span><span class="kv">' + esc(resName(r)) + '</span> ' + P.stock[r] + '</span>';
      html += '</div>';
      // Pop: units / room (round 3, Peggy N6: "Pop 12/0" was hard to
      // read). Full: say what adds room.
      var full = live && p === 1 && P.pop >= P.cap;
      html += '<div><span class="kv" title="Units you have / room for units. ' + esc(name('shelter')) +
        's and the ' + esc(name('hq')) + ' add room.">Pop</span> ' + P.pop + ' of ' + P.cap + ' room' +
        (full ? ' <span class="popfull">(' + esc(popFullHint(fr)) + ')</span>' : '') +
        ' &nbsp;<span class="kv">' + esc(name('worker')) + 's</span> ' + wk +
        ' &nbsp;<span class="kv">Army</span> ' + army +
        ' &nbsp;<span class="kv">Bldg</span> ' + bld + '</div></div>';
    }
    var t = Math.floor(headTick);
    html += '<div class="kv">' + esc(String(rep.meta.map || '')) + ', seed ' + esc(String(rep.meta.seed)) +
      (rep.end ? ', ended at ' + fmtTime(rep.end.tick) + (rep.end.winner > 0 ? ' (P' + rep.end.winner + ' won)' : '') : '') + '</div>';
    if (html !== hudKey) { $('hud').innerHTML = html; hudKey = html; }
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
      var counts = {};
      selected.forEach(function (id) {
        var e = fr.ents.get(id);
        if (e) counts[e.kind] = (counts[e.kind] || 0) + 1;
      });
      html = '<table>' + Object.keys(counts).map(function (k) {
        return '<tr><td>' + esc(kindName(+k)) + '</td><td>' + counts[k] + '</td></tr>';
      }).join('') + '</table>';
    } else {
      var e = fr.ents.get(selected[0]);
      if (!e) { html = 'Gone.'; }
      else {
        var k = rep.kinds[e.kind];
        var rows = [['Name', esc(name(k.key)) + ' <span class="kv">(' + esc(k.key) + ')</span>']];
        if (k.cat !== 'n') rows.push(['Owner', 'Player ' + e.owner]);
        if (k.cat !== 'n') rows.push(['HP', e.hp + ' / ' + k.hp]);
        if (k.cat === 'u') {
          var o = R.ORDER_NAMES[e.order] || ('order ' + e.order);
          if (e.order === 1) o += ' to (' + e.ox + ', ' + e.oy + ')';
          else if (e.target) {
            var te = fr.ents.get(e.target);
            o += ' ' + (te ? esc(kindName(te.kind)) + (te.owner ? ' (P' + te.owner + ')' : '') : '#' + e.target);
          }
          if (e.queued) o += ' (+' + e.queued + ' queued)';
          rows.push(['Order', o]);
          if (k.carry > 0) rows.push(['Carrying', e.carry + ' / ' + k.carry + (e.carry ? ' ' + esc(resName(e.carryKind)) : '')]);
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
        rows.push(['Tile', Math.floor(e.x / sub()) + ', ' + Math.floor(e.y / sub())]);
        html = '<table>' + rows.map(function (r) { return '<tr><td>' + r[0] + '</td><td>' + r[1] + '</td></tr>'; }).join('') + '</table>';
        if (live && e.owner === 1 && k.cat === 'b' && e.built && k.trains.length) {
          html += '<div>' + k.trains.map(function (i, n) {
            var tk = rep.kinds[i], hk = HOTKEYS[n];
            return '<button data-train="' + i + '"' + (hk ? ' data-key="' + hk + '"' : '') +
              (affordable(tk) ? '' : ' class="short"') + '>' + (hk ? '<kbd>' + hk + '</kbd>' : '') + 'Train ' + esc(kindName(i)) +
              '<span class="cost">' + esc(costText(tk)) + '</span></button>';
          }).join(' ') + '</div>';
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

  $('info-body').addEventListener('click', function (ev) {
    var b = ev.target.closest('button[data-train]');
    if (!b || !selected.length) return;
    var kind = +b.getAttribute('data-train');
    if (!affordable(rep.kinds[kind])) {
      toast('Train ' + kindName(kind) + ': not enough resources (need ' + missingText(shortfall(rep.kinds[kind])) + ')');
      return;
    }
    send({ type: 'train', target: selected[0], kind: kind });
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
  function placeProblem(g) {
    var k = rep.kinds[placing], fr = rep.frames[frameIndex()], why = null;
    for (var y = g.y; y < g.y + k.size; y++)
      for (var x = g.x; x < g.x + k.size; x++) {
        if (x < 0 || y < 0 || x >= rep.w || y >= rep.h) return 'outside the map';
        if (!fr.exp[1][y * rep.w + x]) why = 'not explored yet';
        else if (rep.terrain[y * rep.w + x] !== 0 && !why) why = 'rock or water in the way';
      }
    if (why) return why;
    fr.ents.forEach(function (e) {
      var ek = rep.kinds[e.kind];
      if (ek.cat === 'u' || why || !canSee(fr, 1, e)) return;
      var ex = Math.round(e.x / sub() - ek.size / 2), ey = Math.round(e.y / sub() - ek.size / 2);
      if (ex < g.x + k.size && g.x < ex + ek.size && ey < g.y + k.size && g.y < ey + ek.size)
        why = (ek.cat === 'n' ? 'a resource' : 'a building') + ' is in the way';
    });
    return why;
  }

  function drawGhost() {
    var k = rep.kinds[placing], g = ghostTile(), t = view.tile;
    var ok = !placeProblem(g);
    ctx.fillStyle = ok ? 'rgba(120,220,120,.35)' : 'rgba(230,80,60,.4)';
    ctx.fillRect(view.ox + g.x * t, view.oy + g.y * t, k.size * t, k.size * t);
    ctx.strokeStyle = ok ? '#8fe08f' : '#ff7a6a';
    ctx.lineWidth = 1;
    ctx.strokeRect(view.ox + g.x * t, view.oy + g.y * t, k.size * t, k.size * t);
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
        if (dist > Math.max(k.radius, unitDrawR(k) / view.tile * sub()) + slack) return;
        hits.push({ e: d.e, key: dist - 1e9 });  // units win over what they stand on
      } else {
        var half = k.size * sub() / 2;
        if (Math.abs(dx) > half || Math.abs(dy) > half) return;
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
    if (ev.button === 1) {  // middle button: drag the map
      ev.preventDefault();
      var q = canvasPos(ev);
      panDrag = { x: q.x, y: q.y };
      return;
    }
    var p = canvasPos(ev);
    if (ev.button === 2) {
      if (placing >= 0) { placing = -1; updateBuildPanel(); return; }
      if (live) rightClick(p, ev.shiftKey);
      return;
    }
    if (ev.button !== 0) return;
    if (live && placing >= 0) {
      var g = ghostTile();
      var builders = ownSelected().filter(function (e) { return rep.kinds[e.kind].canBuild; });
      var why = placeProblem(g);
      if (!why && !affordable(rep.kinds[placing]))
        why = 'not enough resources (need ' + missingText(shortfall(rep.kinds[placing])) + ')';
      if (why) {  // stay in placing mode so the player can try elsewhere
        toast('Cannot build ' + kindName(placing) + ' there: ' + why);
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
    if (miniDrag) miniLook(ev);
  });

  window.addEventListener('mouseup', function (ev) {
    if (ev.button === 1) panDrag = null;
    if (ev.button === 0) miniDrag = false;
    if (!drag || ev.button !== 0) return;
    var d = drag;
    drag = null;
    var small = Math.abs(d.x1 - d.x0) < 5 * view.dpr && Math.abs(d.y1 - d.y0) < 5 * view.dpr;
    if (small) {
      var e = pickForClick(d.x0, d.y0);
      if (ev.shiftKey && e) {
        var i = selected.indexOf(e.id);
        if (i >= 0) selected.splice(i, 1); else selected.push(e.id);
      } else {
        selected = e ? [e.id] : [];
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
    updateBuildPanel();
  });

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

  function rightClick(p, queue) {
    var units = ownSelected();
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
      var onSelf = bs.some(function (b) { return t0 && t0.id === b.id; });
      toast(onSelf ? 'Rally point cleared' : nodeId ? 'Rally point set: new workers will gather that ' + kindName(t0.kind)
        : 'Rally point set: new units will go there', 'info');
      return;
    }
    var ids = units.map(function (e) { return e.id; });
    var t = pickAt(p.x, p.y), s = toSub(p.x, p.y);
    var tx = Math.floor(s.x / sub()), ty = Math.floor(s.y / sub());
    if (t) {
      var k = rep.kinds[t.kind];
      if (k.cat === 'n') {
        var gatherers = units.filter(function (e) { return rep.kinds[e.kind].carry > 0; });
        if (gatherers.length) send({ type: 'gather', units: gatherers.map(function (e) { return e.id; }), target: t.id, queue: queue });
        var others = units.filter(function (e) { return rep.kinds[e.kind].carry <= 0; });
        if (others.length) send({ type: 'move', units: others.map(function (e) { return e.id; }), x: tx, y: ty, queue: queue });
        return;
      }
      if (t.owner && t.owner !== 1) { send({ type: 'attack', units: ids, target: t.id, queue: queue }); return; }
      if (t.owner === 1 && k.cat === 'b' && !t.built) {
        var bs = units.filter(function (e) { return rep.kinds[e.kind].canBuild; });
        if (bs.length) { send({ type: 'build', units: bs.map(function (e) { return e.id; }), target: t.id, queue: queue }); return; }
      }
    }
    if (tx < 0 || ty < 0 || tx >= rep.w || ty >= rep.h) return;
    var fr = rep.frames[frameIndex()];
    if (rep.terrain[ty * rep.w + tx] !== 0 && fr.exp[1][ty * rep.w + tx])
      toast('Cannot stand there; moving as close as possible', 'info');
    send({ type: 'move', units: ids, x: tx, y: ty, queue: queue });
  }

  window.addEventListener('keydown', function (ev) {
    if (ev.target.tagName === 'INPUT' || ev.target.tagName === 'SELECT') return;
    if (ev.key === ' ') { togglePlay(); ev.preventDefault(); }
    if (ev.key === 'Escape') { placing = -1; selected = []; updateBuildPanel(); }
    if (live && ev.key === '.') nextIdle();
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
    if (live && (ev.key === 's' || ev.key === 'S')) {
      var ids = ownSelected().map(function (e) { return e.id; });
      if (ids.length) send({ type: 'stop', units: ids });
    }
  });

  // -------------------------------------------------------- idle workers
  function idleWorkers() {
    var fr = rep.frames[rep.frames.length - 1], out = [];
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (e.owner === 1 && k.cat === 'u' && k.carry > 0 && e.order === 0 && !e.queued) out.push(e.id);
    });
    return out.sort(function (a, b) { return a - b; });
  }
  var idleKey = '';
  function updateIdle() {
    if (!live || !rep) return;
    var n = idleWorkers().length, key = String(n);
    if (key === idleKey) return;
    idleKey = key;
    var b = $('idle');
    b.textContent = 'Idle ' + name('worker') + 's: ' + n;
    b.classList.toggle('has', n > 0);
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
    keysHeld = {}; panDrag = null; miniDrag = false; mouseGone();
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
    var html = parts.length ? 'Groups ' + parts.join(' ') : '';
    if (html !== groupsKey) {
      groupsKey = html;
      $('groups').innerHTML = html;
      $('groups').hidden = !html;
    }
  }

  // Centre on player 1's main building (live start, H key).
  function lookHome() {
    if (!rep) return;
    var fr = rep.frames[rep.frames.length - 1], home = null;
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (!home && e.owner === 1 && k.cat === 'b' && roleOf(k) === 'hq') home = e;
    });
    if (home) lookAt(home.x / sub(), home.y / sub());
  }

  // ------------------------------------------------------------ controls
  var livePaused = false;
  function setLivePaused(p) {
    livePaused = p;
    $('play').textContent = p ? 'Resume' : 'Pause';
  }
  // The match is over: Pause and Concede mean nothing now, so they go
  // (Peggy, web review). New match stays.
  function liveOver() {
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
  $('speed').onchange = function () { speed = +$('speed').value; };
  $('scrub').oninput = function () { headTick = +$('scrub').value; };
  $('fog').onchange = function () { fogView = +$('fog').value; };

  function tick(now) {
    var dt = lastTime ? Math.min(0.25, (now - lastTime) / 1000) : 0;
    lastTime = now;
    if (rep) {
      var last = rep.frames[rep.frames.length - 1].tick;
      var tps = rep.meta.tps || 20;
      if (live) {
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
        }
      }
      updateHud();
      if (live) updateBuildPanel();
      ageToasts();
      ageGoal();
      updatePan(dt);
      updateGroupsLabel();
      updateIdle();
      updateTip();
    }
    draw();
    requestAnimationFrame(tick);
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
    ? '<b>Goal:</b> destroy every enemy unit and building.<br>Hover over anything on the map for its name.<br><b>Play:</b> left-click or drag to select your units; right-click ground to move, a resource to gather, an enemy to attack, your unfinished building to help build. Shift queues. S stops. "." or the Idle button picks the next idle worker. Click again on a crowd for the next unit in it. Wheel or +/- zooms; arrow keys, the middle mouse button, the screen edges or the minimap move around; H goes home. Q W E R T: the Train or Build buttons (the letter is on each button). Ctrl+1-9 (or Alt+1-9) stores the selection as a group, Shift+number adds to it, the number selects it, twice looks at it. With a building selected, right-click sets its rally point. With a worker selected, pick a building on the right and click to place it. Select a building to train units.'
    : 'Hover over anything on the map for its name.<br><b>Keys:</b> space plays or pauses. Click to select; shift-click adds. Fog shows what one player could see. Wheel or +/- zooms; arrow keys, the middle mouse button or the minimap move around.';

  // -------------------------------------------------------------- start
  speed = +$('speed').value;
  resize();
  // The live server answers samples.js with "window.RTS_LIVE = true".
  if (window.RTS_LIVE) {
    startLive();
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
    toPage: function (subX, subY) {
      var r = canvas.getBoundingClientRect();
      return { x: r.left + sx(subX) / view.dpr, y: r.top + sy(subY) / view.dpr };
    },
    // Test hooks (round 4): the Pop hint for the latest frame; the
    // under-attack check on the latest frame against a copy of it with
    // player 1's entity `id` given `hp` (throttle included); reset it.
    popFullHint: function () { return popFullHint(rep.frames[rep.frames.length - 1]); },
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
    // The toast text for one @V note line (test hook).
    noteText: function (line) {
      var f = line.trim().split(/\s+/).map(Number);
      return noteText(f[0], f[1], f[2], f[3], f[4], f.slice(5, 9));
    }
  };
})();
