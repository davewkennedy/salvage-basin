// Salvage Basin viewer: procedural art (Boomhauer, 2026-12-10).
// Everything here is drawn with canvas paths and gradients: no image
// files, nothing copied. The light comes from the upper left.
//
// Separation: these functions only draw. They get a 2D context already
// set up by the projection layer (proj.js) so that one unit = one tile,
// with the origin at the thing's centre. They never look at the replay
// or the camera. A 3D board later can replace this file whole.
(function () {
  'use strict';

  var TAU = Math.PI * 2;

  // ------------------------------------------------------------ helpers
  function hash2(x, y) {
    var h = (x * 374761393 + y * 668265263) | 0;
    h = (h ^ (h >>> 13)) * 1274126177 | 0;
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }
  // A small deterministic random stream from a seed (per entity id, per
  // tile), so a thing looks the same every frame and every visit.
  function rng(seed) {
    var s = (seed * 2654435761) >>> 0 || 1;
    return function () {
      s ^= s << 13; s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5; s >>>= 0;
      return s / 4294967296;
    };
  }
  function smooth(t) { return t * t * (3 - 2 * t); }
  function vnoise(x, y) {
    var xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
    var a = hash2(xi, yi), b = hash2(xi + 1, yi), c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1);
    var u = smooth(xf), v = smooth(yf);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  }
  function fbm(x, y, oct) {
    var s = 0, amp = 0.5, f = 1, norm = 0;
    for (var i = 0; i < (oct || 4); i++) {
      s += amp * vnoise(x * f + i * 17.3, y * f - i * 9.1);
      norm += amp;
      amp *= 0.5;
      f *= 2.03;
    }
    return s / norm;
  }

  var rgbCache = {};
  function rgb(hex) {
    var c = rgbCache[hex];
    if (c) return c;
    var n = parseInt(hex.slice(1), 16);
    c = rgbCache[hex] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    return c;
  }
  var shadeCache = {};
  // f < 1 darkens, f > 1 lightens toward white.
  function shade(hex, f) {
    var key = hex + f, s = shadeCache[key];
    if (s) return s;
    var c = rgb(hex), o;
    if (f <= 1) o = c.map(function (v) { return Math.round(v * f); });
    else o = c.map(function (v) { return Math.round(v + (255 - v) * (f - 1)); });
    s = shadeCache[key] = 'rgb(' + o[0] + ',' + o[1] + ',' + o[2] + ')';
    return s;
  }
  function mix(h1, h2, t) {
    var a = rgb(h1), b = rgb(h2);
    return 'rgb(' + Math.round(a[0] + (b[0] - a[0]) * t) + ',' + Math.round(a[1] + (b[1] - a[1]) * t) + ',' +
      Math.round(a[2] + (b[2] - a[2]) * t) + ')';
  }
  function ellipse(ctx, x, y, rx, ry, rot) {
    ctx.beginPath();
    ctx.ellipse(x, y, Math.max(1e-4, rx), Math.max(1e-4, ry), rot || 0, 0, TAU);
  }
  function circle(ctx, x, y, r) {
    ctx.beginPath();
    ctx.arc(x, y, Math.max(1e-4, r), 0, TAU);
  }
  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  function poly(ctx, pts) {
    ctx.beginPath();
    ctx.moveTo(pts[0], pts[1]);
    for (var i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
    ctx.closePath();
  }
  // Soft drop shadow toward the lower right (light from the upper left).
  function shadowEllipse(ctx, x, y, rx, ry, a) {
    ctx.fillStyle = 'rgba(40,26,14,' + (a || 0.28) + ')';
    ellipse(ctx, x + rx * 0.18, y + ry * 0.22, rx, ry);
    ctx.fill();
  }

  // The palette of the basin.
  var PAL = {
    sandHi: '#e4cb9a', sand: '#d6b884', sandLo: '#bf9c68',
    clay: '#cdb08a', clayLo: '#a98d69',
    rock: '#806250', rockHi: '#a5826a', rockLo: '#4f3b2f',
    rust: '#8f4a26', rustHi: '#c06a35', steel: '#8a8780', steelLo: '#55534f',
    wood: '#7a5a3a', woodLo: '#4d3824', cloth: '#d9c39a', clothLo: '#a68f68',
    waterDeep: '#1f5f78', water: '#3b8c9c', waterHi: '#8fd0cf',
    salt: '#f3efe4', saltLo: '#cfc6b2', leaf: '#7fa040', leafHi: '#b6c95a', leafLo: '#4e6b26',
    skin: '#b07a52', ink: '#1b140e'
  };

  // =========================================================== terrain
  // Terrain codes (replay-parse.js): 0 open, 1 rock, 2 water. Returns
  // { canvas, T, waterTiles: [[x, y], ...] }. Purely visual extras
  // (cracked lakebed, ruins, scrub) sit on open ground only and are flat
  // and half-buried, so they never look like something that blocks.
  function buildTerrain(w, h, terrain) {
    var T = Math.max(12, Math.min(40, Math.floor(2560 / Math.max(w, h))));
    var at = function (x, y) {
      if (x < 0 || y < 0 || x >= w || y >= h) return -1;
      return terrain[y * w + x];
    };
    var seed = 7;
    for (var i = 0; i < terrain.length; i += 7) seed = (seed * 31 + terrain[i] + i) | 0;
    var sx = (seed & 255) * 0.37, sy = ((seed >> 8) & 255) * 0.29;

    // 1. Low-resolution colour field, L px per tile, smoothed up later:
    //    sand tones, lakebed patches, wet shore, water depth, rock body
    //    and the shadows rocks cast.
    var L = 8, LW = w * L, LH = h * L;
    var low = document.createElement('canvas');
    low.width = LW; low.height = LH;
    var lg = low.getContext('2d'), img = lg.createImageData(LW, LH), px = img.data;
    // Distance (in tiles, capped) from each tile centre to the nearest
    // tile of another class: water depth and rock height.
    function distField(code) {
      var d = new Float32Array(w * h), INF = 99;
      for (var i = 0; i < w * h; i++) d[i] = terrain[i] === code ? INF : 0;
      for (var pass = 0; pass < 2; pass++)
        for (var y = 0; y < h; y++)
          for (var x = 0; x < w; x++) {
            var xx = pass ? w - 1 - x : x, yy = pass ? h - 1 - y : y, k = yy * w + xx;
            if (!d[k]) continue;
            var best = d[k];
            for (var dy = -1; dy <= 1; dy++)
              for (var dx = -1; dx <= 1; dx++) {
                var nx = xx + dx, ny = yy + dy;
                if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                var v = d[ny * w + nx] + (dx && dy ? 1.414 : 1);
                if (v < best) best = v;
              }
            d[k] = best;
          }
      return d;
    }
    var wd = distField(2), rd = distField(1);
    function lakebed(fx, fy) { return fbm(fx * 0.07 + sx, fy * 0.07 + sy, 3); }
    // Soft class fields: tile values blended between tile centres, so
    // shores and cliff lines come out rounded instead of stair-stepped.
    // A corner can round off by up to half a tile; the straight edges
    // stay on the tile edges, where the sim has them.
    function field(code, fx, fy) {
      var u = fx - 0.5, v = fy - 0.5, x0 = Math.floor(u), y0 = Math.floor(v), a = u - x0, b = v - y0;
      var s = function (x, y) {
        x = Math.max(0, Math.min(w - 1, x)); y = Math.max(0, Math.min(h - 1, y));
        return terrain[y * w + x] === code ? 1 : 0;
      };
      return (s(x0, y0) * (1 - a) + s(x0 + 1, y0) * a) * (1 - b) + (s(x0, y0 + 1) * (1 - a) + s(x0 + 1, y0 + 1) * a) * b;
    }
    function smoothDist(df, fx, fy) {
      var u = fx - 0.5, v = fy - 0.5, x0 = Math.floor(u), y0 = Math.floor(v), a = u - x0, b = v - y0;
      var s = function (x, y) { x = Math.max(0, Math.min(w - 1, x)); y = Math.max(0, Math.min(h - 1, y)); return df[y * w + x]; };
      return (s(x0, y0) * (1 - a) + s(x0 + 1, y0) * a) * (1 - b) + (s(x0, y0 + 1) * (1 - a) + s(x0 + 1, y0 + 1) * a) * b;
    }
    for (var py = 0; py < LH; py++)
      for (var pxx = 0; pxx < LW; pxx++) {
        var fx = (pxx + 0.5) / L, fy = (py + 0.5) / L, tx = Math.floor(fx), ty = Math.floor(fy);
        var o = (py * LW + pxx) * 4, cr, cg, cb;
        var wob = (fbm(fx * 0.9 + 3, fy * 0.9, 2) - 0.5) * 0.2;
        var wv = field(2, fx, fy) + wob, rv = field(1, fx, fy) + wob;
        if (wv > 0.5) {
          // Water: shallow at the shore, deep in the middle; a light
          // foam band right at the edge.
          var dep = Math.min(1, (smoothDist(wd, fx, fy) - 0.4 + fbm(fx * 0.8, fy * 0.8, 2) * 0.6) / 3);
          dep = Math.max(0, Math.min(dep, (wv - 0.5) * 3));
          var c0 = rgb(PAL.water), c1 = rgb(PAL.waterDeep);
          cr = c0[0] + (c1[0] - c0[0]) * dep; cg = c0[1] + (c1[1] - c0[1]) * dep; cb = c0[2] + (c1[2] - c0[2]) * dep;
          if (wv < 0.56) { cr = cr * 0.4 + 140; cg = cg * 0.4 + 150; cb = cb * 0.4 + 145; }
        } else if (rv > 0.5) {
          var hgt = Math.min(1, (rv - 0.5) * 2.5) * 0.6 + Math.min(1, rd[ty * w + tx] / 3) * 0.4;
          var rn = fbm(fx * 1.3, fy * 1.3, 3);
          var base = rgb(PAL.rock);
          var f = 0.7 + hgt * 0.3 + (rn - 0.5) * 0.35;
          // Lit upper-left lip, dark lower-right lip.
          var lip = field(1, fx - 0.18, fy - 0.18) - field(1, fx + 0.18, fy + 0.18);
          f *= 1 - lip * 0.35;
          cr = base[0] * f; cg = base[1] * f; cb = base[2] * f;
        } else {
          var n = fbm(fx * 0.18 + sx, fy * 0.18 + sy, 4), n2 = fbm(fx * 1.1, fy * 1.1, 2);
          var hi = rgb(PAL.sandHi), lo = rgb(PAL.sandLo), m = Math.min(1, Math.max(0, (n - 0.3) * 1.6));
          cr = lo[0] + (hi[0] - lo[0]) * m; cg = lo[1] + (hi[1] - lo[1]) * m; cb = lo[2] + (hi[2] - lo[2]) * m;
          var lb = lakebed(fx, fy);
          if (lb > 0.6) {  // old lakebed: paler, greyer clay
            var cm = Math.min(1, (lb - 0.6) * 8), cl = rgb(PAL.clay);
            cr += (cl[0] - cr) * cm; cg += (cl[1] - cg) * cm; cb += (cl[2] - cb) * cm;
          }
          var v = (n2 - 0.5) * 16;
          cr += v; cg += v; cb += v * 0.8;
          // Wet sand near water.
          if (wv > 0.18) { var wf = (wv - 0.18) / 0.32 * 0.28; cr *= 1 - wf; cg *= 1 - wf * 0.9; cb *= 1 - wf * 0.75; }
          // Shallows (code 3, a ford at low water): dark wet sand under
          // a thin grey-blue film, ripple bands across it.
          var sv = field(3, fx, fy) + wob;
          if (sv > 0.2) {
            var sf2 = Math.min(1, (sv - 0.2) / 0.3), rip = Math.sin((fx + fy * 0.4) * 5.5 + fbm(fx * 0.6, fy * 0.6, 2) * 6);
            var shw = rgb(PAL.water);
            // A sand bar you can walk: wet sand, a hint of the river's
            // colour, pale ripple ridges and puddles in the troughs.
            cr = cr * (1 - 0.2 * sf2) + shw[0] * 0.04 * sf2; cg = cg * (1 - 0.2 * sf2) + shw[1] * 0.05 * sf2;
            cb = cb * (1 - 0.2 * sf2) + shw[2] * 0.07 * sf2;
            if (rip > 0.55) { var rf = (rip - 0.55) * 2.2 * sf2 * 0.22; cr += 255 * rf * 0.62; cg += 255 * rf * 0.5; cb += 255 * rf * 0.3; }
            if (rip < -0.8 && fbm(fx * 2.1, fy * 2.1, 2) > 0.55) { cr = cr * 0.6 + shw[0] * 0.4; cg = cg * 0.6 + shw[1] * 0.4; cb = cb * 0.6 + shw[2] * 0.4; }
          }
          // Shadow cast by rock (light from the upper left).
          var sh = field(1, fx - 0.4, fy - 0.45) + wob;
          if (sh > 0.42) { var sf = Math.min(1, (sh - 0.42) * 5) * 0.3; cr *= 1 - sf; cg *= 1 - sf * 1.05; cb *= 1 - sf * 1.1; }
        }
        px[o] = cr; px[o + 1] = cg; px[o + 2] = cb; px[o + 3] = 255;
      }
    lg.putImageData(img, 0, 0);

    var cv = document.createElement('canvas');
    cv.width = w * T; cv.height = h * T;
    var g = cv.getContext('2d');
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(low, 0, 0, cv.width, cv.height);
    g.scale(T, T);  // from here on, units are tiles
    var R = rng(seed);
    var open = function (x, y) { return at(Math.floor(x), Math.floor(y)) === 0; };

    // 2. Sand grain: a speckle pattern.
    var gp = document.createElement('canvas');
    gp.width = gp.height = 64;
    var gg = gp.getContext('2d'), gR = rng(seed + 3);
    for (var s = 0; s < 420; s++) {
      gg.fillStyle = gR() < 0.5 ? 'rgba(255,245,220,.35)' : 'rgba(90,60,30,.28)';
      gg.fillRect(Math.floor(gR() * 64), Math.floor(gR() * 64), 1, 1);
    }
    // Not on water (it looked like snow there).
    g.save();
    g.beginPath();
    for (var gy2 = 0; gy2 < h; gy2++) {
      var run = -1;
      for (var gx2 = 0; gx2 <= w; gx2++) {
        var dry = gx2 < w && at(gx2, gy2) !== 2;
        if (dry && run < 0) run = gx2;
        if (!dry && run >= 0) { g.rect(run, gy2, gx2 - run, 1); run = -1; }
      }
    }
    g.clip();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = g.createPattern(gp, 'repeat');
    g.globalAlpha = 0.8;
    g.fillRect(0, 0, cv.width, cv.height);
    g.restore();

    // 3. Wind ripples on open sand: short wavy strokes, light over dark.
    var nr = Math.floor(w * h * 1.4);
    g.lineCap = 'round';
    for (var q = 0; q < nr; q++) {
      var rx = R() * w, ry = R() * h;
      var len = 0.6 + R() * 1.2, ang = -0.35 + (fbm(rx * 0.1, ry * 0.1, 2) - 0.5) * 1.2;
      var ca = Math.cos(ang), sa = Math.sin(ang), bend = (R() - 0.5) * 0.3;
      if (!open(rx, ry) || lakebed(rx, ry) > 0.58 || !open(rx - ca * len * 0.6, ry - sa * len * 0.6) ||
          !open(rx + ca * len * 0.6, ry + sa * len * 0.6)) continue;
      for (var pass2 = 0; pass2 < 2; pass2++) {
        g.strokeStyle = pass2 ? 'rgba(255,240,205,.22)' : 'rgba(120,85,45,.16)';
        g.lineWidth = 0.05;
        var oy = pass2 ? -0.045 : 0.03;
        g.beginPath();
        g.moveTo(rx - ca * len / 2, ry - sa * len / 2 + oy);
        g.quadraticCurveTo(rx - sa * bend, ry + ca * bend + oy, rx + ca * len / 2, ry + sa * len / 2 + oy);
        g.stroke();
      }
    }

    // 4. Cracked lakebed: a jittered grid of points; neighbours joined
    //    where both lie in a patch.
    var CS = 1.05, gw = Math.ceil(w / CS) + 1, gh = Math.ceil(h / CS) + 1, pts = [];
    for (var cy = 0; cy < gh; cy++)
      for (var cx = 0; cx < gw; cx++) {
        var jx = (cx + 0.15 + hash2(cx * 3 + 1, cy * 5 + seed) * 0.7) * CS;
        var jy = (cy + 0.15 + hash2(cx * 7 + seed, cy * 3 + 2) * 0.7) * CS;
        pts.push([jx, jy, open(jx, jy) && lakebed(jx, jy) > 0.66]);
      }
    g.strokeStyle = 'rgba(95,72,50,.38)';
    g.lineWidth = 0.035;
    g.beginPath();
    for (cy = 0; cy < gh; cy++)
      for (cx = 0; cx < gw; cx++) {
        var p = pts[cy * gw + cx];
        if (!p[2]) continue;
        var nbr = [[1, 0], [0, 1], [1, 1]];
        for (var k = 0; k < 3; k++) {
          var qx = cx + nbr[k][0], qy = cy + nbr[k][1];
          if (qx >= gw || qy >= gh) continue;
          var p2 = pts[qy * gw + qx];
          if (!p2[2] || (k === 2 && hash2(cx, cy) < 0.6)) continue;
          var mx = (p[0] + p2[0]) / 2 + (hash2(cx + 9, cy) - 0.5) * 0.18, my = (p[1] + p2[1]) / 2 + (hash2(cx, cy + 9) - 0.5) * 0.18;
          g.moveTo(p[0], p[1]);
          g.lineTo(mx, my);
          g.lineTo(p2[0], p2[1]);
        }
      }
    g.stroke();
    // Raised flake edges: a light line just above each crack.
    g.strokeStyle = 'rgba(245,230,200,.18)';
    g.lineWidth = 0.025;
    g.translate(-0.03, -0.03);
    g.stroke();
    g.translate(0.03, 0.03);

    // 5. Rocks: boulders on the rock tiles.
    for (var ty2 = 0; ty2 < h; ty2++)
      for (var tx2 = 0; tx2 < w; tx2++) {
        if (at(tx2, ty2) !== 1) continue;
        var rr = rng(tx2 * 92821 + ty2 * 68917 + seed);
        var nb = 2 + Math.floor(rr() * 2);
        for (var bi = 0; bi < nb; bi++) {
          var bx = tx2 + 0.2 + rr() * 0.6, by = ty2 + 0.2 + rr() * 0.6, br = 0.22 + rr() * 0.22;
          var sides = 6 + Math.floor(rr() * 3), shape = [];
          for (var si = 0; si < sides; si++) {
            var a = si / sides * TAU, rad = br * (0.75 + rr() * 0.35);
            shape.push(bx + Math.cos(a) * rad, by + Math.sin(a) * rad * 0.85);
          }
          g.fillStyle = 'rgba(35,24,16,.35)';
          g.save(); g.translate(0.07, 0.08); poly(g, shape); g.fill(); g.restore();
          var grd = g.createLinearGradient(bx - br, by - br, bx + br, by + br);
          grd.addColorStop(0, PAL.rockHi);
          grd.addColorStop(0.55, PAL.rock);
          grd.addColorStop(1, PAL.rockLo);
          g.fillStyle = grd;
          poly(g, shape);
          g.fill();
          g.strokeStyle = 'rgba(40,28,20,.55)';
          g.lineWidth = 0.03;
          g.stroke();
          // A facet line.
          g.strokeStyle = 'rgba(255,230,200,.25)';
          g.beginPath();
          g.moveTo(shape[0], shape[1]);
          g.lineTo(bx - br * 0.2, by - br * 0.1);
          var mid = (sides >> 1) * 2;
          g.lineTo(shape[mid], shape[mid + 1]);
          g.stroke();
        }
      }

    // 6. Scatter: pebbles, dry scrub, bleached bones of old machines.
    var nScatter = Math.floor(w * h * 0.35);
    for (var sc = 0; sc < nScatter; sc++) {
      var ox = R() * w, oy2 = R() * h, kind = R();
      if (!open(ox, oy2)) continue;
      if (kind < 0.6) {          // pebble
        var pr = 0.03 + R() * 0.05;
        g.fillStyle = 'rgba(50,34,20,.25)';
        ellipse(g, ox + pr * 0.4, oy2 + pr * 0.5, pr, pr * 0.8); g.fill();
        g.fillStyle = R() < 0.5 ? '#9c8064' : '#b59a79';
        ellipse(g, ox, oy2, pr, pr * 0.8); g.fill();
      } else if (kind < 0.9) {   // dry scrub
        var sr = 0.12 + R() * 0.14;
        g.strokeStyle = R() < 0.5 ? 'rgba(110,86,50,.75)' : 'rgba(128,120,62,.75)';
        g.lineWidth = 0.025;
        g.beginPath();
        for (var st = 0; st < 9; st++) {
          var sa2 = R() * TAU, sl = sr * (0.5 + R() * 0.5);
          g.moveTo(ox, oy2);
          g.lineTo(ox + Math.cos(sa2) * sl, oy2 + Math.sin(sa2) * sl);
        }
        g.stroke();
      } else {                   // a rusted scrap of metal, half buried
        g.fillStyle = 'rgba(120,64,34,.55)';
        g.save(); g.translate(ox, oy2); g.rotate(R() * TAU);
        g.fillRect(-0.12, -0.04, 0.24, 0.08);
        g.restore();
      }
    }

    // 7. Ruins: low, broken wall lines and old foundations, sand-filled.
    var nRuin = Math.max(2, Math.floor(w * h / 260));
    for (var ru = 0; ru < nRuin * 3 && nRuin > 0; ru++) {
      var rx0 = 2 + R() * (w - 4), ry0 = 2 + R() * (h - 4);
      var ok = true;
      for (var cyy = -2; cyy <= 2 && ok; cyy++)
        for (var cxx = -2; cxx <= 2 && ok; cxx++) if (!open(rx0 + cxx, ry0 + cyy)) ok = false;
      if (!ok) continue;
      nRuin--;
      ruin(g, rx0, ry0, rng(Math.floor(rx0 * 1000 + ry0 * 7)));
    }
    return { canvas: cv, T: T, waterTiles: waterList(w, h, terrain) };
  }

  function waterList(w, h, terrain) {
    var out = [];
    for (var y = 0; y < h; y++)
      for (var x = 0; x < w; x++) if (terrain[y * w + x] === 2) out.push(x, y);
    return out;
  }

  function ruin(g, x, y, R) {
    g.save();
    g.translate(x, y);
    g.rotate(Math.floor(R() * 4) * Math.PI / 2 + (R() - 0.5) * 0.2);
    var type = R();
    var block = function (bx, by, bw, bh) {
      g.fillStyle = 'rgba(40,28,18,.22)';
      g.fillRect(bx + 0.04, by + 0.05, bw, bh);
      g.fillStyle = R() < 0.5 ? 'rgba(176,160,136,.85)' : 'rgba(160,142,118,.85)';
      g.fillRect(bx, by, bw, bh);
      g.fillStyle = 'rgba(255,245,220,.25)';
      g.fillRect(bx, by, bw, bh * 0.25);
    };
    if (type < 0.55) {
      // Foundation outline: two walls meeting at a corner, gaps where
      // it fell.
      var L1 = 1.6 + R() * 1.4, L2 = 1 + R() * 1.2;
      for (var i = 0; i < L1 / 0.3; i++) if (R() > 0.22) block(i * 0.3, 0, 0.27, 0.16 + (R() < 0.2 ? 0.06 : 0));
      for (i = 1; i < L2 / 0.3; i++) if (R() > 0.3) block(0, i * 0.3, 0.16, 0.27);
      // Old floor slab, cracked.
      g.fillStyle = 'rgba(150,135,112,.28)';
      g.fillRect(0.2, 0.2, L1 * 0.6, L2 * 0.6);
      g.strokeStyle = 'rgba(80,60,40,.3)';
      g.lineWidth = 0.025;
      g.beginPath(); g.moveTo(0.3, 0.3); g.lineTo(0.5 + R() * 0.4, 0.6 + R() * 0.3); g.lineTo(L1 * 0.6, 0.4); g.stroke();
    } else if (type < 0.8) {
      // A toppled pylon: a long rusted beam with cross ribs.
      var len = 1.8 + R() * 1.5;
      g.fillStyle = 'rgba(40,28,18,.25)';
      g.fillRect(0.05, 0.07, len, 0.18);
      g.fillStyle = 'rgba(128,70,40,.8)';
      g.fillRect(0, 0, len, 0.18);
      g.strokeStyle = 'rgba(70,38,20,.8)';
      g.lineWidth = 0.03;
      g.beginPath();
      for (var j = 0.1; j < len; j += 0.25) { g.moveTo(j, 0); g.lineTo(j + 0.12, 0.18); }
      g.stroke();
      // Sand drifted over one end.
      var sg = g.createLinearGradient(len * 0.6, 0, len, 0);
      sg.addColorStop(0, 'rgba(214,184,132,0)');
      sg.addColorStop(1, 'rgba(214,184,132,.95)');
      g.fillStyle = sg;
      g.fillRect(len * 0.6, -0.08, len * 0.45, 0.34);
    } else {
      // Ring of old concrete posts.
      var n = 5 + Math.floor(R() * 3);
      for (var p = 0; p < n; p++) {
        if (R() < 0.25) continue;
        var a = p / n * TAU;
        block(Math.cos(a) * 0.7 - 0.08, Math.sin(a) * 0.7 - 0.08, 0.17, 0.17);
      }
    }
    g.restore();
  }

  // Animated shimmer over the visible water tiles: drifting light
  // streaks and the odd glint. Drawn in ground units (tiles).
  function drawWater(ctx, waterTiles, time, rect) {
    ctx.lineCap = 'round';
    ctx.lineWidth = 0.045;
    var buckets = [];
    for (var i = 0; i < waterTiles.length; i += 2) {
      var x = waterTiles[i], y = waterTiles[i + 1];
      if (x < rect.x0 - 1 || x > rect.x1 || y < rect.y0 - 1 || y > rect.y1) continue;
      var hsh = hash2(x * 13, y * 7);
      // One slow streak per tile: it fades in, drifts with the breeze
      // and fades out; neighbours are out of step.
      var ph = time * (0.18 + hsh * 0.12) + hsh * 10;
      var f = ph - Math.floor(ph);
      var a = Math.sin(f * Math.PI) * 0.28;
      var cx = x + 0.2 + (hsh * 7.3 % 0.6) + f * 0.25, cy = y + 0.2 + (hsh * 3.1 % 0.6);
      var len = 0.22 + hsh * 0.18;
      // Batched by strength (6 steps): one stroke per step instead of
      // one per tile (software rendering pays per stroke).
      var bk = Math.round(a / 0.28 * 5);
      if (bk > 0) (buckets[bk] || (buckets[bk] = [])).push(cx, cy, len);
      var gl = Math.sin(time * 2.1 + hsh * 40);
      if (gl > 0.93) {
        var ga = (gl - 0.93) / 0.07;
        ctx.fillStyle = 'rgba(255,255,240,' + (0.8 * ga).toFixed(3) + ')';
        var gx = x + 0.2 + hsh * 0.6, gy = y + 0.3 + ((hsh * 5) % 0.5);
        ctx.beginPath();
        ctx.moveTo(gx - 0.12 * ga, gy); ctx.lineTo(gx, gy - 0.03); ctx.lineTo(gx + 0.12 * ga, gy); ctx.lineTo(gx, gy + 0.03);
        ctx.closePath();
        ctx.fill();
      }
    }
    for (var k = 1; k < buckets.length; k++) {
      var s = buckets[k];
      if (!s) continue;
      ctx.strokeStyle = 'rgba(215,245,240,' + (k / 5 * 0.28).toFixed(3) + ')';
      ctx.beginPath();
      for (var j = 0; j < s.length; j += 3) {
        var bx = s[j], by = s[j + 1], bl = s[j + 2];
        ctx.moveTo(bx - bl, by + 0.02);
        ctx.bezierCurveTo(bx - bl * 0.3, by - 0.05, bx + bl * 0.3, by + 0.05, bx + bl, by - 0.02);
      }
      ctx.stroke();
    }
  }

  // ===================================================== resource nodes
  // drawNode(ctx, res, size, frac, t, id): res 0 water, 1 scrap, 2 salt,
  // 3 crops; size in tiles; frac = amount left / starting amount.
  function drawNode(ctx, res, size, frac, t, id) {
    ctx.save();
    ctx.scale(size, size);
    frac = Math.max(0, Math.min(1, frac));
    var R = rng(id * 7919 + res);
    if (res === 0) spring(ctx, frac, t, R, id);
    else if (res === 1) scrapHeap(ctx, frac, R);
    else if (res === 2) saltPan(ctx, frac, t, R, id);
    else if (res === 3) garden(ctx, frac, t, R, id);
    else { ctx.fillStyle = '#ccc'; circle(ctx, 0, 0, 0.35); ctx.fill(); }
    ctx.restore();
  }

  function spring(ctx, frac, t, R, id) {
    // Damp ground.
    var wg = ctx.createRadialGradient(0, 0, 0.1, 0, 0, 0.55);
    wg.addColorStop(0, 'rgba(90,70,45,.55)');
    wg.addColorStop(1, 'rgba(90,70,45,0)');
    ctx.fillStyle = wg;
    circle(ctx, 0, 0, 0.55); ctx.fill();
    // Ring of stones.
    var pr = 0.25 + 0.13 * frac, n = 9;
    for (var i = 0; i < n; i++) {
      var a = i / n * TAU + R() * 0.3, d = pr + 0.06 + R() * 0.03, s = 0.06 + R() * 0.035;
      ctx.fillStyle = 'rgba(40,28,18,.4)';
      ellipse(ctx, Math.cos(a) * d + 0.02, Math.sin(a) * d * 0.9 + 0.025, s, s * 0.8); ctx.fill();
      ctx.fillStyle = R() < 0.5 ? '#9b8a78' : '#857263';
      ellipse(ctx, Math.cos(a) * d, Math.sin(a) * d * 0.9, s, s * 0.8); ctx.fill();
    }
    // The pool: deep middle, lighter rim.
    var g = ctx.createRadialGradient(-pr * 0.2, -pr * 0.2, 0.02, 0, 0, pr);
    g.addColorStop(0, '#1b5870');
    g.addColorStop(0.7, '#2f8296');
    g.addColorStop(1, '#79c2c4');
    ctx.fillStyle = g;
    ellipse(ctx, 0, 0, pr, pr * 0.88); ctx.fill();
    // A ripple ring that spreads out every two seconds or so.
    var ph = (t * 0.5 + (id % 7) * 0.13) % 1;
    ctx.strokeStyle = 'rgba(220,250,245,' + (0.5 * (1 - ph)).toFixed(3) + ')';
    ctx.lineWidth = 0.025;
    ellipse(ctx, 0.02, 0.02, pr * 0.15 + pr * 0.75 * ph, (pr * 0.15 + pr * 0.75 * ph) * 0.88);
    ctx.stroke();
    // Glint.
    ctx.fillStyle = 'rgba(255,255,255,.55)';
    ellipse(ctx, -pr * 0.35, -pr * 0.35, pr * 0.22, pr * 0.08, -0.6); ctx.fill();
    // Reeds on one side.
    ctx.strokeStyle = '#6f8a3a';
    ctx.lineWidth = 0.025;
    ctx.beginPath();
    for (var r = 0; r < 6; r++) {
      var bx = pr * 0.75 + R() * 0.08, by = -pr * 0.5 + R() * pr * 0.9;
      var sway = Math.sin(t * 1.6 + r) * 0.03;
      ctx.moveTo(bx, by);
      ctx.lineTo(bx + 0.08 + sway, by - 0.14 - R() * 0.06);
    }
    ctx.stroke();
  }

  function scrapHeap(ctx, frac, R) {
    shadowEllipse(ctx, 0, 0.04, 0.42, 0.32, 0.3);
    var n = 3 + Math.round(6 * frac), cols = [PAL.rust, PAL.steel, '#6d3a20', PAL.rustHi, '#706a61', '#9d5a31'];
    for (var i = 0; i < 9; i++) {
      var a = R() * TAU, d = R() * 0.24, px = Math.cos(a) * d, py = Math.sin(a) * d * 0.8;
      var w = 0.16 + R() * 0.18, hgt = 0.08 + R() * 0.12, rot = R() * TAU, c = cols[Math.floor(R() * cols.length)];
      if (i >= n) continue;
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(rot);
      ctx.fillStyle = c;
      var sk = (R() - 0.5) * 0.08;
      poly(ctx, [-w / 2, -hgt / 2, w / 2 + sk, -hgt / 2 - sk, w / 2, hgt / 2, -w / 2 - sk, hgt / 2 + sk]);
      ctx.fill();
      ctx.strokeStyle = 'rgba(30,18,10,.6)';
      ctx.lineWidth = 0.02;
      ctx.stroke();
      ctx.fillStyle = 'rgba(255,220,180,.22)';
      ctx.fillRect(-w / 2, -hgt / 2, w, hgt * 0.3);
      ctx.restore();
    }
    // A tyre and a bent pipe.
    if (frac > 0.25) {
      ctx.strokeStyle = '#2c2522';
      ctx.lineWidth = 0.06;
      ellipse(ctx, -0.18, 0.12, 0.11, 0.09); ctx.stroke();
      ctx.strokeStyle = 'rgba(120,110,100,.6)';
      ctx.lineWidth = 0.015;
      ellipse(ctx, -0.18, 0.12, 0.08, 0.06); ctx.stroke();
    }
    if (frac > 0.5) {
      ctx.strokeStyle = '#7b776f';
      ctx.lineWidth = 0.045;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(0.05, -0.28); ctx.quadraticCurveTo(0.25, -0.2, 0.3, 0.05);
      ctx.stroke();
    }
  }

  function saltPan(ctx, frac, t, R, id) {
    var r = 0.32 + 0.12 * frac;
    var g = ctx.createRadialGradient(0, 0, 0.05, 0, 0, r * 1.15);
    g.addColorStop(0, 'rgba(250,247,238,.95)');
    g.addColorStop(0.75, 'rgba(232,224,206,.85)');
    g.addColorStop(1, 'rgba(232,224,206,0)');
    ctx.fillStyle = g;
    ellipse(ctx, 0, 0, r * 1.15, r); ctx.fill();
    // Hex-ish crust plates.
    ctx.strokeStyle = 'rgba(170,155,128,.7)';
    ctx.lineWidth = 0.018;
    ctx.beginPath();
    for (var i = 0; i < 6; i++) {
      var a = i / 6 * TAU + 0.3, a2 = a + TAU / 6;
      var d = r * 0.45;
      ctx.moveTo(Math.cos(a) * d, Math.sin(a) * d);
      ctx.lineTo(Math.cos(a2) * d, Math.sin(a2) * d);
      ctx.moveTo(Math.cos(a) * d, Math.sin(a) * d);
      ctx.lineTo(Math.cos(a) * r * 0.95, Math.sin(a) * r * 0.85);
    }
    ctx.stroke();
    // Crystal clusters.
    var n = 3 + Math.round(5 * frac);
    for (var c = 0; c < n; c++) {
      var ang = R() * TAU, dd = R() * r * 0.7, cx = Math.cos(ang) * dd, cy = Math.sin(ang) * dd * 0.85, s = 0.04 + R() * 0.05;
      ctx.fillStyle = 'rgba(120,105,85,.3)';
      poly(ctx, [cx + 0.02, cy - s + 0.03, cx + s + 0.02, cy + 0.03, cx + 0.02, cy + s + 0.03, cx - s + 0.02, cy + 0.03]); ctx.fill();
      ctx.fillStyle = PAL.salt;
      poly(ctx, [cx, cy - s, cx + s, cy, cx, cy + s, cx - s, cy]); ctx.fill();
      ctx.fillStyle = '#d9d1c0';
      poly(ctx, [cx, cy, cx + s, cy, cx, cy + s]); ctx.fill();
    }
    // Twinkle.
    var tw = Math.sin(t * 3 + id) ;
    if (tw > 0.7) {
      var ta = (tw - 0.7) / 0.3, tx = Math.cos(id) * r * 0.4, ty = Math.sin(id * 1.7) * r * 0.3;
      ctx.strokeStyle = 'rgba(255,255,255,' + (0.9 * ta).toFixed(3) + ')';
      ctx.lineWidth = 0.02;
      ctx.beginPath();
      ctx.moveTo(tx - 0.09 * ta, ty); ctx.lineTo(tx + 0.09 * ta, ty);
      ctx.moveTo(tx, ty - 0.09 * ta); ctx.lineTo(tx, ty + 0.09 * ta);
      ctx.stroke();
    }
  }

  function garden(ctx, frac, t, R, id) {
    // Tilled plot with a low stone border.
    shadowEllipse(ctx, 0, 0, 0.42, 0.36, 0.18);
    ctx.fillStyle = '#8a6a48';
    roundRect(ctx, -0.4, -0.36, 0.8, 0.72, 0.08); ctx.fill();
    ctx.strokeStyle = '#a89070';
    ctx.lineWidth = 0.04;
    ctx.stroke();
    // Furrows.
    ctx.strokeStyle = 'rgba(70,48,30,.6)';
    ctx.lineWidth = 0.03;
    ctx.beginPath();
    for (var i = 0; i < 4; i++) { var y = -0.24 + i * 0.16; ctx.moveTo(-0.34, y); ctx.lineTo(0.34, y); }
    ctx.stroke();
    // Irrigation channel down one side.
    ctx.strokeStyle = 'rgba(80,150,170,.85)';
    ctx.lineWidth = 0.035;
    ctx.beginPath(); ctx.moveTo(0.36, -0.32); ctx.lineTo(0.36, 0.32); ctx.stroke();
    // Plants: tufts along the furrows, fewer as the plot is used up.
    var n = Math.round(12 * frac);
    for (var p = 0; p < 12; p++) {
      var row = p % 4, col = Math.floor(p / 4), px = -0.24 + col * 0.22 + (R() - 0.5) * 0.05, py = -0.26 + row * 0.16;
      if (p >= n) continue;
      var sway = Math.sin(t * 1.3 + p + id) * 0.02, s = 0.06 + R() * 0.03;
      ctx.strokeStyle = R() < 0.3 ? PAL.leafHi : PAL.leaf;
      ctx.lineWidth = 0.025;
      ctx.beginPath();
      for (var l = 0; l < 5; l++) {
        var a = -Math.PI / 2 + (l - 2) * 0.5;
        ctx.moveTo(px, py);
        ctx.lineTo(px + Math.cos(a) * s + sway, py + Math.sin(a) * s);
      }
      ctx.stroke();
      ctx.fillStyle = '#d9b44a';
      circle(ctx, px + sway, py - s * 0.9, 0.018); ctx.fill();
    }
  }

  // ======================================================== buildings
  // drawBuilding(ctx, role, size, o): the top (roof) view, origin at the
  // centre, size in tiles. o = { team, built, progress 0..1, hp 0..1,
  // t (seconds), id }. Unknown roles get a plain block.
  function drawBuilding(ctx, role, size, o) {
    var half = size / 2, team = o.team;
    ctx.save();
    // Ground pad and shadow.
    ctx.fillStyle = 'rgba(40,26,14,.3)';
    roundRect(ctx, -half + 0.12, -half + 0.16, size - 0.1, size - 0.1, 0.15); ctx.fill();
    ctx.fillStyle = 'rgba(165,140,104,.85)';
    roundRect(ctx, -half + 0.04, -half + 0.04, size - 0.08, size - 0.08, 0.12); ctx.fill();
    if (!o.built) {
      construction(ctx, role, size, o);
      ctx.restore();
      return;
    }
    body(ctx, role, size, o);
    damage(ctx, size, o);
    ctx.restore();
  }

  function body(ctx, role, size, o) {
    if (role === 'hq') cisternHall(ctx, size, o);
    else if (role === 'shelter') leanTo(ctx, size, o);
    else if (role === 'depot') salvageYard(ctx, size, o);
    else if (role === 'trainer') musterYard(ctx, size, o);
    else genericBlock(ctx, size, o);
  }

  function corrugated(ctx, x, y, w, h, base, vertical) {
    ctx.fillStyle = base;
    ctx.fillRect(x, y, w, h);
    ctx.lineWidth = 0.035;
    var n = Math.max(3, Math.round((vertical ? w : h) / 0.09));
    for (var i = 0; i < n; i++) {
      ctx.strokeStyle = i % 2 ? 'rgba(255,240,215,.18)' : 'rgba(30,20,12,.22)';
      ctx.beginPath();
      if (vertical) { var xx = x + (i + 0.5) * w / n; ctx.moveTo(xx, y); ctx.lineTo(xx, y + h); }
      else { var yy = y + (i + 0.5) * h / n; ctx.moveTo(x, yy); ctx.lineTo(x + w, yy); }
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(25,16,10,.6)';
    ctx.lineWidth = 0.04;
    ctx.strokeRect(x, y, w, h);
  }

  function pennant(ctx, x, y, team, t, seed, len) {
    len = len || 0.45;
    ctx.strokeStyle = '#3b2c1e';
    ctx.lineWidth = 0.05;
    circle(ctx, x, y, 0.05);
    ctx.fillStyle = '#3b2c1e';
    ctx.fill();
    var w1 = Math.sin(t * 4 + seed) * 0.06, w2 = Math.sin(t * 4 + seed + 1.3) * 0.08;
    ctx.fillStyle = team;
    ctx.beginPath();
    ctx.moveTo(x, y - 0.06);
    ctx.quadraticCurveTo(x + len * 0.5, y - 0.08 + w1, x + len, y + w2);
    ctx.quadraticCurveTo(x + len * 0.5, y + 0.06 + w1, x, y + 0.07);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(20,12,6,.5)';
    ctx.lineWidth = 0.02;
    ctx.stroke();
  }

  // Cistern Halls come in three builds, picked by id: the big riveted
  // tank, twin tanks with a pump house, and a tank with a windpump whose
  // rotor turns in the wind.
  function cisternHall(ctx, size, o) {
    var v = variant(o.id, 1, 3);
    if (v === 1) return twinTanks(ctx, size, o);
    if (v === 2) return windpumpHall(ctx, size, o);
    var half = size / 2, s = size / 3, team = o.team;
    // Hall: corrugated roof sections on four sides of the tank.
    var m = 0.18 * s;
    corrugated(ctx, -half + m, -half + m, size - 2 * m, size - 2 * m, '#8b8379', false);
    // Team-painted roof edge band.
    ctx.strokeStyle = team;
    ctx.lineWidth = 0.12 * s;
    ctx.strokeRect(-half + m + 0.06 * s, -half + m + 0.06 * s, size - 2 * m - 0.12 * s, size - 2 * m - 0.12 * s);
    // Pipes from the tank to the corners.
    ctx.strokeStyle = '#5c5750';
    ctx.lineWidth = 0.09 * s;
    ctx.beginPath();
    ctx.moveTo(-half * 0.8, -half * 0.8); ctx.lineTo(half * 0.8, half * 0.8);
    ctx.moveTo(half * 0.8, -half * 0.8); ctx.lineTo(-half * 0.8, half * 0.8);
    ctx.stroke();
    // The cistern: a big riveted tank, open at the top.
    var R = 0.95 * s;
    ctx.fillStyle = 'rgba(30,20,12,.4)';
    circle(ctx, R * 0.12, R * 0.15, R); ctx.fill();
    var g = ctx.createLinearGradient(-R, -R, R, R);
    g.addColorStop(0, '#c9c2b6'); g.addColorStop(0.5, '#9a9286'); g.addColorStop(1, '#5e5850');
    ctx.fillStyle = g;
    circle(ctx, 0, 0, R); ctx.fill();
    ctx.strokeStyle = '#3e3a35'; ctx.lineWidth = 0.05 * s; ctx.stroke();
    ctx.fillStyle = '#4a4540';
    for (var i = 0; i < 16; i++) {
      var a = i / 16 * TAU;
      circle(ctx, Math.cos(a) * R * 0.88, Math.sin(a) * R * 0.88, 0.03 * s); ctx.fill();
    }
    // Rust streaks.
    ctx.strokeStyle = 'rgba(140,70,30,.45)';
    ctx.lineWidth = 0.06 * s;
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.8, 0.4, 1.1);
    ctx.stroke();
    // Water inside, catching the light.
    var wr = R * 0.66, wg = ctx.createRadialGradient(-wr * 0.3, -wr * 0.3, 0, 0, 0, wr);
    wg.addColorStop(0, '#5fb3c0'); wg.addColorStop(1, '#174d63');
    ctx.fillStyle = wg;
    circle(ctx, 0, 0, wr); ctx.fill();
    ctx.strokeStyle = 'rgba(220,250,245,.35)';
    ctx.lineWidth = 0.03 * s;
    var ph = (o.t * 0.4 + o.id * 0.1) % 1;
    circle(ctx, 0, 0, wr * (0.2 + 0.75 * ph)); ctx.globalAlpha = 1 - ph; ctx.stroke(); ctx.globalAlpha = 1;
    ctx.fillStyle = 'rgba(255,255,255,.4)';
    ellipse(ctx, -wr * 0.35, -wr * 0.4, wr * 0.3, wr * 0.1, -0.7); ctx.fill();
    // Catwalk across the top, and team banners.
    ctx.fillStyle = '#5a4630';
    ctx.fillRect(-R, -0.07 * s, 2 * R, 0.14 * s);
    ctx.strokeStyle = 'rgba(20,12,6,.6)'; ctx.lineWidth = 0.02 * s;
    for (var k = -R; k < R; k += 0.16 * s) { ctx.beginPath(); ctx.moveTo(k, -0.07 * s); ctx.lineTo(k, 0.07 * s); ctx.stroke(); }
    pennant(ctx, -half + m, -half + m, team, o.t, o.id, 0.55 * s);
    pennant(ctx, half - m, half - m - 0.1, team, o.t, o.id + 2, 0.55 * s);
  }

  // Lean-tos come in three builds, picked by the building's id (every
  // viewer shows the same one): the sloped tarp, a ridge tent with guy
  // ropes, and a container shack with a sun panel. Each also moves its
  // patch and its barrel or crates a little.
  function leanTo(ctx, size, o) {
    var v = ((o.id * 2654435761) >>> 0) % 3;
    if (v === 1) return ridgeTent(ctx, size, o);
    if (v === 2) return containerShack(ctx, size, o);
    var half = size / 2, team = o.team, s = size / 2;
    // Poles.
    ctx.fillStyle = PAL.woodLo;
    [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(function (p) { circle(ctx, p[0] * half * 0.78, p[1] * half * 0.78, 0.06 * s); ctx.fill(); });
    // Tarp roof, sloped: light at the ridge (top), dark at the low edge.
    var x0 = -half * 0.85, y0 = -half * 0.8, w = half * 1.7, h = half * 1.55;
    var g = ctx.createLinearGradient(0, y0, 0, y0 + h);
    g.addColorStop(0, shade(team, 1.25)); g.addColorStop(1, shade(team, 0.62));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x0 + w, y0);
    ctx.lineTo(x0 + w + 0.05 * s, y0 + h);
    ctx.quadraticCurveTo(0, y0 + h - 0.12 * s, x0 - 0.05 * s, y0 + h);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(20,12,6,.55)'; ctx.lineWidth = 0.04 * s; ctx.stroke();
    // Seams, a patch and the ridge pole.
    ctx.strokeStyle = 'rgba(20,12,6,.25)'; ctx.lineWidth = 0.025 * s;
    ctx.beginPath(); ctx.moveTo(-0.1 * s, y0); ctx.lineTo(-0.12 * s, y0 + h - 0.08 * s); ctx.stroke();
    ctx.fillStyle = PAL.cloth;
    ctx.fillRect(0.2 * s, -0.1 * s, 0.32 * s, 0.26 * s);
    ctx.strokeStyle = 'rgba(60,40,20,.6)'; ctx.setLineDash([0.04 * s, 0.03 * s]); ctx.strokeRect(0.2 * s, -0.1 * s, 0.32 * s, 0.26 * s); ctx.setLineDash([]);
    ctx.strokeStyle = PAL.wood; ctx.lineWidth = 0.08 * s;
    ctx.beginPath(); ctx.moveTo(x0 - 0.06 * s, y0); ctx.lineTo(x0 + w + 0.06 * s, y0); ctx.stroke();
    // A water barrel by the door.
    ctx.fillStyle = 'rgba(30,20,12,.35)'; circle(ctx, half * 0.62 + 0.03, half * 0.75 + 0.04, 0.16 * s); ctx.fill();
    ctx.fillStyle = '#4f6f78'; circle(ctx, half * 0.62, half * 0.75, 0.16 * s); ctx.fill();
    ctx.strokeStyle = '#2c3c40'; ctx.lineWidth = 0.03 * s; ctx.stroke();
    circle(ctx, half * 0.62, half * 0.75, 0.09 * s); ctx.stroke();
  }

  function barrel(ctx, x, y, r) {
    ctx.fillStyle = 'rgba(30,20,12,.35)'; circle(ctx, x + r * 0.2, y + r * 0.25, r); ctx.fill();
    ctx.fillStyle = '#4f6f78'; circle(ctx, x, y, r); ctx.fill();
    ctx.strokeStyle = '#2c3c40'; ctx.lineWidth = r * 0.18; ctx.stroke();
    circle(ctx, x, y, r * 0.55); ctx.stroke();
  }

  function ridgeTent(ctx, size, o) {
    var half = size / 2, team = o.team, s = size / 2, R = rng(o.id * 17 + 3);
    var x0 = -half * 0.72, x1 = half * 0.72, y0 = -half * 0.82, y1 = half * 0.7;
    // Guy ropes to stakes beyond the corners.
    ctx.strokeStyle = 'rgba(235,220,190,.55)'; ctx.lineWidth = 0.02 * s;
    ctx.beginPath();
    [[x0, y0, -1, -1], [x1, y0, 1, -1], [x0, y1, -1, 1], [x1, y1, 1, 1]].forEach(function (c) {
      ctx.moveTo(c[0], c[1]); ctx.lineTo(c[0] + c[2] * 0.22 * s, c[1] + c[3] * 0.16 * s);
    });
    ctx.stroke();
    ctx.fillStyle = PAL.woodLo;
    [[x0, y0, -1, -1], [x1, y0, 1, -1], [x0, y1, -1, 1], [x1, y1, 1, 1]].forEach(function (c) {
      circle(ctx, c[0] + c[2] * 0.22 * s, c[1] + c[3] * 0.16 * s, 0.035 * s); ctx.fill();
    });
    // Two slopes from a ridge down the middle: lit on the left (the
    // light comes from the upper left), in shade on the right.
    ctx.fillStyle = shade(team, 1.22);
    poly(ctx, [0, y0, x0, y0 + 0.05 * s, x0 - 0.03 * s, y1, 0, y1 - 0.04 * s]); ctx.fill();
    ctx.fillStyle = shade(team, 0.66);
    poly(ctx, [0, y0, x1, y0 + 0.05 * s, x1 + 0.03 * s, y1, 0, y1 - 0.04 * s]); ctx.fill();
    ctx.strokeStyle = 'rgba(20,12,6,.5)'; ctx.lineWidth = 0.035 * s;
    poly(ctx, [0, y0, x0, y0 + 0.05 * s, x0 - 0.03 * s, y1, 0, y1 - 0.04 * s, x1 + 0.03 * s, y1, x1, y0 + 0.05 * s]);
    ctx.closePath(); ctx.stroke();
    // Ridge pole and a few sag lines in the cloth.
    ctx.strokeStyle = PAL.wood; ctx.lineWidth = 0.07 * s;
    ctx.beginPath(); ctx.moveTo(0, y0 - 0.06 * s); ctx.lineTo(0, y1 + 0.02 * s); ctx.stroke();
    ctx.strokeStyle = 'rgba(20,12,6,.18)'; ctx.lineWidth = 0.02 * s;
    ctx.beginPath();
    for (var i = 1; i < 4; i++) {
      var yy = y0 + (y1 - y0) * i / 4;
      ctx.moveTo(x0 * 0.9, yy); ctx.quadraticCurveTo(x0 * 0.45, yy + 0.05 * s, 0, yy);
      ctx.moveTo(0, yy); ctx.quadraticCurveTo(x1 * 0.45, yy + 0.05 * s, x1 * 0.9, yy);
    }
    ctx.stroke();
    // A sun-faded patch, somewhere on the lit side.
    var px = x0 * (0.3 + R() * 0.4), py = y0 + (y1 - y0) * (0.2 + R() * 0.5);
    ctx.fillStyle = PAL.cloth; ctx.fillRect(px - 0.12 * s, py - 0.1 * s, 0.24 * s, 0.2 * s);
    ctx.strokeStyle = 'rgba(60,40,20,.6)'; ctx.setLineDash([0.04 * s, 0.03 * s]);
    ctx.strokeRect(px - 0.12 * s, py - 0.1 * s, 0.24 * s, 0.2 * s); ctx.setLineDash([]);
    // The door flap at the front, tied back.
    ctx.fillStyle = 'rgba(25,15,8,.75)';
    poly(ctx, [-0.18 * s, y1 - 0.02 * s, 0, y1 - 0.3 * s, 0.18 * s, y1 - 0.02 * s]); ctx.fill();
    barrel(ctx, (R() < 0.5 ? -1 : 1) * half * 0.66, half * 0.8, 0.13 * s);
  }

  function containerShack(ctx, size, o) {
    var half = size / 2, team = o.team, s = size / 2, R = rng(o.id * 23 + 9);
    var bodyCols = ['#7d5a44', '#5f6b5c', '#6a6f78', '#8a6a3c'];
    var x0 = -half * 0.84, y0 = -half * 0.62, w = half * 1.68, h = half * 1.15;
    // Shadow, then the box: a corrugated container roof in an old
    // paint colour, rusting at the seams.
    ctx.fillStyle = 'rgba(30,20,12,.4)'; ctx.fillRect(x0 + 0.08 * s, y0 + 0.1 * s, w, h);
    corrugated(ctx, x0, y0, w, h, bodyCols[Math.floor(R() * bodyCols.length)], true);
    ctx.fillStyle = 'rgba(150,72,30,.35)';
    for (var i = 0; i < 3; i++) { ctx.fillRect(x0 + R() * w * 0.8, y0, 0.05 * s, h * (0.3 + R() * 0.5)); }
    // Team stripe along the front edge and a stencilled number.
    ctx.fillStyle = team; ctx.fillRect(x0, y0 + h - 0.12 * s, w, 0.12 * s);
    ctx.fillStyle = 'rgba(255,240,215,.45)';
    ctx.save(); ctx.translate(x0 + 0.1 * s, y0 + 0.08 * s); ctx.scale(0.01 * s, 0.01 * s);
    ctx.font = 'bold 22px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillText(String(10 + (o.id * 7) % 89), 0, 0);
    ctx.restore();
    // A sun panel tilted on the roof: dark cells in a thin frame, with
    // a glint that runs across it now and then.
    var sx = x0 + w * 0.5, sy = y0 + h * 0.16, sw = w * 0.42, sh = h * 0.5;
    ctx.fillStyle = '#20304a'; ctx.fillRect(sx, sy, sw, sh);
    ctx.strokeStyle = 'rgba(160,190,220,.35)'; ctx.lineWidth = 0.015 * s;
    ctx.beginPath();
    for (var c = 1; c < 4; c++) { ctx.moveTo(sx + sw * c / 4, sy); ctx.lineTo(sx + sw * c / 4, sy + sh); }
    ctx.moveTo(sx, sy + sh / 2); ctx.lineTo(sx + sw, sy + sh / 2);
    ctx.stroke();
    ctx.strokeStyle = '#a9a39a'; ctx.lineWidth = 0.03 * s; ctx.strokeRect(sx, sy, sw, sh);
    var gl = ((o.t * 0.25 + o.id * 0.37) % 3);
    if (gl < 1) {
      ctx.save(); ctx.beginPath(); ctx.rect(sx, sy, sw, sh); ctx.clip();
      var gx = sx - sw * 0.3 + gl * sw * 1.6;
      ctx.fillStyle = 'rgba(255,255,255,.28)';
      poly(ctx, [gx, sy, gx + sw * 0.12, sy, gx - sw * 0.1, sy + sh, gx - sw * 0.22, sy + sh]); ctx.fill();
      ctx.restore();
    }
    // An awning over the door and crates or a barrel beside it.
    ctx.fillStyle = shade(team, 0.8);
    poly(ctx, [-0.3 * s, y0 + h, 0.3 * s, y0 + h, 0.36 * s, y0 + h + 0.22 * s, -0.36 * s, y0 + h + 0.22 * s]); ctx.fill();
    ctx.strokeStyle = 'rgba(20,12,6,.5)'; ctx.lineWidth = 0.025 * s; ctx.stroke();
    if (R() < 0.5) barrel(ctx, half * 0.66, half * 0.78, 0.13 * s);
    else { crate(ctx, -half * 0.62, half * 0.78, 0.22 * s, 0.25); crate(ctx, -half * 0.36, half * 0.84, 0.16 * s, -0.3, '#86643c'); }
  }

  function crate(ctx, x, y, s, rot, c) {
    ctx.save();
    ctx.translate(x, y); ctx.rotate(rot);
    ctx.fillStyle = 'rgba(30,20,12,.35)'; ctx.fillRect(-s / 2 + s * 0.12, -s / 2 + s * 0.15, s, s);
    ctx.fillStyle = c || '#9a7448'; ctx.fillRect(-s / 2, -s / 2, s, s);
    ctx.strokeStyle = 'rgba(40,24,12,.7)'; ctx.lineWidth = s * 0.08;
    ctx.strokeRect(-s / 2, -s / 2, s, s);
    ctx.beginPath(); ctx.moveTo(-s / 2, -s / 2); ctx.lineTo(s / 2, s / 2); ctx.moveTo(s / 2, -s / 2); ctx.lineTo(-s / 2, s / 2); ctx.stroke();
    ctx.restore();
  }

  // Salvage Yards: the crane yard, or a crusher yard with a belt
  // feeding a press and sorted bins.
  function salvageYard(ctx, size, o) {
    if (variant(o.id, 2, 2)) return crusherYard(ctx, size, o);
    var half = size / 2, team = o.team, s = size / 2, R = rng(o.id * 31 + 5);
    // Packed ground inside the fence.
    ctx.fillStyle = '#a18660';
    ctx.fillRect(-half * 0.9, -half * 0.9, size * 0.9, size * 0.9);
    // Piles and crates, stacked a little differently in every yard.
    var nc = 2 + Math.floor(R() * 3), cc = ['#9a7448', '#86643c', '#7d6a50', '#8e7a5a'];
    for (var ci = 0; ci < nc; ci++)
      crate(ctx, -half * (0.6 - R() * 0.5), -half * (0.6 - R() * 0.55), (0.22 + R() * 0.12) * s, (R() - 0.5) * 0.8,
            cc[Math.floor(R() * cc.length)]);
    ctx.save(); ctx.translate(half * 0.35, half * 0.3); scrapHeap(ctx, 0.8, R); ctx.restore();
    // Team tarp over a stack.
    ctx.fillStyle = shade(team, 0.85);
    poly(ctx, [-half * 0.75, half * 0.2, -half * 0.05, half * 0.15, 0, half * 0.7, -half * 0.7, half * 0.75]); ctx.fill();
    ctx.strokeStyle = 'rgba(20,12,6,.5)'; ctx.lineWidth = 0.03 * s; ctx.stroke();
    // Crane: a post and an arm that swings slowly.
    var ca = Math.sin(o.t * 0.4 + o.id) * 0.7 - 0.8;
    ctx.fillStyle = '#4b4741'; circle(ctx, half * 0.45, -half * 0.45, 0.13 * s); ctx.fill();
    ctx.strokeStyle = '#c9a032'; ctx.lineWidth = 0.08 * s; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(half * 0.45, -half * 0.45);
    ctx.lineTo(half * 0.45 + Math.cos(ca) * half * 0.95, -half * 0.45 + Math.sin(ca) * half * 0.95 + half * 0.6); ctx.stroke();
    ctx.lineCap = 'butt';
    // Fence: posts and wire, with a gate gap at the bottom.
    ctx.strokeStyle = '#6b5a47'; ctx.lineWidth = 0.035 * s;
    ctx.setLineDash([0.12 * s, 0.05 * s]);
    ctx.beginPath();
    ctx.moveTo(-half * 0.25, half * 0.92); ctx.lineTo(-half * 0.92, half * 0.92); ctx.lineTo(-half * 0.92, -half * 0.92);
    ctx.lineTo(half * 0.92, -half * 0.92); ctx.lineTo(half * 0.92, half * 0.92); ctx.lineTo(half * 0.25, half * 0.92);
    ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = PAL.woodLo;
    for (var i = 0; i < 4; i++) {
      var p = [[-1, -1], [1, -1], [-1, 1], [1, 1]][i];
      ctx.fillRect(p[0] * half * 0.92 - 0.05 * s, p[1] * half * 0.92 - 0.05 * s, 0.1 * s, 0.1 * s);
    }
    pennant(ctx, -half * 0.25, half * 0.92, team, o.t, o.id, 0.4 * s);
  }

  // Muster Yards: the walled yard with a watchtower, or an open sand
  // ring with rope posts, sandbag dummies and a shade awning.
  function musterYard(ctx, size, o) {
    if (variant(o.id, 3, 2)) return sandRing(ctx, size, o);
    var half = size / 2, team = o.team, s = size / 3;
    // Inner yard: churned sand.
    ctx.fillStyle = '#c9ad7f';
    ctx.fillRect(-half * 0.85, -half * 0.85, size * 0.85, size * 0.85);
    ctx.strokeStyle = 'rgba(120,90,55,.35)'; ctx.lineWidth = 0.03;
    ctx.beginPath();
    for (var i = 0; i < 5; i++) { ctx.moveTo(-half * 0.6, -half * 0.3 + i * 0.25); ctx.quadraticCurveTo(0, -half * 0.1 + i * 0.25, half * 0.4, -half * 0.35 + i * 0.25); }
    ctx.stroke();
    // Wall of stacked salvage blocks, a gate gap at the bottom.
    var wallT = 0.22 * s;
    function wall(x, y, w, h) {
      ctx.fillStyle = 'rgba(30,20,12,.35)'; ctx.fillRect(x + 0.05, y + 0.06, w, h);
      ctx.fillStyle = '#9c8a74'; ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = 'rgba(50,36,24,.55)'; ctx.lineWidth = 0.02;
      ctx.beginPath();
      var step = 0.22, horiz = w > h;
      for (var k = (horiz ? x : y) + step; k < (horiz ? x + w : y + h); k += step) {
        if (horiz) { ctx.moveTo(k, y); ctx.lineTo(k, y + h); } else { ctx.moveTo(x, k); ctx.lineTo(x + w, k); }
      }
      ctx.stroke();
      ctx.strokeStyle = 'rgba(25,16,10,.7)'; ctx.lineWidth = 0.03; ctx.strokeRect(x, y, w, h);
      ctx.fillStyle = 'rgba(255,240,215,.2)';
      if (horiz) ctx.fillRect(x, y, w, h * 0.3); else ctx.fillRect(x, y, w * 0.3, h);
    }
    var e = half * 0.95;
    wall(-e, -e, 2 * e, wallT);
    wall(-e, -e, wallT, 2 * e);
    wall(e - wallT, -e, wallT, 2 * e);
    wall(-e, e - wallT, e * 0.7, wallT);
    wall(e * 0.3, e - wallT, e * 0.7, wallT);
    // Practice posts.
    for (var p = 0; p < 3; p++) {
      var px = -half * 0.45 + p * half * 0.4, py = half * 0.25;
      ctx.fillStyle = 'rgba(30,20,12,.35)'; circle(ctx, px + 0.04, py + 0.05, 0.09 * s); ctx.fill();
      ctx.fillStyle = PAL.wood; circle(ctx, px, py, 0.09 * s); ctx.fill();
      ctx.strokeStyle = PAL.woodLo; ctx.lineWidth = 0.05 * s;
      ctx.beginPath(); ctx.moveTo(px - 0.18 * s, py); ctx.lineTo(px + 0.18 * s, py); ctx.stroke();
      ctx.fillStyle = PAL.cloth; circle(ctx, px, py - 0.02, 0.06 * s); ctx.fill();
    }
    // Weapon rack along the top wall.
    ctx.strokeStyle = '#6b665e'; ctx.lineWidth = 0.035 * s;
    ctx.beginPath();
    for (var r = 0; r < 5; r++) { var rx = (o.id % 2 ? -half * 0.2 : -half * 0.5) + r * 0.18 * s; ctx.moveTo(rx, -e + wallT + 0.05); ctx.lineTo(rx + 0.08 * s, -e + wallT + 0.4 * s); }
    ctx.stroke();
    // Watchtower in the top-right corner, team roof.
    var tx = (o.id % 2 ? -1 : 1) * (e - 0.45 * s), ty = -e + 0.45 * s, tw = 0.62 * s;
    ctx.fillStyle = 'rgba(30,20,12,.4)'; ctx.fillRect(tx - tw / 2 + 0.1, ty - tw / 2 + 0.12, tw, tw);
    var g = ctx.createLinearGradient(tx - tw / 2, ty - tw / 2, tx + tw / 2, ty + tw / 2);
    g.addColorStop(0, shade(team, 1.2)); g.addColorStop(1, shade(team, 0.6));
    ctx.fillStyle = g;
    poly(ctx, [tx - tw / 2, ty - tw / 2, tx + tw / 2, ty - tw / 2, tx + tw / 2, ty + tw / 2, tx - tw / 2, ty + tw / 2]); ctx.fill();
    ctx.strokeStyle = 'rgba(20,12,6,.6)'; ctx.lineWidth = 0.03;
    ctx.beginPath(); ctx.moveTo(tx - tw / 2, ty - tw / 2); ctx.lineTo(tx + tw / 2, ty + tw / 2); ctx.moveTo(tx + tw / 2, ty - tw / 2); ctx.lineTo(tx - tw / 2, ty + tw / 2); ctx.stroke();
    ctx.strokeRect(tx - tw / 2, ty - tw / 2, tw, tw);
    // Flag in the yard.
    pennant(ctx, -half * 0.1, -half * 0.2, team, o.t, o.id + 5, 0.6 * s);
  }

  // Which build of a kind an entity gets: a well-mixed hash of its id
  // (every viewer shows the same), salted per kind.
  function variant(id, salt, n) {
    var x = (Math.imul(id, 0x9e3779b1) + Math.imul(salt, 0x85ebca6b)) >>> 0;
    x ^= x >>> 16; x = Math.imul(x, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); x ^= x >>> 16;
    return (x >>> 0) % n;
  }
  // A riveted tank seen from above (open top, water inside), radius R.
  function tank(ctx, x, y, R, o, k) {
    ctx.fillStyle = 'rgba(30,20,12,.4)';
    circle(ctx, x + R * 0.12, y + R * 0.15, R); ctx.fill();
    var g = ctx.createLinearGradient(x - R, y - R, x + R, y + R);
    g.addColorStop(0, '#c9c2b6'); g.addColorStop(0.5, '#9a9286'); g.addColorStop(1, '#5e5850');
    ctx.fillStyle = g;
    circle(ctx, x, y, R); ctx.fill();
    ctx.strokeStyle = '#3e3a35'; ctx.lineWidth = R * 0.05; ctx.stroke();
    ctx.fillStyle = '#4a4540';
    for (var i = 0; i < 12; i++) {
      var a = i / 12 * TAU;
      circle(ctx, x + Math.cos(a) * R * 0.86, y + Math.sin(a) * R * 0.86, R * 0.035); ctx.fill();
    }
    ctx.strokeStyle = 'rgba(140,70,30,.45)'; ctx.lineWidth = R * 0.07;
    ctx.beginPath(); ctx.arc(x, y, R * 0.8, 0.4 + k, 1.0 + k); ctx.stroke();
    var wr = R * 0.66, wg = ctx.createRadialGradient(x - wr * 0.3, y - wr * 0.3, 0, x, y, wr);
    wg.addColorStop(0, '#5fb3c0'); wg.addColorStop(1, '#174d63');
    ctx.fillStyle = wg;
    circle(ctx, x, y, wr); ctx.fill();
    var ph = (o.t * 0.4 + o.id * 0.1 + k) % 1;
    ctx.strokeStyle = 'rgba(220,250,245,.35)'; ctx.lineWidth = R * 0.03;
    circle(ctx, x, y, wr * (0.2 + 0.75 * ph)); ctx.globalAlpha = 1 - ph; ctx.stroke(); ctx.globalAlpha = 1;
    ctx.fillStyle = 'rgba(255,255,255,.4)';
    ellipse(ctx, x - wr * 0.35, y - wr * 0.4, wr * 0.3, wr * 0.1, -0.7); ctx.fill();
  }

  function twinTanks(ctx, size, o) {
    var half = size / 2, s = size / 3, team = o.team, m = 0.18 * s;
    // Concrete apron with drain lines.
    ctx.fillStyle = '#a99a84';
    ctx.fillRect(-half + m, -half + m, size - 2 * m, size - 2 * m);
    ctx.strokeStyle = 'rgba(60,44,30,.25)'; ctx.lineWidth = 0.02 * s;
    ctx.beginPath();
    for (var gx = -half + m + 0.5 * s; gx < half - m; gx += 0.5 * s) { ctx.moveTo(gx, -half + m); ctx.lineTo(gx, half - m); }
    ctx.stroke();
    ctx.strokeStyle = team; ctx.lineWidth = 0.1 * s;
    ctx.strokeRect(-half + m + 0.05 * s, -half + m + 0.05 * s, size - 2 * m - 0.1 * s, size - 2 * m - 0.1 * s);
    // Pipes joining the tanks through the pump house.
    ctx.strokeStyle = '#5c5750'; ctx.lineWidth = 0.11 * s; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(-half * 0.5, -half * 0.5); ctx.lineTo(half * 0.5, half * 0.5);
    ctx.moveTo(half * 0.15, -half * 0.05); ctx.lineTo(half * 0.75, -half * 0.6); ctx.stroke();
    ctx.lineCap = 'butt';
    tank(ctx, -half * 0.42, -half * 0.4, 0.62 * s, o, 0);
    tank(ctx, half * 0.42, half * 0.4, 0.62 * s, o, 0.37);
    // Pump house: a small corrugated hut with a team roof stripe.
    var pw = 0.7 * s, px = half * 0.38, py = -half * 0.45;
    ctx.fillStyle = 'rgba(30,20,12,.35)'; ctx.fillRect(px - pw / 2 + 0.06, py - pw / 2 + 0.08, pw, pw * 0.8);
    corrugated(ctx, px - pw / 2, py - pw / 2, pw, pw * 0.8, '#8b8379', true);
    ctx.fillStyle = team; ctx.fillRect(px - pw / 2, py - pw / 2 + pw * 0.34, pw, pw * 0.12);
    // A wheel valve that turns now and then.
    var va = Math.floor(o.t * 0.5 + o.id) * 0.6;
    ctx.strokeStyle = '#c9a032'; ctx.lineWidth = 0.035 * s;
    circle(ctx, 0, 0, 0.14 * s); ctx.stroke();
    ctx.beginPath();
    for (var sp = 0; sp < 3; sp++) { var a = va + sp * TAU / 3; ctx.moveTo(0, 0); ctx.lineTo(Math.cos(a) * 0.14 * s, Math.sin(a) * 0.14 * s); }
    ctx.stroke();
    pennant(ctx, -half + m, half - m - 0.1, team, o.t, o.id + 1, 0.55 * s);
  }

  function windpumpHall(ctx, size, o) {
    var half = size / 2, s = size / 3, team = o.team, m = 0.18 * s;
    // An L of corrugated hall around a yard.
    corrugated(ctx, -half + m, -half + m, size - 2 * m, 0.9 * s, '#8b8379', false);
    corrugated(ctx, -half + m, -half + m, 0.9 * s, size - 2 * m, '#857d72', true);
    ctx.fillStyle = '#b9a27c';
    ctx.fillRect(-half + m + 0.9 * s, -half + m + 0.9 * s, size - 2 * m - 0.9 * s, size - 2 * m - 0.9 * s);
    ctx.strokeStyle = team; ctx.lineWidth = 0.1 * s;
    ctx.beginPath();
    ctx.moveTo(half - m, -half + m + 0.86 * s); ctx.lineTo(-half + m + 0.86 * s, -half + m + 0.86 * s); ctx.lineTo(-half + m + 0.86 * s, half - m);
    ctx.stroke();
    tank(ctx, half * 0.3, half * 0.32, 0.72 * s, o, 0.2);
    // Windpump on a lattice tower in the top-left corner of the yard.
    var wx = -half * 0.42, wy = -half * 0.4, tw = 0.42 * s;
    ctx.fillStyle = 'rgba(30,20,12,.35)'; ctx.fillRect(wx - tw / 2 + 0.08, wy - tw / 2 + 0.1, tw, tw);
    ctx.strokeStyle = '#4b4741'; ctx.lineWidth = 0.04 * s;
    ctx.strokeRect(wx - tw / 2, wy - tw / 2, tw, tw);
    ctx.beginPath();
    ctx.moveTo(wx - tw / 2, wy - tw / 2); ctx.lineTo(wx + tw / 2, wy + tw / 2);
    ctx.moveTo(wx + tw / 2, wy - tw / 2); ctx.lineTo(wx - tw / 2, wy + tw / 2); ctx.stroke();
    // Rotor: a ring of blades seen from above-front, turning; a team vane.
    var rr = 0.62 * s, rot = o.t * 2.2 + o.id;
    ctx.save(); ctx.translate(wx, wy - 0.1 * s);
    ctx.fillStyle = 'rgba(30,20,12,.25)'; circle(ctx, 0.12 * s, 0.18 * s, rr); ctx.fill();
    for (var b = 0; b < 12; b++) {
      var a0 = rot + b * TAU / 12;
      ctx.fillStyle = b % 2 ? '#d7cfc0' : '#b8ae9c';
      ctx.beginPath();
      ctx.moveTo(Math.cos(a0) * rr * 0.25, Math.sin(a0) * rr * 0.25);
      ctx.lineTo(Math.cos(a0) * rr, Math.sin(a0) * rr);
      ctx.lineTo(Math.cos(a0 + 0.36) * rr, Math.sin(a0 + 0.36) * rr);
      ctx.lineTo(Math.cos(a0 + 0.3) * rr * 0.28, Math.sin(a0 + 0.3) * rr * 0.28);
      ctx.closePath(); ctx.fill();
    }
    ctx.strokeStyle = 'rgba(40,30,22,.7)'; ctx.lineWidth = 0.025 * s;
    circle(ctx, 0, 0, rr); ctx.stroke();
    ctx.fillStyle = '#4b4741'; circle(ctx, 0, 0, 0.09 * s); ctx.fill();
    ctx.fillStyle = team;
    poly(ctx, [0.05 * s, 0, 0.75 * s, -0.12 * s, 0.85 * s, 0.14 * s, 0.05 * s, 0.05 * s]); ctx.fill();
    ctx.strokeStyle = 'rgba(20,12,6,.5)'; ctx.lineWidth = 0.02 * s; ctx.stroke();
    ctx.restore();
    pennant(ctx, half - m, -half + m + 0.1, team, o.t, o.id + 3, 0.5 * s);
  }

  function crusherYard(ctx, size, o) {
    var half = size / 2, team = o.team, s = size / 2, R = rng(o.id * 37 + 11);
    ctx.fillStyle = '#9b8160';
    ctx.fillRect(-half * 0.9, -half * 0.9, size * 0.9, size * 0.9);
    // Sorted bins along the bottom: rusty, grey and dark scrap.
    var bins = ['#8f4a26', '#7d7a73', '#4f463c'];
    for (var b = 0; b < 3; b++) {
      var bx = -half * 0.82 + b * half * 0.42, by = half * 0.35, bw = half * 0.36, bh = half * 0.45;
      ctx.fillStyle = 'rgba(30,20,12,.35)'; ctx.fillRect(bx + 0.05, by + 0.06, bw, bh);
      ctx.fillStyle = '#5a5046'; ctx.fillRect(bx, by, bw, bh);
      ctx.fillStyle = bins[b];
      for (var j = 0; j < 7; j++) { ctx.fillRect(bx + 0.04 + R() * (bw - 0.18), by + 0.04 + R() * (bh - 0.16), 0.06 + R() * 0.08, 0.05 + R() * 0.06); }
      ctx.strokeStyle = 'rgba(20,12,6,.6)'; ctx.lineWidth = 0.03; ctx.strokeRect(bx, by, bw, bh);
    }
    // Conveyor belt from the gate to the press, its slats moving.
    var y0 = -half * 0.05, x0 = -half * 0.85, x1 = half * 0.2, bwid = 0.22 * s;
    ctx.fillStyle = '#3d3934'; ctx.fillRect(x0, y0 - bwid / 2, x1 - x0, bwid);
    ctx.strokeStyle = 'rgba(200,190,170,.35)'; ctx.lineWidth = 0.025;
    var off = (o.t * 0.35) % 0.16;
    ctx.beginPath();
    for (var x = x0 + off; x < x1; x += 0.16) { ctx.moveTo(x, y0 - bwid / 2); ctx.lineTo(x, y0 + bwid / 2); }
    ctx.stroke();
    // Bits riding the belt.
    ctx.fillStyle = '#86643c';
    for (var q = 0; q < 3; q++) { var qx = x0 + ((o.t * 0.35 + q * 0.33 + o.id * 0.1) % 1) * (x1 - x0); ctx.fillRect(qx - 0.05, y0 - 0.04, 0.1, 0.08); }
    // The press: a steel block with a team stripe and a ram that thumps.
    var px = half * 0.48, py = -half * 0.1, pw = 0.6 * s;
    ctx.fillStyle = 'rgba(30,20,12,.4)'; ctx.fillRect(px - pw / 2 + 0.08, py - pw / 2 + 0.1, pw, pw);
    var g = ctx.createLinearGradient(px - pw / 2, py - pw / 2, px + pw / 2, py + pw / 2);
    g.addColorStop(0, '#a8a296'); g.addColorStop(1, '#55534f');
    ctx.fillStyle = g; ctx.fillRect(px - pw / 2, py - pw / 2, pw, pw);
    ctx.fillStyle = team; ctx.fillRect(px - pw / 2, py - pw / 2, pw, pw * 0.14);
    var ram = Math.max(0, Math.sin(o.t * 2.6 + o.id)) * 0.12 * s;
    ctx.fillStyle = '#3e3a35'; ctx.fillRect(px - pw * 0.3, py - pw * 0.25 + ram, pw * 0.6, pw * 0.4);
    ctx.strokeStyle = 'rgba(20,12,6,.7)'; ctx.lineWidth = 0.03; ctx.strokeRect(px - pw / 2, py - pw / 2, pw, pw);
    // Baled cubes stacked by the press.
    crate(ctx, half * 0.55, -half * 0.68, 0.2 * s, 0.1, '#7d5a3a');
    crate(ctx, half * 0.3, -half * 0.7, 0.18 * s, -0.2, '#8f4a26');
    // Fence with the gate on the left.
    ctx.strokeStyle = '#6b5a47'; ctx.lineWidth = 0.035 * s;
    ctx.setLineDash([0.12 * s, 0.05 * s]);
    ctx.beginPath();
    ctx.moveTo(-half * 0.92, -half * 0.3); ctx.lineTo(-half * 0.92, -half * 0.92); ctx.lineTo(half * 0.92, -half * 0.92);
    ctx.lineTo(half * 0.92, half * 0.92); ctx.lineTo(-half * 0.92, half * 0.92); ctx.lineTo(-half * 0.92, half * 0.2);
    ctx.stroke(); ctx.setLineDash([]);
    pennant(ctx, -half * 0.92, -half * 0.3, team, o.t, o.id, 0.4 * s);
  }

  function sandRing(ctx, size, o) {
    var half = size / 2, team = o.team, s = size / 3, R = rng(o.id * 41 + 7);
    ctx.fillStyle = '#c4a678';
    ctx.fillRect(-half * 0.9, -half * 0.9, size * 0.9, size * 0.9);
    // The ring: raked sand in circles, rope on posts.
    var rr = half * 0.62, cx = -half * 0.12, cy = half * 0.1;
    ctx.fillStyle = '#d9c094'; circle(ctx, cx, cy, rr); ctx.fill();
    ctx.strokeStyle = 'rgba(140,105,65,.3)'; ctx.lineWidth = 0.025;
    for (var k = 1; k < 4; k++) { circle(ctx, cx, cy, rr * k / 4); ctx.stroke(); }
    // Scuffed footprints in the middle.
    ctx.fillStyle = 'rgba(120,90,55,.35)';
    for (var f = 0; f < 9; f++) { ellipse(ctx, cx + (R() - 0.5) * rr, cy + (R() - 0.5) * rr, 0.05, 0.03, R() * 3); ctx.fill(); }
    ctx.strokeStyle = '#c9b38a'; ctx.lineWidth = 0.035 * s;
    var np = 8;
    ctx.beginPath();
    for (var p = 0; p <= np; p++) {
      var a = p / np * TAU, sag = 0.06 * s;
      var x = cx + Math.cos(a) * rr, y = cy + Math.sin(a) * rr;
      if (!p) { ctx.moveTo(x, y); continue; }
      var am = (p - 0.5) / np * TAU;
      ctx.quadraticCurveTo(cx + Math.cos(am) * (rr - sag), cy + Math.sin(am) * (rr - sag), x, y);
    }
    ctx.stroke();
    for (p = 0; p < np; p++) {
      var pa = p / np * TAU;
      ctx.fillStyle = PAL.woodLo; circle(ctx, cx + Math.cos(pa) * rr, cy + Math.sin(pa) * rr, 0.07 * s); ctx.fill();
    }
    // Sandbag dummies that sway a little.
    for (var d = 0; d < 2; d++) {
      var dx = half * 0.62, dy = -half * 0.05 + d * half * 0.55, sw = Math.sin(o.t * 1.3 + d + o.id) * 0.04;
      ctx.fillStyle = 'rgba(30,20,12,.3)'; circle(ctx, dx + 0.05, dy + 0.06, 0.15 * s); ctx.fill();
      ctx.fillStyle = PAL.clothLo; circle(ctx, dx + sw, dy, 0.15 * s); ctx.fill();
      ctx.strokeStyle = 'rgba(60,44,30,.6)'; ctx.lineWidth = 0.02;
      ctx.beginPath(); ctx.moveTo(dx + sw - 0.12 * s, dy); ctx.lineTo(dx + sw + 0.12 * s, dy); ctx.stroke();
    }
    // Shade awning along the top, in team colours, and a weapon rack.
    var aw = size * 0.82, ah = 0.6 * s, ax = -aw / 2, ay = -half * 0.92;
    ctx.fillStyle = 'rgba(30,20,12,.3)'; ctx.fillRect(ax + 0.08, ay + 0.12, aw, ah);
    var g = ctx.createLinearGradient(0, ay, 0, ay + ah);
    g.addColorStop(0, shade(team, 1.2)); g.addColorStop(1, shade(team, 0.7));
    ctx.fillStyle = g; ctx.fillRect(ax, ay, aw, ah);
    ctx.strokeStyle = 'rgba(255,240,215,.25)'; ctx.lineWidth = 0.04;
    ctx.beginPath();
    for (var st = 1; st < 6; st++) { ctx.moveTo(ax + aw * st / 6, ay); ctx.lineTo(ax + aw * st / 6, ay + ah); }
    ctx.stroke();
    // Scalloped front edge.
    ctx.fillStyle = shade(team, 0.6);
    for (var sc = 0; sc < 12; sc++) { ctx.beginPath(); ctx.arc(ax + aw * (sc + 0.5) / 12, ay + ah, aw / 24, 0, Math.PI); ctx.fill(); }
    ctx.strokeStyle = '#6b665e'; ctx.lineWidth = 0.035 * s;
    ctx.beginPath();
    for (var r = 0; r < 4; r++) { var rx = -half * 0.85 + r * 0.15 * s; ctx.moveTo(rx, half * 0.55); ctx.lineTo(rx + 0.06 * s, half * 0.88); }
    ctx.stroke();
    pennant(ctx, half * 0.8, half * 0.82, team, o.t, o.id + 4, 0.5 * s);
  }

  function genericBlock(ctx, size, o) {
    var half = size / 2;
    corrugated(ctx, -half * 0.85, -half * 0.85, size * 0.85, size * 0.85, '#8d8378', true);
    ctx.fillStyle = o.team;
    ctx.fillRect(-half * 0.85, -half * 0.12, size * 0.85, half * 0.24);
  }

  // Under construction: stakes and string first, then the building
  // rising inside a timber scaffold as progress grows.
  function construction(ctx, role, size, o) {
    var half = size / 2, p = Math.max(0, Math.min(1, o.progress || 0));
    // String lines and corner stakes.
    ctx.strokeStyle = 'rgba(250,240,220,.75)';
    ctx.lineWidth = 0.025;
    ctx.setLineDash([0.12, 0.08]);
    ctx.strokeRect(-half * 0.9, -half * 0.9, size * 0.9, size * 0.9);
    ctx.setLineDash([]);
    ctx.fillStyle = PAL.woodLo;
    [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(function (c) { ctx.fillRect(c[0] * half * 0.9 - 0.05, c[1] * half * 0.9 - 0.05, 0.1, 0.1); });
    if (p > 0.08) {
      // The finished art, revealed from the bottom up.
      ctx.save();
      var top = half - size * p;
      ctx.beginPath(); ctx.rect(-half, top, size, size * p); ctx.clip();
      ctx.globalAlpha = 0.9;
      body(ctx, role, size, o);
      ctx.restore();
    }
    // Scaffold: a timber grid over the whole footprint.
    ctx.strokeStyle = 'rgba(110,80,48,.9)';
    ctx.lineWidth = 0.05;
    ctx.beginPath();
    var n = Math.max(2, Math.round(size * 1.3));
    for (var i = 0; i <= n; i++) {
      var v = -half * 0.9 + i * size * 0.9 / n;
      ctx.moveTo(v, -half * 0.9); ctx.lineTo(v, half * 0.9);
      ctx.moveTo(-half * 0.9, v); ctx.lineTo(half * 0.9, v);
    }
    ctx.stroke();
    ctx.strokeStyle = 'rgba(70,50,30,.6)';
    ctx.lineWidth = 0.03;
    ctx.beginPath();
    ctx.moveTo(-half * 0.9, -half * 0.9); ctx.lineTo(half * 0.9, half * 0.9);
    ctx.stroke();
    // A stack of materials beside it.
    crate(ctx, half * 0.55, half * 0.55, 0.28, 0.2);
    // Build progress bar along the bottom.
    ctx.fillStyle = 'rgba(0,0,0,.55)';
    ctx.fillRect(-half * 0.8, half * 0.72, size * 0.8, 0.12);
    ctx.fillStyle = '#e0a458';
    ctx.fillRect(-half * 0.8, half * 0.72, size * 0.8 * p, 0.12);
  }

  function damage(ctx, size, o) {
    if (o.hp >= 0.65) return;
    var half = size / 2, R = rng(o.id * 13 + 1), n = o.hp < 0.35 ? 5 : 2;
    for (var i = 0; i < n; i++) {
      var x = (R() - 0.5) * size * 0.7, y = (R() - 0.5) * size * 0.7;
      var g = ctx.createRadialGradient(x, y, 0, x, y, 0.3 + R() * 0.2);
      g.addColorStop(0, 'rgba(20,12,8,.7)'); g.addColorStop(1, 'rgba(20,12,8,0)');
      ctx.fillStyle = g;
      circle(ctx, x, y, 0.5); ctx.fill();
      ctx.strokeStyle = 'rgba(20,12,8,.6)'; ctx.lineWidth = 0.03;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + (R() - 0.5) * 0.5, y + (R() - 0.5) * 0.5); ctx.lineTo(x + (R() - 0.5) * 0.7, y + (R() - 0.5) * 0.7); ctx.stroke();
    }
    if (o.hp < 0.35) {
      // Flames that flicker.
      for (var f = 0; f < 2; f++) {
        var fx = (R() - 0.5) * half, fy = (R() - 0.5) * half, fl = 0.8 + Math.sin(o.t * 13 + f * 2 + o.id) * 0.2;
        var fg = ctx.createRadialGradient(fx, fy, 0, fx, fy, 0.3 * fl);
        fg.addColorStop(0, 'rgba(255,240,170,.95)'); fg.addColorStop(0.4, 'rgba(255,150,40,.8)'); fg.addColorStop(1, 'rgba(200,60,10,0)');
        ctx.fillStyle = fg;
        circle(ctx, fx, fy, 0.3 * fl); ctx.fill();
      }
    }
  }

  // ============================================================ units
  // drawUnit(ctx, role, r, o): origin at the unit, r = drawn radius in
  // tiles, facing +x after the rotation below. o = { team, facing
  // (radians), walk (phase, radians; 0 when standing), moving, carry
  // (0..1), carryRes, swing (0..1 attack animation, 0 = none), working
  // (gathering or building), t, id, lod (true = tiny, simple) }.
  function drawUnit(ctx, role, r, o) {
    var team = o.team;
    ctx.save();
    var br = r * (role === 'rider' ? 1.1 : 0.85);
    shadowEllipse(ctx, 0, 0, br, br * 0.8, 0.32);
    // Team base ring at the feet: tells the sides apart at a glance.
    ctx.lineWidth = Math.max(r * 0.14, 0.035);
    ctx.strokeStyle = 'rgba(20,12,6,.55)';
    ellipse(ctx, 0, 0, br + ctx.lineWidth * 0.6, br * 0.9 + ctx.lineWidth * 0.6); ctx.stroke();
    ctx.strokeStyle = team;
    ctx.lineWidth *= 0.7;
    ellipse(ctx, 0, 0, br, br * 0.9); ctx.stroke();
    ctx.rotate(o.facing || 0);
    if (o.lod) {
      ctx.fillStyle = team;
      ellipse(ctx, 0, 0, r * 0.7, r * 0.75); ctx.fill();
      ctx.fillStyle = PAL.cloth;
      circle(ctx, r * 0.05, 0, r * 0.32); ctx.fill();
      ctx.restore();
      return;
    }
    if (role === 'rider') rider(ctx, r, o);
    else if (role === 'breaker') breaker(ctx, r, o);
    else if (role === 'slinger') slinger(ctx, r, o);
    else if (role === 'worker') worker(ctx, r, o);
    else genericUnit(ctx, r, o);
    ctx.restore();
  }

  function legs(ctx, r, o, spread, len) {
    // Idle: a gentle weight-shift so a standing unit never freezes.
    var w = o.moving ? Math.sin(o.walk) : Math.sin(o.t * 1.4) * 0.12;
    ctx.fillStyle = '#3b2c20';
    ellipse(ctx, w * r * len, -r * spread, r * 0.22, r * 0.13); ctx.fill();
    ellipse(ctx, -w * r * len, r * spread, r * 0.22, r * 0.13); ctx.fill();
  }
  function head(ctx, r, x, hr, wrap, o) {
    // Idle: a slow head glance (a look-around). Moving units keep their
    // head forward so they face where they are going.
    var glance = (o && !o.moving) ? Math.sin(o.t * 0.8 + 1.3) * 0.1 : 0;
    ctx.save();
    ctx.translate(x, 0);
    ctx.rotate(glance);
    ctx.fillStyle = wrap;
    circle(ctx, 0, 0, hr); ctx.fill();
    ctx.strokeStyle = 'rgba(20,12,6,.55)'; ctx.lineWidth = r * 0.07; ctx.stroke();
    // Goggles band across the front.
    ctx.strokeStyle = '#2d241c'; ctx.lineWidth = r * 0.09;
    ctx.beginPath(); ctx.arc(0, 0, hr * 0.8, -0.9, 0.9); ctx.stroke();
    ctx.fillStyle = 'rgba(180,220,230,.8)';
    circle(ctx, hr * 0.62, -hr * 0.4, hr * 0.16); ctx.fill();
    circle(ctx, hr * 0.62, hr * 0.4, hr * 0.16); ctx.fill();
    ctx.restore();
  }
  function torso(ctx, r, rx, ry, team) {
    var g = ctx.createLinearGradient(-rx, -ry, rx, ry);
    g.addColorStop(0, shade(team, 1.22)); g.addColorStop(1, shade(team, 0.7));
    ctx.fillStyle = g;
    ellipse(ctx, 0, 0, rx, ry); ctx.fill();
    ctx.strokeStyle = PAL.ink; ctx.lineWidth = r * 0.1; ctx.stroke();
  }

  function worker(ctx, r, o) {
    legs(ctx, r, o, 0.3, 0.45);
    // Pack frame on the back, with the load (resource colour).
    ctx.fillStyle = PAL.wood;
    ctx.fillRect(-r * 0.85, -r * 0.42, r * 0.38, r * 0.84);
    if (o.carry > 0) {
      var lc = ['#4aa3d8', '#a8714a', '#f4f1ea', '#8db343'][o.carryRes] || '#fff';
      var ls = r * (0.16 + 0.16 * o.carry);
      ctx.fillStyle = lc;
      if (o.carryRes === 0) { circle(ctx, -r * 0.7, 0, ls); ctx.fill(); ctx.strokeStyle = '#2a5a70'; ctx.lineWidth = r * 0.07; ctx.stroke(); }
      else { ctx.fillRect(-r * 0.7 - ls, -ls, ls * 1.6, ls * 2); ctx.strokeStyle = 'rgba(20,12,6,.6)'; ctx.lineWidth = r * 0.06; ctx.strokeRect(-r * 0.7 - ls, -ls, ls * 1.6, ls * 2); }
    }
    torso(ctx, r, r * 0.5, r * 0.62, o.team);
    // Arms and a pry bar that swings while working.
    var sw = o.working ? Math.sin(o.t * 9 + o.id) * 0.7 : 0.2 + Math.sin(o.t * 1.4) * 0.1;
    ctx.fillStyle = PAL.cloth;
    circle(ctx, r * 0.15, -r * 0.58, r * 0.16); ctx.fill();
    circle(ctx, r * 0.15, r * 0.58, r * 0.16); ctx.fill();
    ctx.save();
    ctx.translate(r * 0.2, r * 0.58);
    ctx.rotate(-0.6 + sw);
    ctx.strokeStyle = '#6e6b66'; ctx.lineWidth = r * 0.12; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(r * 0.85, 0); ctx.stroke();
    ctx.restore();
    head(ctx, r, r * 0.08, r * 0.34, PAL.cloth, o);
  }

  function breaker(ctx, r, o) {
    legs(ctx, r, o, 0.35, 0.4);
    torso(ctx, r, r * 0.6, r * 0.78, o.team);
    // Shoulder plates of beaten metal.
    ctx.fillStyle = '#8a857c';
    [-1, 1].forEach(function (sd) {
      ctx.beginPath(); ctx.ellipse(0, sd * r * 0.62, r * 0.32, r * 0.24, 0, 0, TAU); ctx.fill();
      ctx.strokeStyle = PAL.ink; ctx.lineWidth = r * 0.07; ctx.stroke();
    });
    // Big hammer: rests at the side, sweeps through an arc on attack.
    var swing = o.swing > 0 ? (1 - o.swing) * 2.2 - 1.3 : -0.4;
    ctx.save();
    ctx.translate(r * 0.1, r * 0.7);
    ctx.rotate(swing);
    ctx.strokeStyle = PAL.woodLo; ctx.lineWidth = r * 0.14; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(r * 1.1, 0); ctx.stroke();
    ctx.fillStyle = PAL.rust;
    ctx.fillRect(r * 0.95, -r * 0.24, r * 0.32, r * 0.48);
    ctx.strokeStyle = PAL.ink; ctx.lineWidth = r * 0.06;
    ctx.strokeRect(r * 0.95, -r * 0.24, r * 0.32, r * 0.48);
    ctx.restore();
    // Helmet with a team crest.
    var hr = r * 0.36;
    var g = ctx.createRadialGradient(-hr * 0.3, -hr * 0.3, 0, 0, 0, hr);
    g.addColorStop(0, '#c7c2b8'); g.addColorStop(1, '#5d5952');
    ctx.fillStyle = g;
    circle(ctx, r * 0.05, 0, hr); ctx.fill();
    ctx.strokeStyle = PAL.ink; ctx.lineWidth = r * 0.07; ctx.stroke();
    ctx.strokeStyle = o.team; ctx.lineWidth = r * 0.12;
    ctx.beginPath(); ctx.moveTo(r * 0.05 - hr * 0.9, 0); ctx.lineTo(r * 0.05 + hr * 0.9, 0); ctx.stroke();
  }

  function slinger(ctx, r, o) {
    legs(ctx, r, o, 0.25, 0.5);
    // Cloak trailing behind, flapping.
    var fl = Math.sin(o.t * 6 + o.id) * r * 0.12;
    ctx.fillStyle = shade(o.team, 0.75);
    ctx.beginPath();
    ctx.moveTo(r * 0.1, -r * 0.5);
    ctx.quadraticCurveTo(-r * 0.9, -r * 0.6 + fl, -r * 1.05, fl);
    ctx.quadraticCurveTo(-r * 0.9, r * 0.6 + fl, r * 0.1, r * 0.5);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = PAL.ink; ctx.lineWidth = r * 0.07; ctx.stroke();
    torso(ctx, r, r * 0.42, r * 0.5, o.team);
    // Sling: whirls overhead while attacking, hangs otherwise.
    ctx.strokeStyle = '#5a4a38'; ctx.lineWidth = r * 0.06;
    var hx = r * 0.2, hy = r * 0.5;
    ctx.beginPath();
    if (o.swing > 0 || o.aiming) {
      var a = o.t * 22;
      var sx2 = hx + Math.cos(a) * r * 0.7, sy2 = hy + Math.sin(a) * r * 0.7;
      ctx.moveTo(hx, hy); ctx.lineTo(sx2, sy2); ctx.stroke();
      ctx.strokeStyle = 'rgba(255,240,210,.35)'; ctx.lineWidth = r * 0.05;
      circle(ctx, hx, hy, r * 0.7); ctx.stroke();
      ctx.fillStyle = '#9a8f80'; circle(ctx, sx2, sy2, r * 0.12); ctx.fill();
    } else {
      ctx.moveTo(hx, hy); ctx.lineTo(hx + r * 0.25, hy + r * 0.3); ctx.stroke();
      ctx.fillStyle = '#9a8f80'; circle(ctx, hx + r * 0.25, hy + r * 0.3, r * 0.1); ctx.fill();
    }
    // Head wrap with a scarf tail.
    ctx.strokeStyle = PAL.clothLo; ctx.lineWidth = r * 0.1; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.quadraticCurveTo(-r * 0.4, fl * 2, -r * 0.65, fl * 3); ctx.stroke();
    head(ctx, r, r * 0.05, r * 0.3, PAL.clothLo, o);
  }

  // The Outrider's mount: a long-tailed, frill-headed sand strider (an
  // invented beast), four legs, rider on its back.
  function rider(ctx, r, o) {
    var w = o.moving ? Math.sin(o.walk) : 0, w2 = o.moving ? Math.cos(o.walk) : 0;
    // Tail, swinging.
    ctx.strokeStyle = '#8a7650'; ctx.lineCap = 'round';
    ctx.lineWidth = r * 0.22;
    ctx.beginPath(); ctx.moveTo(-r * 0.6, 0);
    ctx.quadraticCurveTo(-r * 1.1, w * r * 0.35, -r * 1.55, w2 * r * 0.25); ctx.stroke();
    ctx.lineWidth = r * 0.1;
    ctx.beginPath(); ctx.moveTo(-r * 1.4, w2 * r * 0.2); ctx.lineTo(-r * 1.75, w * r * 0.15); ctx.stroke();
    // Legs.
    ctx.fillStyle = '#5b4a33';
    var lg = [[0.45, -1, w], [0.45, 1, -w], [-0.4, -1, -w], [-0.4, 1, w]];
    lg.forEach(function (l) { ellipse(ctx, r * l[0] + l[2] * r * 0.25, l[1] * r * 0.48, r * 0.2, r * 0.12); ctx.fill(); });
    // Body with darker back ridge spots.
    var g = ctx.createLinearGradient(0, -r * 0.5, 0, r * 0.5);
    g.addColorStop(0, '#b39a6a'); g.addColorStop(1, '#7c6845');
    ctx.fillStyle = g;
    ellipse(ctx, 0, 0, r * 0.85, r * 0.45); ctx.fill();
    ctx.strokeStyle = PAL.ink; ctx.lineWidth = r * 0.08; ctx.stroke();
    ctx.fillStyle = 'rgba(70,50,30,.55)';
    for (var i = -2; i <= 2; i++) { circle(ctx, i * r * 0.22, 0, r * 0.07); ctx.fill(); }
    // Neck and frilled head.
    var hb = w * r * 0.05;
    ctx.fillStyle = '#9c8558';
    ellipse(ctx, r * 0.9, hb, r * 0.3, r * 0.17); ctx.fill();
    ctx.fillStyle = shade(o.team, 0.9);
    ctx.beginPath();
    ctx.moveTo(r * 0.95, hb - r * 0.36);
    ctx.quadraticCurveTo(r * 0.8, hb, r * 0.95, hb + r * 0.36);
    ctx.lineTo(r * 1.05, hb);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#a88f60';
    ellipse(ctx, r * 1.2, hb, r * 0.26, r * 0.17); ctx.fill();
    ctx.strokeStyle = PAL.ink; ctx.lineWidth = r * 0.06; ctx.stroke();
    ctx.fillStyle = '#1b140e';
    circle(ctx, r * 1.28, hb - r * 0.1, r * 0.04); ctx.fill();
    circle(ctx, r * 1.28, hb + r * 0.1, r * 0.04); ctx.fill();
    // Saddle blanket in team colour, then the rider with a lance.
    ctx.fillStyle = o.team;
    ctx.fillRect(-r * 0.35, -r * 0.42, r * 0.6, r * 0.84);
    ctx.strokeStyle = 'rgba(20,12,6,.5)'; ctx.lineWidth = r * 0.05; ctx.strokeRect(-r * 0.35, -r * 0.42, r * 0.6, r * 0.84);
    var lunge = o.swing > 0 ? Math.sin(o.swing * Math.PI) * r * 0.4 : 0;
    ctx.strokeStyle = '#6e5a3e'; ctx.lineWidth = r * 0.08;
    ctx.beginPath(); ctx.moveTo(-r * 0.3 + lunge, r * 0.3); ctx.lineTo(r * 1.5 + lunge, r * 0.22); ctx.stroke();
    ctx.fillStyle = '#c9c4ba';
    poly(ctx, [r * 1.5 + lunge, r * 0.14, r * 1.78 + lunge, r * 0.22, r * 1.5 + lunge, r * 0.3]); ctx.fill();
    torso(ctx, r * 0.8, r * 0.3, r * 0.36, o.team);
    head(ctx, r * 0.8, r * 0.04, r * 0.22, PAL.cloth, o);
  }

  function genericUnit(ctx, r, o) {
    legs(ctx, r, o, 0.3, 0.45);
    torso(ctx, r, r * 0.55, r * 0.65, o.team);
    head(ctx, r, r * 0.05, r * 0.32, PAL.cloth, o);
  }

  // ================================================== standing figures
  // drawFigure(ctx, role, H, o): a unit seen from the side, standing up
  // (tilt view). Origin at the feet, y up is negative, H = figure height
  // in tiles; faces +x (the caller mirrors it to face left). o as for
  // drawUnit.
  function drawFigure(ctx, role, H, o) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (role === 'rider') figRider(ctx, H, o);
    else figPerson(ctx, role, H, o);
    ctx.restore();
  }
  function figLegs(ctx, H, o, hipY, col) {
    var st = o.moving ? Math.sin(o.walk) * 0.14 * H : 0;
    ctx.strokeStyle = col || '#3b2c20';
    ctx.lineWidth = 0.09 * H;
    ctx.beginPath();
    ctx.moveTo(0.03 * H, hipY); ctx.lineTo(st + 0.05 * H, -0.02 * H);
    ctx.moveTo(-0.03 * H, hipY); ctx.lineTo(-st - 0.05 * H, -0.02 * H);
    ctx.stroke();
    ctx.fillStyle = '#2a1e15';
    ellipse(ctx, st + 0.08 * H, -0.02 * H, 0.06 * H, 0.03 * H); ctx.fill();
    ellipse(ctx, -st - 0.02 * H, -0.02 * H, 0.06 * H, 0.03 * H); ctx.fill();
  }
  function figHead(ctx, H, x, y, wrap) {
    ctx.fillStyle = PAL.skin;
    circle(ctx, x, y, 0.1 * H); ctx.fill();
    ctx.fillStyle = wrap;
    ctx.beginPath(); ctx.arc(x - 0.01 * H, y - 0.01 * H, 0.11 * H, Math.PI * 0.75, Math.PI * 2.15); ctx.closePath(); ctx.fill();
    ctx.strokeStyle = PAL.ink; ctx.lineWidth = 0.025 * H;
    circle(ctx, x, y, 0.105 * H); ctx.stroke();
    ctx.fillStyle = '#9fd2dc';
    circle(ctx, x + 0.065 * H, y - 0.01 * H, 0.03 * H); ctx.fill();
  }
  function figPerson(ctx, role, H, o) {
    var team = o.team, bob = o.moving ? Math.abs(Math.sin(o.walk)) * 0.03 * H
      : Math.abs(Math.sin(o.t * 1.3)) * 0.012 * H;  // idle breathing
    var wide = role === 'breaker' ? 1.3 : role === 'slinger' ? 0.85 : 1;
    figLegs(ctx, H, o, -0.42 * H);
    ctx.translate(0, -bob);
    var top = -0.82 * H, bot = -0.4 * H, hw = 0.15 * H * wide;
    if (role === 'slinger') {
      // Cloak streaming behind.
      var fl = Math.sin(o.t * 6 + o.id) * 0.05 * H;
      ctx.fillStyle = shade(team, 0.7);
      ctx.beginPath();
      ctx.moveTo(-hw * 0.5, top + 0.04 * H);
      ctx.quadraticCurveTo(-hw * 2.4, -0.55 * H + fl, -hw * 2.2 + fl, -0.3 * H);
      ctx.lineTo(-hw * 0.6, bot);
      ctx.closePath(); ctx.fill();
    }
    if (role === 'worker') {
      // Pack frame with the load on the back.
      ctx.fillStyle = PAL.wood;
      roundRect(ctx, -hw - 0.15 * H, top + 0.02 * H, 0.16 * H, 0.36 * H, 0.03 * H); ctx.fill();
      if (o.carry > 0) {
        ctx.fillStyle = ['#4aa3d8', '#a8714a', '#f4f1ea', '#8db343'][o.carryRes] || '#fff';
        var lh = 0.12 * H + 0.14 * H * o.carry;
        roundRect(ctx, -hw - 0.2 * H, top + 0.02 * H - lh * 0.4, 0.2 * H, lh, 0.04 * H); ctx.fill();
        ctx.strokeStyle = 'rgba(20,12,6,.6)'; ctx.lineWidth = 0.02 * H; ctx.stroke();
      }
    }
    // Torso.
    var g = ctx.createLinearGradient(-hw, 0, hw, 0);
    g.addColorStop(0, shade(team, 1.2)); g.addColorStop(1, shade(team, 0.7));
    ctx.fillStyle = g;
    roundRect(ctx, -hw, top, 2 * hw, bot - top, 0.06 * H); ctx.fill();
    ctx.strokeStyle = PAL.ink; ctx.lineWidth = 0.025 * H; ctx.stroke();
    // Belt.
    ctx.fillStyle = '#3b2c20';
    ctx.fillRect(-hw, bot - 0.06 * H, 2 * hw, 0.04 * H);
    if (role === 'breaker') {
      ctx.fillStyle = '#8a857c';
      ellipse(ctx, 0.02 * H, top + 0.04 * H, hw * 1.05, 0.07 * H); ctx.fill();
      ctx.strokeStyle = PAL.ink; ctx.lineWidth = 0.02 * H; ctx.stroke();
    }
    // Arm and tool.
    var sx = 0.04 * H, sy = top + 0.08 * H, ang;
    if (role === 'breaker') ang = o.swing > 0 ? -2.4 + (1 - o.swing) * 3 : -0.9;
    else if (role === 'worker') ang = o.working ? 0.3 + Math.sin(o.t * 9 + o.id) * 0.9 : 0.9;
    else ang = (o.swing > 0 || o.aiming) ? -1.6 : 0.9;
    var ax = sx + Math.cos(ang) * 0.24 * H, ay = sy + Math.sin(ang) * 0.24 * H;
    ctx.strokeStyle = shade(team, 0.85); ctx.lineWidth = 0.07 * H;
    ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(ax, ay); ctx.stroke();
    if (role === 'worker') {
      ctx.strokeStyle = '#6e6b66'; ctx.lineWidth = 0.035 * H;
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(ax + Math.cos(ang + 1.2) * 0.22 * H, ay + Math.sin(ang + 1.2) * 0.22 * H); ctx.stroke();
    } else if (role === 'breaker') {
      var hx = ax + Math.cos(ang) * 0.3 * H, hy = ay + Math.sin(ang) * 0.3 * H;
      ctx.strokeStyle = PAL.woodLo; ctx.lineWidth = 0.04 * H;
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(hx, hy); ctx.stroke();
      ctx.save(); ctx.translate(hx, hy); ctx.rotate(ang);
      ctx.fillStyle = PAL.rust; ctx.fillRect(-0.05 * H, -0.09 * H, 0.12 * H, 0.18 * H);
      ctx.strokeStyle = PAL.ink; ctx.lineWidth = 0.02 * H; ctx.strokeRect(-0.05 * H, -0.09 * H, 0.12 * H, 0.18 * H);
      ctx.restore();
    } else {
      // Sling: whirling above the head when attacking.
      ctx.strokeStyle = '#5a4a38'; ctx.lineWidth = 0.02 * H;
      if (o.swing > 0 || o.aiming) {
        var a = o.t * 22, rx2 = ax + Math.cos(a) * 0.2 * H, ry2 = ay + Math.sin(a) * 0.08 * H;
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(rx2, ry2); ctx.stroke();
        ctx.fillStyle = '#9a8f80'; circle(ctx, rx2, ry2, 0.035 * H); ctx.fill();
      } else {
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(ax, ay + 0.15 * H); ctx.stroke();
      }
    }
    figHead(ctx, H, 0.02 * H, top - 0.1 * H, role === 'breaker' ? '#7d786f' : role === 'slinger' ? PAL.clothLo : PAL.cloth);
    if (role === 'breaker') {
      ctx.fillStyle = team;
      ctx.fillRect(-0.03 * H, top - 0.23 * H, 0.06 * H, 0.06 * H);  // crest
    }
  }
  function figRider(ctx, H, o) {
    var w = o.moving ? Math.sin(o.walk) : 0, w2 = o.moving ? Math.cos(o.walk) : 0;
    var by = -0.42 * H, L = 0.55 * H;
    // Legs of the beast.
    ctx.strokeStyle = '#5b4a33'; ctx.lineWidth = 0.07 * H;
    [[0.32, w], [0.22, -w], [-0.3, -w], [-0.4, w]].forEach(function (l) {
      ctx.beginPath(); ctx.moveTo(l[0] * L * 1.4, by); ctx.lineTo(l[0] * L * 1.4 + l[1] * 0.12 * H, -0.02 * H); ctx.stroke();
    });
    // Tail.
    ctx.strokeStyle = '#8a7650'; ctx.lineWidth = 0.07 * H;
    ctx.beginPath(); ctx.moveTo(-L * 0.8, by - 0.02 * H);
    ctx.quadraticCurveTo(-L * 1.3, by + w2 * 0.06 * H, -L * 1.7, by + 0.1 * H + w * 0.05 * H); ctx.stroke();
    // Body.
    var g = ctx.createLinearGradient(0, by - 0.15 * H, 0, by + 0.12 * H);
    g.addColorStop(0, '#b39a6a'); g.addColorStop(1, '#6f5c3c');
    ctx.fillStyle = g;
    ellipse(ctx, 0, by, L, 0.14 * H); ctx.fill();
    ctx.strokeStyle = PAL.ink; ctx.lineWidth = 0.025 * H; ctx.stroke();
    // Neck, frilled head.
    ctx.strokeStyle = '#9c8558'; ctx.lineWidth = 0.09 * H;
    ctx.beginPath(); ctx.moveTo(L * 0.75, by - 0.04 * H); ctx.lineTo(L * 1.1, by - 0.22 * H + w * 0.02 * H); ctx.stroke();
    var hx = L * 1.15, hy = by - 0.26 * H + w * 0.02 * H;
    ctx.fillStyle = shade(o.team, 0.9);
    ctx.beginPath(); ctx.moveTo(hx - 0.05 * H, hy - 0.12 * H); ctx.lineTo(hx + 0.02 * H, hy); ctx.lineTo(hx - 0.05 * H, hy + 0.1 * H); ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#a88f60';
    ellipse(ctx, hx + 0.08 * H, hy, 0.1 * H, 0.06 * H); ctx.fill();
    ctx.strokeStyle = PAL.ink; ctx.lineWidth = 0.02 * H; ctx.stroke();
    ctx.fillStyle = '#1b140e'; circle(ctx, hx + 0.1 * H, hy - 0.02 * H, 0.015 * H); ctx.fill();
    // Saddle cloth and rider.
    ctx.fillStyle = o.team;
    ctx.fillRect(-0.18 * H, by - 0.13 * H, 0.3 * H, 0.18 * H);
    var ry = by - 0.12 * H, lunge = o.swing > 0 ? Math.sin(o.swing * Math.PI) * 0.12 * H : 0;
    var tg = ctx.createLinearGradient(-0.08 * H, 0, 0.08 * H, 0);
    tg.addColorStop(0, shade(o.team, 1.2)); tg.addColorStop(1, shade(o.team, 0.7));
    ctx.fillStyle = tg;
    roundRect(ctx, -0.08 * H, ry - 0.3 * H, 0.16 * H, 0.3 * H, 0.04 * H); ctx.fill();
    ctx.strokeStyle = PAL.ink; ctx.lineWidth = 0.02 * H; ctx.stroke();
    ctx.strokeStyle = '#6e5a3e'; ctx.lineWidth = 0.03 * H;
    ctx.beginPath(); ctx.moveTo(-0.1 * H + lunge, ry - 0.12 * H); ctx.lineTo(0.75 * H + lunge, ry - 0.24 * H); ctx.stroke();
    ctx.fillStyle = '#c9c4ba';
    poly(ctx, [0.75 * H + lunge, ry - 0.27 * H, 0.86 * H + lunge, ry - 0.255 * H, 0.75 * H + lunge, ry - 0.21 * H]); ctx.fill();
    figHead(ctx, H * 0.85, 0.01 * H, ry - 0.39 * H, PAL.cloth);
  }

  // ============================================================ boxes
  // drawPrism: the side walls of a box standing on the map from (x0, y0)
  // to (x1, y1), heights z0..z1 (tiles), seen through the projection
  // (tilt mode only). Only walls facing the viewer are drawn, shaded by
  // the light from the upper left of the map; band = a team-coloured
  // strip under the roof line (or null).
  function drawPrism(ctx, proj, x0, y0, x1, y1, z0, z1, wall, band, noSeams) {
    if (proj.isTop() || z1 <= z0) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    var faces = [[x0, y1, x1, y1, 0, 1], [x1, y1, x1, y0, 1, 0], [x1, y0, x0, y0, 0, -1], [x0, y0, x0, y1, -1, 0]];
    for (var i = 0; i < 4; i++) {
      var f = faces[i], v = f[4] * proj.sin + f[5] * proj.cos;
      if (v <= 0.001) continue;
      var lit = 0.58 + 0.42 * Math.max(0, (f[4] + f[5]) * -0.7071);
      var a = proj.toScreen(f[0], f[1], z0), b = proj.toScreen(f[2], f[3], z0);
      var c = proj.toScreen(f[2], f[3], z1), d = proj.toScreen(f[0], f[1], z1);
      var g = ctx.createLinearGradient(0, d.y, 0, a.y);
      g.addColorStop(0, shade(wall, lit));
      g.addColorStop(1, shade(wall, lit * 0.62));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.lineTo(c.x, c.y); ctx.lineTo(d.x, d.y);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(20,12,6,.55)';
      ctx.lineWidth = 1;
      ctx.stroke();
      if (noSeams) continue;
      // Plank or panel seams.
      var len = Math.hypot(f[2] - f[0], f[3] - f[1]), n = Math.max(1, Math.round(len / 0.45));
      ctx.strokeStyle = 'rgba(20,12,6,.22)';
      ctx.beginPath();
      for (var s = 1; s < n; s++) {
        var u = s / n, bx = f[0] + (f[2] - f[0]) * u, by = f[1] + (f[3] - f[1]) * u;
        var p = proj.toScreen(bx, by, z0), q = proj.toScreen(bx, by, z1);
        ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y);
      }
      ctx.stroke();
      if (band && z1 - z0 > 0.2) {
        var zb = z1 - (z1 - z0) * 0.22, zt = z1 - (z1 - z0) * 0.08;
        var e1 = proj.toScreen(f[0], f[1], zb), e2 = proj.toScreen(f[2], f[3], zb);
        var e3 = proj.toScreen(f[2], f[3], zt), e4 = proj.toScreen(f[0], f[1], zt);
        ctx.fillStyle = shade(band, 0.6 + lit * 0.45);
        ctx.beginPath();
        ctx.moveTo(e1.x, e1.y); ctx.lineTo(e2.x, e2.y); ctx.lineTo(e3.x, e3.y); ctx.lineTo(e4.x, e4.y);
        ctx.closePath();
        ctx.fill();
      }
    }
  }

  // ======================================================= title scene
  // The title screen's backdrop, in canvas px (w x h), at time t
  // seconds: a dusty sky and a low sun, three ranges of dunes drifting
  // at different speeds, a cistern tower with a pennant on a ridge, a
  // salvager walking the crest, and wind-blown dust.
  var titleDust = null;
  // o.well: the campaign is won; the Long Well stands on the near
  // ridge with water in it and green around it.
  // o.well: the Long Well on the near ridge. o.night: the same dunes by
  // moonlight (a night mission's intro): stars, a moon, cold light, and
  // a file of lanterns walking the middle ridge.
  // o.weather: today's twist on the title. 'squalls' a dust storm
  // rolling in behind the far dunes and more grit in the air; 'calm'
  // still, clear air (no haze bands, no blowing dust); 'drought' a
  // bleached sky and heat shimmer over the far ridge.
  function drawTitleScene(ctx, w, h, t, o) {
    var night = !!(o && o.night), midPts = null, wx = (o && o.weather) || '';
    var sky = ctx.createLinearGradient(0, 0, 0, h * 0.75);
    if (night) {
      sky.addColorStop(0, '#070a18');
      sky.addColorStop(0.6, '#18203c');
      sky.addColorStop(1, '#34365a');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, h);
      var SR = rng(31);
      ctx.fillStyle = '#eef0ff';
      for (var q = 0; q < 140; q++) {
        var qx = SR() * w, qy = SR() * SR() * h * 0.6, qs = 0.6 + SR() * 1.4, qp = SR() * 6.28;
        ctx.globalAlpha = (0.35 + 0.65 * SR()) * (0.6 + 0.4 * Math.sin(t * 1.3 + qp));
        ctx.fillRect(qx, qy, qs, qs);
      }
      ctx.globalAlpha = 1;
      var mx = w * 0.74, my = h * 0.2, mr = Math.min(w, h) * 0.06;
      var mg = ctx.createRadialGradient(mx, my, mr * 0.8, mx, my, mr * 6);
      mg.addColorStop(0, 'rgba(190,205,240,.35)');
      mg.addColorStop(1, 'rgba(190,205,240,0)');
      ctx.fillStyle = mg;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#eceff7';
      circle(ctx, mx, my, mr); ctx.fill();
      ctx.fillStyle = 'rgba(150,160,190,.4)';
      circle(ctx, mx - mr * 0.3, my - mr * 0.2, mr * 0.26); ctx.fill();
      circle(ctx, mx + mr * 0.28, my + mr * 0.18, mr * 0.18); ctx.fill();
    }
    if (!night) {
    sky.addColorStop(0, '#3b2a2c');
    sky.addColorStop(0.45, '#9c5a3c');
    sky.addColorStop(0.8, '#e3a35f');
    sky.addColorStop(1, '#f2cf8e');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);
    }
    // Sun with a haze.
    var sx = w * 0.68, sy = h * 0.5, sr = Math.min(w, h) * 0.09;
    if (!night) {
    var glow = ctx.createRadialGradient(sx, sy, sr * 0.5, sx, sy, sr * 5);
    glow.addColorStop(0, 'rgba(255,230,170,.55)');
    glow.addColorStop(1, 'rgba(255,200,120,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#ffe9b8';
    circle(ctx, sx, sy, sr); ctx.fill();
    // Haze bands across the sun.
    ctx.fillStyle = 'rgba(200,120,80,.25)';
    if (wx !== 'calm') for (var b = 0; b < 3; b++) ctx.fillRect(0, sy - sr * 0.2 + b * sr * 0.35, w, sr * 0.08);
    if (wx === 'drought') {
      // A white-hot sky: the colour burnt out of it.
      ctx.fillStyle = 'rgba(255,236,200,.22)';
      ctx.fillRect(0, 0, w, h * 0.7);
    }
    }
    if (wx === 'squalls') titleStorm(ctx, w, h, t, night);
    // Dunes: far, middle (with the tower), near.
    function ridge(base, amp, speed, col, seed, extra) {
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.moveTo(0, h);
      var pts = [];
      for (var x = 0; x <= w + 8; x += 8) {
        var u = x / w + t * speed;
        var y = base + Math.sin(u * 5.1 + seed) * amp * 0.5 + Math.sin(u * 11.3 + seed * 2) * amp * 0.25 +
                Math.sin(u * 2.3 + seed * 3) * amp;
        pts.push(x, y);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, h);
      ctx.closePath();
      ctx.fill();
      if (night) {
        // Moonlit: the dune goes cold and dark, its crest catches light.
        ctx.fillStyle = 'rgba(14,20,48,.72)';
        ctx.fill();
        ctx.strokeStyle = 'rgba(170,185,225,.18)';
        ctx.lineWidth = Math.max(1, h * 0.003);
        ctx.beginPath();
        for (var k = 0; k < pts.length; k += 2) { if (k) ctx.lineTo(pts[k], pts[k + 1]); else ctx.moveTo(pts[k], pts[k + 1]); }
        ctx.stroke();
      }
      if (extra) extra(pts);
    }
    ridge(h * 0.66, h * 0.05, 0.004, '#b77a4e', 1.3, wx === 'drought' && !night ? function (pts) {
      // Heat shimmer: thin bright lines that waver over the far crest.
      ctx.lineWidth = Math.max(1, h * 0.002);
      for (var hb = 0; hb < 5; hb++) {
        ctx.strokeStyle = 'rgba(255,240,210,' + (0.16 - hb * 0.025).toFixed(3) + ')';
        ctx.beginPath();
        for (var k = 0; k < pts.length; k += 2) {
          var yy = pts[k + 1] - h * (0.012 + hb * 0.011) + Math.sin(pts[k] * 0.05 + t * (2.4 + hb * 0.5) + hb) * h * 0.003;
          if (k) ctx.lineTo(pts[k], yy); else ctx.moveTo(pts[k], yy);
        }
        ctx.stroke();
      }
    } : null);
    ridge(h * 0.74, h * 0.06, 0.009, '#8f5a3b', 2.1, function (pts) {
      midPts = pts;
      // The tower stands on the middle ridge, a third of the way across.
      var i = Math.round(w * 0.3 / 8) * 2, tx = pts[i], ty = pts[i + 1];
      var th = h * 0.2, tw = h * 0.07;
      ctx.fillStyle = '#4a2f24';
      ctx.fillRect(tx - tw * 0.08, ty - th, tw * 0.16, th);                 // mast
      ctx.beginPath();                                                       // legs
      ctx.moveTo(tx - tw * 0.7, ty); ctx.lineTo(tx - tw * 0.45, ty - th * 0.55);
      ctx.lineTo(tx + tw * 0.45, ty - th * 0.55); ctx.lineTo(tx + tw * 0.7, ty);
      ctx.lineWidth = Math.max(2, h * 0.006); ctx.strokeStyle = '#4a2f24'; ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(tx - tw * 0.6, ty - th * 0.1); ctx.lineTo(tx + tw * 0.5, ty - th * 0.5);
      ctx.moveTo(tx + tw * 0.6, ty - th * 0.1); ctx.lineTo(tx - tw * 0.5, ty - th * 0.5);
      ctx.stroke();
      roundRect(ctx, tx - tw * 0.6, ty - th * 0.85, tw * 1.2, th * 0.32, tw * 0.1);  // tank
      ctx.fill();
      ctx.fillStyle = '#6b4330';
      ctx.fillRect(tx - tw * 0.6, ty - th * 0.78, tw * 1.2, th * 0.04);
      // Pennant on the mast.
      var wv = Math.sin(t * 3) * tw * 0.12, py = ty - th;
      ctx.fillStyle = '#c8553d';
      ctx.beginPath();
      ctx.moveTo(tx, py);
      ctx.quadraticCurveTo(tx + tw * 0.4, py + wv, tx + tw * 0.8, py + tw * 0.12 + wv);
      ctx.quadraticCurveTo(tx + tw * 0.4, py + tw * 0.2 - wv, tx, py + tw * 0.28);
      ctx.closePath(); ctx.fill();
    });
    ridge(h * 0.86, h * 0.05, 0.016, '#5e3a29', 3.7, function (pts) {
      if (o && o.well) {
        var k = Math.round(w * 0.74 / 8) * 2, wx = pts[k], wy = pts[k + 1] + h * 0.01, r = h * 0.045;
        // Green shoots around it.
        ctx.strokeStyle = '#5f7a34'; ctx.lineWidth = Math.max(1, h * 0.003);
        ctx.beginPath();
        for (var g = 0; g < 14; g++) {
          var gx = wx + (g - 6.5) * r * 0.32 + Math.sin(g * 5.3) * r * 0.1, gl = r * (0.18 + (g % 3) * 0.08);
          var sway = Math.sin(t * 1.5 + g) * gl * 0.2;
          ctx.moveTo(gx, wy + r * 0.12); ctx.quadraticCurveTo(gx, wy - gl * 0.5, gx + sway, wy - gl);
        }
        ctx.stroke();
        // Ring wall, posts and beam (dark against the sky), the water
        // catching the light, and the bucket rope.
        ctx.fillStyle = '#2c1b14';
        ctx.fillRect(wx - r, wy - r * 0.45, r * 2, r * 0.55);
        ctx.fillRect(wx - r * 0.9, wy - r * 1.6, r * 0.12, r * 1.2);
        ctx.fillRect(wx + r * 0.78, wy - r * 1.6, r * 0.12, r * 1.2);
        ctx.fillRect(wx - r * 1.05, wy - r * 1.68, r * 2.1, r * 0.14);
        ctx.fillStyle = 'rgba(150,200,225,' + (0.75 + 0.2 * Math.sin(t * 2)).toFixed(3) + ')';
        ctx.beginPath(); ctx.ellipse(wx, wy - r * 0.45, r * 0.8, r * 0.14, 0, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = '#2c1b14'; ctx.lineWidth = Math.max(1, h * 0.002);
        ctx.beginPath(); ctx.moveTo(wx, wy - r * 1.6); ctx.lineTo(wx, wy - r * 0.95); ctx.stroke();
        ctx.fillStyle = '#2c1b14'; ctx.fillRect(wx - r * 0.12, wy - r * 0.95, r * 0.24, r * 0.22);
      }
      // A salvager crossing the near crest, pack on the back.
      var u = (t * 0.02) % 1.2 - 0.1, i = Math.max(0, Math.min(pts.length / 2 - 1, Math.round(u * w / 8))) * 2;
      var x = pts[i], y = pts[i + 1], s = h * 0.035, st = Math.sin(t * 6) * s * 0.25;
      ctx.fillStyle = '#2c1b14';
      ctx.fillRect(x - s * 0.18, y - s * 1.6, s * 0.36, s * 0.9);                  // body
      circle(ctx, x, y - s * 1.8, s * 0.22); ctx.fill();                          // head
      ctx.fillRect(x - s * 0.55, y - s * 1.55, s * 0.36, s * 0.6);                 // pack
      ctx.lineWidth = s * 0.14; ctx.strokeStyle = '#2c1b14';
      ctx.beginPath(); ctx.moveTo(x, y - s * 0.7); ctx.lineTo(x - st, y); ctx.moveTo(x, y - s * 0.7); ctx.lineTo(x + st, y);
      ctx.moveTo(x + s * 0.15, y - s * 1.4); ctx.lineTo(x + s * 0.7, y - s * 0.6); ctx.stroke();  // staff
    });
    // Near sand and drifting dust.
    var fg = ctx.createLinearGradient(0, h * 0.85, 0, h);
    fg.addColorStop(0, 'rgba(40,24,16,0)');
    fg.addColorStop(1, 'rgba(30,18,12,.7)');
    ctx.fillStyle = fg;
    ctx.fillRect(0, h * 0.8, w, h * 0.2);
    if (!titleDust) {
      titleDust = [];
      var R = rng(77);
      for (var i = 0; i < 90; i++) titleDust.push([R(), R(), 0.3 + R() * 0.9, R()]);
    }
    // Squalls: the same grit twice over, faster and longer; calm: none.
    var gusts = wx === 'squalls' ? 2 : wx === 'calm' ? 0 : 1;
    for (var gp = 0; gp < gusts; gp++) titleDust.forEach(function (d) {
      var sp = gusts > 1 ? 2.6 + gp * 0.8 : 1, d0 = gp ? (d[0] + 0.37) % 1 : d[0], d1 = gp ? (d[1] + 0.21) % 1 : d[1];
      var x = ((d0 + t * 0.05 * d[2] * sp) % 1) * w, y = d1 * h + Math.sin(t * d[2] + d[3] * 9) * h * 0.02;
      ctx.strokeStyle = (gusts > 1 ? 'rgba(235,190,130,' : 'rgba(255,225,180,') + ((0.12 + 0.2 * d[3]) * (night ? 0.35 : 1)).toFixed(3) + ')';
      ctx.lineWidth = 1 + d[2];
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - (10 + d[2] * 20) * sp, y + 2 * sp); ctx.stroke();
    });
    if (wx === 'squalls') {
      // The air goes brown as the storm nears.
      ctx.fillStyle = night ? 'rgba(60,50,60,.16)' : 'rgba(150,95,50,.14)';
      ctx.fillRect(0, 0, w, h);
    }
    if (night && midPts) {
      // Six lanterns walking the middle ridge, a little apart, each
      // bobbing with its bearer's step.
      var n = midPts.length / 2;
      for (var L = 0; L < 6; L++) {
        var u = ((t * 0.012 + L * 0.035) % 1.3) - 0.15, li = Math.max(0, Math.min(n - 1, Math.round(u * w / 8))) * 2;
        var lx = midPts[li], ly = midPts[li + 1] - h * 0.035 + Math.sin(t * 5 + L) * h * 0.003;
        var lr = h * 0.05, fl = 0.85 + 0.15 * Math.sin(t * 11 + L * 2);
        var lg = ctx.createRadialGradient(lx, ly, 0, lx, ly, lr);
        lg.addColorStop(0, 'rgba(255,200,120,' + (0.55 * fl).toFixed(3) + ')');
        lg.addColorStop(1, 'rgba(255,150,60,0)');
        ctx.fillStyle = lg;
        ctx.fillRect(lx - lr, ly - lr, 2 * lr, 2 * lr);
        ctx.fillStyle = '#fff2cc';
        circle(ctx, lx, ly, Math.max(1.5, h * 0.006)); ctx.fill();
      }
    }
  }

  // A dust storm rolling in behind the far dunes on the title: a dark
  // brown wall from the left, its top boiling in slow billows, lit warm
  // where the sun catches it. Drawn before the dunes, so they stand in
  // front of it.
  function titleStorm(ctx, w, h, t, night) {
    var base = h * 0.7, top = h * 0.36;
    ctx.save();
    var wall = ctx.createLinearGradient(0, top, 0, base);
    wall.addColorStop(0, night ? 'rgba(70,62,78,.0)' : 'rgba(150,90,52,.0)');
    wall.addColorStop(0.25, night ? 'rgba(62,56,72,.75)' : 'rgba(132,78,44,.82)');
    wall.addColorStop(1, night ? 'rgba(40,36,50,.95)' : 'rgba(96,56,34,.95)');
    // The wall thins out to the right, where the sun still shows.
    ctx.beginPath();
    ctx.moveTo(0, base);
    for (var x = 0; x <= w + 10; x += 10) {
      var u = x / w, fade = Math.max(0, 1 - u * 1.25);
      var y = base - (base - top) * fade * (0.8 + 0.2 * Math.sin(u * 7 + t * 0.15));
      ctx.lineTo(x, y);
    }
    ctx.lineTo(w, base);
    ctx.closePath();
    ctx.fillStyle = wall;
    ctx.fill();
    // Billows along the top edge, turning slowly.
    for (var i = 0; i < 14; i++) {
      var bu = (i + 0.5) / 14 * 0.8, bx = bu * w + Math.sin(t * 0.2 + i * 1.7) * w * 0.01;
      var bf = Math.max(0, 1 - bu * 1.25), by = base - (base - top) * bf * 0.9;
      var br = h * (0.035 + 0.05 * bf) * (1 + 0.08 * Math.sin(t * 0.5 + i));
      if (bf <= 0.05) continue;
      var bg = ctx.createRadialGradient(bx - br * 0.3, by - br * 0.4, br * 0.1, bx, by, br);
      bg.addColorStop(0, night ? 'rgba(120,112,130,.5)' : 'rgba(214,150,96,.55)');
      bg.addColorStop(1, night ? 'rgba(60,54,70,0)' : 'rgba(132,78,44,0)');
      ctx.fillStyle = bg;
      ctx.fillRect(bx - br, by - br, br * 2, br * 2);
    }
    ctx.restore();
  }

  // ===================================================== campaign done
  // The campaign's last picture: the first rain over the basin, and the
  // Long Well full again. Wet dunes under a breaking grey sky, a low
  // gold light from the west, five lanterns on the far ridge (one per
  // mission), rain streaks, and the well in front: a ring of stones, a
  // timber frame with a windlass, a bucket on its rope, and water that
  // takes the drops in rings. t in seconds.
  var rainDrops = null;
  // The end of the second story (the Wet Season): the Old Channel back
  // in its bed in late light, its three sluice gates shut across it,
  // the water still and holding the sky, swifts over the far bank.
  function drawSluiceScene(ctx, w, h, t) {
    var sky = ctx.createLinearGradient(0, 0, 0, h * 0.6);
    sky.addColorStop(0, '#3b3550');
    sky.addColorStop(0.45, '#9c6a63');
    sky.addColorStop(0.8, '#e9a865');
    sky.addColorStop(1, '#f6d08a');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);
    // The sun just above the far bank, and its glow.
    var sx = w * 0.7, sy = h * 0.5, sr = Math.min(w, h) * 0.06;
    var sg = ctx.createRadialGradient(sx, sy, 0, sx, sy, w * 0.4);
    sg.addColorStop(0, 'rgba(255,226,160,.7)');
    sg.addColorStop(1, 'rgba(255,190,120,0)');
    ctx.fillStyle = sg;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#ffe9b8';
    ctx.beginPath(); ctx.arc(sx, sy, sr, 0, Math.PI * 2); ctx.fill();
    // Thin high cloud, lit from below.
    for (var c = 0; c < 7; c++) {
      var cx = ((c * 0.37 + t * 0.004) % 1.3 - 0.15) * w, cy = h * (0.12 + (c % 4) * 0.06);
      ctx.fillStyle = 'rgba(255,200,160,.18)';
      ctx.beginPath(); ctx.ellipse(cx, cy, w * 0.14, h * 0.012, 0, 0, Math.PI * 2); ctx.fill();
    }
    // Far bank: a low dark line of land and a few trees.
    var bank = h * 0.53;
    ctx.fillStyle = '#4a3a3c';
    ctx.beginPath(); ctx.moveTo(0, bank + h * 0.02);
    for (var x = 0; x <= w + 8; x += 8) ctx.lineTo(x, bank - Math.sin(x / w * 6.3 + 1) * h * 0.012 - Math.sin(x / w * 17) * h * 0.004);
    ctx.lineTo(w, bank + h * 0.03); ctx.lineTo(0, bank + h * 0.03); ctx.fill();
    [0.12, 0.17, 0.83, 0.9].forEach(function (u, i) {
      var tx = u * w, th = h * (0.05 + (i % 2) * 0.02);
      ctx.fillRect(tx - 1, bank - th, 2, th);
      ctx.beginPath(); ctx.ellipse(tx, bank - th, h * 0.022, h * 0.03, 0, 0, Math.PI * 2); ctx.fill();
    });
    // The channel: still water from bank to bank, the sky in it.
    var wt = bank + h * 0.02, wb = h * 0.8;
    var wg = ctx.createLinearGradient(0, wt, 0, wb);
    wg.addColorStop(0, '#d9a070'); wg.addColorStop(0.5, '#8a6a6e'); wg.addColorStop(1, '#3d3544');
    ctx.fillStyle = wg;
    ctx.fillRect(0, wt, w, wb - wt);
    // The sun's path on the water, broken into slow ripples.
    for (var r = 0; r < 14; r++) {
      var ry = wt + (wb - wt) * (r + 0.5) / 14, rw = w * 0.05 * (1 - r / 18), sh = Math.sin(t * 1.3 + r * 1.7) * w * 0.01;
      ctx.fillStyle = 'rgba(255,226,170,' + (0.5 - r * 0.03).toFixed(2) + ')';
      ctx.fillRect(sx - rw / 2 + sh, ry, rw, Math.max(1, h * 0.004));
    }
    // Three sluice gates across the channel: stone piers, timber boards
    // shut between them, a walkway, and a winch wheel on each.
    var gy = h * 0.6, gh = h * 0.14;
    for (var gI = 0; gI < 3; gI++) {
      var gx = w * (0.22 + gI * 0.2), gw = w * 0.1, s = 1 - gI * 0.08;
      // Reflection first (under the gate, faint and broken).
      ctx.fillStyle = 'rgba(40,28,30,.35)';
      for (var k = 0; k < 6; k++) ctx.fillRect(gx - gw * 0.1 + Math.sin(t + k) * 2, gy + gh * s + k * h * 0.012, gw * 1.2, h * 0.005);
      // Piers.
      ctx.fillStyle = '#5d4b45';
      ctx.fillRect(gx - gw * 0.12, gy - gh * 0.15, gw * 0.18, gh * s * 1.15);
      ctx.fillRect(gx + gw * 0.94, gy - gh * 0.15, gw * 0.18, gh * s * 1.15);
      ctx.fillStyle = 'rgba(255,214,160,.35)';
      ctx.fillRect(gx - gw * 0.12, gy - gh * 0.15, gw * 0.05, gh * s * 1.15);
      // Boards, shut.
      for (var b = 0; b < 5; b++) {
        ctx.fillStyle = b % 2 ? '#3a2a22' : '#45332a';
        ctx.fillRect(gx + gw * 0.06, gy + b * gh * s * 0.2, gw * 0.88, gh * s * 0.2 - 1);
      }
      // Walkway and winch.
      ctx.fillStyle = '#2b1f1a';
      ctx.fillRect(gx - gw * 0.16, gy - gh * 0.2, gw * 1.32, h * 0.012);
      var wx = gx + gw * 0.5, wy = gy - gh * 0.32, wr = h * 0.03 * s;
      ctx.strokeStyle = '#2b1f1a'; ctx.lineWidth = Math.max(1.5, h * 0.004);
      ctx.beginPath(); ctx.arc(wx, wy, wr, 0, Math.PI * 2); ctx.stroke();
      for (var sp = 0; sp < 3; sp++) {
        var a = sp * Math.PI / 3;
        ctx.beginPath(); ctx.moveTo(wx - Math.cos(a) * wr, wy - Math.sin(a) * wr); ctx.lineTo(wx + Math.cos(a) * wr, wy + Math.sin(a) * wr); ctx.stroke();
      }
      ctx.beginPath(); ctx.moveTo(wx, wy + wr); ctx.lineTo(wx, gy - gh * 0.2); ctx.stroke();
    }
    // Near bank: dark earth and reeds that sway.
    var fg = ctx.createLinearGradient(0, wb, 0, h);
    fg.addColorStop(0, '#3a2c26'); fg.addColorStop(1, '#1f1714');
    ctx.fillStyle = fg;
    ctx.beginPath(); ctx.moveTo(0, wb);
    for (var x2 = 0; x2 <= w + 8; x2 += 8) ctx.lineTo(x2, wb + Math.sin(x2 / w * 4 + 2) * h * 0.015);
    ctx.lineTo(w, h); ctx.lineTo(0, h); ctx.fill();
    ctx.strokeStyle = '#2a201a'; ctx.lineWidth = Math.max(1, h * 0.003);
    for (var q = 0; q < 40; q++) {
      var qx = ((q * 0.137) % 1) * w, qb = wb + h * 0.03 + (q % 5) * h * 0.012, qh = h * (0.05 + (q % 4) * 0.015);
      var lean = Math.sin(t * 1.1 + q) * h * 0.008;
      ctx.beginPath(); ctx.moveTo(qx, qb); ctx.quadraticCurveTo(qx + lean * 0.5, qb - qh * 0.6, qx + lean, qb - qh); ctx.stroke();
    }
    // Swifts over the far bank.
    ctx.strokeStyle = '#2b2230'; ctx.lineWidth = Math.max(1, h * 0.003);
    for (var bI = 0; bI < 5; bI++) {
      var bx = ((bI * 0.21 + t * 0.03 * (1 + bI % 2)) % 1.2 - 0.1) * w, by = h * (0.3 + Math.sin(t * 0.7 + bI * 2) * 0.05 + bI * 0.02);
      var fl = Math.sin(t * 9 + bI) * h * 0.006, bw = h * 0.018;
      ctx.beginPath(); ctx.moveTo(bx - bw, by - fl); ctx.quadraticCurveTo(bx - bw * 0.4, by - bw * 0.3, bx, by);
      ctx.quadraticCurveTo(bx + bw * 0.4, by - bw * 0.3, bx + bw, by - fl); ctx.stroke();
    }
  }
  function drawRainScene(ctx, w, h, t) {
    var sky = ctx.createLinearGradient(0, 0, 0, h * 0.7);
    sky.addColorStop(0, '#2a2d36');
    sky.addColorStop(0.5, '#4d4f58');
    sky.addColorStop(0.85, '#9a8068');
    sky.addColorStop(1, '#d9a86a');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);
    // A break in the cloud, low in the west, where the sun comes through.
    var gx = w * 0.18, gy = h * 0.56;
    var gl = ctx.createRadialGradient(gx, gy, 0, gx, gy, w * 0.45);
    gl.addColorStop(0, 'rgba(255,214,150,.6)');
    gl.addColorStop(1, 'rgba(255,190,120,0)');
    ctx.fillStyle = gl;
    ctx.fillRect(0, 0, w, h);
    // Cloud banks: long, soft dark bands drifting slowly (radial
    // glows stretched four times wider than tall).
    for (var c = 0; c < 12; c++) {
      var cx = ((c * 0.293 + t * 0.003 * (1 + c % 3)) % 1.4 - 0.2) * w, cy = h * (0.04 + (c % 5) * 0.06);
      var cr = h * (0.1 + (c % 3) * 0.04);
      ctx.save();
      ctx.translate(cx, cy); ctx.scale(4, 1);
      var cg = ctx.createRadialGradient(0, 0, 0, 0, 0, cr);
      cg.addColorStop(0, 'rgba(30,32,40,.35)');
      cg.addColorStop(1, 'rgba(30,32,40,0)');
      ctx.fillStyle = cg;
      ctx.fillRect(-cr, -cr, cr * 2, cr * 2);
      ctx.restore();
    }
    function ridge(base, amp, col, seed) {
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.moveTo(0, h);
      var pts = [];
      for (var x = 0; x <= w + 8; x += 8) {
        var u = x / w, y = base + Math.sin(u * 5.1 + seed) * amp * 0.5 + Math.sin(u * 2.3 + seed * 3) * amp;
        pts.push(x, y); ctx.lineTo(x, y);
      }
      ctx.lineTo(w, h); ctx.closePath(); ctx.fill();
      return pts;
    }
    var far = ridge(h * 0.62, h * 0.04, '#5b4a44', 1.7);
    // Five lanterns along the far ridge, flickering a little.
    for (var l = 0; l < 5; l++) {
      var i = Math.round(w * (0.42 + l * 0.11) / 8) * 2, lx = far[i], ly = far[i + 1] - h * 0.012;
      var f = 0.75 + 0.25 * Math.sin(t * (5 + l) + l * 2);
      var lg = ctx.createRadialGradient(lx, ly, 0, lx, ly, h * 0.03);
      lg.addColorStop(0, 'rgba(255,210,120,' + (0.8 * f).toFixed(3) + ')');
      lg.addColorStop(1, 'rgba(255,170,80,0)');
      ctx.fillStyle = lg;
      ctx.fillRect(lx - h * 0.03, ly - h * 0.03, h * 0.06, h * 0.06);
      ctx.fillStyle = '#ffe2a6';
      ctx.fillRect(lx - 1, ly - 1, 2, 2);
    }
    ridge(h * 0.72, h * 0.05, '#4a3a33', 2.6);
    // Wet sand in front, with a sheen where the low light falls.
    var fg = ctx.createLinearGradient(0, h * 0.74, 0, h);
    fg.addColorStop(0, '#3e3029');
    fg.addColorStop(1, '#241b17');
    ctx.fillStyle = fg;
    ctx.fillRect(0, h * 0.78, w, h * 0.22);
    ridge(h * 0.8, h * 0.025, '#3a2d27', 4.2);
    var sh = ctx.createLinearGradient(0, 0, w, 0);
    sh.addColorStop(0, 'rgba(255,200,140,.16)');
    sh.addColorStop(0.5, 'rgba(255,200,140,0)');
    ctx.fillStyle = sh;
    ctx.fillRect(0, h * 0.8, w, h * 0.2);
    // Puddles that hold the sky.
    [[0.16, 0.9, 0.09], [0.8, 0.93, 0.07], [0.33, 0.97, 0.05]].forEach(function (p) {
      ctx.fillStyle = 'rgba(150,140,150,.35)';
      ctx.beginPath(); ctx.ellipse(p[0] * w, p[1] * h, p[2] * w, p[2] * h * 0.12, 0, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(255,220,170,.25)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo((p[0] - p[2] * 0.6) * w, p[1] * h); ctx.lineTo((p[0] + p[2] * 0.3) * w, p[1] * h); ctx.stroke();
    });
    // The well: a stone ring seen from a little above.
    var wx = w * 0.56, wy = h * 0.88, rx = Math.min(w * 0.12, h * 0.26), ry = rx * 0.32, wall = rx * 0.42;
    var top = wy - wall;
    // Frame posts (behind the ring).
    ctx.fillStyle = '#2a1c14';
    ctx.fillRect(wx - rx * 0.86, top - rx * 0.95, rx * 0.1, rx * 0.95);
    ctx.fillRect(wx + rx * 0.76, top - rx * 0.95, rx * 0.1, rx * 0.95);
    // Water inside, with the rings of falling drops.
    ctx.save();
    ctx.beginPath(); ctx.ellipse(wx, top, rx * 0.86, ry * 0.86, 0, 0, Math.PI * 2); ctx.clip();
    var wg = ctx.createLinearGradient(0, top - ry, 0, top + ry);
    wg.addColorStop(0, '#6f7f8c'); wg.addColorStop(1, '#2f4652');
    ctx.fillStyle = wg;
    ctx.fillRect(wx - rx, top - ry, rx * 2, ry * 2);
    ctx.strokeStyle = 'rgba(230,236,240,.5)'; ctx.lineWidth = 1;
    for (var r = 0; r < 6; r++) {
      var ph = (t * 0.9 + r * 0.37) % 1, ox = Math.sin(r * 12.9) * rx * 0.5, oy = Math.cos(r * 7.3) * ry * 0.4;
      ctx.globalAlpha = 1 - ph;
      ctx.beginPath(); ctx.ellipse(wx + ox, top + oy, rx * 0.25 * ph + 1, ry * 0.25 * ph + 0.5, 0, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.restore();
    // Stone wall: the front half of the ring, in courses of stones.
    ctx.fillStyle = '#6b5d52';
    ctx.beginPath();
    ctx.ellipse(wx, top, rx, ry, 0, 0, Math.PI);
    ctx.ellipse(wx, wy, rx, ry, 0, Math.PI, 0, true);
    ctx.closePath(); ctx.fill();
    ctx.strokeStyle = 'rgba(30,22,18,.55)'; ctx.lineWidth = 1;
    for (var row = 0; row < 3; row++) {
      var yy = top + (row + 1) * wall / 3;
      ctx.beginPath(); ctx.ellipse(wx, yy, rx, ry, 0, 0, Math.PI); ctx.stroke();
      for (var s = 0; s < 9; s++) {
        var a = (s + (row % 2) * 0.5 + 0.25) / 9 * Math.PI, sx = wx + Math.cos(a) * rx, sy = yy + Math.sin(a) * ry;
        ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(sx, sy - wall / 3); ctx.stroke();
      }
    }
    // The rim, wet and catching the light.
    ctx.strokeStyle = '#8f7f70'; ctx.lineWidth = Math.max(2, rx * 0.06);
    ctx.beginPath(); ctx.ellipse(wx, top, rx, ry, 0, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = 'rgba(255,220,170,.45)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.ellipse(wx, top, rx, ry, 0, Math.PI * 1.05, Math.PI * 1.45); ctx.stroke();
    // Beam, windlass with its crank, and the bucket on its rope.
    var by = top - rx * 0.92;
    ctx.fillStyle = '#3a271b';
    ctx.fillRect(wx - rx * 0.95, by - rx * 0.06, rx * 1.9, rx * 0.12);
    ctx.fillStyle = '#5a3d29';
    ctx.fillRect(wx - rx * 0.25, by - rx * 0.1, rx * 0.5, rx * 0.2);
    ctx.strokeStyle = '#2a1c14'; ctx.lineWidth = Math.max(2, rx * 0.04);
    ctx.beginPath(); ctx.moveTo(wx + rx * 0.25, by); ctx.lineTo(wx + rx * 0.4, by + rx * 0.12); ctx.lineTo(wx + rx * 0.4, by + rx * 0.22); ctx.stroke();
    var sw = Math.sin(t * 1.3) * rx * 0.03, bky = by + rx * 0.5;
    ctx.strokeStyle = '#b89a72'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(wx, by); ctx.lineTo(wx + sw, bky); ctx.stroke();
    ctx.fillStyle = '#6a4a32';
    ctx.beginPath();
    ctx.moveTo(wx + sw - rx * 0.1, bky); ctx.lineTo(wx + sw + rx * 0.1, bky);
    ctx.lineTo(wx + sw + rx * 0.08, bky + rx * 0.16); ctx.lineTo(wx + sw - rx * 0.08, bky + rx * 0.16);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = 'rgba(200,220,230,.6)';
    ctx.fillRect(wx + sw - rx * 0.08, bky + rx * 0.02, rx * 0.16, rx * 0.025);
    // A drip from the bucket.
    var dp = (t * 1.6) % 1;
    ctx.fillStyle = 'rgba(210,225,235,.8)';
    ctx.fillRect(wx + sw - 0.5, bky + rx * 0.18 + dp * rx * 0.25, 1.2, 2.5);
    // Rain: slanted streaks over everything.
    if (!rainDrops) {
      rainDrops = [];
      var R = rng(311);
      for (var d = 0; d < 160; d++) rainDrops.push([R(), R(), 0.6 + R() * 0.8]);
    }
    ctx.strokeStyle = 'rgba(200,210,225,.28)'; ctx.lineWidth = 1;
    ctx.beginPath();
    rainDrops.forEach(function (q) {
      var y = ((q[1] + t * 0.9 * q[2]) % 1) * h, x = ((q[0] + t * 0.12 * q[2]) % 1) * w, L = h * 0.035 * q[2];
      ctx.moveTo(x, y); ctx.lineTo(x - L * 0.25, y + L);
    });
    ctx.stroke();
  }

  // ======================================================== small art
  // A resource as a little emblem (HUD and map key), drawn in a box of
  // size px. Returns a data URL.
  var iconCache = {};
  function resourceIcon(res, px) {
    var key = res + ':' + px;
    if (iconCache[key]) return iconCache[key];
    var c = document.createElement('canvas');
    c.width = c.height = px;
    var g = c.getContext('2d');
    g.setTransform(px, 0, 0, px, px / 2, px / 2);
    drawNode(g, res, 1.05, 1, 0.3, 1 + res);
    iconCache[key] = c.toDataURL();
    return iconCache[key];
  }

  window.RtsArt = {
    PAL: PAL, shade: shade, mix: mix, hash2: hash2, rng: rng,
    buildTerrain: buildTerrain, drawWater: drawWater,
    drawNode: drawNode, drawBuilding: drawBuilding, drawUnit: drawUnit, drawPrism: drawPrism,
    drawTitleScene: drawTitleScene, drawRainScene: drawRainScene, drawSluiceScene: drawSluiceScene, drawFigure: drawFigure, shadowEllipse: shadowEllipse,
    resourceIcon: resourceIcon, roundRect: roundRect, ellipse: ellipse, circle: circle
  };
})();
