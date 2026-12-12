// Tests for the viewer's replay parser (viewer/replay-parse.js).
//   node tests/viewer/test_parse.js [real.rtsr expected_entities expected_hash]
// With the optional arguments it also parses a replay written by
// rts_headless and checks the last frame against the run's own output.
'use strict';
const fs = require('fs');
const path = require('path');
const R = require(path.join(__dirname, '..', '..', 'viewer', 'replay-parse.js'));

let passed = 0, failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log('PASS ' + name);
    passed++;
  } catch (e) {
    console.log('FAIL ' + name + ': ' + (e && e.message));
    failed++;
  }
}
function eq(a, b, what) {
  if (a !== b) throw new Error((what || 'value') + ': expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a));
}
function throws(fn, re) {
  try { fn(); } catch (e) {
    if (re && !re.test(e.message)) throw new Error('wrong error: ' + e.message);
    return;
  }
  throw new Error('expected an error');
}

const HEADER = [
  'RTSR 1',
  'meta seed=7 map=tiny tps=20 sub=256 every=10 players=2 mode=ai',
  'res 0 res_a', 'res 1 res_b', 'res 2 res_c', 'res 3 res_d',
  'kind 0 worker u 1 56 25 5 3 0 0 240 10 0 1 0 0 - 50,0,0,0',
  'kind 1 hq b 3 64 1500 7 0 0 2400 0 0 0 0 15 5 0 0,250,150,0',
  'kind 2 node_a n 1 64 1 0 0 0 0 0 0 0 0 0 0 - 0,0,0,0',
  'name worker Salvager',
  'name res_a Water',
  'map 4 2',
  'row ..#~',
  'row ....'
];
const E = (id, kind, owner, x, y, hp, rest) =>
  'E ' + [id, kind, owner, x, y, hp].join(' ') + ' ' + (rest || '0 0 0 0 0 0 1 0 0 - 0');

function tiny() {
  return HEADER.concat([
    'F 0',
    'P 1 100 200 0 0 1 5 0', 'P 2 100 200 0 0 0 5 0',
    'V 1 0,3,5', 'Q 1 0,3,5', 'V 2 8', 'Q 2 8',
    E(1, 1, 1, 384, 384, 1500, '0 0 0 0 0 0 1 0 0 0:40,0:240 0'),
    E(2, 0, 1, 640, 128, 25),
    E(3, 2, 0, 896, 384, 1, '0 0 0 0 0 0 1 0 400 - 0'),
    'F 10',
    'P 1 100 200 0 0 1 5 0', 'P 2 100 200 0 0 0 5 0',
    E(2, 0, 1, 700, 140, 25, '1 0 3 1 4 0 1 0 0 - 2'),
    'C 10 1 0 0 2 3 1 0 0 0',
    'F 20',
    'P 1 150 200 0 0 1 5 0', 'P 2 100 200 0 0 0 5 1',
    'X 3',
    'end tick=20 winner=1 hash=00ff'
  ]).join('\n') + '\n';
}

test('end line: a conceding side (conceded=<p>)', () => {
  const r = R.parse(tiny().replace('end tick=20 winner=1 hash=00ff', 'end tick=20 winner=1 conceded=2 hash=00ff'));
  eq(r.end.conceded, 2, 'conceded');
  eq(r.end.concededList.join(), '2', 'conceded list');
  const r3 = R.parse(tiny().replace('end tick=20 winner=1 hash=00ff', 'end tick=20 winner=1 conceded=2,3 hash=00ff'));
  eq(r3.end.concededList.join(), '2,3', 'two conceded');
  eq(R.parse(tiny()).end.concededList, undefined, 'none conceded');
  eq(r.end.winner, 1, 'winner');
  eq(r.end.hash, '00ff', 'hash');
});

test('header: meta, kinds, names, terrain', () => {
  const r = R.parse(tiny());
  eq(r.version, 1);
  eq(r.meta.seed, 7, 'seed');
  eq(r.meta.map, 'tiny', 'map');
  eq(r.meta.every, 10, 'every');
  eq(r.kinds.length, 3, 'kinds');
  eq(r.kinds[1].size, 3, 'hq size');
  eq(r.kinds[1].dropMask, 15, 'hq drop mask');
  eq(r.kinds[1].trains.join(), '0', 'hq trains');
  eq(r.kinds[0].canBuild, true, 'worker builds');
  eq(r.kinds[1].cost.join(), '0,250,150,0', 'hq cost');
  eq(R.displayName(r, 'worker'), 'Salvager');
  eq(R.displayName(r, 'hq'), 'hq', 'fallback to key');
  eq(r.w, 4); eq(r.h, 2);
  eq(Array.from(r.terrain).join(''), '00120000', 'terrain');
});

test('frames are snapshots built from deltas', () => {
  const r = R.parse(tiny());
  eq(r.frames.length, 3, 'frames');
  eq(r.frames[0].ents.size, 3);
  eq(r.frames[1].ents.size, 3, 'unchanged entities carried over');
  eq(r.frames[1].ents.get(1), r.frames[0].ents.get(1), 'unchanged entity shared');
  eq(r.frames[1].ents.get(2).x, 700, 'changed entity updated');
  eq(r.frames[0].ents.get(2).x, 640, 'earlier frame untouched');
  eq(r.frames[2].ents.size, 2, 'X removes');
  eq(r.frames[1].ents.has(3), true, 'removal only from that frame on');
  eq(r.frames[2].players[1].stock[0], 150, 'stock');
  eq(r.frames[2].players[2].defeated, true, 'defeated');
  eq(r.end.winner, 1, 'winner');
  eq(r.end.hash, '00ff', 'hash kept as text');
});

test('entity fields', () => {
  const r = R.parse(tiny());
  const hq = r.frames[0].ents.get(1);
  eq(hq.trainQ.length, 2, 'train queue');
  eq(hq.trainQ[0].ticksLeft, 40);
  const w = r.frames[1].ents.get(2);
  eq(w.order, 1, 'order'); eq(w.ox, 3); eq(w.oy, 1);
  eq(w.carry, 4, 'carry'); eq(w.queued, 2, 'queue');
  eq(r.frames[0].ents.get(3).amount, 400, 'node amount');
});

test('fog run-length decoding and carry-over', () => {
  const r = R.parse(tiny());
  eq(Array.from(r.frames[0].vis[1]).join(''), '11100000', 'P1 visible');
  eq(Array.from(r.frames[0].vis[2]).join(''), '00000000', 'P2 none');
  eq(r.frames[2].vis[1], r.frames[0].vis[1], 'unchanged fog shared');
  eq(Array.from(R.decodeRle('2,1,1,4', 8)).join(''), '00101111');
  throws(() => R.decodeRle('3,3', 8), /cover 6 of 8/);
  throws(() => R.decodeRle('5,5', 8), /exceed/);
});

test('commands are kept', () => {
  const r = R.parse(tiny());
  eq(r.commands.length, 1);
  eq(r.commands[0].type, 0); eq(r.commands[0].units.join(), '2'); eq(r.commands[0].x, 3);
});

test('chunked feed gives the same result as one parse', () => {
  const text = tiny();
  const p = new R.Parser();
  for (let i = 0; i < text.length; i += 7) p.feed(text.slice(i, i + 7));
  const a = p.finish(), b = R.parse(text);
  eq(a.frames.length, b.frames.length);
  for (let i = 0; i < a.frames.length; i++) {
    eq(a.frames[i].tick, b.frames[i].tick);
    eq(JSON.stringify([...a.frames[i].ents.values()]), JSON.stringify([...b.frames[i].ents.values()]), 'frame ' + i);
  }
});

test('CRLF line endings (file saved on Windows) still parse', () => {
  const r = R.parse(tiny().replace(/\n/g, '\r\n'));
  eq(r.frames.length, 3);
  eq(r.meta.mode, 'ai');
});

test('frameAt finds the frame at or before a tick', () => {
  const r = R.parse(tiny());
  eq(R.frameAt(r, 0), 0); eq(R.frameAt(r, 9), 0); eq(R.frameAt(r, 10), 1);
  eq(R.frameAt(r, 15), 1); eq(R.frameAt(r, 999), 2); eq(R.frameAt(r, -5), 0);
});

test('bad input is reported, not half-loaded', () => {
  throws(() => R.parse('hello\n'), /not a replay/);
  throws(() => R.parse('RTSR 2\n'), /unsupported/);
  throws(() => R.parse(HEADER.join('\n') + '\n'), /no frames/);
  throws(() => R.parse(HEADER.slice(0, 10).join('\n') + '\nF 0\n'), /frame before the map/);
  throws(() => R.parse(HEADER.join('\n') + '\nE 1 0 1 2 3 4\n'), /before the first frame/);
  throws(() => R.parse(HEADER.join('\n') + '\nF 0\nE 1 0 1 2 3\n'), /17 or 18 fields/);
  throws(() => R.parse(HEADER.join('\n') + '\nF 0\nF 0\n'), /must increase/);
  throws(() => R.parse(HEADER.join('\n') + '\nF 0\nE 1 0 1 x 3 4 0 0 0 0 0 0 1 0 0 - 0\n'), /bad x/);
  throws(() => R.parse(HEADER.slice(0, 12).join('\n') + '\nrow ...\n'), /row length/);
});

test('rally field: optional, "x,y" or "x,y,node"', () => {
  const base = HEADER.join('\n') + '\nF 0\n';
  const ent = 'E 1 0 1 2 3 4 0 0 0 0 0 0 1 0 0 - 0';
  eq(R.parse(base + ent + '\n').frames[0].ents.get(1).rally, null);
  eq(R.parse(base + ent + ' -\n').frames[0].ents.get(1).rally, null);
  const a = R.parse(base + ent + ' 12,7\n').frames[0].ents.get(1).rally;
  eq(a.x, 12); eq(a.y, 7); eq(a.node, 0);
  eq(R.parse(base + ent + ' 12,7,33\n').frames[0].ents.get(1).rally.node, 33);
});

test('unknown tags are skipped (forward compatible)', () => {
  const r = R.parse(tiny().replace('F 10\n', 'F 10\nZZZ future stuff\n'));
  eq(r.frames.length, 3);
});

test('unknown command types are warned about, not dropped silently', () => {
  eq(R.parse(tiny()).warnings.length, 0);
  const r = R.parse(tiny().replace('C 10 1 0 0 2 3 1 0 0 0', 'C 10 1 0 0 2 3 1 0 0 0\nC 10 1 1 10 2 3 1 0 0 0'));
  eq(r.commands.length, 2);
  eq(r.warnings.length, 1);
  if (!/line \d+: unknown command type 10/.test(r.warnings[0])) throw new Error(r.warnings[0]);
});

test('night and convoy T lines (mission 4)', () => {
  eq(R.parse(tiny()).night, null);
  eq(R.parse(tiny()).convoy.length, 0);
  const add = (lines) => tiny().replace('\nF 0\n', '\nF 0\n' + lines.join('\n') + '\n');
  const r = R.parse(add(['T 0 night dawn=14400', 'T 0 convoy ids 12,13,14',
    'T 800 convoy halted since=800 press=2300 raiders near the Dry Wash',
    'T 900 convoy ids 12,14', 'T 950 convoy moving', 'T 960 storm on 30']));
  eq(r.night.dawnTick, 14400);
  eq(r.convoy.length, 4);
  eq(r.convoy[0].ids.join(','), '12,13,14');
  eq(r.convoy[1].halted, true);
  eq(r.convoy[1].since, 800);
  eq(r.convoy[1].pressOnAt, 2300);
  eq(r.convoy[1].reason, 'raiders near the Dry Wash');
  eq(r.convoy[2].ids.join(','), '12,14');
  eq(r.convoy[3].halted, false);
  eq(R.parse(add(['T 0 night dawn=0'])).night.dawnTick, 0);
});

test('flood T lines (mission 6 fords)', () => {
  eq(R.parse(tiny()).floods.length, 0);
  const add = (lines) => tiny().replace('\nF 0\n', '\nF 0\n' + lines.join('\n') + '\n');
  const r = R.parse(add(['T 0 flood north 0 38 10 41 14 next=3000 the North Ford',
    'T 3000 flood north 1 38 10 41 14 next=4800 the North Ford', 'T 4800 flood north 0 38 10 41 14 next=0 the North Ford']));
  eq(r.floods.length, 3);
  eq(r.floods[0].id, 'north');
  eq(r.floods[0].flooded, false);
  eq(r.floods[1].flooded, true);
  eq(r.floods[0].x0 + ',' + r.floods[0].y0 + ',' + r.floods[0].x1 + ',' + r.floods[0].y1, '38,10,41,14');
  eq(r.floods[1].nextTick, 4800);
  eq(r.floods[2].nextTick, 0);
  eq(r.floods[0].name, 'the North Ford');
  eq(r.warnings.length, 0);
});

test('pname lines name the sides', () => {
  eq(Object.keys(R.parse(tiny()).pnames).length, 0);
  const r = R.parse(tiny().replace('\nF 0\n', '\npname 2 Ash Wind\npname 3 Rust Gate\nF 0\n'));
  eq(r.pnames[2], 'Ash Wind');
  eq(r.pnames[3], 'Rust Gate');
});

test('pcivil lines list the townsfolk sides', () => {
  eq(R.parse(tiny()).pcivil.length, 0);
  const r = R.parse(tiny().replace('\nF 0\n', '\npname 3 Field folk\npcivil 3\nF 0\n'));
  eq(r.pcivil.length, 1);
  eq(r.pcivil[0], 3);
});

test('pstyle lines give the AI personalities', () => {
  eq(Object.keys(R.parse(tiny()).pstyles).length, 0);
  const r = R.parse(tiny().replace('\nF 0\n', '\npstyle 2 turtle Wall-keepers|They wall in and ride out late.\nF 0\n'));
  eq(r.pstyles[2].id, 'turtle');
  eq(r.pstyles[2].name, 'Wall-keepers');
  eq(r.pstyles[2].text, 'They wall in and ride out late.');
  eq(r.warnings.length, 0);
});

// Optional: a real replay from rts_headless.
const [realPath, wantEnts, wantHash] = process.argv.slice(2);
if (realPath) {
  test('real replay ' + path.basename(realPath), () => {
    const text = fs.readFileSync(realPath, 'utf8');
    const r = R.parse(text);
    const last = r.frames[r.frames.length - 1];
    if (wantEnts) eq(last.ents.size, +wantEnts, 'entities in the last frame');
    if (wantHash) eq(r.end.hash, wantHash, 'end hash');
    eq(last.tick, r.end.tick, 'last frame is the final tick');
    eq(r.terrain.length, r.w * r.h);
    for (const fr of r.frames)
      fr.ents.forEach((e) => {
        if (!r.kinds[e.kind]) throw new Error('unknown kind ' + e.kind);
        if (e.x < 0 || e.y < 0 || e.x > r.w * 256 || e.y > r.h * 256) throw new Error('entity off the map');
      });
  });
}

console.log('\n' + (passed + failed) + ' tests, ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
