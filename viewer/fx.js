// Salvage Basin viewer: juice (Boomhauer, 2026-12-10). Particles,
// projectiles, swing flashes, decals, floating numbers, unit animation
// state and the day tint. All of it is cosmetic and lives only in the
// page: it reads two consecutive replay frames, works out what happened
// between them (a hit, a death, a delivery, a finished building) and
// shows it. Nothing here feeds back into the match.
//
// Positions are map tiles (x, y) plus a height z in tiles; drawing goes
// through the projection (proj.js), so effects work in every camera
// mode.
(function () {
  'use strict';

  var TAU = Math.PI * 2;
  var MAX_PARTS = 900, MAX_DECALS = 90, MAX_TRACKS = 1400, TRACK_LIFE = 40;
  var RES_COL = ['#6cc4ee', '#d08a52', '#ffffff', '#a6d050'];

  function Fx() {
    this.parts = [];
    this.decals = [];
    // Tracks in the sand: a ring of [x, y, dx, dy, born, hoof] (map
    // units), drawn as paired prints that fade over TRACK_LIFE s.
    this.tracks = new Float32Array(MAX_TRACKS * 6);
    this.trackN = 0;
    this.trackAt = 0;
    this.shots = [];
    this.anim = new Map();   // entity id -> { facing, walk, x, y, swing, seen, moving }
    this.events = [];        // for sound: { type, x, y }
    this.time = 0;
    this.lastHammer = new Map();
    this.lastGather = 0;
    this.seed = 1;
    this.devils = [];        // ambient: dust devils wandering open sand
    this.carrion = [];       // ambient: spots where units fell { x, y, heat, birds }
    this.devilWait = 6;
  }

  Fx.prototype.rand = function () {
    // Cosmetic randomness only (never touches the match).
    this.seed = (this.seed * 1103515245 + 12345) & 0x7fffffff;
    return this.seed / 0x7fffffff;
  };

  // Forget everything transient (after a scrub or a big jump).
  Fx.prototype.reset = function (keepDecals) {
    this.parts.length = 0;
    this.shots.length = 0;
    this.events.length = 0;
    if (!keepDecals) { this.decals.length = 0; this.trackN = 0; this.trackAt = 0; }
    this.devils.length = 0;
    this.carrion.length = 0;
    this.anim.forEach(function (a) { a.swing = 0; });
  };

  Fx.prototype.add = function (p) {
    // Reduced effects (viewer: View > Reduce effects): fewer at once.
    while (this.parts.length >= (this.low ? 250 : MAX_PARTS)) this.parts.shift();
    p.age = 0;
    this.parts.push(p);
    return p;
  };

  // --------------------------------------------------------- emitters
  Fx.prototype.dust = function (x, y, n, spread, col, big) {
    for (var i = 0; i < n; i++) {
      var a = this.rand() * TAU, sp = (0.3 + this.rand() * 0.7) * (spread || 1);
      this.add({ k: 'dust', x: x + Math.cos(a) * 0.1, y: y + Math.sin(a) * 0.1, z: 0.05,
                 vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, vz: 0.15 + this.rand() * 0.2,
                 life: 0.7 + this.rand() * 0.8 * (big ? 2 : 1), r: (big ? 0.35 : 0.14) + this.rand() * 0.12,
                 col: col || '170,140,100' });
    }
  };
  Fx.prototype.sparks = function (x, y, z, n, col, power) {
    for (var i = 0; i < n; i++) {
      var a = this.rand() * TAU, sp = (0.8 + this.rand() * 1.6) * (power || 1);
      this.add({ k: 'spark', x: x, y: y, z: z || 0.3, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
                 vz: 1 + this.rand() * 1.5, life: 0.25 + this.rand() * 0.3, col: col || '#ffd27a' });
    }
  };
  Fx.prototype.debris = function (x, y, n, cols, power) {
    for (var i = 0; i < n; i++) {
      var a = this.rand() * TAU, sp = (0.5 + this.rand() * 1.5) * (power || 1);
      this.add({ k: 'chunk', x: x, y: y, z: 0.2, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
                 vz: 1.5 + this.rand() * 2 * (power || 1), life: 1.6 + this.rand(), rot: this.rand() * TAU,
                 vr: (this.rand() - 0.5) * 12, s: 0.05 + this.rand() * 0.08 * (power || 1),
                 col: cols[Math.floor(this.rand() * cols.length)] });
    }
  };
  Fx.prototype.smoke = function (x, y, z) {
    this.add({ k: 'smoke', x: x + (this.rand() - 0.5) * 0.3, y: y + (this.rand() - 0.5) * 0.3, z: z || 0.4,
               vx: 0.15 + this.rand() * 0.1, vy: -0.05, vz: 0.5 + this.rand() * 0.3,
               life: 2 + this.rand() * 1.5, r: 0.15 + this.rand() * 0.1 });
  };
  Fx.prototype.ring = function (x, y, r1, col, life) {
    this.add({ k: 'ring', x: x, y: y, z: 0.02, r: r1, life: life || 0.5, col: col || '255,233,168' });
  };
  // An order marker: four chevrons closing in on the spot.
  Fx.prototype.marker = function (x, y, col) {
    this.add({ k: 'marker', x: x, y: y, z: 0, life: 0.55, col: col });
  };
  Fx.prototype.text = function (x, y, s, col, life) {
    this.add({ k: 'text', x: x, y: y, z: 0.6, vz: life ? 0.35 : 0.6, vx: 0, vy: 0, life: life || 1.4, s: s, col: col });
  };
  Fx.prototype.slash = function (x, y, ang, col) {
    this.add({ k: 'slash', x: x, y: y, z: 0.25, ang: ang, life: 0.22, col: col || '255,245,220' });
  };
  Fx.prototype.decal = function (x, y, kind, size) {
    if (this.decals.length >= MAX_DECALS) this.decals.shift();
    var pts = [];
    for (var i = 0; i < 7; i++) pts.push(this.rand(), this.rand(), this.rand());
    this.decals.push({ x: x, y: y, k: kind, s: size || 0.5, age: 0, life: kind === 'rubble' ? 45 : 25, pts: pts });
  };
  // A thrown stone: arcs from (x0, y0) to (x1, y1).
  Fx.prototype.shot = function (x0, y0, x1, y1, onHit) {
    var d = Math.hypot(x1 - x0, y1 - y0);
    this.shots.push({ x0: x0, y0: y0, x1: x1, y1: y1, t: 0, dur: Math.max(0.12, d * 0.09), h: 0.25 + d * 0.12, onHit: onHit });
  };
  Fx.prototype.event = function (type, x, y) {
    if (this.events.length < 64) this.events.push({ type: type, x: x, y: y });
  };

  // ------------------------------------------------- frame-diff events
  // Work out what happened between frames a and b (consecutive in the
  // replay or live stream) and show it. info = { kinds, sub, see(e) ->
  // bool, roleOf(kind) }.
  Fx.prototype.observe = function (a, b, info) {
    var self = this, K = info.kinds, S = info.sub, see = info.see;
    var tx = function (e) { return e.x / S; }, ty = function (e) { return e.y / S; };
    // Attackers by target, for shots and swings.
    var byTarget = new Map();
    b.ents.forEach(function (e) {
      if (e.order === 4 && e.target && K[e.kind].cat === 'u') {
        var l = byTarget.get(e.target);
        if (!l) byTarget.set(e.target, l = []);
        l.push(e);
      }
    });
    b.ents.forEach(function (e) {
      var k = K[e.kind], p = a.ents.get(e.id), vis = see(e);
      if (!p) {
        if (!vis) return;
        if (k.cat === 'b') {
          self.dust(tx(e), ty(e), 10, k.size * 0.6, null, true);
          self.event('place', tx(e), ty(e));
        } else if (k.cat === 'u') {
          self.dust(tx(e), ty(e), 5, 0.6);
          self.ring(tx(e), ty(e), 0.7, '255,233,168', 0.6);
          self.event('spawn', tx(e), ty(e));
          if (info.nameOf && info.mine && info.mine(e)) self.text(tx(e), ty(e) - 0.3, '+ ' + info.nameOf(e.kind), '#ffe9a8');
        }
        return;
      }
      if (k.cat === 'n') return;
      // Damage.
      if (e.hp < p.hp && vis) {
        var atk = byTarget.get(e.id) || [];
        var shown = 0;
        atk.forEach(function (u) {
          if (shown >= 3) return;
          var uk = K[u.kind], ax = tx(u), ay = ty(u), ang = Math.atan2(ty(e) - ay, tx(e) - ax);
          var an = self.animFor(u.id);
          an.swing = 1;
          an.facing = ang;
          if (uk.range > 0) {
            var ex = tx(e), ey = ty(e);
            self.shot(ax, ay, ex, ey, function () { self.sparks(ex, ey, 0.3, 4, '#e8dcc0', 0.6); });
            self.event('throw', ax, ay);
          } else {
            self.slash(ax + Math.cos(ang) * 0.3, ay + Math.sin(ang) * 0.3, ang);
            self.event(k.cat === 'b' ? 'clang' : 'hit', tx(e), ty(e));
          }
          shown++;
        });
        if (!atk.length) self.event('hit', tx(e), ty(e));
        if (k.cat === 'b') {
          self.sparks(tx(e) + (self.rand() - 0.5) * k.size * 0.6, ty(e) + (self.rand() - 0.5) * k.size * 0.6, 0.5, 5, '#ffcf6a');
          if (self.rand() < 0.5) self.debris(tx(e), ty(e), 2, ['#8a857c', '#7a5a3a', '#9c8a74'], 0.6);
        } else {
          self.sparks(tx(e), ty(e), 0.3, 3, '#ffe9b0', 0.5);
        }
      }
      if (!vis) return;
      if (k.cat === 'b') {
        if (!p.built && e.built) {
          self.dust(tx(e), ty(e), 14, k.size * 0.7, '220,200,160', true);
          self.ring(tx(e), ty(e), k.size * 0.9, '255,233,168', 0.8);
          self.sparks(tx(e), ty(e), 1, 10, '#fff2c0', 1.2);
          self.event('built', tx(e), ty(e));
          if (info.nameOf && info.mine && info.mine(e)) self.text(tx(e), ty(e) - k.size * 0.3, info.nameOf(e.kind) + ' ready', '#bfe8a0');
        } else if (!e.built && e.progress > p.progress) {
          var last = self.lastHammer.get(e.id) || 0;
          if (self.time - last > 0.45) {
            self.lastHammer.set(e.id, self.time);
            var hx = tx(e) + (self.rand() - 0.5) * k.size * 0.7, hy = ty(e) + (self.rand() - 0.5) * k.size * 0.7;
            self.sparks(hx, hy, 0.5, 3, '#ffd890', 0.5);
            self.dust(hx, hy, 1, 0.3);
            self.event('hammer', hx, hy);
          }
        }
        return;
      }
      // Units: gathering and delivering.
      if (k.carry > 0) {
        if (e.carry > p.carry && e.order === 2) {
          var node = b.ents.get(e.target), nx = node ? tx(node) : tx(e), ny = node ? ty(node) : ty(e);
          var res = e.carryKind;
          var col = RES_COL[res] || '#fff';
          if (res === 0) self.droplets(nx, ny, 3);
          else if (res === 3) self.leaves(nx, ny, 2);
          else self.sparks(nx, ny, 0.25, res === 2 ? 3 : 4, col, 0.5);
          if (self.time - self.lastGather > 0.18) { self.lastGather = self.time; self.event('gather' + res, nx, ny); }
        }
        if (p.carry > 0 && e.carry === 0 && (p.order === 3 || e.order === 2 || e.order === 0)) {
          self.text(tx(e), ty(e), '+' + p.carry, RES_COL[p.carryKind] || '#fff');
          self.event('deliver', tx(e), ty(e));
        }
      }
    });
    // Gone since the last frame: died, collapsed, used up.
    a.ents.forEach(function (p) {
      if (b.ents.has(p.id)) return;
      var k = K[p.kind];
      if (!see(p)) return;
      var x = tx(p), y = ty(p);
      if (k.cat === 'u') {
        self.dust(x, y, 6, 0.8);
        self.debris(x, y, 5, [info.team(p.owner), '#5b4a33', '#8a857c', '#d9c39a'], 0.8);
        self.decal(x, y, 'scorch', 0.45);
        self.event('die', x, y);
        self.feedBirds(x, y);
      } else if (k.cat === 'b') {
        self.dust(x, y, 22, k.size * 0.8, '150,125,95', true);
        self.debris(x, y, 18, ['#8a857c', '#7a5a3a', '#9c8a74', info.team(p.owner), '#5e5850'], 1.4);
        self.sparks(x, y, 0.6, 12, '#ffb050', 1.4);
        for (var s = 0; s < 6; s++) self.smoke(x, y, 0.5);
        self.decal(x, y, 'rubble', k.size * 0.55);
        self.event('collapse', x, y);
      } else {
        self.dust(x, y, 6, 0.5, '200,180,140');
        self.event('depleted', x, y);
      }
    });
  };
  // ------------------------------------------------------ ambient life
  // Cosmetic only, and cheap: at most 2 dust devils and 6 birds.
  // A unit falling marks a spot; after a few falls there, birds come
  // and circle it for a while.
  Fx.prototype.feedBirds = function (x, y) {
    for (var i = 0; i < this.carrion.length; i++) {
      var c = this.carrion[i];
      if (Math.abs(c.x - x) < 5 && Math.abs(c.y - y) < 5) {
        c.heat = Math.min(6, c.heat + 1);
        c.age = 0;
        return;
      }
    }
    if (this.carrion.length >= 3) this.carrion.shift();
    this.carrion.push({ x: x, y: y, heat: 1, age: 0, birds: [] });
  };
  // env: { on, w, h, open(x, y) -> bool, wind: radians }
  Fx.prototype.ambient = function (dt, env) {
    if (!env.on) { this.devils.length = 0; this.carrion.length = 0; return; }
    var self = this;
    // Dust devils: born on open sand now and then, drift with the wind,
    // wobble, die after 8-16 s or on rock or water.
    this.devilWait -= dt;
    if (this.devilWait <= 0 && this.devils.length < 2) {
      this.devilWait = 10 + this.rand() * 14;
      for (var tries = 0; tries < 8; tries++) {
        var x = 2 + this.rand() * (env.w - 4), y = 2 + this.rand() * (env.h - 4);
        if (env.open(x, y)) { this.devils.push({ x: x, y: y, age: 0, life: 8 + this.rand() * 8, ph: this.rand() * 6.3, s: 0.7 + this.rand() * 0.5 }); break; }
      }
    }
    var wx = Math.cos(env.wind), wy = Math.sin(env.wind);
    this.devils = this.devils.filter(function (d) {
      d.age += dt;
      d.x += (wx * 0.45 + Math.sin(d.age * 0.9 + d.ph) * 0.35) * dt;
      d.y += (wy * 0.45 + Math.cos(d.age * 0.7 + d.ph) * 0.35) * dt;
      if (!env.open(d.x, d.y) && d.age < d.life - 1.2) d.age = d.life - 1.2;  // fade out
      if (self.rand() < dt * 4) self.dust(d.x, d.y, 1, 0.3 * d.s);
      return d.age < d.life;
    });
    // Birds: each carrion spot with heat >= 2 keeps up to 3 birds.
    this.carrion = this.carrion.filter(function (c) {
      c.age += dt;
      var want = c.age > 45 ? 0 : Math.min(3, c.heat - 1);
      while (c.birds.length < want) {
        c.birds.push({ a: self.rand() * 6.3, r: 1.6 + self.rand() * 1.6, w: (self.rand() < 0.5 ? -1 : 1) * (0.35 + self.rand() * 0.25),
                       z: 2.6 + self.rand() * 1.2, flap: self.rand() * 6, arrive: 0 });
      }
      c.birds.forEach(function (b) { b.a += b.w * dt; b.flap += dt * 5; b.arrive = Math.min(1, b.arrive + dt / 3); });
      if (want === 0) c.birds.forEach(function (b) { b.arrive = Math.max(0, b.arrive - dt / 1.5); });
      // A spot lives until its birds have left (or 45 s with no birds).
      return !(c.age > 45 && c.birds.every(function (b) { return b.arrive <= 0; }));
    });
  };
  Fx.prototype.drawAmbient = function (ctx, proj, dpr) {
    var T = proj.tile, top = proj.isTop(), t = this.time;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // Dust devils: a leaning funnel of a few swirling rings.
    this.devils.forEach(function (d) {
      var X = proj.X(d.x, d.y), Y = proj.Y(d.x, d.y, 0);
      if (X < -80 || Y < -120 || X > proj.W + 80 || Y > proj.H + 80) return;
      var fade = Math.min(1, d.age / 1.5, (d.life - d.age) / 1.2), H = 2 * d.s * T * (top ? 0.8 : proj.h + 0.2);
      for (var i = 0; i < 6; i++) {
        var u = i / 5, ry = 0.1 + u * 0.55, lean = Math.sin(t * 1.3 + d.ph + u * 2) * 0.25 * T * u;
        var cx = X + lean, cy = Y - u * H, rx = (0.15 + u * 0.65) * d.s * T;
        ctx.strokeStyle = 'rgba(120,88,52,' + (0.5 * fade * (1 - u * 0.4)).toFixed(3) + ')';
        ctx.lineWidth = Math.max(1.5, T * 0.07);
        ctx.beginPath();
        var a0 = t * 7 + i * 1.3 + d.ph;
        ctx.ellipse(cx, cy, rx, rx * ry, 0, a0, a0 + 4.2);
        ctx.stroke();
      }
    });
    // Birds: dark gliding "v" shapes; their shadows sweep the ground.
    this.carrion.forEach(function (c) {
      c.birds.forEach(function (b) {
        var bx = c.x + Math.cos(b.a) * b.r, by = c.y + Math.sin(b.a) * b.r * 0.8;
        var z = b.z + (1 - b.arrive) * 6;
        var X = proj.X(bx, by), Y = proj.Y(bx, by, z), sY = proj.Y(bx, by, 0);
        if (top) Y = sY - z * T * 0.5 - (1 - b.arrive) * 400 * dpr;
        if (X < -60 || Y < -60 || X > proj.W + 60 || Y > proj.H + 60) return;
        var al = b.arrive;
        ctx.fillStyle = 'rgba(30,20,12,' + (0.16 * al).toFixed(3) + ')';
        ctx.beginPath(); ctx.ellipse(X + (top ? z * T * 0.25 : 0), sY, T * 0.22, T * 0.07, 0, 0, 6.29); ctx.fill();
        var s = T * 0.32, fl = Math.sin(b.flap) * 0.35 * (Math.sin(b.flap * 0.21) > 0.3 ? 1 : 0.2);
        var dir = Math.cos(b.a) * b.w > 0 ? 1 : -1;
        ctx.strokeStyle = 'rgba(28,20,14,' + (0.85 * al).toFixed(3) + ')';
        ctx.lineWidth = Math.max(1.2, T * 0.05);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(X - s, Y - s * (0.25 + fl));
        ctx.quadraticCurveTo(X - s * 0.4, Y - s * 0.05, X, Y);
        ctx.quadraticCurveTo(X + s * 0.4, Y - s * 0.05, X + s, Y - s * (0.25 + fl));
        ctx.stroke();
        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath(); ctx.arc(X + dir * s * 0.12, Y + s * 0.02, Math.max(1, T * 0.04), 0, 6.29); ctx.fill();
      });
    });
  };

  Fx.prototype.droplets = function (x, y, n) {
    for (var i = 0; i < n; i++) {
      var a = this.rand() * TAU, sp = 0.4 + this.rand() * 0.6;
      this.add({ k: 'drop', x: x, y: y, z: 0.15, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, vz: 1.2 + this.rand(), life: 0.5, col: '#9fdcf2' });
    }
  };
  Fx.prototype.leaves = function (x, y, n) {
    for (var i = 0; i < n; i++) {
      var a = this.rand() * TAU;
      this.add({ k: 'leaf', x: x, y: y, z: 0.3, vx: Math.cos(a) * 0.4, vy: Math.sin(a) * 0.4, vz: 0.6, life: 0.9,
                 rot: this.rand() * TAU, vr: 6, col: this.rand() < 0.5 ? '#9cc04a' : '#d4b648' });
    }
  };

  // Per-unit animation state, updated each drawn frame from the
  // interpolated position.
  Fx.prototype.animFor = function (id) {
    var a = this.anim.get(id);
    if (!a) { a = { facing: Math.PI / 2, walk: 0, x: null, y: null, swing: 0, seen: 0, moving: false, dust: 0 }; this.anim.set(id, a); }
    return a;
  };
  // x, y in tiles; face: angle to face when standing (or null); fast:
  // a mount (kicks up more dust). Returns the state.
  Fx.prototype.stepUnit = function (id, x, y, face, dt, fast, visible) {
    var a = this.animFor(id);
    a.seen = this.time;
    if (a.x === null) { a.x = x; a.y = y; }
    var dx = x - a.x, dy = y - a.y, d = Math.hypot(dx, dy);
    a.moving = d > 0.0015 && dt > 0;
    if (a.moving) {
      a.walk += d * (fast ? 9 : 14);
      turnToward(a, Math.atan2(dy, dx), dt * 10);
      a.dust += d;
      a.step = (a.step || 0) + d;
      if (visible && !this.low && a.step > (fast ? 0.5 : 0.32)) {
        a.step = 0;
        var o = this.trackAt * 6, T = this.tracks;
        T[o] = x; T[o + 1] = y; T[o + 2] = dx / d; T[o + 3] = dy / d; T[o + 4] = this.time; T[o + 5] = fast ? 1 : 0;
        this.trackAt = (this.trackAt + 1) % MAX_TRACKS;
        if (this.trackN < MAX_TRACKS) this.trackN++;
      }
      if (visible && a.dust > (fast ? 0.35 : 0.8)) {
        a.dust = 0;
        this.add({ k: 'dust', x: x - Math.cos(a.facing) * 0.15, y: y - Math.sin(a.facing) * 0.15, z: 0.02,
                   vx: -Math.cos(a.facing) * 0.2, vy: -Math.sin(a.facing) * 0.2, vz: 0.1,
                   life: 0.6 + this.rand() * 0.4, r: fast ? 0.16 : 0.09, col: '175,145,105' });
      }
    } else if (face !== null && face !== undefined) {
      turnToward(a, face, dt * 6);
    }
    if (a.swing > 0) a.swing = Math.max(0, a.swing - dt * 2.5);
    a.x = x; a.y = y;
    return a;
  };
  function turnToward(a, target, rate) {
    var d = target - a.facing;
    while (d > Math.PI) d -= TAU;
    while (d < -Math.PI) d += TAU;
    a.facing += d * Math.min(1, rate);
  }

  // ---------------------------------------------------------- update
  Fx.prototype.update = function (dt) {
    this.time += dt;
    var ps = this.parts, n = 0;
    for (var i = 0; i < ps.length; i++) {
      var p = ps[i];
      p.age += dt;
      if (p.age >= p.life) continue;
      if (p.vx !== undefined) {
        p.x += p.vx * dt; p.y += p.vy * dt;
        if (p.k === 'spark' || p.k === 'chunk' || p.k === 'drop') {
          p.vz -= 6 * dt;
          p.z += p.vz * dt;
          if (p.z < 0) {
            p.z = 0;
            if (p.k === 'chunk') { p.vz = -p.vz * 0.3; p.vx *= 0.5; p.vy *= 0.5; p.vr *= 0.5; }
            else { p.vz = 0; p.vx = p.vy = 0; }
          }
        } else {
          p.z += (p.vz || 0) * dt;
          p.vx *= 1 - dt * 1.5; p.vy *= 1 - dt * 1.5;
        }
        if (p.vr) p.rot += p.vr * dt;
      }
      ps[n++] = p;
    }
    ps.length = n;
    var ss = this.shots, m = 0;
    for (i = 0; i < ss.length; i++) {
      ss[i].t += dt;
      if (ss[i].t >= ss[i].dur) { if (ss[i].onHit) ss[i].onHit(); continue; }
      ss[m++] = ss[i];
    }
    ss.length = m;
    var ds = this.decals, q = 0;
    for (i = 0; i < ds.length; i++) { ds[i].age += dt; if (ds[i].age < ds[i].life) ds[q++] = ds[i]; }
    ds.length = q;
    // Drop animation state of units not drawn for a while.
    if (Math.floor(this.time) !== Math.floor(this.time - dt)) {
      var now = this.time;
      this.anim.forEach(function (a, id, map) { if (now - a.seen > 5) map.delete(id); });
    }
  };

  // ----------------------------------------------------------- drawing
  // Decals lie on the ground: under the units and buildings.
  // Tracks: four alpha steps, one path each, so a thousand prints cost
  // four fills. Feet leave two small staggered prints, a strider two
  // wide hoof marks. Kept flat on the ground (map units).
  Fx.prototype.drawTracks = function (ctx, proj) {
    if (!this.trackN) return;
    var T = this.tracks, now = this.time, paths = [[], [], [], []];
    for (var i = 0; i < this.trackN; i++) {
      var o = i * 6, age = now - T[o + 4];
      if (age > TRACK_LIFE || age < 0) continue;
      paths[Math.min(3, Math.floor(age / TRACK_LIFE * 4))].push(o);
    }
    proj.ground(ctx);
    for (var b = 0; b < 4; b++) {
      if (!paths[b].length) continue;
      ctx.fillStyle = 'rgba(92,64,38,' + (0.4 * (1 - b / 4)).toFixed(3) + ')';
      ctx.beginPath();
      for (var j = 0; j < paths[b].length; j++) {
        var q = paths[b][j], x = T[q], y = T[q + 1], ux = T[q + 2], uy = T[q + 3], px = -uy, py = ux;
        var w = T[q + 5] ? 0.11 : 0.06, sz = T[q + 5] ? 0.08 : 0.05;
        ctx.rect(x + px * w - sz / 2, y + py * w - sz / 2, sz, sz);
        ctx.rect(x - px * w + ux * 0.12 - sz / 2, y - py * w + uy * 0.12 - sz / 2, sz, sz);
      }
      ctx.fill();
    }
  };

  Fx.prototype.drawGround = function (ctx, proj) {
    this.drawTracks(ctx, proj);
    for (var i = 0; i < this.decals.length; i++) {
      var d = this.decals[i], f = Math.min(1, (d.life - d.age) / 5);
      proj.at(ctx, d.x, d.y, 0);
      ctx.globalAlpha = f;
      if (d.k === 'scorch') {
        var g = ctx.createRadialGradient(0, 0, 0, 0, 0, d.s);
        g.addColorStop(0, 'rgba(40,26,16,.55)'); g.addColorStop(1, 'rgba(40,26,16,0)');
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(0, 0, d.s, 0, TAU); ctx.fill();
      } else {
        for (var k = 0; k < 7; k++) {
          var a = d.pts[k * 3] * TAU, r = d.pts[k * 3 + 1] * d.s, s = 0.1 + d.pts[k * 3 + 2] * 0.18;
          ctx.fillStyle = k % 2 ? '#7d7266' : '#5d5248';
          ctx.save();
          ctx.translate(Math.cos(a) * r, Math.sin(a) * r);
          ctx.rotate(a * 3);
          ctx.fillRect(-s / 2, -s / 3, s, s * 0.66);
          ctx.restore();
        }
        var g2 = ctx.createRadialGradient(0, 0, 0, 0, 0, d.s * 1.2);
        g2.addColorStop(0, 'rgba(30,20,12,.4)'); g2.addColorStop(1, 'rgba(30,20,12,0)');
        ctx.fillStyle = g2;
        ctx.beginPath(); ctx.arc(0, 0, d.s * 1.2, 0, TAU); ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  };

  // Particles, shots and text: in screen space, sized by the zoom.
  Fx.prototype.drawAir = function (ctx, proj, dpr) {
    var T = proj.tile;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    for (var i = 0; i < this.parts.length; i++) {
      var p = this.parts[i], f = p.age / p.life, X = proj.X(p.x, p.y), Y = proj.Y(p.x, p.y, p.z);
      if (X < -60 || Y < -60 || X > proj.W + 60 || Y > proj.H + 60) continue;
      // Top mode has no height: show it as a nudge upward on screen.
      if (proj.isTop()) Y -= p.z * T * 0.5;
      switch (p.k) {
        case 'dust':
        case 'smoke':
          var r = (p.r + f * p.r * 1.8) * T, al = (1 - f) * (p.k === 'smoke' ? 0.45 : 0.4);
          ctx.fillStyle = p.k === 'smoke' ? 'rgba(70,64,60,' + al.toFixed(3) + ')' : 'rgba(' + p.col + ',' + al.toFixed(3) + ')';
          ctx.beginPath(); ctx.arc(X, Y, Math.max(0.5, r), 0, TAU); ctx.fill();
          break;
        case 'spark':
        case 'drop':
          ctx.fillStyle = p.col;
          ctx.globalAlpha = 1 - f;
          var s = Math.max(1.2 * dpr, T * 0.05);
          ctx.fillRect(X - s / 2, Y - s / 2, s, s);
          ctx.globalAlpha = 1;
          break;
        case 'chunk':
        case 'leaf':
          ctx.save();
          ctx.translate(X, Y);
          ctx.rotate(p.rot);
          ctx.globalAlpha = f > 0.7 ? (1 - f) / 0.3 : 1;
          ctx.fillStyle = p.col;
          var cs = Math.max(1.5 * dpr, (p.s || 0.06) * T);
          ctx.fillRect(-cs, -cs * 0.6, cs * 2, cs * 1.2);
          ctx.restore();
          break;
        case 'ring':
          ctx.strokeStyle = 'rgba(' + p.col + ',' + (1 - f).toFixed(3) + ')';
          ctx.lineWidth = Math.max(1, T * 0.06);
          ctx.save();
          proj.at(ctx, p.x, p.y, 0.02);
          ctx.lineWidth = 0.06;
          ctx.beginPath(); ctx.arc(0, 0, p.r * (0.3 + f), 0, TAU); ctx.stroke();
          ctx.restore();
          break;
        case 'marker':
          ctx.save();
          proj.at(ctx, p.x, p.y, 0);
          ctx.strokeStyle = 'rgba(' + p.col + ',' + (1 - f * f).toFixed(3) + ')';
          ctx.lineWidth = 0.07;
          ctx.lineJoin = 'round';
          var mr = 0.55 * (1 - f) + 0.12;
          for (var q = 0; q < 4; q++) {
            var qa = q * Math.PI / 2 + Math.PI / 4, qc = Math.cos(qa), qs = Math.sin(qa);
            ctx.beginPath();
            ctx.moveTo(qc * mr - qs * 0.12, qs * mr + qc * 0.12);
            ctx.lineTo(qc * (mr - 0.12), qs * (mr - 0.12));
            ctx.lineTo(qc * mr + qs * 0.12, qs * mr - qc * 0.12);
            ctx.stroke();
          }
          ctx.beginPath(); ctx.arc(0, 0, 0.3 + f * 0.4, 0, TAU);
          ctx.strokeStyle = 'rgba(' + p.col + ',' + (0.5 * (1 - f)).toFixed(3) + ')';
          ctx.lineWidth = 0.03; ctx.stroke();
          ctx.restore();
          break;
        case 'slash':
          ctx.save();
          proj.at(ctx, p.x, p.y, 0);
          ctx.strokeStyle = 'rgba(' + p.col + ',' + (0.9 * (1 - f)).toFixed(3) + ')';
          ctx.lineWidth = 0.09 * (1 - f) + 0.02;
          ctx.lineCap = 'round';
          ctx.beginPath(); ctx.arc(0, 0, 0.32, p.ang - 1.1 + f * 0.6, p.ang + 0.4 + f * 0.6); ctx.stroke();
          ctx.restore();
          break;
        case 'text':
          var fs = Math.max(11 * dpr, Math.min(22 * dpr, T * 0.45));
          ctx.font = 'bold ' + Math.round(fs) + 'px Bahnschrift, "Segoe UI", sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.globalAlpha = f < 0.7 ? 1 : (1 - f) / 0.3;
          ctx.lineWidth = Math.max(2, fs / 5);
          ctx.strokeStyle = 'rgba(20,12,6,.85)';
          ctx.strokeText(p.s, X, Y);
          ctx.fillStyle = p.col;
          ctx.fillText(p.s, X, Y);
          ctx.globalAlpha = 1;
          break;
      }
    }
    // Stones in flight, with a shadow on the ground.
    for (var j = 0; j < this.shots.length; j++) {
      var sh = this.shots[j], u = sh.t / sh.dur;
      var x = sh.x0 + (sh.x1 - sh.x0) * u, y = sh.y0 + (sh.y1 - sh.y0) * u, z = 0.3 + sh.h * 4 * u * (1 - u);
      var gx = proj.X(x, y), gy = proj.Y(x, y, 0);
      var sx = gx, sy = proj.isTop() ? gy - z * T * 0.6 : proj.Y(x, y, z);
      ctx.fillStyle = 'rgba(30,20,12,.3)';
      ctx.beginPath(); ctx.arc(gx, gy, Math.max(1, T * 0.05), 0, TAU); ctx.fill();
      ctx.fillStyle = '#d8cdb8';
      ctx.strokeStyle = '#3b2c20';
      ctx.lineWidth = Math.max(0.8, T * 0.015);
      ctx.beginPath(); ctx.arc(sx, sy, Math.max(1.5 * dpr, T * 0.07), 0, TAU); ctx.fill(); ctx.stroke();
    }
  };

  // ---------------------------------------------------------- day tint
  // A slow day: one full cycle per DAY_TICKS of match time (8 minutes at
  // 20 ticks a second), starting mid-morning. Returns a see-through
  // overlay colour (a plain blend: cheaper than multiply where there is
  // no GPU) and how dark it is (0 day .. 1 deep night) for the lamps.
  var DAY_TICKS = 9600;
  var KEYS = [  // [phase 0..1, r, g, b, alpha]
    [0.00, 255, 220, 170, 0.04],   // mid-morning
    [0.25, 255, 245, 220, 0.00],   // noon
    [0.45, 255, 170, 70, 0.12],    // late afternoon, golden
    [0.55, 170, 70, 95, 0.24],     // dusk
    [0.68, 12, 22, 78, 0.44],      // night
    [0.82, 12, 22, 78, 0.44],      // night
    [0.92, 230, 130, 120, 0.14],   // dawn
    [1.00, 255, 220, 170, 0.04]
  ];
  function dayTint(tick) {
    var ph = ((tick % DAY_TICKS) + DAY_TICKS) % DAY_TICKS / DAY_TICKS;
    for (var i = 0; i < KEYS.length - 1; i++) {
      var a = KEYS[i], b = KEYS[i + 1];
      if (ph >= a[0] && ph <= b[0]) {
        var f = (ph - a[0]) / (b[0] - a[0]);
        f = f * f * (3 - 2 * f);
        var c = [1, 2, 3, 4].map(function (j) { return a[j] + (b[j] - a[j]) * f; });
        var night = Math.max(0, Math.min(1, (c[3] - 0.12) / 0.2)) * (c[2] < 120 ? 1 : 0.3);
        return { col: 'rgba(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ',' + c[3].toFixed(3) + ')',
                 alpha: c[3], night: night, phase: ph };
      }
    }
    return { col: 'rgba(0,0,0,0)', alpha: 0, night: 0, phase: ph };
  }

  window.RtsFx = { Fx: Fx, dayTint: dayTint, RES_COL: RES_COL };
})();
