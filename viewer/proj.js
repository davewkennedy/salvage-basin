// Salvage Basin viewer: the camera projection layer (Boomhauer,
// 2026-12-10). Every map-to-screen and screen-to-map conversion in the
// viewer goes through here, so the drawing code never assumes a
// straight top-down view. Two modes today:
//   top   straight down; exactly the old mapping (view.ox + x * tile)
//   tilt  "2.5D": the board turned by `angle` and tipped back by
//         `pitch`; things with height (buildings, units) rise off it
// A real 3D board later replaces this file and art.js; the rest of the
// viewer only asks "where is map point (x, y, z) on screen" and "which
// map point is under this pixel".
//
// Units: map x, y in tiles (fractions allowed), z (height) in tiles;
// screen in canvas pixels.
(function () {
  'use strict';

  function Proj() {
    this.mode = 'top';
    this.tile = 8;          // canvas px per tile (zoom)
    this.cx = 0;            // map point at the centre of the canvas
    this.cy = 0;
    this.W = 1;             // canvas size, px
    this.H = 1;
    this.angle = 0;         // board turn, radians (tilt mode)
    this.pitch = 0;         // tip back, radians (0 = top-down)
    this.update();
  }

  // Recompute the ground matrix after any field changed.
  //   u = (x - cx) cos a - (y - cy) sin a
  //   v = (x - cx) sin a + (y - cy) cos a
  //   X = W/2 + u tile,  Y = H/2 + v tile k - z tile h
  // with k = cos(pitch) (the board foreshortens) and h = sin(pitch)
  // (height shows). Top mode: a = 0, pitch = 0, so X = ox + x tile.
  Proj.prototype.update = function () {
    var ang = this.mode === 'top' ? 0 : this.angle;
    var pit = this.mode === 'top' ? 0 : this.pitch;
    var c = Math.cos(ang), s = Math.sin(ang), t = this.tile;
    this.k = Math.cos(pit);
    this.h = Math.sin(pit);
    this.cos = c;
    this.sin = s;
    // Ground matrix [a c e; b d f] (canvas setTransform order).
    this.a = c * t;
    this.b = s * t * this.k;
    this.c = -s * t;
    this.d = c * t * this.k;
    this.e = this.W / 2 - (this.a * this.cx + this.c * this.cy);
    this.f = this.H / 2 - (this.b * this.cx + this.d * this.cy);
    var det = this.a * this.d - this.b * this.c;
    this.det = det || 1e-9;
    return this;
  };

  Proj.prototype.isTop = function () { return this.mode === 'top'; };

  // Map (x, y, z) to canvas px.
  Proj.prototype.toScreen = function (x, y, z) {
    return {
      x: this.a * x + this.c * y + this.e,
      y: this.b * x + this.d * y + this.f - (z || 0) * this.tile * this.h
    };
  };
  Proj.prototype.X = function (x, y) { return this.a * x + this.c * y + this.e; };
  Proj.prototype.Y = function (x, y, z) {
    return this.b * x + this.d * y + this.f - (z || 0) * this.tile * this.h;
  };

  // Canvas px to the map point on the ground (z = 0) under it.
  Proj.prototype.toGround = function (X, Y) {
    var dx = X - this.e, dy = Y - this.f;
    return {
      x: (this.d * dx - this.c * dy) / this.det,
      y: (-this.b * dx + this.a * dy) / this.det
    };
  };

  // A screen-space offset (px) as a map offset (tiles), for panning.
  Proj.prototype.screenDelta = function (dX, dY) {
    return {
      x: (this.d * dX - this.c * dY) / this.det,
      y: (-this.b * dX + this.a * dY) / this.det
    };
  };

  // Set ctx so that drawing in map units (tiles) lands on the ground
  // plane, lifted by z tiles. Line widths are then in tiles too.
  Proj.prototype.ground = function (ctx, z) {
    ctx.setTransform(this.a, this.b, this.c, this.d, this.e,
                     this.f - (z || 0) * this.tile * this.h);
  };
  // Like ground() but centred on map point (x, y): local units = tiles,
  // origin at the point. For drawing one thing.
  Proj.prototype.at = function (ctx, x, y, z) {
    ctx.setTransform(this.a, this.b, this.c, this.d,
                     this.X(x, y), this.Y(x, y, z));
  };
  // An upright "billboard" at map point (x, y, z): screen-aligned axes,
  // scale = tile px per unit. Used for text and for things that should
  // face the camera.
  Proj.prototype.billboard = function (ctx, x, y, z) {
    ctx.setTransform(this.tile, 0, 0, this.tile, this.X(x, y), this.Y(x, y, z));
  };

  // Painter's order: larger = nearer the viewer (draw later).
  Proj.prototype.depth = function (x, y) {
    return (x - this.cx) * this.sin + (y - this.cy) * this.cos;
  };

  // The map rectangle (tiles, clamped to w x h) that covers the canvas,
  // with a margin, for culling.
  Proj.prototype.visibleRect = function (w, h, margin) {
    var m = margin || 0, pts = [
      this.toGround(0, 0), this.toGround(this.W, 0),
      this.toGround(0, this.H), this.toGround(this.W, this.H)
    ];
    if (!this.isTop()) {
      // Tall things south of the screen bottom still poke up into view.
      var lift = this.h ? 3 * this.h / Math.max(0.2, this.k) : 0;
      pts.push(this.toGround(0, this.H + lift * this.tile),
               this.toGround(this.W, this.H + lift * this.tile));
    }
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    pts.forEach(function (p) {
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    });
    return {
      x0: Math.max(0, Math.floor(x0 - m)), y0: Math.max(0, Math.floor(y0 - m)),
      x1: Math.min(w, Math.ceil(x1 + m)), y1: Math.min(h, Math.ceil(y1 + m))
    };
  };

  // The four canvas corners on the ground (for the minimap's view
  // outline, which is a rectangle only in top mode).
  Proj.prototype.viewQuad = function () {
    return [this.toGround(0, 0), this.toGround(this.W, 0),
            this.toGround(this.W, this.H), this.toGround(0, this.H)];
  };

  window.RtsProj = { Proj: Proj };
})();
