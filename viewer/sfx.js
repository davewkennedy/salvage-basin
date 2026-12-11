// Salvage Basin viewer: sound (Boomhauer, 2026-12-10). Every effect is
// synthesised with WebAudio oscillators and filtered noise: no sound
// files. OFF by default; the speaker button in the top bar turns it on
// and the choice is remembered (localStorage "rts.sound"). Nothing is
// created until sound is switched on, so a silent page costs nothing
// and never trips the browser's autoplay rules.
(function () {
  'use strict';

  var ac = null, master = null, noiseBuf = null;
  var on = false, volume = 0.5;
  var lastAt = {};          // name -> time last played (rate limit)
  var live = 0;             // voices sounding now
  var MAX_VOICES = 14;
  try { on = localStorage.getItem('rts.sound') === '1'; } catch (e) { /* no storage */ }
  try { var v = parseFloat(localStorage.getItem('rts.volume')); if (v >= 0 && v <= 1) volume = v; } catch (e) { /* */ }

  function ensure() {
    if (ac) return true;
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    ac = new AC();
    master = ac.createGain();
    master.gain.value = volume * 0.6;
    // A gentle limiter so a big fight does not clip.
    var comp = ac.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.ratio.value = 6;
    master.connect(comp);
    comp.connect(ac.destination);
    noiseBuf = ac.createBuffer(1, ac.sampleRate, ac.sampleRate);
    var d = noiseBuf.getChannelData(0), s = 22222;
    for (var i = 0; i < d.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; d[i] = s / 0x3fffffff - 1; }
    return true;
  }

  // -------------------------------------------------- building blocks
  function out(gain, pan) {
    var g = ac.createGain();
    g.gain.value = 0;
    var node = g;
    if (pan && ac.createStereoPanner) {
      var p = ac.createStereoPanner();
      p.pan.value = Math.max(-1, Math.min(1, pan));
      g.connect(p);
      p.connect(master);
    } else {
      g.connect(master);
    }
    return node;
  }
  // Attack/decay envelope on a gain node.
  function env(g, t0, peak, att, dec) {
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + att + dec);
  }
  function tone(type, f0, f1, t0, dur, peak, o) {
    var osc = ac.createOscillator(), g = out(1, o.pan);
    osc.type = type;
    osc.frequency.setValueAtTime(f0, t0);
    if (f1 && f1 !== f0) osc.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
    osc.connect(g);
    env(g, t0, peak * o.gain, Math.min(0.01, dur * 0.2), dur);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
    voice(dur);
  }
  function noise(filter, f0, f1, q, t0, dur, peak, o) {
    var src = ac.createBufferSource(), flt = ac.createBiquadFilter(), g = out(1, o.pan);
    src.buffer = noiseBuf;
    src.loop = true;
    flt.type = filter;
    flt.frequency.setValueAtTime(f0, t0);
    if (f1 && f1 !== f0) flt.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
    flt.Q.value = q || 1;
    src.connect(flt);
    flt.connect(g);
    env(g, t0, peak * o.gain, Math.min(0.012, dur * 0.2), dur);
    src.start(t0, Math.random() * 0.5);
    src.stop(t0 + dur + 0.05);
    voice(dur);
  }
  // A horn: two detuned saws through a lowpass that opens as the
  // breath swells and closes as it dies, with a slow waver and a small
  // pitch scoop up at the start. Used for the raiders' war horn.
  function horn(f, t0, dur, peak, o) {
    var g = out(1, o.pan), flt = ac.createBiquadFilter();
    flt.type = 'lowpass'; flt.Q.value = 2.5;
    flt.frequency.setValueAtTime(180, t0);
    flt.frequency.linearRampToValueAtTime(f * 5, t0 + dur * 0.35);
    flt.frequency.linearRampToValueAtTime(f * 1.5, t0 + dur);
    flt.connect(g);
    var vib = ac.createOscillator(), vg = ac.createGain();
    vib.frequency.value = 4.5; vg.gain.value = f * 0.012;
    vib.connect(vg);
    [1, 1.006].forEach(function (k) {
      var osc = ac.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(f * k * 0.94, t0);
      osc.frequency.exponentialRampToValueAtTime(f * k, t0 + 0.18);
      vg.connect(osc.frequency);
      osc.connect(flt);
      osc.start(t0); osc.stop(t0 + dur + 0.05);
    });
    vib.start(t0); vib.stop(t0 + dur + 0.05);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(peak * o.gain, t0 + dur * 0.3);
    g.gain.setValueAtTime(peak * o.gain, t0 + dur * 0.7);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    voice(dur);
  }
  // A bird at first light: a quick falling-then-rising whistle.
  function bird(t, pan) {
    var f = 2600 + Math.random() * 1400;
    tone('sine', f, f * 0.7, t, 0.07, 0.05, { pan: pan, gain: 1 });
    tone('sine', f * 0.75, f * 1.15, t + 0.09, 0.09, 0.05, { pan: pan, gain: 1 });
  }
  function mumble(f, t0, o) {
    var n = 3, steps = [1, 1.18 + Math.random() * 0.15, 0.9 + Math.random() * 0.2];
    for (var i = 0; i < n; i++) {
      var osc = ac.createOscillator(), flt = ac.createBiquadFilter(), g = out(1, o.pan);
      var t = t0 + i * 0.075, fv = f * steps[i];
      osc.type = 'square';
      osc.frequency.setValueAtTime(fv, t);
      osc.frequency.exponentialRampToValueAtTime(fv * (i === n - 1 ? 0.85 : 1.05), t + 0.07);
      flt.type = 'bandpass'; flt.Q.value = 3;
      flt.frequency.setValueAtTime(700 + Math.random() * 900, t);
      osc.connect(flt); flt.connect(g);
      env(g, t, 0.13 * o.gain, 0.008, 0.07);
      osc.start(t); osc.stop(t + 0.12);
    }
    voice(0.3);
  }
  function voice(dur) {
    live++;
    setTimeout(function () { live--; }, (dur + 0.1) * 1000);
  }

  // ------------------------------------------------------- the sounds
  // Each: fn(t0, o), and the shortest gap between two of the same.
  var SOUNDS = {
    select:   [0.05, function (t, o) { tone('triangle', 620, 900, t, 0.06, 0.25, o); }],
    command:  [0.06, function (t, o) { tone('triangle', 440, 440, t, 0.05, 0.22, o); tone('triangle', 660, 660, t + 0.05, 0.06, 0.2, o); }],
    deny:     [0.15, function (t, o) { tone('square', 180, 140, t, 0.16, 0.12, o); }],
    hit:      [0.04, function (t, o) { noise('lowpass', 900, 300, 1, t, 0.08, 0.35, o); tone('sine', 140, 60, t, 0.1, 0.3, o); }],
    clang:    [0.05, function (t, o) { tone('triangle', 820, 780, t, 0.18, 0.16, o); tone('triangle', 1234, 1200, t, 0.14, 0.1, o); noise('bandpass', 3000, 2000, 4, t, 0.05, 0.25, o); }],
    throw:    [0.05, function (t, o) { noise('bandpass', 500, 1800, 3, t, 0.14, 0.28, o); }],
    die:      [0.08, function (t, o) { noise('lowpass', 600, 150, 1, t, 0.25, 0.4, o); tone('sine', 220, 55, t, 0.25, 0.25, o); }],
    thunder:  [1.0,  function (t, o) { noise('lowpass', 420, 60, 0.7, t, 2.6, 0.55, o); noise('lowpass', 900, 120, 1, t + 0.05, 0.5, 0.25, o); tone('sine', 48, 32, t, 2.2, 0.3, o); }],
    collapse: [0.3,  function (t, o) { noise('lowpass', 500, 80, 1, t, 1.1, 0.7, o); tone('sine', 70, 35, t, 0.9, 0.5, o); noise('bandpass', 2500, 900, 2, t + 0.05, 0.4, 0.15, o); }],
    place:    [0.1,  function (t, o) { tone('sine', 160, 90, t, 0.12, 0.4, o); noise('lowpass', 700, 200, 1, t, 0.15, 0.25, o); }],
    hammer:   [0.09, function (t, o) { noise('highpass', 2500, 2500, 1, t, 0.03, 0.25, o); tone('triangle', 1050, 980, t, 0.07, 0.12, o); }],
    built:    [0.3,  function (t, o) { [523, 659, 784, 1046].forEach(function (f, i) { tone('triangle', f, f, t + i * 0.07, 0.16, 0.2, o); }); }],
    spawn:    [0.15, function (t, o) { tone('triangle', 330, 660, t, 0.16, 0.2, o); }],
    deliver:  [0.08, function (t, o) { tone('sine', 988, 988, t, 0.06, 0.16, o); tone('sine', 1319, 1319, t + 0.06, 0.1, 0.14, o); }],
    gather0:  [0.12, function (t, o) { tone('sine', 500, 1300, t, 0.06, 0.16, o); }],
    gather1:  [0.12, function (t, o) { tone('square', 1500, 1400, t, 0.03, 0.06, o); noise('bandpass', 4000, 4000, 6, t, 0.04, 0.15, o); }],
    gather2:  [0.12, function (t, o) { tone('sine', 2093, 2093, t, 0.05, 0.08, o); tone('sine', 2637, 2637, t + 0.03, 0.06, 0.06, o); }],
    gather3:  [0.12, function (t, o) { noise('highpass', 3000, 5000, 1, t, 0.07, 0.12, o); }],
    depleted: [0.3,  function (t, o) { noise('lowpass', 800, 200, 1, t, 0.3, 0.2, o); }],
    alert:    [3.0,  function (t, o) { for (var i = 0; i < 2; i++) { tone('sawtooth', 220, 210, t + i * 0.36, 0.3, 0.16, o); tone('sawtooth', 277, 265, t + i * 0.36, 0.3, 0.12, o); } }],
    victory:  [2.0,  function (t, o) { [392, 523, 659, 784, 1046].forEach(function (f, i) { tone('triangle', f, f, t + i * 0.13, 0.35, 0.22, o); }); }],
    defeat:   [2.0,  function (t, o) { [392, 330, 262, 196].forEach(function (f, i) { tone('triangle', f, f * 0.98, t + i * 0.22, 0.45, 0.2, o); }); }],
    // Story cues (pass 16): the raiders' horn (blown twice, the second
    // answered from further off), the caravan halting (two drum thumps
    // and a falling whistle) and pressing on (a rising whistle), first
    // light (a soft chord swelling in, and birds), a new story line (a
    // quiet wooden knock), and an objective done or failed.
    hornCall: [6.0,  function (t, o) { horn(98, t, 1.5, 0.3, o); horn(98, t + 1.75, 2.2, 0.26, o); horn(73.4, t + 4.1, 1.8, 0.12, { gain: o.gain, pan: -o.pan * 0.5 - 0.3 }); }],
    halt:     [1.5,  function (t, o) { [0, 0.2].forEach(function (d) { tone('sine', 120, 55, t + d, 0.22, 0.45, o); noise('lowpass', 500, 120, 1, t + d, 0.12, 0.25, o); }); tone('sine', 1500, 900, t + 0.5, 0.35, 0.1, o); }],
    pressOn:  [1.5,  function (t, o) { tone('sine', 900, 1200, t, 0.16, 0.1, o); tone('sine', 1200, 1600, t + 0.2, 0.22, 0.1, o); }],
    dawn:     [10.0, function (t, o) { [262, 330, 392, 523].forEach(function (f, i) { tone('sine', f, f, t + i * 0.35, 3.2 - i * 0.3, 0.09, o); }); for (var i = 0; i < 6; i++) bird(t + 1.2 + i * 0.45 + Math.random() * 0.3, Math.random() * 1.4 - 0.7); }],
    storyMsg: [0.4,  function (t, o) { tone('triangle', 330, 300, t, 0.08, 0.14, o); tone('triangle', 495, 470, t + 0.07, 0.1, 0.1, o); }],
    objDone:  [0.8,  function (t, o) { [587, 740, 880].forEach(function (f, i) { tone('triangle', f, f, t + i * 0.09, 0.22, 0.18, o); }); tone('sine', 1760, 1760, t + 0.27, 0.4, 0.06, o); }],
    objFail:  [0.8,  function (t, o) { tone('triangle', 330, 320, t, 0.3, 0.18, o); tone('triangle', 233, 225, t + 0.22, 0.5, 0.18, o); }],
    // The tide at a ford (mission 6): water rushing in (a swelling
    // low roar that brightens, with gurgles), draining away (a falling
    // hiss and a few drips), and a low bell twice when high water is
    // 20 s off.
    tideRise: [2.0,  function (t, o) { noise('lowpass', 160, 900, 0.9, t, 2.6, 0.5, o); noise('bandpass', 600, 1400, 2, t + 0.4, 1.8, 0.16, o); for (var i = 0; i < 7; i++) { var f = 260 + Math.random() * 380; tone('sine', f, f * 1.6, t + 0.3 + i * 0.27, 0.07, 0.07, o); } }],
    tideFall: [2.0,  function (t, o) { noise('bandpass', 1200, 260, 1.4, t, 2.4, 0.3, o); for (var i = 0; i < 4; i++) { var f = 900 + Math.random() * 700; tone('sine', f * 1.3, f, t + 1.2 + i * 0.35, 0.06, 0.06, o); } }],
    tideWarn: [4.0,  function (t, o) { [0, 0.9].forEach(function (d) { tone('sine', 196, 194, t + d, 1.6, 0.22, o); tone('sine', 294, 291, t + d, 1.2, 0.1, o); tone('sine', 523, 518, t + d, 0.7, 0.05, o); }); }],
    // A unit of yours going up a rank: a short brass call.
    rankUp:   [0.6,  function (t, o) { horn(392, t, 0.16, 0.12, o); horn(523, t + 0.15, 0.32, 0.14, o); }],
    // Stranded folk joining your side: a warm rising three-note chime;
    // taken by another side: a falling pair.
    join:     [1.0,  function (t, o) { [392, 494, 587].forEach(function (f, i) { tone('triangle', f, f, t + i * 0.12, 0.7 - i * 0.1, 0.12, o); tone('sine', f * 2, f * 2, t + i * 0.12, 0.4, 0.03, o); }); }],
    taken:    [0.8,  function (t, o) { tone('triangle', 330, 326, t, 0.35, 0.12, o); tone('triangle', 262, 247, t + 0.2, 0.6, 0.12, o); }],
    // A unit answering an order (barks): a little three-syllable
    // mumble, square waves through a vowel-ish bandpass, at the
    // speaker's pitch.
    barkLow:  [0.5,  function (t, o) { mumble(150, t, o); }],
    barkMid:  [0.5,  function (t, o) { mumble(230, t, o); }],
    barkHigh: [0.5,  function (t, o) { mumble(340, t, o); }],
    ui:       [0.03, function (t, o) { tone('sine', 1200, 1000, t, 0.03, 0.12, o); }]
  };

  // play(name, gain 0..1, pan -1..1): quietly ignored while off.
  function play(name, gain, pan) {
    if (!on || !ac) return;
    var s = SOUNDS[name];
    if (!s || live >= MAX_VOICES) return;
    var now = ac.currentTime;
    if (lastAt[name] !== undefined && now - lastAt[name] < s[0]) return;
    lastAt[name] = now;
    if (ac.state === 'suspended') ac.resume();
    s[1](now + 0.005, { gain: gain === undefined ? 1 : gain, pan: pan || 0 });
  }

  // ------------------------------------------------------- ambience
  // A quiet bed under the effects: desert wind (filtered noise whose
  // pitch wanders), a dust storm's roar and hiss over it, and at night
  // insects chirping in short pulse trains. ambience({ wind, storm,
  // night }) is called by the viewer a few times a second with levels
  // 0..1; the nodes are made on the first call with sound on, and
  // every level glides, so nothing clicks.
  var amb = null;
  function makeAmbience() {
    var src = ac.createBufferSource();
    src.buffer = noiseBuf; src.loop = true;
    var bed = ac.createGain(); bed.gain.value = 0;
    var wind = ac.createBiquadFilter(); wind.type = 'bandpass'; wind.frequency.value = 380; wind.Q.value = 0.8;
    var windG = ac.createGain(); windG.gain.value = 0;
    var roar = ac.createBiquadFilter(); roar.type = 'lowpass'; roar.frequency.value = 260;
    var roarG = ac.createGain(); roarG.gain.value = 0;
    var hiss = ac.createBiquadFilter(); hiss.type = 'highpass'; hiss.frequency.value = 3200;
    var hissG = ac.createGain(); hissG.gain.value = 0;
    src.connect(wind); wind.connect(windG); windG.connect(bed);
    src.connect(roar); roar.connect(roarG); roarG.connect(bed);
    src.connect(hiss); hiss.connect(hissG); hissG.connect(bed);
    bed.connect(master);
    // The wind's pitch and strength wander on two slow LFOs.
    var lfo = ac.createOscillator(); lfo.frequency.value = 0.07;
    var lfoG = ac.createGain(); lfoG.gain.value = 160;
    lfo.connect(lfoG); lfoG.connect(wind.frequency);
    var lfo2 = ac.createOscillator(); lfo2.frequency.value = 0.113;
    var lfo2G = ac.createGain(); lfo2G.gain.value = 0.012;
    lfo2.connect(lfo2G); lfo2G.connect(windG.gain);
    src.start(); lfo.start(); lfo2.start();
    bed.gain.setTargetAtTime(1, ac.currentTime, 1.5);
    return { windG: windG, roarG: roarG, hissG: hissG, night: 0, nextChirp: 0, nextBird: ac.currentTime + 4 };
  }
  function chirp(t, pan) {
    // One insect: a train of 3-5 short high pulses.
    var n = 3 + Math.floor(Math.random() * 3), f = 4200 + Math.random() * 900;
    for (var i = 0; i < n; i++) tone('sine', f, f * 0.98, t + i * 0.055, 0.03, 0.035, { pan: pan, gain: 1 });
  }
  // A desert bird by day: a few falling-rising whistles, sometimes
  // answered from the other side a moment later.
  function songbird(t, pan) {
    var n = 2 + Math.floor(Math.random() * 3), f = 2200 + Math.random() * 1600, i;
    for (i = 0; i < n; i++) {
      var ft = f * (1 + (i % 2) * 0.18);
      tone('sine', ft * 1.15, ft * 0.85, t + i * 0.16, 0.1, 0.03, { pan: pan, gain: 1 });
    }
    if (Math.random() < 0.4) {
      var g = f * 0.9;
      for (i = 0; i < 2; i++) tone('sine', g * 0.85, g * 1.1, t + 0.9 + i * 0.18, 0.11, 0.02, { pan: -pan, gain: 1 });
    }
  }
  function ambience(o) {
    if (!on || !ac || ac.state !== 'running') return;
    if (!amb) amb = makeAmbience();
    var now = ac.currentTime, storm = o.storm || 0;
    amb.windG.gain.setTargetAtTime(0.025 + 0.035 * (o.wind || 0) + 0.05 * storm, now, 1.2);
    amb.roarG.gain.setTargetAtTime(0.16 * storm, now, 1.5);
    amb.hissG.gain.setTargetAtTime(0.03 * storm, now, 1.5);
    amb.night = o.night || 0;
    if (o.birds && storm < 0.2 && now > amb.nextBird) {
      songbird(now + 0.02, Math.random() * 1.6 - 0.8);
      amb.nextBird = now + 7 + Math.random() * 12;
    }
    if (amb.night > 0.3 && storm < 0.2 && now > amb.nextChirp) {
      chirp(now + 0.02, Math.random() * 1.6 - 0.8);
      amb.nextChirp = now + 0.6 + Math.random() * 2.2 / amb.night;
    }
  }

  function setOn(b) {
    on = !!b;
    try { localStorage.setItem('rts.sound', on ? '1' : '0'); } catch (e) { /* */ }
    if (on && ensure()) {
      if (ac.state === 'suspended') ac.resume();
      play('ui');
    } else if (!on && ac && ac.state === 'running') {
      ac.suspend();  // the ambience bed stops with everything else
    }
    return on;
  }
  function setVolume(v) {
    volume = Math.max(0, Math.min(1, v));
    try { localStorage.setItem('rts.volume', String(volume)); } catch (e) { /* */ }
    if (master) master.gain.value = volume * 0.6;
  }
  // The browser only lets sound start after a click or key: the first
  // user gesture after a reload, with sound on, wakes the context.
  function wake() { if (on && ensure() && ac.state === 'suspended') ac.resume(); }
  window.addEventListener('pointerdown', wake, true);
  window.addEventListener('keydown', wake, true);

  window.RtsSfx = {
    play: play, setOn: setOn, isOn: function () { return on; }, ambience: ambience,
    setVolume: setVolume, volume: function () { return volume; },
    names: Object.keys(SOUNDS)
  };
})();
