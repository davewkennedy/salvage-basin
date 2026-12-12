// Replay parser for the browser viewer (format: docs/REPLAY-FORMAT.txt).
// Plain script: in a browser it defines window.RtsReplay; under node it
// is a CommonJS module (tests/viewer/test_parse.js). No dependencies.
(function (root) {
  'use strict';

  // 6: attack-move, walking (fighting on the way shows as Attack).
  var ORDER_NAMES = ['Idle', 'Move', 'Gather', 'Return', 'Attack', 'Construct', 'Attack-move'];
  var CMD_NAMES = ['Move', 'Stop', 'Gather', 'Attack', 'Build', 'Train', 'Rally', 'Concede', 'AttackMove', 'Trade'];

  function toInt(s, line, what) {
    var n = parseInt(s, 10);
    if (isNaN(n)) throw new Error('line ' + line + ': bad ' + what + ' "' + s + '"');
    return n;
  }

  // Decode a run-length fog bit string into a Uint8Array of 0/1.
  function decodeRle(s, size, line) {
    var out = new Uint8Array(size);
    var parts = s.split(',');
    var pos = 0;
    for (var i = 0; i < parts.length; i++) {
      var run = toInt(parts[i], line, 'fog run');
      if (run < 0 || pos + run > size) throw new Error('line ' + line + ': fog runs exceed map');
      if (i % 2 === 1) out.fill(1, pos, pos + run);
      pos += run;
    }
    if (pos !== size) throw new Error('line ' + line + ': fog runs cover ' + pos + ' of ' + size + ' tiles');
    return out;
  }

  function parseEntity(f, line) {
    if (f.length !== 18 && f.length !== 19) throw new Error('line ' + line + ': entity needs 17 or 18 fields, got ' + (f.length - 1));
    var tq = [];
    if (f[16] !== '-') {
      var items = f[16].split(',');
      for (var i = 0; i < items.length; i++) {
        var kv = items[i].split(':');
        tq.push({ kind: toInt(kv[0], line, 'train kind'), ticksLeft: toInt(kv[1], line, 'train ticks') });
      }
    }
    return {
      id: toInt(f[1], line, 'id'),
      kind: toInt(f[2], line, 'kind'),
      owner: toInt(f[3], line, 'owner'),
      x: toInt(f[4], line, 'x'),
      y: toInt(f[5], line, 'y'),
      hp: toInt(f[6], line, 'hp'),
      order: toInt(f[7], line, 'order'),
      target: toInt(f[8], line, 'target'),
      ox: toInt(f[9], line, 'order x'),
      oy: toInt(f[10], line, 'order y'),
      carry: toInt(f[11], line, 'carry'),
      carryKind: toInt(f[12], line, 'carry kind'),
      built: f[13] === '1',
      progress: toInt(f[14], line, 'progress'),
      amount: toInt(f[15], line, 'amount'),
      trainQ: tq,
      queued: toInt(f[17], line, 'queue length'),
      rally: parseRally(f[18], line)
    };
  }

  // Optional 18th field (added in round 2; older files lack it): a
  // building's rally point, "x,y" or "x,y,node", or "-".
  function parseRally(v, line) {
    if (v === undefined || v === '-') return null;
    var p = v.split(',');
    return { x: toInt(p[0], line, 'rally x'), y: toInt(p[1], line, 'rally y'),
             node: p.length > 2 ? toInt(p[2], line, 'rally node') : 0 };
  }

  // Incremental parser: feed() text (whole file, or chunks of complete
  // lines from a live stream). Frames are full snapshots that share
  // unchanged entity objects and fog arrays with the frame before.
  function Parser() {
    this.r = {
      version: 0, meta: {}, res: [], kinds: [], names: {}, w: 0, h: 0,
      terrain: null, frames: [], commands: [], end: null,
      // Conversion Depot rate ("trade" line): { values[4], fee, lot } or
      // null when the replay predates trading.
      trade: null,
      // Story lines kept in replays (T lines): night = { dawnTick } on a
      // night map, else null; convoy = [{ tick, ids } | { tick, halted,
      // since, pressOnAt, reason }] in file order.
      night: null, convoy: [],
      // Fords that flood with the tide (mission 6): [{ tick, id,
      // flooded, x0, y0, x1, y1, nextTick, name }] in file order.
      floods: [],
      // Side names a mission gives ("pname <n> <name>"), by number.
      pnames: {},
      // Townsfolk sides, not enemies ("pcivil <n>", M7's field folk).
      pcivil: [],
      // Computer players' personalities ("pstyle <p> <id> <name>|<text>",
      // SRS-AI-008): { 2: { id, name, text } }.
      pstyles: {},
      // Things this reader could not use, e.g. a command type from a
      // newer build (round 3: old builds skipped them silently).
      warnings: []
    };
    this.rows = [];
    this.cur = null;
    this.lineNo = 0;
    this.partial = '';
  }

  Parser.prototype.feed = function (text) {
    var data = this.partial + text;
    var lines = data.split('\n');
    this.partial = lines.pop();  // incomplete last line (if any)
    for (var i = 0; i < lines.length; i++) this.line(lines[i].replace(/\r$/, ''));
    return this;
  };

  Parser.prototype.finish = function () {
    if (this.partial) {
      this.line(this.partial.replace(/\r$/, ''));
      this.partial = '';
    }
    if (!this.r.version) throw new Error('not a replay (no "RTSR" header)');
    if (!this.r.frames.length) throw new Error('replay has no frames');
    return this.r;
  };

  Parser.prototype.newFrame = function (tick) {
    var r = this.r, prev = this.cur, np = r.meta.players || 0;
    var fr = {
      tick: tick, players: [], vis: [], exp: [],
      ents: prev ? new Map(prev.ents) : new Map()
    };
    for (var p = 0; p <= np; p++) {
      fr.players.push(prev ? prev.players[p] : null);
      fr.vis.push(prev ? prev.vis[p] : new Uint8Array(r.w * r.h));
      fr.exp.push(prev ? prev.exp[p] : new Uint8Array(r.w * r.h));
    }
    if (prev && tick <= prev.tick) throw new Error('line ' + this.lineNo + ': frame ticks must increase');
    r.frames.push(fr);
    this.cur = fr;
  };

  Parser.prototype.line = function (l) {
    this.lineNo++;
    var n = this.lineNo, r = this.r;
    if (l === '' || l[0] === '#') return;
    var f = l.split(' ');
    var tag = f[0];
    if (!r.version) {
      if (tag !== 'RTSR') throw new Error('not a replay (first line must start with "RTSR")');
      r.version = toInt(f[1], n, 'version');
      if (r.version !== 1) throw new Error('unsupported replay version ' + r.version);
      return;
    }
    switch (tag) {
      case 'meta':
        for (var i = 1; i < f.length; i++) {
          var eq = f[i].indexOf('=');
          if (eq < 0) continue;
          var k = f[i].slice(0, eq), v = f[i].slice(eq + 1);
          r.meta[k] = /^-?\d+$/.test(v) ? parseInt(v, 10) : v;
        }
        break;
      case 'pname':
        r.pnames[toInt(f[1], n, 'player')] = f.slice(2).join(' ');
        break;
      case 'pstyle': {
        var rest = f.slice(3).join(' '), bar = rest.indexOf('|');
        r.pstyles[toInt(f[1], n, 'player')] = { id: f[2] || '', name: bar < 0 ? rest : rest.slice(0, bar),
          text: bar < 0 ? '' : rest.slice(bar + 1) };
        break;
      }
      case 'pcivil':
        r.pcivil.push(toInt(f[1], n, 'player'));
        break;
      case 'res':
        r.res[toInt(f[1], n, 'res index')] = f[2];
        break;
      case 'trade':
        // "trade v0 v1 v2 v3 fee lot" (SRS-TRD-001). Absent in older
        // replays, in which trading is off.
        r.trade = { values: [toInt(f[1], n, 'value'), toInt(f[2], n, 'value'),
          toInt(f[3], n, 'value'), toInt(f[4], n, 'value')],
          fee: toInt(f[5], n, 'fee'), lot: toInt(f[6], n, 'lot') };
        break;
      case 'kind':
        if (f.length < 19) throw new Error('line ' + n + ': kind needs 18 fields');
        r.kinds[toInt(f[1], n, 'kind index')] = {
          key: f[2], cat: f[3], size: toInt(f[4], n, 'size'), radius: toInt(f[5], n, 'radius'),
          hp: toInt(f[6], n, 'hp'), sight: toInt(f[7], n, 'sight'), attack: toInt(f[8], n, 'attack'),
          range: toInt(f[9], n, 'range'), buildTicks: toInt(f[10], n, 'build ticks'),
          trainTicks: toInt(f[11], n, 'train ticks'), carry: toInt(f[12], n, 'carry'),
          resource: toInt(f[13], n, 'resource'), canBuild: f[14] === '1',
          dropMask: toInt(f[15], n, 'drop-off mask'), pop: toInt(f[16], n, 'pop'),
          trains: f[17] === '-' ? [] : f[17].split(',').map(function (s) { return toInt(s, n, 'trains'); }),
          cost: f[18].split(',').map(function (s) { return toInt(s, n, 'cost'); }),
          canTrade: f[19] === '1'  // absent (older replay) reads as false
        };
        break;
      case 'name':
        r.names[f[1]] = f.slice(2).join(' ');
        break;
      case 'map':
        r.w = toInt(f[1], n, 'width');
        r.h = toInt(f[2], n, 'height');
        break;
      case 'row':
        if (f[1].length !== r.w) throw new Error('line ' + n + ': row length ' + f[1].length + ' != ' + r.w);
        this.rows.push(f[1]);
        if (this.rows.length === r.h) {
          r.terrain = new Uint8Array(r.w * r.h);
          for (var y = 0; y < r.h; y++)
            for (var x = 0; x < r.w; x++) {
              var c = this.rows[y][x];
              r.terrain[y * r.w + x] = c === '#' ? 1 : c === '~' ? 2 : 0;
            }
        }
        break;
      case 'F':
        if (!r.terrain) throw new Error('line ' + n + ': frame before the map');
        this.newFrame(toInt(f[1], n, 'tick'));
        break;
      case 'P': {
        this.needFrame(n);
        var p = toInt(f[1], n, 'player');
        this.cur.players[p] = {
          stock: [toInt(f[2], n, 'stock'), toInt(f[3], n, 'stock'), toInt(f[4], n, 'stock'), toInt(f[5], n, 'stock')],
          pop: toInt(f[6], n, 'pop'), cap: toInt(f[7], n, 'cap'), defeated: f[8] === '1'
        };
        break;
      }
      case 'V':
        this.needFrame(n);
        this.cur.vis[toInt(f[1], n, 'player')] = decodeRle(f[2], r.w * r.h, n);
        break;
      case 'Q':
        this.needFrame(n);
        this.cur.exp[toInt(f[1], n, 'player')] = decodeRle(f[2], r.w * r.h, n);
        break;
      case 'E': {
        this.needFrame(n);
        var e = parseEntity(f, n);
        this.cur.ents.set(e.id, e);
        break;
      }
      case 'X':
        this.needFrame(n);
        this.cur.ents.delete(toInt(f[1], n, 'id'));
        break;
      case 'C':
        var ct = toInt(f[4], n, 'type');
        if (ct < 0 || ct >= CMD_NAMES.length) {
          r.warnings.push('line ' + n + ': unknown command type ' + ct +
            ' (made by a newer build?); it is listed but this viewer cannot show what it did');
        }
        r.commands.push({
          tick: toInt(f[1], n, 'tick'), player: toInt(f[2], n, 'player'), seq: toInt(f[3], n, 'seq'),
          type: toInt(f[4], n, 'type'),
          units: f[5] === '-' ? [] : f[5].split(',').map(function (s) { return toInt(s, n, 'unit'); }),
          x: toInt(f[6], n, 'x'), y: toInt(f[7], n, 'y'), target: toInt(f[8], n, 'target'),
          kind: toInt(f[9], n, 'kind'), queue: f[10] === '1'
        });
        break;
      case 'T': {
        // "T <tick> night dawn=<tick>", "T <tick> convoy ids a,b,...",
        // "T <tick> convoy halted since=<t> press=<t> <reason>",
        // "T <tick> convoy moving". Other kinds are skipped.
        var tt = toInt(f[1], n, 'tick');
        if (f[2] === 'night') {
          var dw = /^dawn=(\d+)$/.exec(f[3] || '');
          r.night = { dawnTick: dw ? parseInt(dw[1], 10) : 0 };
        } else if (f[2] === 'convoy' && f[3] === 'ids') {
          r.convoy.push({ tick: tt, ids: (f[4] || '').split(',').filter(Boolean).map(function (s) { return parseInt(s, 10); }) });
        } else if (f[2] === 'convoy' && f[3] === 'halted') {
          var c = { tick: tt, halted: true, since: tt, pressOnAt: 0, reason: '' }, k = 4;
          for (; k < f.length; k++) {
            var m = /^(since|press)=(\d+)$/.exec(f[k]);
            if (!m) break;
            if (m[1] === 'since') c.since = parseInt(m[2], 10); else c.pressOnAt = parseInt(m[2], 10);
          }
          c.reason = f.slice(k).join(' ');
          r.convoy.push(c);
        } else if (f[2] === 'flood' && f.length >= 10) {
          // "T <tick> flood <id> <0|1> <x0> <y0> <x1> <y1> next=<tick> <name...>"
          var nx = /^next=(\d+)$/.exec(f[9]);
          r.floods.push({ tick: tt, id: f[3], flooded: f[4] === '1',
            x0: parseInt(f[5], 10), y0: parseInt(f[6], 10), x1: parseInt(f[7], 10), y1: parseInt(f[8], 10),
            nextTick: nx ? parseInt(nx[1], 10) : 0, name: f.slice(10).join(' ') });
        } else if (f[2] === 'convoy' && f[3] === 'moving') {
          r.convoy.push({ tick: tt, halted: false, since: 0, pressOnAt: 0, reason: '' });
        }
        break;
      }
      case 'end': {
        var end = {};
        for (var j = 1; j < f.length; j++) {
          var q = f[j].split('=');
          end[q[0]] = q[0] === 'hash' ? q[1] : parseInt(q[1], 10);
          // "conceded=2,3": who gave up, in order (end.conceded keeps
          // the first, as a number).
          if (q[0] === 'conceded') end.concededList = String(q[1] || '').split(',').map(Number).filter(function (v) { return v > 0; });
        }
        r.end = end;
        break;
      }
      default:
        // Unknown tags are skipped so newer writers stay readable.
        break;
    }
  };

  Parser.prototype.needFrame = function (n) {
    if (!this.cur) throw new Error('line ' + n + ': data before the first frame (F line)');
  };

  function parse(text) {
    return new Parser().feed(text).finish();
  }

  // Display name for a data key (falls back to the key).
  function displayName(r, key) {
    return Object.prototype.hasOwnProperty.call(r.names, key) ? r.names[key] : key;
  }

  // Index of the last frame with tick <= t (binary search).
  function frameAt(r, t) {
    var lo = 0, hi = r.frames.length - 1;
    if (hi < 0) return -1;
    if (t <= r.frames[0].tick) return 0;
    while (lo < hi) {
      var mid = (lo + hi + 1) >> 1;
      if (r.frames[mid].tick <= t) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  var api = {
    Parser: Parser, parse: parse, decodeRle: decodeRle, displayName: displayName,
    frameAt: frameAt, ORDER_NAMES: ORDER_NAMES, CMD_NAMES: CMD_NAMES
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RtsReplay = api;
})(this);
