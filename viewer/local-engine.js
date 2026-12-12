// Local play (no server): runs the engine in a Web Worker
// (local-worker.js, which loads rts.js / rts.wasm) and gives viewer.js
// the same interface tools/live_server.js gives it over HTTP:
//   RTS_LOCAL.events()             an EventSource-like object: default
//                                  events (header + keyframe, deltas,
//                                  the end line), 'note' and 'clock'
//   RTS_LOCAL.post(path, body, done)  'cmd', 'new', 'pause', 'go'
// The block-to-event logic is a port of live_server.js (onBlock, sse,
// cmdLine); keep the two in step. The static site (tools/build_web.sh)
// loads this file in place of samples.js, so window.RTS_LIVE is set
// here and viewer.js starts playable mode.
(function () {
  'use strict';
  window.RTS_LIVE = true;
  window.RTS_SAMPLES = [];

  // "New match" reloads the page (viewer.js), so the next seed is kept
  // for the reload in sessionStorage; otherwise a random seed, as the
  // server does.
  var SEED_KEY = 'rts.nextSeed';
  var SCRIPT_KEY = 'rts.testScript';  // RTS_LOCAL.testScript (tests only)
  var seed = NaN;
  try {
    seed = parseInt(sessionStorage.getItem(SEED_KEY), 10);
    sessionStorage.removeItem(SEED_KEY);
  } catch (e) { /* no storage */ }
  if (!(seed >= 0 && seed < 4294967296)) seed = Date.now() % 100000;

  // ------------------------------------------------------ map choice
  // The player's choice (the Map menu) is remembered in localStorage:
  //   { kind: 'skirmish' | 'random', style: 'any' | 'basin' | 'canyon' |
  //     'lakes', sym: 'any' | 'rot' | 'mirror', players: 2 | 3 | 4 }
  // 3 or 4 players: a free-for-all map (random:<style>:<seed>:ffa3|ffa4),
  // you against 2 or 3 computer players, each with its own skill.
  // A random map's seed is the match seed, so "New match" (seed + 1) is
  // a new map too, and the map seed the player types is the match seed.
  // ?map=random:canyon:42[:rot|mirror] (a shared link) plays exactly that
  // map once; ?map=skirmish plays the hand-made map. The engine gets a
  // map spec (rts/mapgen.h) or a file under maps/.
  var MAP_KEY = 'rts.map', STYLES = ['basin', 'canyon', 'lakes'];
  var STYLE_NAME = { basin: 'open basin', canyon: 'canyon', lakes: 'dry lakes' };
  var choice = { kind: 'skirmish', style: 'any', sym: 'any', players: 2 };
  try {
    var saved = JSON.parse(localStorage.getItem(MAP_KEY) || 'null');
    if (saved && (saved.kind === 'random' || saved.kind === 'skirmish')) {
      choice.kind = saved.kind;
      if (saved.style === 'any' || STYLES.indexOf(saved.style) >= 0) choice.style = saved.style;
      if (saved.sym === 'any' || saved.sym === 'rot' || saved.sym === 'mirror') choice.sym = saved.sym;
      if (saved.players === 3 || saved.players === 4) choice.players = saved.players;
    }
  } catch (e) { /* no storage */ }
  function specFor(c, s) {
    if (c.kind !== 'random') return '';
    var style = c.style === 'any' ? STYLES[s % 3] : c.style;
    if (c.players === 3 || c.players === 4) return 'random:' + style + ':' + s + ':ffa' + c.players;
    var sym = c.sym === 'any' ? (Math.floor(s / 3) % 2 ? 'mirror' : 'rot') : c.sym;
    return 'random:' + style + ':' + s + ':' + sym;
  }
  // Today's map: the same random map for everyone with the same date on
  // their own calendar (local days, so it turns over at the player's
  // midnight; Bill CHECK 16: UTC days rolled over in a US afternoon).
  // The seed is the date (20261210); style and layout turn with the days.
  function dailyMap(now) {
    var d = now || new Date();
    var day = Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
    var s = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
    var iso = String(s).replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3');
    return { spec: 'random:' + STYLES[day % 3] + ':' + s + ':' + (Math.floor(day / 3) % 2 ? 'mirror' : 'rot'),
      seed: s, date: iso };
  }
  // The daily challenge: today's map with a twist (a 5th spec part the
  // sim reads, rts/mapgen.h). The twist turns with the days, its own
  // way, so a style does not always get the same one. Today's map stays
  // as it is; the challenge is a separate choice (?map=challenge).
  var MODS = {
    squalls: { name: 'Squall season', text: 'Dust storms every three minutes or so, the first at two.' },
    calm: { name: 'Still air', text: 'No dust storms today.' },
    drought: { name: 'Drought', text: 'The springs do not refill.' },
    lean: { name: 'Lean times', text: 'Everyone starts with half the usual stock.' },
    rich: { name: 'Salvage find', text: 'Everyone starts with 400 scrap and 200 salt.' },
    armed: { name: 'Armed camps', text: 'Everyone starts with two Breakers and a Slinger.' }
  };
  var MOD_IDS = ['squalls', 'calm', 'drought', 'lean', 'rich', 'armed'];
  function modInfo(spec) {
    var m = /^random:\w+:\d+:\w+:(\w+)$/.exec(spec || '');
    return m && MODS[m[1]] ? { id: m[1], name: MODS[m[1]].name, text: MODS[m[1]].text } : null;
  }
  function dailyChallenge(now) {
    var d = dailyMap(now);
    var day = Math.floor(Date.UTC(Math.floor(d.seed / 10000), Math.floor(d.seed / 100) % 100 - 1,
      d.seed % 100) / 86400000);
    var id = MOD_IDS[(day * 5 + Math.floor(day / 6)) % 6];
    var spec = d.spec + ':' + id;
    return { spec: spec, seed: d.seed, date: d.date, mod: modInfo(spec) };
  }
  // Missions (maps/<id>.txt, with scenario triggers). A mission started
  // from startMatch stays for this tab (sessionStorage), so New match
  // restarts it; a skirmish or random start clears it.
  // kind: what the mission asks, for the end card's rows (Bill round 5):
  // tutorial, race (first to a place), hold (an area or a time), escort
  // (bring someone through), battle (beat an army), gather (fetch an
  // amount), rescue (bring folk home), raid (burn targets and get out),
  // siege (take works and burn a hall). RTS_LOCAL.missionKind.
  var MISSIONS = [
    { id: 'tutorial_1', kind: 'tutorial', title: 'Tutorial 1: First steps', blurb: 'Select and move units, look around the map, scout.' },
    { id: 'tutorial_2', kind: 'tutorial', title: 'Tutorial 2: Water and scrap', blurb: 'Gather resources and train workers.' },
    { id: 'tutorial_3', kind: 'tutorial', title: 'Tutorial 3: Build a camp', blurb: 'Housing, a drop-off by distant scrap, a trainer.' },
    { id: 'tutorial_4', kind: 'tutorial', title: 'Tutorial 4: Hold the line', blurb: 'Train soldiers, learn the counters, beat a raid and strike back.' },
    { id: 'campaign_1', kind: 'race', arc: 1, title: 'Mission 1: The Dry Season', blurb: 'Race the Rust Gate clan to the springs of the Green Hollow. Dust storms.' },
    { id: 'campaign_2', kind: 'hold', arc: 1, title: 'Mission 2: The Salt Road', blurb: 'Hold the canyon camp for eight minutes while raiders come up the Salt Road.' },
    { id: 'campaign_3', kind: 'hold', arc: 1, title: 'Mission 3: Three Springs', blurb: 'Take and hold all three springs of the basin. The Rust Gate comes with everything.' },
    { id: 'campaign_4', kind: 'escort', arc: 1, title: 'Mission 4: The Night Caravan', blurb: 'Escort six water bearers to Lantern Rock by night. The Ash Wind waits along the road.' },
    { id: 'campaign_5', kind: 'battle', arc: 1, arcEnd: true, title: 'Mission 5: The Long Well', blurb: 'The Long Well\'s finale. The Ash Wind and the Rust Gate both march for the springs, and fight each other too.' },
    { id: 'campaign_6', kind: 'gather', arc: 2, title: 'Mission 6: High Water', blurb: 'The rains came. Fetch scrap from the Drowned Market across the Old Channel, whose fords flood with the tide.' },
    { id: 'campaign_7', kind: 'rescue', arc: 2, title: 'Mission 7: The Drowned Fields', blurb: 'Twenty field folk are stranded on knolls in the flood. Fetch them home before the water and the Iron Ferry take them.' },
    { id: 'campaign_8', kind: 'raid', arc: 2, title: 'Mission 8: The Pump House', blurb: "A night raid with nine. Burn the Iron Ferry's three rafts at their island camp and get home before first light. Do not wake the watchers." },
    { id: 'campaign_9', kind: 'hold', arc: 2, title: 'Mission 9: Turncoats', blurb: 'The Rust Gate will side with whoever holds the Market Stones alone at the third watch. Hold them, then burn the Iron Ferry\'s hall.' },
    { id: 'campaign_10', kind: 'siege', arc: 2, arcEnd: true, title: 'Mission 10: The Drowned Works', blurb: 'The finale of the Wet Season. Take the three sluice gates of the Old Channel at low water, then burn the Iron Ferry\'s hall.' }
  ];
  // Story arcs by number (MISSIONS arc). arcEnd marks the mission that
  // closes one.
  var ARC_NAMES = { 1: 'Long Well', 2: 'Wet Season' };
  var MISSION_KEY = 'rts.mission';
  // Missions won in this browser: { id: 1 }.
  var DONE_KEY = 'rts.done';
  function missionsDone() {
    try { return JSON.parse(localStorage.getItem(DONE_KEY)) || {}; } catch (e) { return {}; }
  }
  // Every mission of story arc n (1: the Long Well, missions 1-5; 2: the
  // Wet Season, from mission 6) won in this browser.
  function arcDone(n) {
    var done = missionsDone();
    return MISSIONS.every(function (m) { return m.arc !== n || !!done[m.id]; });
  }
  // The computer player's skill for skirmish and random maps (missions
  // use their own): 1 easy, 2 normal, 3 hard; remembered.
  var AI_KEY = 'rts.ai', AI_NAMES = { 1: 'Easy', 2: 'Normal', 3: 'Hard' };
  var aiLevel = 2;
  try { aiLevel = +localStorage.getItem(AI_KEY) || 2; } catch (e) { /* no storage */ }
  if (!AI_NAMES[aiLevel]) aiLevel = 2;
  // Free-for-all: the skills of players 2, 3 and 4 (the first is aiLevel).
  var AI_LIST_KEY = 'rts.ai.list', aiList = [aiLevel, aiLevel, aiLevel];
  try {
    var al = (localStorage.getItem(AI_LIST_KEY) || '').split(',').map(Number);
    if (al.length === 3 && al.every(function (v) { return AI_NAMES[v]; })) aiList = al;
  } catch (e) { /* no storage */ }
  aiList[0] = aiLevel;
  // Mop-up (AiConfig::mopUp): a beaten opponent ends the match (a last
  // stand, then it concedes) instead of leaving stragglers to find.
  // Off unless chosen (startMatch({ mopUp: true })); remembered.
  // Skirmish and random maps only; missions keep their own AI.
  var MOPUP_KEY = 'rts.mopup', mopUp = false;
  try { mopUp = localStorage.getItem(MOPUP_KEY) === '1'; } catch (e) { /* no storage */ }
  // AI personalities (SRS-AI-008) for this tab's matches: '' = the
  // engine's default (the seed picks one for easy and hard on skirmish
  // and random maps; missions keep theirs). Else "rusher" or one per
  // computer player, "rusher,auto,turtle". Set by a link (&aistyle=) or
  // startMatch({ aiStyle }); kept for the tab, like a mission.
  var AISTYLE_KEY = 'rts.aistyle', AISTYLES = ['auto', 'plain', 'rusher', 'boomer', 'turtle'];
  function aiStyleOk(v) {
    return typeof v === 'string' && v.length < 40 && v.split(',').length <= 3 &&
      v.split(',').every(function (x) { return AISTYLES.indexOf(x) >= 0; });
  }
  var aiStyles = '';
  try { aiStyles = sessionStorage.getItem(AISTYLE_KEY) || ''; } catch (e) { /* no storage */ }
  if (!aiStyleOk(aiStyles)) aiStyles = '';
  function ffaPlayers(spec) {
    var m = /:ffa([34])(?::\w+)?$/.exec(spec || '');
    return m ? +m[1] : 2;
  }
  // The mission the Map menu offers: the one being played, unless it is
  // won; then the next unwon one after it (Bill CHECK 14). With no
  // mission on, the first unwon one.
  function menuMission() {
    var done = missionsDone();
    if (mission && !done[mission.id]) return mission.id;
    for (var i = mission ? MISSIONS.indexOf(mission) + 1 : 0; i < MISSIONS.length; i++)
      if (!done[MISSIONS[i].id]) return MISSIONS[i].id;
    return mission ? mission.id : MISSIONS[0].id;
  }
  function missionOf(id) {
    for (var i = 0; i < MISSIONS.length; i++) if (MISSIONS[i].id === id) return MISSIONS[i];
    return null;
  }
  var mission = null;
  try { mission = missionOf(sessionStorage.getItem(MISSION_KEY)); } catch (e) { /* no storage */ }
  var mapSpec = mission ? 'maps/' + mission.id + '.txt' : specFor(choice, seed);
  var urlMap = (/[?&]map=([^&#]*)/.exec(location.search) || [])[1];
  var urlNotice = '';  // a ?map= link that was not understood
  var aiNotice = '';   // a bad &ai= or &aistyle= (Peggy, 12-11)
  function safeText(v) {  // a link's value, shown in a toast
    try { v = decodeURIComponent(v); } catch (e) { /* bad escape: as is */ }
    return String(v).slice(0, 20);
  }
  if (urlMap !== undefined) {
    // A cut-short link ("?map=%" or "%E0%A4%A") throws URIError; keep
    // the raw text so it ends in the "not understood" notice below.
    try { urlMap = decodeURIComponent(urlMap); } catch (e) { /* keep raw */ }
    var um = /^random:(basin|canyon|lakes):(\d{1,10})(?::(rot|mirror|ffa3|ffa4)(?::(\w+))?)?$/.exec(urlMap);
    if (um && +um[2] < 4294967296 && (!um[4] || MODS[um[4]])) {
      seed = +um[2];
      mapSpec = 'random:' + um[1] + ':' + seed + ':' + (um[3] || 'rot') + (um[4] ? ':' + um[4] : '');
    } else if (urlMap === 'challenge') {
      seed = dailyChallenge().seed;
      mapSpec = dailyChallenge().spec;
    } else if (urlMap === 'daily') {
      seed = dailyMap().seed;
      mapSpec = dailyMap().spec;
    } else if (urlMap === 'skirmish') {
      mapSpec = '';
    } else if (missionOf(urlMap)) {
      mission = missionOf(urlMap);
      mapSpec = 'maps/' + mission.id + '.txt';
    } else {
      // Bill CHECK 15: say so instead of silently playing something
      // else (shown as a toast once the match is up).
      urlNotice = 'That map link was not understood (' + (urlMap.length > 40 ? urlMap.slice(0, 40) +
        '...' : urlMap) + '). A link looks like ?map=random:basin:42 (styles basin, canyon or ' +
        'lakes; seed 0 to 4294967295). Playing ';
    }
    if (mapSpec.indexOf('maps/') !== 0) mission = null;
  }
  // &ai=2 (one opponent) or &ai=3,1,2 (free-for-all, players 2..n):
  // the skills the sharer played against (Bill CHECK 2-12). Names work
  // too (&ai=hard, &ai=hard,easy: Bill round 6), and so does &ai= with
  // no &map= (the saved map, then). For this match only: the player's
  // own saved choice is not changed.
  var AI_BY_NAME = { 1: 1, 2: 2, 3: 3, easy: 1, normal: 2, hard: 3 };
  var uaRaw = /[?&]ai=([^&#]*)/.exec(location.search);
  if (uaRaw && !mission) {
    var uaText = uaRaw[1];
    try { uaText = decodeURIComponent(uaText); } catch (e) { /* bad escape: not a skill */ }
    var uaList = uaText.toLowerCase().split(','), uaOk = uaList.length <= 3;
    uaList.forEach(function (v) { if (!Object.prototype.hasOwnProperty.call(AI_BY_NAME, v)) uaOk = false; });
    if (uaOk) {
      uaList.forEach(function (v, i) { aiList[i] = AI_BY_NAME[v]; });
      aiLevel = aiList[0];
    } else {
      aiNotice += 'Unknown AI skill \'' + safeText(uaRaw[1]) + '\' - using ' +
        AI_NAMES[aiLevel] + '. ';
    }
  }
  // &aistyle=turtle (or rusher,auto,boomer): the opponents' personality
  // for this match (easy and hard only; normal has none).
  var us = /[?&]aistyle=([a-z,]+)(?:[&#]|$)/.exec(location.search);
  if (us && !mission && aiStyleOk(us[1])) aiStyles = us[1];
  var usRaw = /[?&]aistyle=([^&#]*)/.exec(location.search);
  if (usRaw && !mission && !(us && aiStyleOk(us[1]))) {
    aiNotice += 'Unknown AI plan \'' + safeText(usRaw[1]) +
      '\' - using the seed\'s pick. ';
  }
  // The &ai= part of a share link for a map spec.
  function aiParam(spec, ais, st) {
    var n = ffaPlayers(spec);
    if (st === undefined) st = aiStyles;
    return '&ai=' + (n > 2 ? ais.slice(0, n - 1).join(',') : String(ais[0])) +
      (st ? '&aistyle=' + st : '');
  }
  function aiTag(spec) {
    var n = ffaPlayers(spec);
    if (n > 2) {
      return ', ' + n + '-player free-for-all (' + aiList.slice(0, n - 1).map(function (v) {
        return AI_NAMES[v];
      }).join(', ') + ')';
    }
    return aiLevel === 2 ? '' : ' (' + AI_NAMES[aiLevel] + ' AI)';
  }
  function mapLabel(spec) {
    var t = /^maps\/(\w+)\.txt$/.exec(spec || '');
    if (t && missionOf(t[1])) return missionOf(t[1]).title;
    var m = /^random:(\w+):(\d+):(\w+)(?::(\w+))?$/.exec(spec || '');
    if (!m) return 'Skirmish (hand-made map)' + aiTag();
    if (spec === dailyChallenge().spec) {
      return 'Daily challenge (' + dailyMap().date + ', ' + STYLE_NAME[m[1]] + ': ' + MODS[m[4]].name + ')' +
        aiTag(spec);
    }
    if (m[4]) {
      return 'Random ' + STYLE_NAME[m[1]] + ' #' + m[2] + (m[3] === 'mirror' ? ', mirrored' : '') + ', ' +
        MODS[m[4]].name + aiTag(spec);
    }
    if (spec === dailyMap().spec) return "Today's map (" + dailyMap().date + ', ' + STYLE_NAME[m[1]] + ')' + aiTag(spec);
    return 'Random ' + STYLE_NAME[m[1]] + ' #' + m[2] + (m[3] === 'mirror' ? ', mirrored' : '') + aiTag(spec);
  }

  var worker = null;
  var gen = 0;       // match number in this page; stale output is dropped
  var game = null;   // { header, ended, endLine, paused, started }
  var clients = [];  // { es, ready, lastTick }
  var buf = '', cur = null;
  var replayWaiters = {}, replayNext = 1;
  var failed = null;

  var api = {
    engine: '',      // 'wasm' or 'standin', once the worker says
    seed: seed,
    map: mapSpec,    // the map being played ('' = the hand-made map)
    sent: [],        // lines sent to the engine (test hook; last 200)
    mission: mission ? mission.id : '',  // the mission being played
    missionKind: mission ? mission.kind || '' : '',  // its MISSIONS kind ('' skirmish)
    storyTitle: '',  // mission state from @T blocks (test hooks)
    storyLog: [],
    objectives: [],
    marks: [],
    storm: 'off',    // 'off', 'warn' or 'on' (dust storms)
    // For the viewer (Boomhauer's end card and canvas flags):
    //   marks        [{ id, x, y, text, owner }] map flags, in tiles; owner:
    //                the player whose building is on the flag (0 none)
    //   canvasMarks  set true by the viewer: it draws the flags, and the
    //                DOM flags here are hidden
    //   nextMission  the id of the next mission in play order ('' after
    //                the last; '' outside missions)
    //   missionEnd   { won, text } once a mission ends (text: the
    //                closing message of its win or lose trigger, or a
    //                plain line on a concede), else null
    //   spawned      ids of units and buildings made by mission
    //                triggers (not trained)
    //   conceded     [p, ...] players who conceded, in order (a human
    //                concede or the AI's mop-up concede; @T "conceded
    //                <p> <name>", end line " conceded=2,3"); [] if none
    //   endHow       'stalemate' when the free-for-all stalemate rule
    //                ended the match (end line " stalemate=1"), else ''
    //   campaignDone() true once every mission of the first arc (the
    //                Long Well, missions 1-5) has been won in this
    //                browser (rts.done); arcDone(n) the same for arc n
    //   arcEnd       true in the mission that closes a story arc (set
    //                in MISSIONS: missions 5 and 10), not just
    //                the last one built: its win card closes the arc,
    //                and nextMission (if any) begins the next story
    //   arcName      the story arc of this mission ("Long Well", "Wet
    //                Season"), '' outside the campaign; with arcDone(n)
    //                for the arc-end card's line
    //   moreToCome   '', or in the last built mission of an arc that is
    //                not finished yet a line for the win card: "More of
    //                the Wet Season is coming."
    //   night        null on a day map, else { dawnTick } (sim ticks,
    //                20 a second; 0 = no dawn given). Mission 4: 9600.
    //   aiStyle      the computer players' personalities by player number
    //                (header "pstyle <p> <id> <name>|<text>"): { 2: { id:
    //                'rusher', name: 'Raiders', text: 'They come early
    //                ...' } }. Easy and hard on skirmish and random maps
    //                (the seed picks: rusher, boomer or turtle); {} for
    //                normal and missions. A view can say "Player 2 are
    //                Raiders today" (or the clan's name, playerNames).
    //   aiStyles     what this tab asked for ('' = the default), as set
    //                by &aistyle= or startMatch({ aiStyle })
    //   playerNames  a mission's clan names by player number, from the
    //                header's "pname" lines ({ 2: 'Ash Wind' }); {} if none
    //   civilSides   players that are townsfolk (header "pcivil <p>", map
    //                "player <p> civil"): our units do not attack them on
    //                their own. Mission 7: [3]. [] if none
    //   convoy       null with no scripted convoy, else { ids: [living
    //                members], halted, since, pressOnAt, reason }
    //                (since/pressOnAt are ticks, 0 while moving; reason
    //                is '' then). Mission 4's bearers.
    //   fords        null on a map without fords, else [{ id, x0, y0,
    //                x1, y1, name, flooded, nextTick }]: tile rectangles
    //                (inclusive) that flood at high water; nextTick is
    //                the tick of the next tide change (0 none). Mission 6.
    //   fordsVersion goes up by one on every ford change
    //   zones        null on a map without zones, else [{ id, name, x0,
    //                y0, x1, y1, holder }]: tile rectangles (inclusive)
    //                the view can draw, and who holds each by "when
    //                held"'s rule: 1 us, 2+ that player alone, 0 nobody
    //                (empty, or no soldier there), -1 contested. Said
    //                at the start and when the holder changes (checked
    //                once a second). Mission 9: the Market Stones.
    //   zonesVersion goes up by one on every zone change
    //   mapMod       null, or the twist of a random map that has one
    //                (the daily challenge, or its shared link):
    //                { id, name, text }, e.g. { id: 'squalls', name:
    //                'Squall season', text: 'Dust storms every ...' }
    canvasMarks: false,
    night: null,
    convoy: null,
    fords: null,
    fordsVersion: 0,
    zones: null,
    zonesVersion: 0,
    playerNames: {},
    aiStyle: {},
    aiStyles: aiStyles,
    mopUp: mopUp,     // this tab's mop-up choice (startMatch({ mopUp }))
    civilSides: [],
    mapMod: modInfo(mapSpec),
    endHow: '',
    campaignDone: function () { return arcDone(1); },
    arcDone: arcDone,
    arcEnd: !!(mission && mission.arcEnd),
    arcName: mission && mission.arc ? ARC_NAMES[mission.arc] : '',
    moreToCome: mission && mission.arc && !mission.arcEnd && !MISSIONS.some(function (m, i) {
      return i > MISSIONS.indexOf(mission) && m.arc === mission.arc;
    }) ? 'More of the ' + ARC_NAMES[mission.arc] + ' is coming.' : '',
    nextMission: mission && MISSIONS.indexOf(mission) + 1 < MISSIONS.length ? MISSIONS[MISSIONS.indexOf(mission) + 1].id : '',
    missionEnd: null,
    spawned: [],
    conceded: [],
    ai: aiLevel,     // the AI skill for skirmish and random maps
    ais: aiList.slice(),  // free-for-all: skills of players 2, 3, 4
    players: ffaPlayers(mapSpec),  // 2, or 3-4 in a free-for-all
    events: events,
    post: post,
    replay: replay,
    //   compact(cb)        cb(text): this match as a commands-only replay
    //                      ("RTSC 1", a few KB; what Download saves)
    //   expand(text, cb)   cb(fullText, error): a replay of either kind
    //                      re-run in full ("RTSR 1"); error set (and
    //                      fullText "") if it does not verify
    compact: function (cb) { ask({ type: 'compact' }, cb); },
    expand: function (text, cb) { ask({ type: 'expand', text: String(text) }, cb); },
    // For a title screen (viewer):
    //   startMatch({ kind: 'skirmish' | 'random' | 'tutorial', style,
    //                sym, seed, mission })
    //     a new match, as the Map menu's Start does, without asking.
    //     random: style 'any' | 'basin' | 'canyon' | 'lakes', sym 'any' |
    //     'rot' | 'mirror', seed 0..4294967295 (missing: a random one).
    //     tutorial: mission = an id from tutorials(). ai (skirmish and
    //     random): 'easy' | 'normal' | 'hard' or 1..3, remembered;
    //     missing = as before. mopUp: true | false, remembered (a
    //     beaten opponent concedes; skirmish and random maps only);
    //     missing = as before. Returns false (and does nothing) for a
    //     bad choice.
    //   startMatch({ kind: 'daily', ai }) plays today's map (?map=daily).
    //   dailyMap()   { spec, seed, date } of today's map (local days)
    dailyMap: function () { return dailyMap(); },
    //   startMatch({ kind: 'challenge', ai }) plays the daily challenge
    //     (?map=challenge): today's map with a twist.
    //   dailyChallenge()  { spec, seed, date, mod: { id, name, text } }
    dailyChallenge: function () { return dailyChallenge(); },
    //   testScript(text, fast) test hook: the next match started (after
    //     startMatch's reload) feeds these "tick line" commands for
    //     player 1 at those sim ticks, and with fast runs the clock flat
    //     out (modes_smoke.js plays mission 1 this way).
    testScript: function (text, fast) {
      try {
        sessionStorage.setItem(SCRIPT_KEY, JSON.stringify({ text: String(text), fast: !!fast }));
      } catch (e) { /* no storage */ }
    },
    //   tutorials()  [{ id, title, blurb, done, arc, kind }] in play order; done =
    //     won at least once in this browser (localStorage rts.done); arc =
    //     the story arc (1: missions 1-5, 2: 6-10; 0 for a tutorial); kind as MISSIONS
    startMatch: startMatch,
    tutorials: function () {
      var done = missionsDone();
      return MISSIONS.map(function (m) {
        return { id: m.id, title: m.title, blurb: m.blurb, done: !!done[m.id], arc: m.arc || 0, kind: m.kind || '' };
      });
    }
  };
  window.RTS_LOCAL = api;

  function startGame() {
    gen += 1;
    game = { header: null, ended: false, endLine: null, paused: false, started: false };
    buf = '';
    cur = null;
    // A mission hears which missions were won before (carry-over,
    // SRS-CMP-003): flags won_<id>, recorded in the replay.
    var flags = mission ? Object.keys(missionsDone()).filter(missionOf).map(function (id) {
      return 'won_' + id;
    }).join(',') : '';
    api.flags = flags;
    var ais = ffaPlayers(mapSpec) > 2 ? aiList.slice(0, ffaPlayers(mapSpec) - 1).join(',') : '';
    worker.postMessage({ type: 'start', seed: seed, gen: gen, map: mapSpec, ai: mission ? 0 : aiLevel,
      flags: flags, ais: ais, styles: mission ? '' : aiStyles, mopUp: !mission && mopUp });
    var sc = null;
    try {
      sc = JSON.parse(sessionStorage.getItem(SCRIPT_KEY));
      sessionStorage.removeItem(SCRIPT_KEY);
    } catch (e) { /* none */ }
    if (sc) worker.postMessage({ type: 'script', gen: gen, text: String(sc.text), fast: !!sc.fast });
  }

  function fail(msg) {
    failed = msg;
    if (window.console) console.error('Salvage Basin engine: ' + msg);
    clients.forEach(function (c) { if (c.es.onerror) c.es.onerror({ type: 'error' }); });
    var st = document.getElementById('live-status');
    if (st) st.textContent = 'The game engine failed to load: ' + msg;
  }

  try {
    worker = new Worker('local-worker.js');
  } catch (e) {
    setTimeout(function () { fail(e.message || String(e)); }, 0);
  }
  if (worker) {
    worker.onmessage = function (ev) {
      var m = ev.data;
      if (m.type === 'out') {
        if (m.gen === gen) feed(m.text);
      } else if (m.type === 'engine') {
        api.engine = m.name;
      } else if (m.type === 'replay' || m.type === 'expand') {
        var cb = replayWaiters[m.id];
        delete replayWaiters[m.id];
        if (cb) cb(m.text, m.error || '');
      } else if (m.type === 'error') {
        fail(m.message);
      }
    };
    worker.onerror = function (ev) {
      ev.preventDefault();
      fail(ev.message || 'worker error');
    };
    startGame();
  }

  // ------------------------------------------------- stdout -> events
  // rts_tick() returns what rts_live prints: blocks of lines, a head
  // line ("@K 120") then the body, ended by "@.".
  function feed(text) {
    buf += text;
    var nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      var line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (cur === null) { cur = { head: line, lines: [] }; continue; }
      if (line === '@.') { onBlock(cur); cur = null; continue; }
      cur.lines.push(line);
    }
  }

  var simTick = 0;  // the newest sim tick seen (storm countdown)
  function onBlock(b) {
    var g = game;
    var parts = b.head.split(' ');
    var tag = parts[0], tickStr = parts[1];
    var tick = +tickStr;
    var text = b.lines.join('\n');
    var i, c;
    if (tag === '@H') {
      g.header = text;
      // Mission clan names (header "pname <p> <text>", map "player <p>
      // name"): { 2: 'Ash Wind', 3: 'Rust Gate' }; {} on other maps.
      api.playerNames = {};
      api.civilSides = [];
      api.aiStyle = {};
      text.split('\n').forEach(function (l) {
        var pm = /^pname (\d+) (.+)$/.exec(l);
        if (pm) api.playerNames[+pm[1]] = pm[2];
        var ps = /^pstyle (\d+) (\w+) ([^|]*)\|(.*)$/.exec(l);
        if (ps) api.aiStyle[+ps[1]] = { id: ps[2], name: ps[3], text: ps[4] };
        var pc = /^pcivil (\d+)$/.exec(l);
        if (pc) api.civilSides.push(+pc[1]);
      });
      if (urlNotice || aiNotice) {
        var note = ((urlNotice ? urlNotice + mapLabel(mapSpec) + ' instead. ' : '') + aiNotice).trim();
        urlNotice = aiNotice = '';
        api.urlNotice = note;
        setTimeout(function () {
          if (window.RtsViewer && RtsViewer.toast) RtsViewer.toast(note, 'info', 12000);
        }, 500);
      }
      return;
    }
    if (tick >= 0 && (tag === '@D' || tag === '@K' || tag === '@T')) simTick = Math.max(simTick, tick);
    if (tag === '@T') { story(b.lines, tick); return; }
    if (tag === '@P') {
      g.paused = tickStr === '1';
      for (i = 0; i < clients.length; i++) {
        if (clients[i].ready) sse(clients[i], g.paused ? 'paused' : 'running', 'clock');
      }
      return;
    }
    if (tag === '@V') {
      for (i = 0; i < clients.length; i++) if (clients[i].ready) sse(clients[i], text, 'note');
      return;
    }
    // The end is recorded (api.missionEnd and the rest) before the
    // viewers hear @E, so they can read it at once (Boomhauer).
    if (tag === '@E') {
      g.ended = true;
      // Bill CHECK 2-6: no storm countdown over the end card.
      if (stormEl) { stormEl.chip.hidden = true; clearInterval(stormTimer); }
      stormState = { phase: 'off', untilTick: 0 };
      api.storm = 'off';
      api.endHow = / stalemate=1/.test(text) ? 'stalemate' : '';
      var ce = / conceded=([\d,]+)/.exec(text);
      if (ce) ce[1].split(',').forEach(function (v) { noteConceded(+v); });
      g.endLine = text;
      // The mission's own last words, for the end card: the message its
      // win or lose trigger gave as it ended. An end with no such words
      // (a concede, say) gets a plain line, never an older briefing.
      if (mission) {
        var won = / winner=1 /.test(text), et = /end tick=(\d+)/.exec(text);
        var fresh = lastMsg && et && lastMsgTick >= +et[1] - 2;
        api.missionEnd = { won: won, text: fresh ? lastMsg : won ? 'Mission complete.' :
          'Mission failed. Try again, or go back to the title for another mission.' };
      }
      // A mission won by player 1 is remembered (SRS-CMP-002).
      if (mission && / winner=1 /.test(text)) {
        var done = missionsDone();
        done[mission.id] = 1;
        try { localStorage.setItem(DONE_KEY, JSON.stringify(done)); } catch (e) { /* no storage */ }
      }
    }
    for (i = 0; i < clients.length; i++) {
      c = clients[i];
      if (tag === '@K' && !c.ready && g.header) {
        sse(c, g.header + '\n' + text);
        if (g.paused) sse(c, 'paused', 'clock');
        c.ready = true;
        c.lastTick = tick;
        if (!g.started) { g.started = true; toSim('go'); }  // the clock starts with the first viewer
      } else if (tag === '@D' && c.ready && tick > c.lastTick) {
        sse(c, text);
        c.lastTick = tick;
      } else if (tag === '@E' && c.ready) {
        sse(c, text);
      }
    }
  }

  // One server-sent event. As in a browser's EventSource, an event
  // with empty data is not delivered.
  function sse(c, text, event) {
    if (text === '' || c.closed) return;
    var ev = { type: event || 'message', data: text };
    var es = c.es;
    if (!event && es.onmessage) es.onmessage(ev);
    (es.listeners[ev.type] || []).slice().forEach(function (fn) { fn.call(es, ev); });
  }

  function toSim(line) {
    if (!worker || !game || game.ended) return;
    api.sent.push(line);
    if (api.sent.length > 200) api.sent.shift();
    worker.postMessage({ type: 'input', line: line, gen: gen });
  }

  // The 'events' stream (new EventSource('events') in server mode).
  function events() {
    var c = { ready: false, lastTick: -1, closed: false, es: null };
    var es = {
      readyState: 1, url: 'events', onmessage: null, onerror: null, onopen: null,
      listeners: {},
      addEventListener: function (type, fn) {
        (this.listeners[type] = this.listeners[type] || []).push(fn);
      },
      removeEventListener: function (type, fn) {
        var l = this.listeners[type] || [];
        var k = l.indexOf(fn);
        if (k >= 0) l.splice(k, 1);
      },
      close: function () {
        this.readyState = 2;
        c.closed = true;
        var k = clients.indexOf(c);
        if (k >= 0) clients.splice(k, 1);
      }
    };
    c.es = es;
    clients.push(c);
    // The caller sets its handlers after this returns.
    setTimeout(function () {
      if (failed) { if (es.onerror) es.onerror({ type: 'error' }); return; }
      if (game && game.ended && game.endLine) sse(c, '# this match is over; press New match');
    }, 0);
    toSim('full');
    return es;
  }

  // --------------------------------------------------------- commands
  var TYPES = { move: 0, stop: 1, gather: 2, attack: 3, build: 4, train: 5, rally: 6, concede: 7, attackmove: 8, trade: 9 };
  function int(v, lo, hi) {
    var n = Number(v);
    if (!(Math.floor(n) === n && isFinite(n)) || n < lo || n > hi) throw new Error('bad number ' + v);
    return n;
  }
  function cmdLine(j) {
    if (!Object.prototype.hasOwnProperty.call(TYPES, j.type)) throw new Error('bad type');
    var units = Array.isArray(j.units) ? j.units.slice(0, 500).map(function (u) { return int(u, 1, 0xffffffff); }) : [];
    return ['cmd', TYPES[j.type], units.length ? units.join(',') : '-',
      int(j.x || 0, -100000, 100000), int(j.y || 0, -100000, 100000),
      int(j.target || 0, 0, 0xffffffff), int(j.kind || 0, 0, 0xffff), j.queue ? 1 : 0].join(' ');
  }

  // post(path, body, done) as in viewer.js; done(status) like the XHR.
  function post(path, body, done) {
    if (typeof body === 'function') { done = body; body = null; }
    var status = 204;
    try {
      if (path === 'cmd') {
        // The same JSON round trip the server does (and the same 400s).
        toSim(cmdLine(JSON.parse(body ? JSON.stringify(body) : '')));
      } else if (path === 'pause' || path === 'go') {
        toSim(path);
      } else if (path === 'new') {
        newMatchReload = true;  // viewer.js reloads next: no leave warning
        seed += 1;
        api.seed = seed;
        // A shared ?map= link was for one match: New match follows the
        // player's own choice again.
        mapSpec = mission ? 'maps/' + mission.id + '.txt' : specFor(choice, seed);
        api.map = mapSpec;
        dropUrlMap();
        try { sessionStorage.setItem(SEED_KEY, String(seed)); } catch (e) { /* no storage */ }
        clients.forEach(function (c) { c.closed = true; });
        clients = [];
        if (worker) startGame();
      } else {
        status = 404;
      }
    } catch (e) {
      status = 400;
    }
    setTimeout(function () { if (done) done(status); }, 0);
  }

  // ------------------------------------------------- scenario story
  // @T blocks (tools/rts_live.cpp): mission title, messages, objectives
  // and map markers, drawn here as an overlay of our own over the map
  // (no viewer.js change; colours from viewer.css). Texts may name kinds
  // and resources as {key}: the header's display names replace them.
  var storyEl = null, objs = [], marks = {}, msgs = [], storyTitle = '';
  var seenMarks = {}, lastMsg = '', lastMsgTick = -1;
  // The engine's line after "conceded <p>" is its concede message: shown
  // for another player's concede, never for our own, and never taken as
  // a mission's last words for the end card.
  var concedeMsg = 0;
  // A new map flag: glide the camera to it (Bill, CHECK 6: the second
  // flag of tutorial 1 was off screen before panning is taught).
  // The first flag of a mission (said in its first two seconds) frames
  // the HQ and the flag together instead, zoomed out if need be so the
  // flag sits at least three tiles inside the view (Bill CHECK 22: the
  // tutorial 2 spring opened on the top edge, where a click on it
  // scrolled the view away).
  function glideTo(x, y) {
    if (!window.RtsViewer || !RtsViewer.camera || !RtsViewer.state) return;
    var st = RtsViewer.state(), c0 = st.cam, t0 = 0;
    if (!c0) return;
    // Every flag: Boomhauer's frameFlag shows the flag and our units,
    // clear of the boxes (false in tilt view: glide as before).
    if (RtsViewer.frameFlag && RtsViewer.frameFlag(x, y)) return;
    var tx = x + 0.5, ty = y + 0.5, z1 = c0.zoom;
    var home = simTick <= 40 ? homeTile(st.rep) : null;
    var cv = document.getElementById('map'), r = cv && cv.getBoundingClientRect();
    if (home && r && r.width > 0 && c0.tile > 0) {
      tx = (tx + home.x) / 2;
      ty = (ty + home.y) / 2;
      var need = Math.max((Math.abs(x + 0.5 - tx) + 3) / (r.width / 2),
        (Math.abs(y + 0.5 - ty) + 3) / (r.height / 2));  // tiles per CSS px
      if (need * c0.tile > 1) z1 = Math.max(1, c0.zoom / (need * c0.tile));
    }
    var step = function (now) {
      if (!t0) t0 = now;
      var k = Math.min(1, (now - t0) / 900), e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      RtsViewer.camera({ x: c0.cx + (tx - c0.cx) * e, y: c0.cy + (ty - c0.cy) * e,
        zoom: c0.zoom + (z1 - c0.zoom) * e });
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  // Player 1's HQ (the first building that trains workers), in tiles.
  // Whose flag: the owner of the building standing on (or next to) the
  // flag's tile, so a clan's hall flag can wear the clan's colour; 0 if
  // none (a spring, a road stop) or the view is not up yet.
  function markOwner(x, y) {
    var st = window.RtsViewer && RtsViewer.state ? RtsViewer.state() : null, rep = st && st.rep;
    if (!rep || !rep.frames || !rep.frames.length) return 0;
    var fr = rep.frames[rep.frames.length - 1], own = 0, best = 9;
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (!k || k.cat !== 'b' || e.owner < 1) return;
      var dx = e.x / 256 - (x + 0.5), dy = e.y / 256 - (y + 0.5), d = dx * dx + dy * dy;
      if (d < best) { best = d; own = e.owner; }
    });
    return own;
  }
  function homeTile(rep) {
    if (!rep || !rep.frames || !rep.frames.length) return null;
    var fr = rep.frames[rep.frames.length - 1], home = null;
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (!home && e.owner === 1 && k && k.cat === 'b' && (k.trains || []).some(function (i) {
        return rep.kinds[i] && rep.kinds[i].carry > 0;
      })) home = e;
    });
    if (home) return { x: home.x / 256, y: home.y / 256 };
    // No hall (mission 4's caravan): the middle of player 1's units.
    var sx = 0, sy = 0, n = 0;
    fr.ents.forEach(function (e) {
      var k = rep.kinds[e.kind];
      if (e.owner === 1 && k && k.cat === 'u') { sx += e.x; sy += e.y; ++n; }
    });
    return n ? { x: sx / n / 256, y: sy / n / 256 } : null;
  }
  // The viewer's panel look (viewer.css :root variables; fallbacks for
  // an older stylesheet): brushed metal over a dark gradient.
  var PANEL_CSS = 'background:var(--grain,none),linear-gradient(rgba(58,46,36,.95),rgba(28,21,16,.95));' +
    'border:1px solid #6b5a47;border-radius:4px;' +
    'box-shadow:0 4px 14px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,235,205,.1);' +
    'color:var(--ink,#eee);font:14px/1.35 var(--font,sans-serif);';
  var HEAD_CSS = 'font-size:11px;text-transform:uppercase;letter-spacing:.16em;' +
    'color:var(--accent,#e0a458);font-weight:bold;';
  function displayName(key) {
    var re = new RegExp('(^|\\n)name ' + key.replace(/[^\w]/g, '') + ' ([^\\n]*)');
    var m = game && game.header ? re.exec(game.header) : null;
    return m ? m[2] : key;
  }
  function storyText(s) {
    return String(s).replace(/\{(\w+)\}/g, function (_, k) { return displayName(k); });
  }
  function el(tag, css, text) {
    var e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function storyRoot() {
    if (storyEl) return storyEl;
    var stage = document.getElementById('stage');
    if (!stage) return null;
    var box = PANEL_CSS;
    storyEl = {
      obj: el('div', 'position:absolute;left:10px;top:10px;max-width:320px;padding:8px 10px;' +
        'z-index:20;pointer-events:none;' + box + 'border-left:4px solid var(--accent,#e0a458);'),
      log: el('div', 'position:absolute;left:50%;bottom:14px;transform:translateX(-50%);' +
        'width:min(640px,80%);z-index:20;pointer-events:none;'),
      banner: el('div', 'position:absolute;left:50%;top:38%;transform:translate(-50%,-50%);' +
        'padding:14px 26px;z-index:21;pointer-events:none;transition:opacity .7s;' + box +
        'font-size:22px;font-weight:bold;color:var(--accent,#e0a458);letter-spacing:.04em;'),
      marks: el('div', 'position:fixed;left:0;top:0;width:0;height:0;z-index:15;pointer-events:none')
    };
    storyEl.obj.id = 'story-objectives';
    storyEl.log.id = 'story-log';
    storyEl.banner.id = 'story-banner';
    storyEl.obj.hidden = storyEl.banner.hidden = true;
    storyEl.box = box;
    stage.appendChild(storyEl.obj);
    stage.appendChild(storyEl.log);
    stage.appendChild(storyEl.banner);
    document.body.appendChild(storyEl.marks);
    requestAnimationFrame(placeMarks);
    return storyEl;
  }
  // "{until <s>}" in an objective's text shows the time left to match
  // time <s> ("(5:12 left)"), counted in sim ticks so a pause stops it;
  // gone once the objective is done or failed (Bill CHECK 13: mission
  // 2's eight-minute hold showed no clock).
  var untilTimer = 0;
  // "{in <s>}" reads "in 4:00" while live, else "at 6:30" (the match
  // time it comes), for text such as "floods {in 510}" (Bill round 5).
  function untilText(text, live) {
    var mmss = function (t) { return Math.floor(t / 60) + ':' + ('0' + t % 60).slice(-2); };
    return String(text).replace(/\s*\{until (\d+)\}/g, function (_, s) {
      if (!live) return '';
      var left = Math.max(0, Math.ceil((+s * 20 - simTick) / 20));
      return ' (' + mmss(left) + ' left)';
    }).replace(/\{in (\d+)\}/g, function (_, s) {
      if (!live) return 'at ' + mmss(+s);
      return 'in ' + mmss(Math.max(0, Math.ceil((+s * 20 - simTick) / 20)));
    });
  }
  function drawObjectives() {
    var r = storyRoot();
    if (!r) return;
    var clock = objs.some(function (o) { return o.state === 0 && /\{(until|in) \d+\}/.test(o.text); });
    if (clock && !untilTimer) untilTimer = setInterval(drawObjectives, 1000);
    if (!clock && untilTimer) { clearInterval(untilTimer); untilTimer = 0; }
    r.obj.textContent = '';
    r.obj.hidden = !objs.length;
    r.obj.appendChild(el('div', HEAD_CSS + 'margin-bottom:4px', storyTitle || 'Objectives'));
    objs.forEach(function (o) {
      var mark = o.state === 1 ? '✔ ' : o.state === 2 ? '✘ ' : '▸ ';
      r.obj.appendChild(el('div', o.state === 1 ? 'opacity:.6;text-decoration:line-through' :
        o.state === 2 ? 'color:var(--rust,#b8623a)' : '', mark + storyText(untilText(o.text, o.state === 0))));
    });
  }
  function addMessage(text) {
    var r = storyRoot();
    if (!r) return;
    var m = el('div', 'margin-top:6px;padding:7px 12px;transition:opacity .8s;' + r.box,
      storyText(text));
    r.log.appendChild(m);
    msgs.push(m);
    while (msgs.length > 3) msgs.shift().remove();
    // Long enough to read: about 4 words a second, at least 9 s.
    var ms = Math.max(9000, String(text).split(/\s+/).length * 260);
    setTimeout(function () { m.style.opacity = '0'; }, ms);
    setTimeout(function () {
      m.remove();
      var k = msgs.indexOf(m);
      if (k >= 0) msgs.splice(k, 1);
    }, ms + 900);
  }
  function showBanner(text) {
    var r = storyRoot();
    if (!r) return;
    r.banner.textContent = text;
    r.banner.hidden = false;
    r.banner.style.opacity = '1';
    setTimeout(function () { r.banner.style.opacity = '0'; }, 4500);
    setTimeout(function () { r.banner.hidden = true; }, 5300);
  }
  function placeMarks() {
    requestAnimationFrame(placeMarks);
    if (!storyEl || !window.RtsViewer) return;
    var cv = document.getElementById('map');
    var cr = cv ? cv.getBoundingClientRect() : null;
    Object.keys(marks).forEach(function (id) {
      var m = marks[id], p = RtsViewer.toPage(m.x * 256 + 128, m.y * 256 + 128);
      var inside = cr && p.x >= cr.left && p.x <= cr.right && p.y >= cr.top && p.y <= cr.bottom;
      m.el.hidden = !inside || !!api.canvasMarks;
      m.el.style.left = (p.x - window.scrollX) + 'px';
      m.el.style.top = (p.y - window.scrollY) + 'px';
    });
  }
  // Dust storms (@T "storm warn|on <s>", "storm off"): a countdown chip
  // at the top of the map and messages. The look of the storm itself is
  // the viewer's (it reads RTS_LOCAL.storm); the sim cuts sight and speed.
  var stormEl = null, stormState = { phase: 'off', untilTick: 0 }, stormTimer = 0;
  function stormView(phase, secs) {
    var stage = document.getElementById('stage');
    if (!stage) return;
    if (!stormEl) {
      stormEl = {
        chip: el('div', 'position:absolute;left:50%;top:10px;transform:translateX(-50%);' +
          'padding:5px 14px;z-index:20;pointer-events:none;' + PANEL_CSS +
          'font-weight:bold;color:var(--accent,#e0a458);border-color:var(--brass,#b08d57)')
      };
      stormEl.chip.id = 'storm-chip';
      stormEl.chip.hidden = true;
      stage.appendChild(stormEl.chip);
    }
    // Counted in sim ticks, so a paused match stops the countdown.
    stormState = { phase: phase, untilTick: simTick + secs * 20 };
    api.storm = phase;
    if (phase === 'warn') addMessage('Dust storm coming in ' + secs + ' seconds! Sight will drop to a few tiles and everyone moves slower.');
    else if (phase === 'on') addMessage('Dust storm! You can barely see. It passes in about ' + secs + ' seconds.');
    else if (phase === 'off' && secs >= 0) addMessage('The dust storm has passed.');
    clearInterval(stormTimer);
    var tickChip = function () {
      var s = Math.max(0, Math.ceil((stormState.untilTick - simTick) / 20));
      if (stormState.phase === 'off') { stormEl.chip.hidden = true; clearInterval(stormTimer); return; }
      stormEl.chip.hidden = false;
      stormEl.chip.textContent = (stormState.phase === 'warn' ? 'Dust storm in ' : 'Dust storm: ') + s + ' s';
    };
    tickChip();
    stormTimer = setInterval(tickChip, 500);
  }

  // A player gave up (@T "conceded <p>" or the end line): listed once.
  function noteConceded(p) {
    if (p > 0 && api.conceded.indexOf(p) < 0) api.conceded.push(p);
  }

  function story(lines, tick) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { story(lines, tick); });
      return;
    }
    concedeMsg = 0;  // a "conceded" line in a reset block has no message after it
    if (tick >= 0) simTick = Math.max(simTick, tick);
    if (!storyRoot()) return;
    // A mission: the skirmish goal box does not apply.
    var hideGoal = function () {
      var goal = document.getElementById('goal');
      if (goal) goal.hidden = true;
    };
    lines.forEach(function (l) {
      var sp = l.indexOf(' '), tag = sp < 0 ? l : l.slice(0, sp), rest = sp < 0 ? '' : l.slice(sp + 1);
      var f = rest.split(' ');
      if (tag === 'night') {
        api.night = { dawnTick: +((rest.match(/dawn=(\d+)/) || [])[1] || 0) };
      } else if (tag === 'convoy') {
        var cv = api.convoy || (api.convoy = { ids: [], halted: false, since: 0, pressOnAt: 0, reason: '' });
        if (f[0] === 'ids') {
          cv.ids = (f[1] || '').split(',').filter(Boolean).map(Number);
        } else if (f[0] === 'halted') {
          var mh = rest.match(/^halted since=(\d+) press=(\d+) ?(.*)$/) || [];
          cv.halted = true;
          cv.since = +mh[1] || 0;
          cv.pressOnAt = +mh[2] || 0;
          cv.reason = mh[3] || '';
        } else if (f[0] === 'moving') {
          cv.halted = false;
          cv.since = cv.pressOnAt = 0;
          cv.reason = '';
        }
      } else if (tag === 'flood') {
        // "flood <id> <0|1> <x0> <y0> <x1> <y1> next=<tick> <name>"
        var mf = rest.match(/^(\S+) ([01]) (\d+) (\d+) (\d+) (\d+) next=(\d+) ?(.*)$/);
        if (mf) {
          var fd = { id: mf[1], x0: +mf[3], y0: +mf[4], x1: +mf[5], y1: +mf[6], name: mf[8],
            flooded: mf[2] === '1', nextTick: +mf[7] };
          var list = api.fords || (api.fords = []), at = -1;
          list.forEach(function (o, i) { if (o.id === fd.id) at = i; });
          if (at < 0) list.push(fd); else list[at] = fd;
          api.fordsVersion++;
        }
      } else if (tag === 'zone') {
        // "zone <id> <holder> <x0> <y0> <x1> <y1> <name>": holder 0 nobody,
        // -1 contested, else the player who holds it alone (1 = us).
        var mz = rest.match(/^(\S+) (-?\d+) (\d+) (\d+) (\d+) (\d+) ?(.*)$/);
        if (mz) {
          var zn = { id: mz[1], name: mz[7], x0: +mz[3], y0: +mz[4], x1: +mz[5], y1: +mz[6],
            holder: +mz[2] };
          var zl = api.zones || (api.zones = []), zat = -1;
          zl.forEach(function (o, i) { if (o.id === zn.id) zat = i; });
          if (zat < 0) zl.push(zn); else zl[zat] = zn;
          api.zonesVersion++;
        }
      } else if (tag === 'conceded') {
        // "conceded <p> <name>" (round 6, Bill): a player gave up.
        noteConceded(+f[0]);
        concedeMsg = +f[0] || 0;
      } else if (tag === 'reset') {
        objs = [];
        api.night = api.convoy = api.fords = api.zones = null;  // the full block says them again
        Object.keys(marks).forEach(function (id) { marks[id].el.remove(); });
        marks = {};
        if (stormEl && stormState.phase !== 'off') stormView('off', -1);
      } else if (tag === 'spawn') {
        // Units a trigger made (not trained): ids for the end card.
        f[0].split(',').forEach(function (id) { if (id) api.spawned.push(+id); });
      } else if (tag === 'storm') {
        stormView(f[0], +f[1] || 0);
      } else if (tag === 'title') {
        hideGoal();
        if (storyTitle !== rest) showBanner(rest);
        storyTitle = rest;
        api.storyTitle = rest;
      } else if (tag === 'msg' && concedeMsg) {
        if (concedeMsg !== 1) { addMessage(rest); api.storyLog.push(storyText(rest)); }
        concedeMsg = 0;
      } else if (tag === 'msg') {
        addMessage(rest);
        api.storyLog.push(storyText(rest));
        lastMsg = storyText(rest);
        lastMsgTick = tick >= 0 ? tick : simTick;
      } else if (tag === 'obj') {
        hideGoal();
        var o = { id: f[0], state: +f[1], text: f.slice(2).join(' ') }, found = false;
        objs.forEach(function (x, i) { if (x.id === o.id) { objs[i] = o; found = true; } });
        if (!found) objs.push(o);
      } else if (tag === 'mark') {
        if (marks[f[0]]) marks[f[0]].el.remove();
        var me = el('div', 'position:fixed;transform:translate(-50%,-100%);text-align:center;' +
          'white-space:nowrap;font:bold 13px var(--font,sans-serif);color:var(--accent,#e0a458);' +
          'text-shadow:0 0 3px #000,0 0 3px #000');
        me.className = 'story-mark';
        me.appendChild(el('div', '', storyText(f.slice(3).join(' '))));
        me.appendChild(el('div', 'font-size:22px;line-height:1', '⚑'));
        storyEl.marks.appendChild(me);
        if (!seenMarks[f[0]]) { seenMarks[f[0]] = true; glideTo(+f[1], +f[2]); }
        marks[f[0]] = { x: +f[1], y: +f[2], text: storyText(f.slice(3).join(' ')), el: me };
      } else if (tag === 'unmark') {
        if (marks[f[0]]) { marks[f[0]].el.remove(); delete marks[f[0]]; }
      }
    });
    api.objectives = objs.map(function (o) { return { id: o.id, state: o.state, text: storyText(untilText(o.text, false)) }; });
    api.marks = Object.keys(marks).map(function (id) {
      var mk = { id: id, x: marks[id].x, y: marks[id].y, text: marks[id].text };
      // Looked up when read (the first flags come before the first frame).
      Object.defineProperty(mk, 'owner', { enumerable: true,
        get: function () { return markOwner(mk.x, mk.y); } });
      return mk;
    });
    drawObjectives();
  }

  // The replay so far (rts_replay()); cb(text).
  function replay(cb) { ask({ type: 'replay' }, cb); }
  // One request to the worker with an answer: cb(text, error).
  function ask(msg, cb) {
    if (!worker) { cb('', 'no engine'); return; }
    var id = replayNext++;
    replayWaiters[id] = cb;
    msg.id = id;
    worker.postMessage(msg);
  }

  // Saves the match so far (Peggy's review, 12-11: both kinds). Full
  // (RTSR, every frame, a few MB) opens in any later version of the
  // game; small (RTSC, the commands, a few KB) only in a version whose
  // sim re-runs it the same way, since the Replays page expands it by
  // re-running it. The button opens a two-choice menu.
  function downloadFull() { replay(save('.rtsr')); }
  function downloadSmall() {
    ask({ type: 'compact' }, function (text) {
      if (!text) { downloadFull(); return; }  // no compact (stand-in engine)
      save('.rtsc')(text);
    });
  }
  function download(ev) {
    var old = document.getElementById('download-menu');
    if (old) { old.remove(); return; }
    var btn = ev && ev.currentTarget, r = btn ? btn.getBoundingClientRect() : { left: 8, bottom: 40 };
    var m = el('div', 'position:fixed;z-index:60;left:' + Math.round(r.left) + 'px;top:' +
      Math.round(r.bottom + 4) + 'px;background:#1d1a17;color:#eee;border:1px solid #6b5a44;' +
      'border-radius:6px;padding:8px;font:13px var(--font,sans-serif);max-width:300px');
    m.id = 'download-menu';
    var pick = function (id, label, hint, fn) {
      var b = el('button', 'display:block;width:100%;text-align:left;margin:2px 0', '');
      b.id = id;
      b.appendChild(el('b', '', label));
      b.appendChild(el('div', 'font-size:11px;opacity:.8', hint));
      b.onclick = function () { m.remove(); fn(); };
      m.appendChild(b);
    };
    pick('download-full', 'Full replay (.rtsr)', 'A few MB. Opens in any later version of the game.', downloadFull);
    pick('download-small', 'Small replay (.rtsc)', 'A few KB. Opens only in this version of the game.', downloadSmall);
    document.body.appendChild(m);
  }
  function save(ext) {
    return function (text) {
      if (!text) return;
      var blob = new Blob([text], { type: 'application/octet-stream' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      // "maps/campaign_8.txt" -> "salvage-basin-campaign_8.rtsc" (Bill
      // round 6: the ".txt" came out as "-txt").
      a.download = 'salvage-basin-' + (mapSpec ? mapSpec.replace(/^maps\//, '').replace(/\.txt$/, '')
        .replace(/[:.]/g, '-') : 'seed-' + seed) + ext;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 10000);
    };
  }

  // The match lives in this page, so leaving or reloading ends it. Ask
  // first while a match is running (not after it ends, and not for the
  // reload that New match does). Browsers show their own wording.
  var newMatchReload = false;
  window.addEventListener('beforeunload', function (e) {
    if (newMatchReload || !game || !game.started || game.ended) return;
    e.preventDefault();
    e.returnValue = '';
  });

  // Extra top-bar items, after viewer.js has added its own.
  document.addEventListener('DOMContentLoaded', function () {
    var top = document.getElementById('top');
    if (!top) return;
    var b = document.createElement('button');
    b.id = 'download-replay';
    b.textContent = 'Download replay';
    b.title = 'Save this match so far as a replay file, full or small (open it on the Replays page)';
    b.onclick = download;
    top.appendChild(b);
    var a = document.createElement('a');
    a.id = 'replays-link';
    a.href = 'replays.html';
    a.target = '_blank';  // a new tab, so this match keeps running
    a.rel = 'noopener';
    a.textContent = 'Replays';
    a.title = 'Watch sample matches, or open a downloaded replay';
    top.appendChild(a);
    var mb = document.createElement('button');
    mb.id = 'map-button';
    mb.textContent = 'Map: ' + mapLabel(mapSpec);
    // The full label as a tooltip too (the viewer may cut the text short).
    mb.title = mb.textContent + '. Click to choose another map, mission or opponent.';
    mb.onclick = openMapMenu;
    top.appendChild(mb);
  });

  // A new match on a chosen map or mission (see api.startMatch). Reloads
  // the page, as New match does, without asking.
  function startMatch(c) {
    c = c || {};
    var kind = c.kind, s = c.seed;
    if (s === undefined || s === null || s === '') s = Math.floor(Math.random() * 1000000);
    s = Number(s);
    if (!(Math.floor(s) === s && s >= 0 && s < 4294967296)) return false;
    var lv = c.ai === undefined || c.ai === null ? aiLevel :
      ({ easy: 1, normal: 2, hard: 3 })[c.ai] || +c.ai;
    if (!AI_NAMES[lv]) return false;
    var ais = (c.ais || [lv, aiList[1], aiList[2]]).map(function (v) {
      return ({ easy: 1, normal: 2, hard: 3 })[v] || +v;
    });
    while (ais.length < 3) ais.push(lv);
    if (!ais.slice(0, 3).every(function (v) { return AI_NAMES[v]; })) return false;
    var players = c.players === undefined ? 2 : +c.players;
    if (players !== 2 && players !== 3 && players !== 4) return false;
    var ast = c.aiStyle === undefined || c.aiStyle === null ? '' :
      Array.isArray(c.aiStyle) ? c.aiStyle.join(',') : String(c.aiStyle);
    if (ast && !aiStyleOk(ast)) return false;
    if (kind === 'daily' || kind === 'challenge') {
      // A link, so the address bar shows what to share.
      try {
        localStorage.setItem(AI_KEY, String(lv));
        sessionStorage.removeItem(MISSION_KEY);
        if (ast) sessionStorage.setItem(AISTYLE_KEY, ast); else sessionStorage.removeItem(AISTYLE_KEY);
        if (c.mopUp !== undefined && c.mopUp !== null) localStorage.setItem(MOPUP_KEY, c.mopUp ? '1' : '0');
      } catch (e) { /* no storage */ }
      newMatchReload = true;
      location.href = location.pathname + '?map=' + (kind === 'daily' ? 'daily' : 'challenge') + location.hash;
      return true;
    } else if (kind === 'tutorial') {
      if (!missionOf(c.mission)) return false;
    } else if (kind === 'random') {
      var style = c.style || 'any', sym = c.sym || 'any';
      if (style !== 'any' && STYLES.indexOf(style) < 0) return false;
      if (sym !== 'any' && sym !== 'rot' && sym !== 'mirror') return false;
      choice = { kind: 'random', style: style, sym: sym, players: players };
    } else if (kind === 'skirmish') {
      choice = { kind: 'skirmish', style: choice.style, sym: choice.sym, players: choice.players };
    } else {
      return false;
    }
    try {
      if (ast) sessionStorage.setItem(AISTYLE_KEY, ast);
      else sessionStorage.removeItem(AISTYLE_KEY);
      if (c.mopUp !== undefined && c.mopUp !== null) localStorage.setItem(MOPUP_KEY, c.mopUp ? '1' : '0');
      if (kind === 'tutorial') {
        sessionStorage.setItem(MISSION_KEY, c.mission);
      } else {
        sessionStorage.removeItem(MISSION_KEY);
        localStorage.setItem(MAP_KEY, JSON.stringify(choice));
        localStorage.setItem(AI_KEY, String(lv));
        localStorage.setItem(AI_LIST_KEY, [lv, ais[1], ais[2]].join(','));
      }
      // A mission takes a seed only when asked for one (tests); else
      // the next seed, as New match does.
      var given = c.seed !== undefined && c.seed !== null && c.seed !== '';
      sessionStorage.setItem(SEED_KEY, String(kind === 'random' || given ? s : seed + 1));
    } catch (e) { /* no storage: the default map */ }
    dropUrlMap();
    newMatchReload = true;
    location.reload();
    return true;
  }

  function dropUrlMap() {
    if (!/[?&](map|ai|aistyle)=/.test(location.search)) return;
    try {
      var q = location.search.replace(/([?&])map=[^&#]*&?/, '$1').replace(/([?&])ai=[^&#]*&?/, '$1')
        .replace(/([?&])aistyle=[^&#]*&?/, '$1').replace(/[?&]$/, '');
      history.replaceState(null, '', location.pathname + q + location.hash);
    } catch (e) { /* old browser: the link keeps its map */ }
  }

  // The Map menu: a small panel of its own (inline styles, so the
  // viewer's stylesheet is not touched). Start = a new match on the
  // chosen map, by the same reload New match does.
  function openMapMenu() {
    var old = document.getElementById('map-menu');
    if (old) { old.remove(); return; }
    var p = document.createElement('div');
    p.id = 'map-menu';
    p.setAttribute('role', 'dialog');
    p.style.cssText = 'position:fixed;top:48px;right:12px;z-index:50;padding:12px 14px;' +
      'width:300px;' + PANEL_CSS;
    var opt = function (v, t, cur) {
      return '<option value="' + v + '"' + (v === cur ? ' selected' : '') + '>' + t + '</option>';
    };
    var cur = /^random:(\w+):(\d+):(\w+)(?::\w+)?$/.exec(mapSpec || '');
    // A random map opened from a link shows its own style and layout;
    // otherwise the player's remembered choice (which may be "Any").
    var fromLink = cur && urlMap !== undefined;
    var curStyle = fromLink ? cur[1] : choice.style;
    var curSym = fromLink && !/^ffa/.test(cur[3]) ? cur[3] : choice.sym;
    var curPlayers = String(cur ? ffaPlayers(mapSpec) : choice.players || 2);
    var aiSel = function (id, label, v, color) {
      return '<label id="' + id + '-row" style="display:block;margin:2px 0">' +
        '<span style="display:inline-block;width:10px;height:10px;margin-right:6px;' +
        'background:var(' + color + ')"></span>' + label + ' <select id="' + id + '">' +
        opt('1', 'Easy', String(v)) + opt('2', 'Normal', String(v)) + opt('3', 'Hard', String(v)) +
        '</select></label>';
    };
    p.innerHTML =
      '<div style="' + HEAD_CSS + 'margin-bottom:8px">Choose a map</div>' +
      '<label style="display:block;margin:4px 0"><input type="radio" name="mm-kind" value="random"' +
      (!mission && mapSpec !== dailyMap().spec && mapSpec !== dailyChallenge().spec &&
        (mapSpec || choice.kind === 'random') ? ' checked' : '') +
      '> Random map: a new one every match</label>' +
      '<div style="margin:2px 0 8px 22px">' +
      '<label>Style <select id="mm-style">' + opt('any', 'Any', curStyle) +
      opt('basin', 'Open basin', curStyle) + opt('canyon', 'Canyon', curStyle) +
      opt('lakes', 'Dry lakes', curStyle) + '</select></label><br>' +
      '<label>Players <select id="mm-players">' + opt('2', '2: you and one rival', curPlayers) +
      opt('3', '3: free-for-all', curPlayers) + opt('4', '4: free-for-all', curPlayers) +
      '</select></label><br>' +
      '<label id="mm-sym-row">Layout <select id="mm-sym">' + opt('any', 'Any', curSym) +
      opt('rot', 'Corners (rotated)', curSym) + opt('mirror', 'Sides (mirrored)', curSym) +
      '</select></label><br>' +
      '<label>Map seed <input id="mm-seed" type="text" inputmode="numeric" size="10" value="' +
      (cur ? cur[2] : seed + 1) + '"></label> <button id="mm-roll" title="A new random seed">Roll</button>' +
      '<div style="font-size:12px;opacity:.75;margin-top:2px">The same seed and style always make ' +
      'the same map: share it with a friend.</div></div>' +
      '<label style="display:block;margin:4px 0"><input type="radio" name="mm-kind" value="daily"' +
      (mapSpec === dailyMap().spec ? ' checked' : '') + '> Today&rsquo;s map: the same for everyone today</label>' +
      '<label style="display:block;margin:4px 0"><input type="radio" name="mm-kind" value="challenge"' +
      (mapSpec === dailyChallenge().spec ? ' checked' : '') + '> Daily challenge: today&rsquo;s map, with a twist (' +
      dailyChallenge().mod.name + ')</label>' +
      '<label style="display:block;margin:4px 0"><input type="radio" name="mm-kind" value="skirmish"' +
      (!mapSpec && choice.kind !== 'random' ? ' checked' : '') + '> Skirmish: the hand-made map</label>' +
      '<label style="display:block;margin:4px 0"><input type="radio" name="mm-kind" value="tutorial"' +
      (mission ? ' checked' : '') + '> Missions <select id="mm-mission">' +
      MISSIONS.map(function (m) {
        return opt(m.id, m.title + (missionsDone()[m.id] ? ' ✓' : ''), menuMission());
      }).join('') +
      '</select></label>' +
      '<div style="margin:8px 0 2px">' +
      aiSel('mm-ai', 'Opponent', aiLevel, '--p2,#c0563b') +
      aiSel('mm-ai3', 'Opponent 3', aiList[1], '--p3,#7d9a3b') +
      aiSel('mm-ai4', 'Opponent 4', aiList[2], '--p4,#9b59b6') +
      // Personality (SRS-AI-008): one for every easy or hard opponent.
      '<label id="mm-plan-row" style="display:block;margin:2px 0" title="Easy and hard ' +
      'opponents play one of three plans; normal always plays the same">Their plan <select id="mm-plan">' +
      opt('', 'Any (the seed picks)', aiStyles.indexOf(',') < 0 ? aiStyles : '') +
      opt('rusher', 'Raiders: early and often', aiStyles) +
      opt('boomer', 'Builders: big camp, late army', aiStyles) +
      opt('turtle', 'Wall-keepers: walls and riders', aiStyles) + '</select></label>' +
      // Mop-up (NEXT-NOTES 36): a beaten opponent concedes.
      '<label id="mm-mopup-row" style="display:block;margin:2px 0" title="A beaten opponent makes a ' +
      'last stand, then concedes, instead of leaving stragglers to hunt down">' +
      '<input type="checkbox" id="mm-mopup"' + (mopUp ? ' checked' : '') + '> End it when they\'re beaten' +
      '</label></div>' +
      '<div id="mm-link" style="font-size:12px;margin:8px 0;word-break:break-all;opacity:.85"></div>' +
      '<div style="text-align:right;margin-top:8px"><button id="mm-cancel">Cancel</button> ' +
      '<button id="mm-start" style="font-weight:bold">Start match</button></div>';
    document.body.appendChild(p);
    var q = function (id) { return document.getElementById(id); };
    var read = function () {
      var kind = (p.querySelector('input[name=mm-kind]:checked') || {}).value || 'skirmish';
      var s = parseInt(q('mm-seed').value, 10);
      var n = +q('mm-players').value;
      return { kind: kind, style: q('mm-style').value, sym: q('mm-sym').value,
        seed: s >= 0 && s < 4294967296 ? s : -1, mission: q('mm-mission').value, ai: +q('mm-ai').value,
        players: kind === 'random' ? n : 2, ais: [+q('mm-ai').value, +q('mm-ai3').value, +q('mm-ai4').value],
        aiStyle: q('mm-plan').value, mopUp: kind === 'tutorial' ? null : q('mm-mopup').checked };
    };
    // Free-for-all rows: shown for a random map with 3 or 4 players.
    var showRows = function () {
      var c = read(), n = c.kind === 'random' ? +q('mm-players').value : 2;
      q('mm-sym-row').hidden = n > 2;
      q('mm-ai3-row').hidden = n < 3;
      q('mm-ai4-row').hidden = n < 4;
      q('mm-ai-row').firstChild.nextSibling.textContent = n > 2 ? 'Opponent 2 ' : 'Opponent ';
      // Missions keep their own AI; normal has no plan to pick.
      q('mm-mopup-row').hidden = c.kind === 'tutorial';  // missions keep their own AI
      q('mm-plan-row').hidden = c.kind === 'tutorial' || c.ais.slice(0, n - 1).every(function (v) {
        return v === 2;
      });
    };
    var showLink = function () {
      var c = read();
      var spec = c.kind === 'random' && c.seed >= 0 ? specFor(c, c.seed) : '';
      if (c.kind === 'daily') {
        q('mm-link').textContent = 'Map: ' + mapLabel(dailyMap().spec) + '. Link: ' +
          location.origin + location.pathname + '?map=daily' + aiParam(dailyMap().spec, c.ais, c.aiStyle);
        return;
      }
      if (c.kind === 'challenge') {
        var dc = dailyChallenge();
        q('mm-link').textContent = 'Map: ' + mapLabel(dc.spec) + '. ' + dc.mod.text + ' Link: ' +
          location.origin + location.pathname + '?map=challenge' + aiParam(dc.spec, c.ais, c.aiStyle);
        return;
      }
      q('mm-link').textContent = c.kind !== 'random' ? '' : spec ?
        'Map: ' + mapLabel(spec) + '. Link: ' + location.origin + location.pathname + '?map=' + spec +
        aiParam(spec, c.ais, c.aiStyle) :
        'The map seed is a whole number, 0 to 4294967295.';
    };
    p.onchange = function (ev) {
      if (ev && ev.target && ev.target.id === 'mm-players') p.querySelector('input[value=random]').checked = true;
      showRows();
      showLink();
    };
    q('mm-seed').oninput = function () {
      p.querySelector('input[value=random]').checked = true;
      showLink();
    };
    q('mm-roll').onclick = function () {
      q('mm-seed').value = String(Math.floor(Math.random() * 1000000));
      p.querySelector('input[value=random]').checked = true;
      showLink();
    };
    q('mm-mission').onchange = function () {
      p.querySelector('input[value=tutorial]').checked = true;
      showLink();
    };
    q('mm-cancel').onclick = function () { p.remove(); };
    q('mm-start').onclick = function () {
      var c = read();
      if (c.kind === 'random' && c.seed < 0) { showLink(); return; }
      if (c.kind !== 'random') c.seed = seed + 1;
      if (game && game.started && !game.ended && !confirm('Start a new match? This one ends.')) return;
      startMatch(c);
    };
    showRows();
    showLink();
  }
})();
