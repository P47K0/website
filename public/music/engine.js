/* Copyright (c) 2026 Patrick Koorevaar (koorevaar.com). MIT License, see LICENSE in https://github.com/P47K0/website */
/* koorevaar.com/music: composes and synthesizes a track in the browser.
   No samples: every sound comes from oscillators, noise and a plucked-string model,
   rendered with an OfflineAudioContext. The same settings always give the same track. */
(function (root) {
  'use strict';

  const SR = 44100;
  const KEYS = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  const Q = {
    maj: [0, 4, 7], min: [0, 3, 7], sus2: [0, 2, 7], add9: [0, 4, 7, 14],
    maj7: [0, 4, 7, 11], m7: [0, 3, 7, 10], dom7: [0, 4, 7, 10], m7b5: [0, 3, 6, 10],
    m9: [0, 3, 7, 10, 14], maj9: [0, 4, 7, 11, 14], dom9: [0, 4, 7, 10, 14], dom7b9: [0, 4, 7, 10, 13], m6: [0, 3, 7, 9], maj6: [0, 4, 7, 9]
  };
  const SCALE = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10], dorian: [0, 2, 3, 5, 7, 9, 10] };

  /* ---------- random ---------- */
  function mulberry(a) {
    a = a >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  // One stream per purpose, so switching a layer off leaves the other layers unchanged.
  function rnd(seed, name) {
    let h = (seed >>> 0) ^ 0x9E3779B9;
    for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 2654435761) >>> 0;
    return mulberry(h);
  }
  const pick = (r, a) => a[Math.floor(r() * a.length)];
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const lerp = (a, b, x) => a + (b - a) * x;
  const mtof = m => 440 * Math.pow(2, (m - 69) / 12);

  /* ---------- graph helpers ---------- */
  // End time of the note being built; out() files its nodes under it so they can be disconnected once done.
  let END = 0;
  function G(c, v) { const g = c.createGain(); g.gain.value = v; return g; }
  function F(c, type, f, q) { const b = c.createBiquadFilter(); b.type = type; b.frequency.value = f; if (q != null) b.Q.value = q; return b; }
  function O(c, type, f) { const o = c.createOscillator(); o.type = type; o.frequency.value = f; return o; }
  function chain() { for (let i = 0; i < arguments.length - 1; i++) arguments[i].connect(arguments[i + 1]); return arguments[arguments.length - 1]; }

  // Attack, then exponential decay to silence. Returns the end time.
  function perc(p, t, peak, a, d) {
    p.setValueAtTime(0.0001, t);
    p.linearRampToValueAtTime(peak, t + a);
    p.exponentialRampToValueAtTime(0.0001, t + a + d);
    return t + a + d;
  }
  // Attack, decay to sustain, hold until t+dur, release. Returns the end time.
  function adsr(p, t, dur, peak, a, d, s, r) {
    const t1 = t + a, t2 = Math.max(t1 + 0.001, Math.min(t + a + d, t + dur)), t3 = Math.max(t2 + 0.001, t + dur);
    p.setValueAtTime(0, t);
    p.linearRampToValueAtTime(peak, t1);
    p.linearRampToValueAtTime(peak * s, t2);
    p.linearRampToValueAtTime(peak * s, t3);
    p.linearRampToValueAtTime(0, t3 + r);
    return t3 + r;
  }

  function satCurve(k) {
    const n = 2048, c = new Float32Array(n), d = Math.tanh(k);
    for (let i = 0; i < n; i++) { const x = i / (n - 1) * 2 - 1; c[i] = Math.tanh(k * x) / d; }
    return c;
  }
  function impulse(c, secs, seed) {
    // Decays like a `secs` long room, but the buffer stops at 2.6 s with a short fade:
    // convolution cost grows with buffer length.
    const full = SR * secs, len = Math.floor(Math.min(full, SR * 2.6)), fade = SR * 0.4, b = c.createBuffer(2, len, SR), r = mulberry(seed);
    for (let ch = 0; ch < 2; ch++) {
      const d = b.getChannelData(ch); let y = 0;
      for (let i = 0; i < len; i++) {
        const x = i / full, k = 0.7 - 0.6 * x; // high end fades faster than low end
        y += k * ((r() * 2 - 1) - y);
        d[i] = y * Math.exp(-6.9 * x) * (i < SR * 0.012 ? i / (SR * 0.012) : 1) * (len - i < fade ? (len - i) / fade : 1);
      }
    }
    return b;
  }

  /* ---------- the rig: buses, sends, master ---------- */
  function rig(c, o) {
    const R = { ctx: c, ks: {}, nr: mulberry(77), live: [], strips: {}, sid: 0, drifts: {} };
    const sum = G(c, 1);
    let last = sum;
    if (o.sat) { const ws = c.createWaveShaper(); ws.curve = satCurve(o.sat); ws.oversample = '2x'; const pre = G(c, 0.9); last = chain(last, pre, ws); }
    const tone = F(c, 'lowpass', o.lp || 18000, 0.5), hp = F(c, 'highpass', 30, 0.7);
    if (o.shelf) { const hs = c.createBiquadFilter(); hs.type = 'highshelf'; hs.frequency.value = 4500; hs.gain.value = o.shelf; last = chain(last, hs); }
    const comp = c.createDynamicsCompressor();
    comp.threshold.value = -16; comp.knee.value = 12; comp.ratio.value = 3; comp.attack.value = 0.012; comp.release.value = 0.25;
    R.out = G(c, 0);
    chain(last, tone, hp, comp, R.out, c.destination);

    R.drums = G(c, 1); R.drums.connect(sum);
    R.duck = G(c, 1); R.duck.connect(sum);
    R.music = G(c, 1); R.music.connect(R.duck);
    R.fx = G(c, 1); R.fx.connect(sum);

    const conv = c.createConvolver(); conv.buffer = impulse(c, o.verbTime || 2.4, 5);
    R.verb = G(c, 1); const vw = G(c, o.verbWet == null ? 0.3 : o.verbWet);
    chain(R.verb, F(c, 'highpass', 180, 0.5), conv, vw, sum);

    const dl = c.createDelay(4); dl.delayTime.value = o.delayTime || 0.375;
    const fb = G(c, o.delayFb || 0.35), dlp = F(c, 'lowpass', 3200, 0.5), dhp = F(c, 'highpass', 280, 0.5), dw = G(c, o.delayWet == null ? 0.25 : o.delayWet);
    R.delay = G(c, 1);
    chain(R.delay, dl, dlp, dhp, fb, dl);
    dhp.connect(dw); dw.connect(sum);
    const dv = G(c, 0.25); dw.connect(dv); dv.connect(R.verb);
    if (o.delayWobble) { const l = O(c, 'sine', 0.11), lg = G(c, 0.006); chain(l, lg, dl.delayTime); l.start(0); }

    const nb = c.createBuffer(1, SR * 2, SR), nd = nb.getChannelData(0), r = mulberry(99);
    for (let i = 0; i < nd.length; i++) nd[i] = r() * 2 - 1;
    R.noiseBuf = nb;
    return R;
  }
  // Notes with the same destination, pan and sends share one channel strip.
  function strip(R, dest, o) {
    const pan = Math.round(clamp(o.pan || 0, -1, 1) * 100) / 100, verb = Math.round((o.verb || 0) * 100) / 100, delay = Math.round((o.delay || 0) * 100) / 100;
    const key = dest._sid + '|' + pan + '|' + verb + '|' + delay;
    if (R.strips[key]) return R.strips[key];
    const c = R.ctx, inp = G(c, 1);
    let n = inp;
    if (pan) { const p = c.createStereoPanner(); p.pan.value = pan; n.connect(p); n = p; }
    n.connect(dest);
    if (verb) { const g = G(c, verb); n.connect(g); g.connect(R.verb); }
    if (delay) { const g = G(c, delay); n.connect(g); g.connect(R.delay); }
    return (R.strips[key] = inp);
  }
  function out(R, node, dest, o) {
    if (dest._sid == null) dest._sid = R.sid++;
    const s = strip(R, dest, o || {});
    node.connect(s);
    R.live.push([END + 0.05, node]);
  }
  function noiseSrc(R, t, dur) {
    const s = R.ctx.createBufferSource();
    s.buffer = R.noiseBuf; s.loop = true;
    s.start(t, R.nr() * 1.5); s.stop(t + dur + 0.02);
    return s;
  }
  // Slow random pitch wander, for an analogue feel.
  // Slow pitch wander shared by all notes with the same depth, like one analogue synth drifting.
  function drift(R, osc, t, end, cents) {
    let g = R.drifts[cents];
    if (!g) {
      const c = R.ctx, a = O(c, 'sine', 0.071), b = O(c, 'sine', 0.193);
      g = R.drifts[cents] = G(c, cents * 0.6);
      a.connect(g); b.connect(g); a.start(0); b.start(0);
    }
    osc.detune.value += (R.nr() * 2 - 1) * cents * 0.4;
    g.connect(osc.detune);
    R.live.push([end + 0.05, { disconnect: () => g.disconnect(osc.detune) }]);
  }

  /* ---------- drums ---------- */
  function kick(R, t, v, o) {
    o = o || {};
    const c = R.ctx, len = o.len || 0.42, f0 = o.f0 || 150;
    END = t + len + 0.06;
    const os = O(c, 'sine', f0), g = G(c, 0);
    os.frequency.setValueAtTime(f0, t);
    os.frequency.exponentialRampToValueAtTime(o.f1 || 47, t + (o.pd || 0.08));
    perc(g.gain, t, v, 0.002, len);
    os.connect(g); out(R, g, R.drums);
    os.start(t); os.stop(t + len + 0.05);
    const n = noiseSrc(R, t, 0.015), hp = F(c, 'highpass', o.click || 2500), ng = G(c, 0);
    perc(ng.gain, t, v * (o.clickV || 0.22), 0.0005, 0.01);
    chain(n, hp, ng); out(R, ng, R.drums);
  }
  function hat(R, t, v, o) {
    o = o || {};
    const c = R.ctx, d = o.open ? (o.d || 0.22) : (o.d || 0.035);
    END = t + d + 0.05;
    const n = noiseSrc(R, t, d + 0.03), hp = F(c, 'highpass', o.f || 7500, 0.8), g = G(c, 0);
    perc(g.gain, t, v, 0.001, d);
    chain(n, hp, g); out(R, g, R.drums, { pan: o.pan, verb: o.verb });
  }
  function clap(R, t, v, o) {
    o = o || {};
    END = t + 0.04 + (o.d || 0.2);
    const c = R.ctx, n = noiseSrc(R, t, 0.45), bp = F(c, 'bandpass', o.f || 1300, 0.9), g = G(c, 0), p = g.gain;
    for (let i = 0; i < 3; i++) { const ti = t + i * 0.011; p.setValueAtTime(v, ti); p.exponentialRampToValueAtTime(v * 0.12, ti + 0.009); }
    p.setValueAtTime(v * 0.8, t + 0.033);
    p.exponentialRampToValueAtTime(0.0001, t + 0.033 + (o.d || 0.2));
    chain(n, bp, g); out(R, g, R.drums, { verb: o.verb == null ? 0.25 : o.verb, pan: o.pan });
  }
  function snare(R, t, v, o) {
    o = o || {};
    const c = R.ctx, body = o.body || 185;
    END = t + 0.32;
    const n = noiseSrc(R, t, 0.3), bp = F(c, 'bandpass', o.f || 1900, 0.7), g = G(c, 0);
    perc(g.gain, t, v * 0.8, 0.001, o.d || 0.16);
    chain(n, bp, g); out(R, g, R.drums, { verb: o.verb == null ? 0.15 : o.verb, pan: o.pan });
    const os = O(c, 'triangle', body), og = G(c, 0);
    os.frequency.setValueAtTime(body * 1.4, t); os.frequency.exponentialRampToValueAtTime(body, t + 0.03);
    perc(og.gain, t, v * 0.6, 0.001, 0.08);
    os.connect(og); out(R, og, R.drums, { pan: o.pan });
    os.start(t); os.stop(t + 0.15);
  }
  function shaker(R, t, v, o) {
    o = o || {};
    END = t + 0.16;
    const c = R.ctx, a = o.a || 0.012, n = noiseSrc(R, t, 0.14), bp = F(c, 'bandpass', o.f || 6500, 1.6), g = G(c, 0);
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(v, t + a); g.gain.exponentialRampToValueAtTime(0.0001, t + a + (o.d || 0.06));
    chain(n, bp, g); out(R, g, R.drums, { pan: o.pan });
  }
  function rim(R, t, v, o) {
    o = o || {};
    const c = R.ctx, f = o.f || 1750;
    END = t + 0.12;
    const os = O(c, 'triangle', f), bp = F(c, 'bandpass', f, 3), g = G(c, 0);
    perc(g.gain, t, v, 0.0005, o.d || 0.035);
    chain(os, bp, g); out(R, g, R.drums, { pan: o.pan, verb: o.verb == null ? 0.1 : o.verb, delay: o.delay });
    os.start(t); os.stop(t + 0.1);
    const n = noiseSrc(R, t, 0.03), nb = F(c, 'bandpass', 3200, 4), ng = G(c, 0);
    perc(ng.gain, t, v * 0.6, 0.0005, 0.02);
    chain(n, nb, ng); out(R, ng, R.drums, { pan: o.pan });
  }
  function conga(R, t, v, f, o) {
    o = o || {};
    END = t + 0.42;
    const c = R.ctx, os = O(c, 'sine', f), g = G(c, 0);
    os.frequency.setValueAtTime(f * 1.35, t); os.frequency.exponentialRampToValueAtTime(f, t + 0.025);
    perc(g.gain, t, v, 0.002, o.d || 0.26);
    os.connect(g); out(R, g, R.drums, { pan: o.pan, verb: 0.18, delay: o.delay });
    os.start(t); os.stop(t + 0.4);
    const n = noiseSrc(R, t, 0.02), bp = F(c, 'bandpass', f * 6, 2), ng = G(c, 0);
    perc(ng.gain, t, v * 0.35, 0.0005, 0.015);
    chain(n, bp, ng); out(R, ng, R.drums, { pan: o.pan });
  }

  /* ---------- tonal instruments ---------- */
  function bass(R, t, m, dur, v, o) {
    o = o || {};
    const c = R.ctx, f = mtof(m), type = o.type || 'sub', g = G(c, 0), oscs = [];
    const end = adsr(g.gain, t, dur, v, 0.004, o.dec || 0.15, o.sus == null ? 0.7 : o.sus, o.rel || 0.04);
    END = end + 0.03;
    if (type === 'roll') {
      const s = O(c, 'sine', f), sg = G(c, o.sub || 0.8); chain(s, sg, g);
      const sw = O(c, 'sawtooth', f), lp = F(c, 'lowpass', o.cut || 900, o.q || 4), wg = G(c, o.saw || 0.35);
      lp.frequency.setValueAtTime(o.cut || 900, t); lp.frequency.exponentialRampToValueAtTime(140, t + (o.fd || 0.12));
      chain(sw, lp, wg, g); oscs.push(s, sw);
    } else if (type === 'upright') {
      const tr = O(c, 'triangle', f), s = O(c, 'sine', f), lp = F(c, 'lowpass', 650, 1);
      tr.frequency.setValueAtTime(f * 1.02, t); tr.frequency.exponentialRampToValueAtTime(f, t + 0.04);
      tr.connect(lp); s.connect(lp); lp.connect(g); oscs.push(tr, s);
    } else {
      const s = O(c, 'sine', f), tr = O(c, 'triangle', f * 2), tg = G(c, 0.1);
      s.connect(g); chain(tr, tg, g); oscs.push(s, tr);
    }
    if (o.drift) oscs.forEach(n => drift(R, n, t, end, o.drift));
    out(R, g, R.music);
    oscs.forEach(n => { n.start(t); n.stop(end + 0.02); });
  }
  // Pad sounds. The variation number picks one per track, so pads differ in character,
  // not only in filter and chords.
  const PAD_SOUNDS = {
    saw: { waves: ['sawtooth'], gain: 1 },
    warm: { waves: ['triangle', 'sine'], gain: 1.5, cut: 0.7, det: 0.6 },
    hollow: { waves: ['square'], gain: 0.9, cut: 0.8, q: 2 },
    strings: { waves: ['sawtooth'], gain: 1.1, cut: 1.4, det: 1.4, hp: 380, vib: 6, a: 1.5 },
    glass: { fm: 2, gain: 1.6, cut: 2.2, det: 0.5 },
    choir: { waves: ['sawtooth'], gain: 2.2, formants: [730, 1100, 2450] },
    organ: { partials: [[1, 1], [2, 0.6], [3, 0.35], [4, 0.25]], gain: 1, cut: 2, det: 0.3 }
  };
  function pad(R, t, notes, dur, v, o) {
    o = o || {};
    const c = R.ctx, P = PAD_SOUNDS[o.sound] || (o.wave ? { waves: [o.wave], gain: 1 } : PAD_SOUNDS.saw);
    const det = (o.det || 9) * (P.det || 1), cutMul = P.cut || 1, vv = v * (P.gain || 1) / (P.waves ? P.waves.length : 1);
    const all = o.air ? notes.concat([Math.max.apply(null, notes) + 12]) : notes;
    [-1, 1].forEach(side => {
      const lp = F(c, 'lowpass', (o.cut0 || 1200) * cutMul, P.q || o.q || 0.7), g = G(c, 0);
      if (o.cut1) { lp.frequency.setValueAtTime(o.cut0 * cutMul, t); lp.frequency.linearRampToValueAtTime(o.cut1 * cutMul, t + dur); }
      const end = adsr(g.gain, t, dur, vv, Math.max(o.a || 0.6, o.a > 0.05 && P.a ? P.a : 0), 0.5, 0.85, o.r || 0.9);
      END = end + 0.06;
      let vib = null;
      if (P.vib) { const l = O(c, 'sine', 5.2), lg = G(c, P.vib); chain(l, lg); l.start(t); l.stop(end + 0.05); vib = lg; }
      all.forEach((m, i) => {
        const f = mtof(m), lvl = i >= notes.length ? 0.4 : 1, oscs = [];
        if (P.fm) {
          const car = O(c, 'sine', f), mod = O(c, 'sine', f * P.fm), mg = G(c, f * 1.2);
          chain(mod, mg, car.frequency); oscs.push(car, mod);
          if (lvl === 1) car.connect(lp); else chain(car, G(c, lvl), lp);
        } else if (P.partials) {
          P.partials.forEach(([k, a]) => { const os = O(c, 'sine', f * k), pg = G(c, a * lvl); chain(os, pg, lp); oscs.push(os); });
        } else {
          P.waves.forEach(w => { const os = O(c, w, f); if (lvl === 1) os.connect(lp); else chain(os, G(c, lvl), lp); oscs.push(os); });
        }
        oscs.forEach(os => {
          os.detune.value = side * det + (R.nr() - 0.5) * 3;
          if (vib) vib.connect(os.detune);
          if (o.drift) drift(R, os, t, end, o.drift);
          os.start(t); os.stop(end + 0.05);
        });
      });
      let tail = lp;
      if (P.hp) { const hp = F(c, 'highpass', P.hp, 0.7); lp.connect(hp); tail = hp; }
      if (P.formants) {
        // vowel ("aah") formants: parallel band-passes, plus a little of the plain sound
        const sum = G(c, 1), dry = G(c, 0.15); tail.connect(dry); dry.connect(sum);
        P.formants.forEach((fq, i) => { const bp = F(c, 'bandpass', fq, 7), bg = G(c, [1, 0.6, 0.25][i]); chain(tail, bp, bg, sum); });
        tail = sum;
      }
      tail.connect(g);
      let last = g;
      if (o.gate) {
        // rhythmic chopping: each pulse starts loud and fades
        const gg = G(c, 0);
        for (let x = t; x < t + dur; x += o.gate) { gg.gain.setValueAtTime(1, x); gg.gain.linearRampToValueAtTime(0.12, x + o.gate * 0.75); }
        g.connect(gg); last = gg;
      }
      out(R, last, R.music, { pan: side * (o.width == null ? 0.6 : o.width), verb: o.verb == null ? 0.35 : o.verb, delay: o.delay || 0 });
    });
  }
  function pluck(R, t, m, v, o) {
    o = o || {};
    const c = R.ctx, f = mtof(m), d = o.d || 0.25, cut = o.cut || 2500;
    END = t + d + 0.06;
    const os = O(c, o.wave || 'sawtooth', f), os2 = O(c, 'square', f * 1.003), lp = F(c, 'lowpass', cut, o.q || 3), g = G(c, 0), g2 = G(c, 0.4);
    lp.frequency.setValueAtTime(cut, t); lp.frequency.exponentialRampToValueAtTime(Math.max(120, cut * 0.15), t + d);
    perc(g.gain, t, v, 0.003, d);
    os.connect(lp); chain(os2, g2, lp); lp.connect(g);
    if (o.drift) { drift(R, os, t, t + d, o.drift); drift(R, os2, t, t + d, o.drift); }
    out(R, g, R.music, { pan: o.pan, verb: o.verb == null ? 0.2 : o.verb, delay: o.delay == null ? 0.3 : o.delay });
    os.start(t); os2.start(t); os.stop(t + d + 0.05); os2.stop(t + d + 0.05);
  }
  function lead(R, t, m, dur, v, o) {
    o = o || {};
    const c = R.ctx, f = mtof(m), flute = (o.kind || 'flute') === 'flute', g = G(c, 0);
    const end = adsr(g.gain, t, dur, v, flute ? 0.05 : 0.012, 0.25, flute ? 0.85 : 0.7, flute ? 0.12 : 0.2);
    END = end + 0.06;
    const vib = O(c, 'sine', flute ? 5.2 : 5.6), vg = G(c, 0);
    vg.gain.setValueAtTime(0, t); vg.gain.linearRampToValueAtTime(f * (flute ? 0.006 : 0.004), t + Math.min(0.35, dur));
    vib.connect(vg);
    const lp = F(c, 'lowpass', flute ? 3200 : (o.cut || 2400), 0.8), oscs = [];
    if (flute) {
      const a = O(c, 'triangle', f), b = O(c, 'sine', f * 2), bg = G(c, 0.18);
      a.connect(lp); chain(b, bg, lp); oscs.push(a, b);
      const n = noiseSrc(R, t, dur + 0.2), nb = F(c, 'bandpass', f * 2, 3), ng = G(c, 0);
      adsr(ng.gain, t, dur, v * 0.25, 0.03, 0.1, 0.4, 0.1);
      chain(n, nb, ng, lp);
    } else {
      const ws = c.createWaveShaper(); ws.curve = satCurve(o.sat || 2.5);
      const pre = G(c, 0.6);
      [-8, 8].forEach(d => { const s = O(c, 'sawtooth', f); s.detune.value = d; s.connect(pre); oscs.push(s); });
      chain(pre, ws, lp);
    }
    oscs.forEach(s => { vg.connect(s.frequency); if (o.drift) drift(R, s, t, end, o.drift); });
    lp.connect(g);
    out(R, g, R.music, { pan: o.pan || 0, verb: o.verb == null ? 0.3 : o.verb, delay: o.delay == null ? 0.2 : o.delay });
    vib.start(t); vib.stop(end + 0.05);
    oscs.forEach(s => { s.start(t); s.stop(end + 0.05); });
  }

  // Karplus-Strong plucked string: the buffer starts as the shape of a plucked string,
  // a 3-tap loop filter darkens it like nylon, and an allpass keeps it in tune.
  function ksBuf(R, m) {
    if (R.ks[m]) return R.ks[m];
    const f = mtof(m), N = SR / f, p = Math.floor(N - 1.1), d = N - p - 1, cf = (1 - d) / (1 + d);
    const len = Math.floor(SR * 2.4), y = new Float32Array(len), r = mulberry(1000 + m);
    const ex = new Float32Array(p), pk = Math.max(1, Math.floor(p * 0.16));
    let mean = 0, lp = 0;
    for (let i = 0; i < p; i++) { lp += 0.6 * ((r() * 2 - 1) - lp); ex[i] = (i < pk ? i / pk : (p - i) / (p - pk)) + 0.25 * lp; mean += ex[i]; }
    mean /= p; for (let i = 0; i < p; i++) ex[i] -= mean;
    // loss per period, set so the note fades about 10 dB/s (low strings) to 24 dB/s (high strings)
    const damp = Math.pow(10, -(10 + Math.max(0, m - 40) * 0.4) / (20 * f));
    let apIn = 0, apOut = 0, peak = 0;
    for (let n = 0; n < len; n++) {
      const a = n - p >= 0 ? y[n - p] : 0, b = n - p - 1 >= 0 ? y[n - p - 1] : 0, e = n - p - 2 >= 0 ? y[n - p - 2] : 0;
      const l = (0.25 * a + 0.5 * b + 0.25 * e) * damp, ap = cf * l + apIn - cf * apOut;
      apIn = l; apOut = ap;
      y[n] = (n < p ? ex[n] : 0) + ap;
      const ab = Math.abs(y[n]); if (ab > peak) peak = ab;
    }
    const buf = R.ctx.createBuffer(1, len, SR), bd = buf.getChannelData(0), k = peak > 0 ? 1 / peak : 1;
    for (let n = 0; n < len; n++) bd[n] = y[n] * k;
    return (R.ks[m] = buf);
  }
  function guitar(R, t, m, dur, v, o) {
    o = o || {};
    const c = R.ctx;
    if (!R.gtr) {
      // guitar body: low air and wood resonances, soft top end
      R.gtr = F(c, 'lowpass', 4800, 0.5);
      const air = F(c, 'peaking', 105, 2); air.gain.value = 5;
      const wood = F(c, 'peaking', 225, 1.4); wood.gain.value = 3;
      const top = F(c, 'highshelf', 3000); top.gain.value = -4;
      chain(R.gtr, air, wood, top);
      END = 1e9; out(R, top, R.music, { pan: -0.18, verb: 0.22 });
    }
    const s = c.createBufferSource(), g = G(c, 0), end = t + Math.min(dur, 2.3);
    s.buffer = ksBuf(R, m);
    if (o.cents) s.playbackRate.value = Math.pow(2, o.cents / 1200);
    g.gain.setValueAtTime(v, t); g.gain.setValueAtTime(v, end); g.gain.setTargetAtTime(0, end, 0.025);
    chain(s, g, R.gtr);
    // fingertip / nail click
    const n = noiseSrc(R, t, 0.01), bp = F(c, 'bandpass', 2800, 0.8), ng = G(c, 0);
    perc(ng.gain, t, v * 0.12, 0.0005, 0.006);
    chain(n, bp, ng, R.gtr);
    R.live.push([end + 0.2, g, ng]);
    s.start(t); s.stop(end + 0.18);
  }
  // Shared "soundboard": gentle wood resonances for every piano note, created once per render.
  function soundboard(R) {
    if (R.board) return R.board;
    const c = R.ctx, inp = G(c, 1);
    const b1 = c.createBiquadFilter(); b1.type = 'peaking'; b1.frequency.value = 210; b1.Q.value = 1.1; b1.gain.value = 3;
    const b2 = c.createBiquadFilter(); b2.type = 'peaking'; b2.frequency.value = 520; b2.Q.value = 1.4; b2.gain.value = 2;
    const b3 = c.createBiquadFilter(); b3.type = 'peaking'; b3.frequency.value = 3100; b3.Q.value = 0.9; b3.gain.value = -2.5;
    chain(inp, b1, b2, b3, R.music);
    return (R.board = inp);
  }
  // Piano by additive synthesis: stretched overtones, three slightly detuned strings in the low and
  // middle range, a quick-then-slow decay with the high overtones dying first, a soft hammer knock,
  // a shared soundboard, and a damper at the end of the note.
  function piano(R, t, m, dur, v, o) {
    o = o || {};
    const c = R.ctx, f = mtof(m), end = t + Math.min(dur, 6), g = G(c, 0);
    END = end + 0.3;
    g.gain.setValueAtTime(v, t); g.gain.setValueAtTime(v, end); g.gain.setTargetAtTime(0, end, 0.06);
    const vel = clamp(v / 0.1, 0.3, 1.6);                       // louder notes are brighter
    const lp = F(c, 'lowpass', Math.min(10000, f * (5 + 3 * vel) + 1400), 0.5);
    const base = clamp(5.5 - (m - 40) * 0.07, 0.8, 5.5);       // low notes ring longer
    const inh = 0.00025 + 0.0003 * Math.abs(m - 60) / 36;       // string stiffness: stretched overtones
    const parts = o.partials || (m < 55 ? 7 : m < 72 ? 6 : 5);
    const strings = m < 72 ? [-1.6, 0.2, 1.9] : m < 84 ? [-1.1, 1.2] : [0];
    for (let k = 1; k <= parts; k++) {
      const fk = f * k * Math.sqrt(1 + inh * k * k);
      if (fk > 16000) break;
      const amp = 0.6 / Math.pow(k, 1.35 - 0.25 * (vel - 1)), slow = base / Math.pow(k, 0.9), fast = Math.min(0.35, slow * 0.18);
      const det = k <= 2 ? strings : [0];
      det.forEach(cents => {
        const os = O(c, 'sine', fk), pg = G(c, 0), a = amp / det.length;
        os.detune.value = cents + (R.nr() - 0.5) * 0.4;
        // strike, a quick drop (prompt sound), then the long, slow aftersound
        pg.gain.setValueAtTime(0, t); pg.gain.linearRampToValueAtTime(a, t + 0.003);
        pg.gain.setTargetAtTime(a * 0.32, t + 0.003, fast / 3);
        pg.gain.setTargetAtTime(0, t + 0.003 + fast, slow / 4);
        chain(os, pg, lp); os.start(t); os.stop(Math.min(t + 0.01 + fast + slow * 0.9, end + 0.35));
      });
    }
    // soft hammer knock: a short low thump plus a little felt noise, stronger on loud notes
    const th = O(c, 'sine', Math.min(260, f * 0.5 + 90)), tg = G(c, 0);
    perc(tg.gain, t, v * 0.18 * vel, 0.001, 0.03);
    chain(th, tg, lp); th.start(t); th.stop(t + 0.06);
    const n = noiseSrc(R, t, 0.03), nb = F(c, 'bandpass', 1400 + 600 * vel, 0.8), ng = G(c, 0);
    perc(ng.gain, t, v * 0.12 * vel, 0.0008, 0.015);
    chain(n, nb, ng, lp);
    lp.connect(g);
    out(R, g, soundboard(R), { pan: o.pan == null ? 0.12 : o.pan, verb: o.verb == null ? 0.3 : o.verb });
  }

  // Electric piano (Rhodes-like): a 1:1 FM pair whose brightness fades after the hit,
  // plus a short metallic tine; the damper ends the note.
  function epiano(R, t, m, dur, v, o) {
    o = o || {};
    const c = R.ctx, f = mtof(m), end = t + Math.min(dur, 4), g = G(c, 0);
    END = end + 0.4;
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(v, t + 0.003);
    g.gain.setTargetAtTime(0, t + 0.003, 1.3); g.gain.setTargetAtTime(0, end, 0.07);
    const car = O(c, 'sine', f), mod = O(c, 'sine', f), mg = G(c, 0);
    mg.gain.setValueAtTime(f * (1.2 + v * 12), t); mg.gain.setTargetAtTime(f * 0.3, t, 0.22);
    chain(mod, mg, car.frequency); car.connect(g);
    const tine = O(c, 'sine', f * 4.02), tg = G(c, 0);
    perc(tg.gain, t, 0.12, 0.001, 0.25);
    chain(tine, tg, g);
    if (o.drift) drift(R, car, t, end, o.drift);
    out(R, g, R.music, { pan: o.pan || 0, verb: o.verb == null ? 0.25 : o.verb, delay: o.delay || 0 });
    [car, mod, tine].forEach(x => { x.start(t); x.stop(end + 0.45); });
  }
  // Vibraphone: a pure bar tone with a quick high partial and a slow tremolo.
  function vibe(R, t, m, dur, v, o) {
    o = o || {};
    const c = R.ctx, f = mtof(m), end = t + Math.min(Math.max(dur, 0.6), 3), g = G(c, 0), trem = G(c, 0.75);
    END = end + 0.4;
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(v, t + 0.002);
    g.gain.setTargetAtTime(0, t + 0.002, 0.9); g.gain.setTargetAtTime(0, end, 0.1);
    const a = O(c, 'sine', f), b = O(c, 'sine', f * 4), bg = G(c, 0), lfo = O(c, 'sine', 5.5), lg = G(c, 0.25);
    perc(bg.gain, t, 0.25, 0.001, 0.15);
    a.connect(g); chain(b, bg, g); chain(lfo, lg, trem.gain); g.connect(trem);
    out(R, trem, R.music, { pan: o.pan == null ? 0.25 : o.pan, verb: 0.35, delay: o.delay == null ? 0.25 : o.delay });
    [a, b, lfo].forEach(x => { x.start(t); x.stop(end + 0.45); });
  }

  // Short FM blip, for minimal clicks and melodic dots.
  function blip(R, t, m, v, o) {
    o = o || {};
    const c = R.ctx, f = mtof(m), d = o.d || 0.06, g = G(c, 0);
    END = t + d + 0.05;
    const car = O(c, 'sine', f), mod = O(c, 'sine', f * (o.ratio || 2.5)), mg = G(c, 0);
    mg.gain.setValueAtTime(f * 3, t); mg.gain.exponentialRampToValueAtTime(f * 0.05, t + d);
    chain(mod, mg, car.frequency); car.connect(g);
    perc(g.gain, t, v, 0.001, d);
    out(R, g, R.music, { pan: o.pan, verb: o.verb == null ? 0.2 : o.verb, delay: o.delay == null ? 0.35 : o.delay });
    car.start(t); mod.start(t); car.stop(t + d + 0.05); mod.stop(t + d + 0.05);
  }
  // Vinyl: sparse pops and crackles over a soft hiss, as one looping buffer.
  function crackle(R, t, dur, v) {
    const c = R.ctx;
    if (!R.vinyl) {
      const len = SR * 3, b = c.createBuffer(2, len, SR), r = mulberry(555);
      for (let ch = 0; ch < 2; ch++) {
        const d = b.getChannelData(ch); let hiss = 0, pop = 0;
        for (let i = 0; i < len; i++) {
          hiss += 0.05 * ((r() * 2 - 1) - hiss);
          if (r() < 0.0005) pop = (r() < 0.5 ? -1 : 1) * Math.pow(r(), 2);
          pop *= 0.82;
          d[i] = hiss * 0.25 + pop;
        }
      }
      R.vinyl = b;
    }
    END = t + dur;
    const src = c.createBufferSource(), bp = F(c, 'bandpass', 2200, 0.4), g = G(c, v);
    src.buffer = R.vinyl; src.loop = true;
    chain(src, bp, g); out(R, g, R.fx);
    src.start(t); src.stop(t + dur);
  }

  /* ---------- effects ---------- */
  function riser(R, t, dur, v, o) {
    o = o || {};
    END = t + dur + 0.05;
    const c = R.ctx, n = noiseSrc(R, t, dur), bp = F(c, 'bandpass', o.f0 || 300, o.q || 2.5), g = G(c, 0);
    bp.frequency.setValueAtTime(o.f0 || 300, t); bp.frequency.exponentialRampToValueAtTime(o.f1 || 7000, t + dur);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(v, t + dur); g.gain.linearRampToValueAtTime(0, t + dur + 0.02);
    chain(n, bp, g); out(R, g, R.fx, { verb: 0.4, pan: o.pan });
  }
  function crash(R, t, v) {
    END = t + 1.9;
    const c = R.ctx, n = noiseSrc(R, t, 2), hp = F(c, 'highpass', 4500, 0.6), g = G(c, 0);
    perc(g.gain, t, v, 0.002, 1.8);
    chain(n, hp, g); out(R, g, R.fx, { verb: 0.45 });
  }
  function swell(R, t, dur, v, o) {
    o = o || {};
    END = t + dur + 0.05;
    const c = R.ctx, n = noiseSrc(R, t, dur), bp = F(c, 'bandpass', 400, 6), g = G(c, 0), p = c.createStereoPanner();
    bp.frequency.setValueAtTime(o.f0 || 300, t); bp.frequency.exponentialRampToValueAtTime(o.f1 || 3500, t + dur * 0.6); bp.frequency.exponentialRampToValueAtTime(o.f0 || 300, t + dur);
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(v, t + dur * 0.6); g.gain.linearRampToValueAtTime(0, t + dur);
    const l = O(c, 'sine', 0.25), lg = G(c, 0.8); chain(l, lg, p.pan); l.start(t); l.stop(t + dur);
    chain(n, bp, g, p); out(R, p, R.fx, { verb: 0.6, delay: 0.3 });
  }

  /* ---------- harmony + melody ---------- */
  function chordNotes(S, ch, lo, dropRoot) {
    const pc = (S.key + ch[0]) % 12, base = lo + (((pc - lo) % 12) + 12) % 12;
    return Q[ch[1]].filter(i => !dropRoot || i % 12 !== 0).map(i => base + i);
  }
  function guitarVoicing(S, ch) {
    const v = chordNotes(S, ch, 52, true).slice(0, 4).sort((a, b) => a - b);
    if (v.length >= 3) v[v.length - 2] -= 12; // drop-2: wider, like a guitar chord shape
    return v.sort((a, b) => a - b);
  }
  function rootNote(S, ch, lo) { const pc = (S.key + ch[0]) % 12; return lo + (((pc - lo) % 12) + 12) % 12; }
  function makePhrase(r, density) {
    const out = []; let deg = 2 + Math.floor(r() * 3);
    for (let s = 0; s < 32; s++) {
      const w = s % 8 === 0 ? 0.75 : s % 4 === 0 ? 0.5 : s % 2 === 0 ? 0.32 : 0.1;
      if (r() < w * density) {
        const len = pick(r, s % 4 === 0 ? [2, 3, 4, 6] : [1, 2, 2, 3]);
        deg = clamp(deg + pick(r, [-2, -1, -1, 0, 1, 1, 2, 3]), 0, 9);
        out.push({ s, len, deg });
        s += len - 1;
      }
    }
    return out;
  }
  // 8 bars as A A' A B, each part 2 bars.
  function melody8(r, density) {
    const A = makePhrase(r, density), B = makePhrase(r, density);
    const A2 = A.map((n, i) => i >= A.length - 2 ? { s: n.s, len: n.len, deg: clamp(n.deg + pick(r, [-2, -1, 1, 2]), 0, 9) } : n);
    return [A, A2, A, B];
  }
  function degMidi(S, scale, deg, base) { const sc = SCALE[scale]; return base + 12 * Math.floor(deg / 7) + sc[deg % 7]; }
  function snapToChord(S, m, ch) {
    const pcs = Q[ch[1]].map(i => (S.key + ch[0] + i) % 12);
    for (let d = 0; d < 4; d++) { if (pcs.includes(((m + d) % 12 + 12) % 12)) return m + d; if (pcs.includes(((m - d) % 12 + 12) % 12)) return m - d; }
    return m;
  }
  // A scale note that clashes with the chord under it sounds like a wrong note. Two cases:
  // a semitone from a chord tone that is outside the scale (C over A7, which has C#): take the chord's note;
  // held a semitone above a chord tone (F over C, C over G7): move down onto the chord tone.
  function fitToChord(S, scale, m, ch, held) {
    const pcs = Q[ch[1]].map(i => (S.key + ch[0] + i) % 12), pc = ((m % 12) + 12) % 12;
    if (pcs.includes(pc)) return m;
    const inScale = q => SCALE[scale].includes(((q - S.key) % 12 + 12) % 12);
    for (const d of [-1, 1]) { const q = (pc + d + 12) % 12; if (pcs.includes(q) && !inScale(q)) return m + d; }
    if (held && pcs.includes((pc + 11) % 12)) return m - 1;
    return m;
  }
  // Plays an 8-bar melody block per call site; calls fn(bar, step, midi, lenSteps).
  function playMelody(S, mel, startBar, scale, base, chordAt, fn) {
    for (let i = 0; i < 4; i++) mel[i].forEach(n => {
      const bar = startBar + i * 2 + Math.floor(n.s / 16), step = n.s % 16;
      let m = degMidi(S, scale, n.deg, base);
      if (step % 8 === 0) m = snapToChord(S, m, chordAt(bar));
      const fit = fitToChord(S, scale, m, chordAt(bar), n.len >= 2);
      fn(bar, step, fit, n.len);
    });
  }

  // Form A A B A in 8-bar blocks, from the bar the melody enters (melIn). B has its own progression
  // (another one from the style's list) and its own melody. Every block starts on its progression's
  // first chord; the bars before melIn lead into it. The melody may rest in the second A of a cycle
  // (every 1st, 2nd or 3rd cycle, never in the first), so the closing A and B are always heard.
  function form(S, progs, prog, bpc, melIn) {
    const r = rnd(S.seed, 'form'), others = progs.filter(p => p !== prog);
    const progB = others.length ? pick(r, others) : prog, restCycle = pick(r, [1, 2, 3]);
    const block = b => Math.floor((b - melIn) / 8), isB = b => b >= melIn && block(b) % 4 === 2;
    const chordAt = b => {
      const p = isB(b) ? progB : prog, rel = b >= melIn ? (b - melIn) % 8 : b - melIn;
      const n = p.length, i = Math.floor(rel / bpc);
      return p[((i % n) + n) % n];
    };
    const melRest = b => { const k = block(b), c = Math.floor(k / 4); return k % 4 === 1 && c >= 1 && c % restCycle === 0; };
    return { chordAt, isB, melRest, density: pick(r, [0.75, 1, 1, 1.25]), regUp: r() < 0.35 };
  }
  // The higher-register variation: an octave up, but only if the whole melody (base plus up to
  // 16 semitones) stays at or below the voice's top note.
  function melLift(F, base, top) { return F.regUp && base + 28 <= top ? base + 12 : base; }

  /* ---------- styles ---------- */
  const FLAVOURS = {
    4: { progs: [[[0, 'm7'], [8, 'maj7'], [3, 'maj7'], [10, 'add9']], [[0, 'm9'], [5, 'm7'], [8, 'maj7'], [10, 'add9']], [[3, 'maj7'], [10, 'add9'], [0, 'm7'], [8, 'maj7']], [[0, 'm7'], [10, 'add9'], [8, 'maj7'], [7, 'm7']]], padModes: ['sustain', 'pulse', 'swell'], padSounds: ['saw', 'warm', 'strings', 'glass', 'hollow', 'choir', 'organ'], bpc: 4, swing: 0.04, hum: 0.003, drift: 2, sat: 0.3, lp: 16000, duck: 0.45, verbTime: 3.2, verbWet: 0.3, delayWet: 0.25, delayFb: 0.42, padDet: 12, padCut: [600, 2400], padV: 0.042 },
    1: { progs: [[[0, 'm9'], [8, 'maj7'], [3, 'maj9'], [10, 'add9']], [[0, 'm7'], [5, 'm9'], [8, 'maj7'], [7, 'm7']], [[0, 'm9'], [0, 'm9'], [10, 'add9'], [8, 'maj7']], [[0, 'm7'], [3, 'maj7'], [10, 'sus2'], [5, 'm7']]], padModes: ['sustain', 'pulse', 'sustain', 'swell'], padSounds: ['saw', 'warm', 'strings', 'glass', 'hollow', 'choir'],
      // uplifting: start on or lean on the major chords (III, VI, VII) of the minor key
      brightProgs: [[[3, 'maj9'], [10, 'add9'], [8, 'maj7'], [10, 'sus2']], [[8, 'maj9'], [3, 'add9'], [10, 'add9'], [5, 'm9']], [[0, 'm9'], [8, 'maj9'], [3, 'add9'], [10, 'add9']], [[3, 'add9'], [8, 'maj7'], [0, 'm9'], [10, 'add9']]],
      bpc: 4, swing: 0.03, hum: 0.001, drift: 0, sat: 0, lp: 17000, duck: 0.55, verbTime: 3.2, verbWet: 0.3, delayWet: 0.22, delayFb: 0.4, padDet: 10, padCut: [450, 3800], padV: 0.045 },
    2: { progs: [[[0, 'm9'], [8, 'maj9'], [5, 'm7'], [7, 'm7']], [[0, 'm9'], [3, 'maj7'], [8, 'maj9'], [10, 'dom7']], [[8, 'maj9'], [10, 'add9'], [0, 'm7'], [0, 'm9']], [[0, 'm7'], [7, 'm7'], [8, 'maj7'], [5, 'm9']]], padModes: ['sustain', 'stab', 'sustain', 'swell'], padSounds: ['saw', 'choir', 'strings', 'hollow', 'glass', 'warm'], bpc: 2, swing: 0.06, hum: 0.003, drift: 4, sat: 1.6, lp: 11000, duck: 0.4, verbTime: 3.6, verbWet: 0.36, delayWet: 0.3, delayFb: 0.5, padDet: 20, padCut: [1300, 2200], padV: 0.04 },
    3: { progs: [[[0, 'm7'], [0, 'sus2'], [10, 'add9'], [5, 'm7']], [[0, 'm7'], [0, 'm7'], [3, 'sus2'], [10, 'sus2']], [[0, 'sus2'], [5, 'm7'], [0, 'sus2'], [7, 'm7']], [[0, 'm9'], [10, 'add9'], [8, 'maj7'], [10, 'add9']]], padModes: ['sustain', 'pulse', 'stab', 'sustain'], padSounds: ['warm', 'glass', 'organ', 'hollow', 'saw', 'choir'], bpc: 4, swing: 0.12, hum: 0.012, drift: 14, sat: 0.6, lp: 15000, duck: 0.3, verbTime: 4.2, verbWet: 0.4, delayWet: 0.3, delayFb: 0.45, delayWobble: true, padDet: 12, padCut: [600, 1800], padV: 0.04 }
  };

  // Breaks are [startBar, endBar) pairs. "at": the first one starts at the chosen bar, then one every 32 bars.
  function planBreaks(S, auto) {
    if (S.brk.mode === 'none') return [];
    if (S.brk.mode === 'at') { const out = []; for (let b = S.brk.bar; b < S.B; b += S.brk.bars + 32) out.push([b, Math.min(b + S.brk.bars, S.B)]); return out; }
    return auto ? auto(S.B, S) : [];
  }
  function houseAutoBreaks(B) {
    if (B < 24) return [];
    let s = Math.floor(B * 0.55 / 4) * 4, e = s + (B >= 40 ? 8 : 4);
    if (e > B - 4) { e = B - 4; s = e - 4; }
    return [[s, e]];
  }
  // Progressive house, per flavour. Style 1: one long breakdown (about an eighth of the track).
  // Style 2: on long tracks two long breakdowns, early and late. Style 3: one short breakdown, late.
  function progressiveAutoBreaks(B, S) {
    if (B < 24) return [];
    const at = (pos, len) => { let s = Math.floor(B * pos / 4) * 4, e = s + len; if (e > B - 4) { e = B - 4; s = Math.max(4, e - len); } return [s, e]; };
    const f = S.flavour;
    if (f === 1) return [at(0.55, B >= 64 ? clamp(Math.round(B / 8 / 4) * 4, 8, 32) : B >= 40 ? 8 : 4)];
    if (f === 2 && B >= 96) { const len = clamp(Math.round(B / 10 / 4) * 4, 8, 32); return [at(0.23, len), at(0.7, len)]; }
    if (f === 3) return [at(0.65, B >= 40 ? 8 : 4)];
    return houseAutoBreaks(B);
  }
  function houseSections(S) {
    const B = S.B;
    let intro = B >= 24 ? 4 : B >= 12 ? 2 : 0;
    if (S.breaks.length) intro = Math.min(intro, S.breaks[0][0]);
    return { B, intro };
  }

  function progressive(R, S) {
    const Fl = S.fl, sec = houseSections(S), B = sec.B, on = S.on;
    const rD = rnd(S.seed, 'drums'), rB = rnd(S.seed, 'bass'), rM = rnd(S.seed, 'melody'), rX = rnd(S.seed, 'fx');
    // The variation number picks the chords and how the pad behaves, not only the details.
    const rC = rnd(S.seed, 'chords');
    const prog = Fl.brightProgs && rC() < 0.6 ? pick(rC, Fl.brightProgs) : pick(rC, Fl.progs), chordAt = b => prog[Math.floor(b / Fl.bpc) % prog.length];
    const rP = rnd(S.seed, 'padsound'), padSound = pick(rP, Fl.padSounds), padAir = rP() < 0.35;
    const padMode = pick(rC, Fl.padModes), padWave = pick(rC, ['sawtooth', 'sawtooth', 'triangle']), padLo = pick(rC, [52, 55, 58]);
    const padCut = lerp(Fl.padCut[0], Fl.padCut[1], 0.35 + rC() * 0.5), padIn = pick(rC, [0, 0, sec.intro]);
    const bassMode = S.flavour === 1 ? pick(rB, ['roll', 'roll', 'off', 'gallop']) : S.flavour === 2 ? pick(rB, ['off', 'off', 'roll']) : S.flavour === 3 ? 'poly' : pick(rB, ['roll', 'off']);
    const h = r => (r() - 0.5) * 2 * Fl.hum;
    // Style 1 on longer tracks: hi-hats fade in after a kick-and-bass intro and fade out before the end.
    const s1 = S.flavour === 1, deep = S.flavour !== 2, hatFade = s1 && B >= 32;
    const hatIn0 = Math.round(B * 0.06), hatIn1 = Math.round(B * 0.14), hatOut0 = Math.round(B * 0.88);
    const hatAmt = b => !hatFade ? 1 : b < hatIn0 ? 0 : b < hatIn1 ? (b - hatIn0 + 1) / (hatIn1 - hatIn0 + 1) : b >= hatOut0 ? Math.max(0.5, 1 - 0.5 * (b - hatOut0 + 1) / (B - hatOut0 + 1)) : 1;
    const hatV = [1, 3, 2, 2.5][S.flavour] || 1, softBreak = s1 && S.brk.mode === 'auto';

    // per-track patterns
    const arpBank = [[0, 1, 2, 3, 4, 3, 2, 1, 0, 1, 2, 3, 4, 5, 4, 3], [0, 2, 4, 2, 1, 3, 5, 3, 0, 2, 4, 2, 1, 3, 5, 6], [0, -1, 2, 1, 3, -1, 2, 4, 0, -1, 2, 1, 3, 4, 5, -1], [4, 3, 2, 0, 4, 3, 1, 0, 5, 3, 2, 0, 5, 3, 1, 2]];
    let arp = pick(rM, arpBank);
    if (S.flavour === 3) { const n = pick(rM, [5, 7]); arp = []; for (let i = 0; i < n; i++) arp.push(rM() < 0.2 ? -1 : Math.floor(rM() * 6)); }
    const polyBass = []; for (let s = 0; s < 16; s++) polyBass.push(s % 4 === 0 ? 0 : rB() < (s % 2 === 0 ? 0.6 : 0.25) ? pick(rB, [0, 0, 0, 7, 12, 10]) : null);
    const congaPat = []; for (let s = 0; s < 16; s++) congaPat.push(rD() < (s % 2 ? 0.22 : 0.35) ? pick(rD, [190, 250, 330]) : 0);
    const mel = melody8(rM, 0.7);
    const arpIn = Math.max(sec.intro, Math.floor(B * 0.2)), leadIn = Math.max(sec.intro, Math.floor(B * 0.3 / 2) * 2);
    // Style 1: a light, high melody in the second half (after the main breakdown when there is one)
    const mainBr = S.breaks.length ? S.breaks[S.breaks.length - 1] : null;
    const topIn = s1 && B >= 24 ? Math.ceil((mainBr ? mainBr[1] : Math.floor(B * 0.5)) / 2) * 2 : Infinity;
    const topBase = 72 + S.key - (S.key >= 6 ? 12 : 0), arpStart = pick(rM, [0, 1, 2, 3]);
    // Style 1: the hi-hat pattern changes every 8 bars (deterministic per variation)
    const hatVarOf = b => s1 ? Math.floor(rnd(S.seed, 'hatvar' + Math.floor(b / 8))() * 4) : 0;

    return function (b) {
      const br = S.inBreak(b), bd = !!br, ch = chordAt(b), prog01 = clamp(b / Math.max(1, B), 0, 1), lastBD = bd && b === br[1] - 1;
      const T = (s, r) => S.T(b, s) + (r ? h(r) : 0);

      // drums
      if (on.drums && !bd) {
        const kicks = [0, 4, 8, 12];
        if (S.flavour === 2 && b % 4 === 3) { kicks.pop(); kicks.push(14); }
        if (S.flavour === 2 && rD() < 0.25) kicks.push(7);
        kicks.forEach(s => { const t = T(s, rD); if (S.ok(t)) { kick(R, t, s === 7 ? 0.5 : 0.95, deep ? { f1: 42, len: 0.5 } : undefined); R.duckAt(t, Fl.duck); } });
        if (b >= sec.intro) {
          if (S.flavour === 3) [4, 12].forEach(s => { const t = T(s, rD); if (S.ok(t)) rim(R, t, 0.28, { f: 1500, verb: 0.2 }); });
          else [4, 12].forEach(s => { const t = T(s); if (S.ok(t)) clap(R, t, S.flavour === 1 ? 0.3 : 0.36); });
          if (S.flavour === 2 && rD() < 0.3) { const t = T(15); if (S.ok(t)) clap(R, t, 0.12, { d: 0.1 }); }
          if (S.flavour === 3 && rD() < 0.35) { const t = T(pick(rD, [7, 11, 14]), rD); if (S.ok(t)) rim(R, t, 0.16, { f: 2100, delay: 0.3, pan: 0.4 }); }
        }
        const ha = hatAmt(b) * hatV, hv = hatVarOf(b);
        if (s1 && ha > 0 && b >= sec.intro) {
          // 1: extra open hat late in the bar, 2: soft ride on the beats, 3: offbeat 16th accents
          if (hv === 1) { const t = T(14); if (S.ok(t)) hat(R, t, 0.07 * ha, { open: true, d: 0.18, pan: 0.3, f: 6500 }); }
          if (hv === 2) [0, 4, 8, 12].forEach(st => { const t = T(st); if (S.ok(t)) hat(R, t, 0.05 * ha, { open: true, d: 0.45, f: 4800, pan: -0.35, verb: 0.2 }); });
          if (hv === 3) [3, 7, 11, 15].forEach(st => { const t = T(st); if (S.ok(t)) shaker(R, t, 0.09 * ha, { f: 9000, d: 0.05, pan: 0.5 }); });
          if (b % 16 === 15) for (let st = 12; st < 16; st++) { const t = T(st) + S.stepD / 2; if (S.ok(t)) hat(R, t, (0.04 + 0.02 * (st - 12)) * ha, { pan: 0.25, f: 6500 }); }
        }
        for (let s = 0; s < 16; s++) {
          const t = T(s, rD); if (!S.ok(t)) continue;
          if (S.flavour === 3) {
            shaker(R, t, (0.05 + rD() * 0.07) * hatV, { pan: s % 2 ? 0.45 : -0.25 });
            if (b >= sec.intro && congaPat[s]) conga(R, t, 0.2 + rD() * 0.12, congaPat[s], { pan: congaPat[s] > 220 ? 0.35 : -0.3 });
            if (b >= sec.intro && s % 4 === 2) hat(R, t, 0.07 * hatV, { open: true, pan: -0.2 });
          } else {
            if (S.flavour === 2 && rD() < 0.3) continue;
            if (ha <= 0) continue;
            // Style 1: a quiet, wide shaker on every 16th adds the steady top end of the genre
            if (s1) shaker(R, t + 0.004, (s % 2 ? 0.1 : 0.07) * ha, { pan: s % 4 < 2 ? -0.55 : 0.55, f: 8500, d: 0.09 });
            if (s % 4 === 2 && b >= sec.intro) hat(R, t, (S.flavour === 1 ? 0.13 : 0.11) * ha, { open: true, d: s1 ? 0.24 : 0.16, pan: s1 ? -0.25 : 0, f: s1 ? 6500 : undefined });
            else hat(R, t, (s % 2 ? 0.06 : 0.09) * ha, { pan: s1 ? (s % 2 ? 0.35 : 0.2) : 0.15, d: s1 ? 0.06 : undefined, f: s1 ? 6500 : undefined });
          }
        }
      }
      if (on.drums && bd && lastBD) for (let s = 0; s < 16; s++) { const t = T(s); if (S.ok(t) && (s >= 8 || s % 2 === 0)) snare(R, t, 0.08 + 0.3 * s / 16, { verb: 0.3 }); }

      // bass
      if (on.bass && bd && softBreak && b >= sec.intro && b % 2 === 0) {
        const t = T(0); if (S.ok(t)) bass(R, t, rootNote(S, ch, 28), 2 * S.barD * 0.95, 0.2, { type: 'sub', dec: 1.5, sus: 0.6, rel: 0.4 });
      }
      if (on.bass && !bd && b >= sec.intro) {
        const root = rootNote(S, ch, deep ? 28 : 31);
        for (let s = 0; s < 16; s++) {
          const t = T(s, rB); if (!S.ok(t)) continue;
          const cut = S.flavour === 2 ? 1100 : s1 ? 420 : 700;
          if (bassMode === 'roll' && s % 4 !== 0) bass(R, t, root + (s === 15 && b % 2 ? 7 : 0), S.stepD * 0.85, s % 4 === 2 ? 0.42 : 0.26, { type: 'roll', cut, sub: s1 ? 1.25 : 0, saw: s1 ? 0.14 : 0 });
          if (bassMode === 'off' && s % 4 === 2) bass(R, t, root + (s === 14 && b % 2 ? 12 : 0), S.stepD * 1.6, 0.45, { type: 'roll', cut, q: 6, sub: s1 ? 1.25 : 0, saw: s1 ? 0.14 : 0 });
          if (bassMode === 'gallop' && (s % 4 === 2 || s % 4 === 3)) bass(R, t, root + (s === 11 ? 12 : 0), S.stepD * 0.8, s % 4 === 2 ? 0.42 : 0.32, { type: 'roll', cut: s1 ? 520 : 900, sub: s1 ? 1.25 : 0, saw: s1 ? 0.14 : 0 });
          if (bassMode === 'poly' && s === 0) bass(R, t, root, S.stepD * 3, 0.3, { type: 'sub', dec: 0.3, sus: 0.5 });
          if (bassMode === 'poly' && polyBass[s] != null && s % 4 !== 0) bass(R, t, root + polyBass[s], S.stepD * 1.2, 0.3 + rB() * 0.15, { type: 'roll', cut: 420, drift: 10, sub: 1.25, saw: 0.14 });
        }
      }

      // pads: one call per chord
      if (on.chords && b >= padIn) {
        const notes = chordNotes(S, ch, padLo), boost = bd ? 1.3 : 1;
        if (padMode === 'stab') {
          // short offbeat chord stabs, into the delay
          [2, 6, 10, 14].forEach(s => { const t = T(s); if (S.ok(t) && (s !== 10 || b % 2)) pad(R, t, notes, S.stepD * 1.4, Fl.padV * 1.6, { cut0: padCut * 1.2, det: Fl.padDet, sound: padSound === 'strings' || padSound === 'choir' ? 'saw' : padSound, a: 0.005, r: 0.18, drift: Fl.drift, verb: 0.3, delay: 0.35, width: 0.5 }); });
        } else if ((b - padIn) % Fl.bpc === 0 || b === padIn) {
          const t = S.T(b, 0), left = Fl.bpc - ((b - padIn) % Fl.bpc), dur = Math.min(left, S.bars - b) * S.barD;
          if (S.ok(t)) {
            const swell = padMode === 'swell', p0 = clamp(b / Math.max(1, B), 0, 1), p1 = clamp((b + left) / Math.max(1, B), 0, 1);
            pad(R, t, notes, dur, Fl.padV * boost * (s1 ? 1.35 : 1), {
              cut0: (swell ? lerp(Fl.padCut[0], Fl.padCut[1], p0) : padCut) * boost, cut1: swell ? lerp(Fl.padCut[0], Fl.padCut[1], p1) * boost : 0,
              det: Fl.padDet, sound: padSound, air: padAir, a: swell ? 0.7 : 0.18, r: 0.5, drift: Fl.drift, verb: 0.4, width: s1 ? 0.95 : 0.7,
              gate: padMode === 'pulse' ? S.stepD * 2 : 0, gateT: t
            });
          }
        }
      }

      // arp (Style 1 and 3) or lead (Style 2)
      if (on.melody && S.flavour !== 2 && b >= arpIn) {
        const tones = chordNotes(S, ch, 60); const all = tones.concat(tones.map(x => x + 12));
        for (let s = 0; s < 16; s++) {
          const secN = Math.floor((b - arpIn) / 16), pat = s1 && S.flavour === 1 ? arpBank[(arpStart + secN) % arpBank.length] : arp;
          const gi = b * 16 + s, idx = pat[gi % pat.length]; if (idx < 0) continue;
          const t = T(s, rM); if (!S.ok(t)) continue;
          const cut = (bd ? 700 + 900 * (b - br[0]) / Math.max(1, br[1] - br[0]) : 900 + 2600 * prog01) * (s1 ? 1.4 : 1);
          pluck(R, t, all[idx % all.length] + (s1 && secN % 2 === 1 ? 12 : 0), (s % 4 === 0 ? 0.13 : 0.09) * (S.flavour === 3 ? 0.7 + rM() * 0.5 : 1), { cut, d: S.flavour === 3 ? 0.35 : 0.22, drift: S.flavour === 3 ? 10 : 0, pan: ((gi % 3) - 1) * (s1 ? 0.5 : 0.3), delay: 0.35 });
        }
      }
      if (on.melody && s1 && b >= topIn && (b - topIn) % 8 === 0 && Math.floor((b - topIn) / 8) % 3 !== 2) {
        playMelody(S, mel, b, 'minor', topBase, chordAt, (bar, step, m, len) => {
          if (S.inBreak(bar) || bar >= B - 2) return;
          const t = S.T(bar, step); if (S.ok(t)) pluck(R, t, m, 0.075, { cut: 5200, d: Math.min(0.45, len * S.stepD), pan: step % 8 < 4 ? -0.3 : 0.3, delay: 0.4 });
        });
      }
      if (on.melody && S.flavour === 2 && b >= leadIn && (b - leadIn) % 8 === 0) {
        playMelody(S, mel, b, 'minor', 60 + S.key + (S.key < 5 ? 12 : 0), chordAt, (bar, step, m, len) => {
          const t = S.T(bar, step); if (S.ok(t)) lead(R, t, m, len * S.stepD * 0.95, 0.07, { kind: 'saw', cut: 2600, sat: 2.5, drift: 6, delay: 0.3, verb: 0.35, pan: 0.1 });
        });
      }

      // fx
      if (on.extra) {
        if ((b === sec.intro && b > 0) || S.breaks.some(x => x[1] === b)) { const t = S.T(b, 0); if (S.ok(t)) crash(R, t, 0.18); }
        const rb = S.breaks.find(x => b === Math.max(x[0], x[1] - 2));
        if (rb) { const t = S.T(b, 0); if (S.ok(t)) riser(R, t, (rb[1] - b) * S.barD, 0.25); }
        if (S.flavour === 3 && b % 16 === 12 && rX() < 0.6) { const t = S.T(b, 0); if (S.ok(t)) swell(R, t, 4 * S.barD, 0.12 + rX() * 0.06, { f1: 2000 + rX() * 3000 }); }
        if (S.flavour === 2 && b % 16 === 8 && rX() < 0.5) { const t = S.T(b, 0); if (S.ok(t)) swell(R, t, 2 * S.barD, 0.08, { f0: 800, f1: 5000 }); }
      }
    }
  }

  const BOSSA_PROGS = [
    [[2, 'm7'], [7, 'dom7'], [0, 'maj7'], [9, 'dom7b9']],
    [[0, 'maj7'], [9, 'm7'], [2, 'm7'], [7, 'dom9']],
    [[0, 'maj7'], [0, 'maj6'], [2, 'm7'], [7, 'dom7b9']],
    [[4, 'm7'], [9, 'dom7'], [2, 'm7'], [7, 'dom7']],
    [[0, 'maj7'], [5, 'dom9'], [4, 'm7'], [9, 'dom7b9']],
    [[5, 'maj7'], [4, 'm7'], [2, 'm7'], [7, 'dom9']],
    [[0, 'maj7'], [2, 'dom9'], [2, 'm7'], [7, 'dom7']],
    [[2, 'm7'], [7, 'dom9'], [4, 'm7'], [9, 'dom7b9']],
    [[0, 'maj9'], [10, 'dom9'], [0, 'maj9'], [10, 'dom9']],
    [[9, 'm7'], [2, 'm7'], [4, 'dom7b9'], [9, 'm6']] // minor: the relative minor of the key
  ];
  // Guitar comping, [even bar, odd bar] steps; thumb bass [step, interval, velocity]; cross-stick clave per bar pair.
  const BOSSA_COMP = [[[0, 3, 6, 10, 12], [2, 6, 10, 13]], [[0, 3, 6, 8, 11, 14], [0, 3, 6, 10, 13]], [[0, 6, 10], [2, 6, 8, 12]], [[0, 3, 7, 10, 12, 14], [2, 4, 7, 10, 13]]];
  const BOSSA_BASS = [[[0, 0, 0.32], [6, 7, 0.22], [8, 7, 0.28], [14, 0, 0.2]], [[0, 0, 0.32], [8, 7, 0.28]], [[0, 0, 0.32], [6, 7, 0.2], [8, 0, 0.26], [14, 7, 0.2]], [[0, 0, 0.32], [3, 0, 0.15], [8, 7, 0.28], [11, 7, 0.15]]];
  const BOSSA_CLAVE = [[[0, 6, 12], [4, 10]], [[4, 10], [0, 6, 12]], [[0, 6, 12], [2, 8, 12]], [[6, 12], [4, 10]]];

  function bossa(R, S) {
    const on = S.on, rD = rnd(S.seed, 'drums'), rC = rnd(S.seed, 'chords'), rM = rnd(S.seed, 'melody'), rX = rnd(S.seed, 'extra');
    // the variation picks the progression and the arrangement; the form gives the B section its own chords
    const rV = rnd(S.seed, 'arrange'), prog = pick(rC, BOSSA_PROGS), bpc = pick(rV, [1, 1, 2]);
    const comp = pick(rV, BOSSA_COMP), bassLine = pick(rV, BOSSA_BASS), clave = pick(rV, BOSSA_CLAVE);
    const shakerStep = pick(rV, [1, 1, 2, 0]), leadVoice = pick(rV, ['flute', 'flute', 'guitar', 'piano']);
    const B = S.B;
    const h = (r, a) => (r() - 0.5) * 2 * (a || 0.005);
    const melIn = B >= 12 ? 4 : B >= 6 ? 2 : 0, drumIn = B >= 8 ? 2 : 0;
    const F = form(S, BOSSA_PROGS, prog, bpc, melIn), chordAt = F.chordAt;
    const melA = melody8(rM, 0.8 * F.density), melB = melody8(rnd(S.seed, 'melodyB'), 0.8 * F.density);
    // flute in the upper octave; guitar and piano leads stay above the comping (base C4..B4)
    const melBase = leadVoice === 'flute' ? melLift(F, 60 + S.key + (S.key < 6 ? 12 : 0), 96) : melLift(F, 60 + S.key, leadVoice === 'guitar' ? 88 : 91);
    const padSound = pick(rnd(S.seed, 'padsound'), ['strings', 'warm', 'choir', 'organ']);

    return function (b) {
      const ch = chordAt(b), T = (s, r, a) => S.T(b, s) + (r ? h(r, a) : 0);
      // guitar comping: spread (drop-2) voicing without the root (the thumb plays it),
      // a quick downstroke on the beat and a lighter upstroke off the beat
      const pat = comp[b % 2];
      if (on.chords) {
        const notes = guitarVoicing(S, ch);
        pat.forEach((s, i) => {
          const t = T(s, rC, 0.006); if (!S.ok(t)) return;
          const next = pat[i + 1] != null ? pat[i + 1] : 16, dur = (next - s) * S.stepD * 0.92;
          const down = s % 4 === 0, spread = 0.008 + rC() * 0.01, v = (s === 0 ? 0.2 : 0.15) * (0.85 + rC() * 0.3) * (down ? 1 : 0.82);
          (down ? notes : notes.slice().reverse()).forEach((m, k) => guitar(R, t + k * spread, m, dur - k * spread, v * (0.85 + rC() * 0.25), { cents: (rC() - 0.5) * 6 }));
        });
      }
      // piano: sparse longer chords next to the guitar, or the full rhythm on its own
      if (on.keys) {
        const notes = chordNotes(S, ch, 53, true).slice(0, 4), hits = on.chords ? [[0, 6], [6, 10]] : pat.map((s, i) => [s, (pat[i + 1] != null ? pat[i + 1] : 16) - s]);
        hits.forEach(([s, len]) => {
          if (on.chords && s === 6 && rC() < 0.4) return;
          const t = T(s, rC, 0.008); if (!S.ok(t)) return;
          const v = (on.chords ? 0.075 : 0.095) * (s === 0 ? 1 : 0.85) * (0.9 + rC() * 0.2);
          notes.forEach((m, k) => piano(R, t + k * 0.004, m, len * S.stepD * 0.95, v * (k === notes.length - 1 ? 1.15 : 1)));
        });
      }
      // thumb bass
      if (on.bass && !S.inBreak(b)) {
        const root = rootNote(S, ch, 40);
        bassLine.forEach(([s, iv, v], i) => {
          const t = T(s, rC, 0.004); if (!S.ok(t)) return;
          const next = bassLine[i + 1] ? bassLine[i + 1][0] : 16;
          guitar(R, t, root + iv - (root + iv > 50 ? 12 : 0), Math.min(6, next - s) * S.stepD * 0.9, v);
        });
      }
      // brushes / shaker, cross-stick clave, soft kick
      if (on.drums && b >= drumIn && !S.inBreak(b)) {
        if (shakerStep) for (let s = 0; s < 16; s += shakerStep) { const t = T(s, rD, 0.004); if (S.ok(t)) shaker(R, t, s % 4 === 0 ? 0.07 : s % 2 ? 0.035 : 0.05, { f: 5200, d: 0.07, pan: 0.3 }); }
        clave[b % 2].forEach(s => { const t = T(s, rD); if (S.ok(t)) rim(R, t, 0.2, { f: 1650, pan: -0.25 }); });
        [0, 8].forEach(s => { const t = T(s, rD); if (S.ok(t)) kick(R, t, 0.4, { f0: 110, f1: 55, len: 0.3, clickV: 0.05 }); });
        if (rD() < 0.4) { const t = T(6, rD); if (S.ok(t)) kick(R, t, 0.22, { f0: 110, f1: 55, len: 0.25, clickV: 0.03 }); }
      }
      // melody in 8-bar blocks (A A B A), flute, nylon guitar or piano
      if (on.melody && b >= melIn && (b - melIn) % 8 === 0 && !F.melRest(b)) {
        playMelody(S, F.isB(b) ? melB : melA, b, 'major', melBase, chordAt, (bar, step, m, len) => {
          const t = S.T(bar, step) + h(rM, 0.008); if (!S.ok(t)) return;
          const d = len * S.stepD * 0.92;
          if (leadVoice === 'flute') lead(R, t, m, d, 0.11, { kind: 'flute', pan: 0.2, delay: 0.12, verb: 0.3 });
          else if (leadVoice === 'guitar') guitar(R, t, m, Math.max(d, 0.4), 0.22, { cents: (rM() - 0.5) * 4 });
          else piano(R, t, m, d, 0.1);
        });
      }
      // soft string pad
      if (on.extra && b >= Math.min(8, Math.floor(B / 2))) {
        const t = S.T(b, 0); if (S.ok(t)) pad(R, t, chordNotes(S, ch, 60), S.barD, 0.018 + rX() * 0.004, { sound: padSound, cut0: 1100, a: 0.5, r: 0.5, det: 6, verb: 0.5, width: 0.8 });
      }
    }
  }

  // Salsa: everything follows the 3-2 son clave, a two-bar cycle, on an 8th-note grid (even steps). One chord per bar.
  const SALSA_PROGS = [
    [[0, 'min'], [5, 'min'], [7, 'dom7'], [5, 'min']],
    [[0, 'm7'], [5, 'm7'], [7, 'dom7'], [0, 'm7']],
    [[0, 'min'], [10, 'maj'], [8, 'maj7'], [7, 'dom7']],
    [[5, 'm7'], [7, 'dom7'], [0, 'min'], [0, 'min']],
    [[0, 'm7'], [3, 'maj7'], [10, 'maj'], [7, 'dom7']],
    [[0, 'min'], [8, 'maj'], [10, 'maj'], [7, 'dom7']],
    [[0, 'min'], [0, 'min'], [5, 'm7'], [7, 'dom7']],
    [[5, 'min'], [10, 'maj'], [3, 'maj'], [7, 'dom7']]
  ];
  // Tumbao bass: per track one pair of bars (the 3 side and the 2 side of the clave): [step, note, length in steps].
  // Notes: r = root, 5 = the fifth (an octave down when it would go too high), n = the next chord's root, o = root an octave up.
  // Never on the downbeat; beat 4 or the "and of 4" already plays the next chord and rings into it.
  const TUMBAOS = [
    [[[6, '5', 5.4], [12, 'n', 6]], [[6, '5', 5.4], [12, 'n', 6]]],
    [[[2, 'r', 3], [6, '5', 5], [12, 'n', 6]], [[6, '5', 5.4], [12, 'n', 6]]],
    [[[6, 'r', 3.4], [10, '5', 1.8], [12, 'n', 6]], [[4, 'r', 3], [6, '5', 5], [12, 'n', 6]]],
    [[[6, '5', 5], [10, 'r', 3.4], [14, 'n', 4]], [[4, '5', 3], [10, 'r', 3.4], [14, 'n', 4]]],
    [[[4, 'r', 1.8], [6, '5', 5], [12, 'n', 6]], [[6, 'o', 3.4], [10, '5', 3.4], [14, 'n', 4]]],
    [[[6, 'r', 3.4], [8, '5', 5], [14, 'n', 4]], [[6, '5', 5.4], [10, 'r', 1.8], [12, 'n', 6]]],
    [[[2, '5', 2], [6, 'r', 3.4], [12, 'n', 6]], [[6, '5', 3.4], [12, 'o', 3], [14, 'n', 4]]]
  ];
  // A note never runs into the next one of its bar (the last note rings on into the next bar by design).
  TUMBAOS.forEach(pair => pair.forEach(bar => bar.forEach((n, i) => { if (bar[i + 1]) n[2] = Math.min(n[2], bar[i + 1][0] - n[0] - 0.2); })));
  // Conga tumbao variants: open tones [steps], slap [step]
  const CONGAS = [{ open: [12, 14], slap: 4 }, { open: [8, 12, 14], slap: 4 }, { open: [10, 12, 14], slap: 6 }];
  // Horn stab steps per clave side
  const HORNS = [[[0, 6], [4, 10]], [[0, 6, 12], [4, 10]], [[6, 12], [2, 8, 14]], [[0, 10], [4, 6]]];
  // Piano montuno: the steps of each bar of the clave cycle; the hands alternate between a chord tone in octaves and two inner notes.
  const MONTUNOS = [[[0, 2, 6, 10, 14], [2, 6, 10, 14]], [[0, 3, 6, 10, 14], [2, 6, 8, 12, 14]], [[0, 2, 6, 8, 12], [2, 6, 10, 12, 14]], [[0, 4, 6, 10, 14], [2, 6, 8, 12, 14]], [[0, 2, 6, 10, 12], [2, 4, 8, 10, 14]]];
  function salsa(R, S) {
    const on = S.on, rD = rnd(S.seed, 'drums'), rC = rnd(S.seed, 'chords'), rM = rnd(S.seed, 'melody'), rV = rnd(S.seed, 'arrange');
    const prog = pick(rC, SALSA_PROGS), montuno = pick(rV, MONTUNOS), tumbao = pick(rV, TUMBAOS), congaPat = pick(rV, CONGAS), horns = pick(rV, HORNS), leadVoice = pick(rV, ['flute', 'flute', 'vibe']), maracas = pick(rV, [true, true, false]);
    const h = (r, a) => (r() - 0.5) * 2 * (a || 0.004);
    const intro = S.B >= 12 ? 4 : S.B >= 6 ? 2 : 0;
    const F = form(S, SALSA_PROGS, prog, 1, intro), chordAt = F.chordAt;
    const melA = melody8(rM, 0.8 * F.density), melB = melody8(rnd(S.seed, 'melodyB'), 0.9 * F.density);
    const melBase = melLift(F, 60 + S.key + (S.key < 6 ? 12 : 0), 96);

    return function (b) {
      const ch = chordAt(b), T = (s, r, a) => S.T(b, s) + (r ? h(r, a) : 0);
      const three = b % 2 === 0;                                   // which side of the clave this bar is
      const mambo = b >= intro && (b - intro) % 16 >= 8;           // every second 8 bars: bell and horns
      if (on.keys) {
        const notes = chordNotes(S, ch, 60);
        montuno[b % 2].forEach((s, i) => {
          const t = T(s, rC, 0.004); if (!S.ok(t)) return;
          const v = (s === 0 ? 0.11 : 0.09) * (0.85 + rC() * 0.3);
          if (i % 2 === 0) { const m = notes[(i / 2) % notes.length]; [m, m + 12].forEach(n => piano(R, t, n, S.stepD * 1.6, v)); }
          else [notes[1], notes[2]].forEach((n, k) => piano(R, t + k * 0.003, n, S.stepD * 1.4, v * 0.85));
        });
      }
      // tumbao bass: one of several rhythms per track, never on the downbeat
      if (on.bass && b >= intro && !S.inBreak(b)) {
        const root = rootNote(S, ch, 36), next = rootNote(S, chordAt(b + 1), 36);
        const note = { r: root, 5: root + 7 > 47 ? root - 5 : root + 7, o: root + 12 > 52 ? root : root + 12, n: next };
        tumbao[three ? 0 : 1].forEach(([s, k, len]) => {
          const t = T(s, rC); if (S.ok(t)) bass(R, t, note[k], S.stepD * len, k === 'n' ? 0.36 : 0.3, { type: 'upright' });
        });
      }
      if (on.drums && !S.inBreak(b)) {
        // son clave 3-2, from the first bar: it is what everything else is built on
        (three ? [0, 6, 12] : [4, 8]).forEach(s => { const t = T(s, rD, 0.002); if (S.ok(t)) rim(R, t, 0.2, { f: 2500, pan: -0.2 }); });
        if (b >= Math.min(2, intro)) {
          // conga tumbao: per track a slap (beat 2 or the 'and of 2') and open tones near beat 4, quiet touches between
          for (let s = 0; s < 16; s += 2) {
            const t = T(s, rD); if (!S.ok(t)) continue;
            if (s === congaPat.slap) rim(R, t, 0.12, { f: 1100, d: 0.025, pan: 0.3 });
            else if (congaPat.open.includes(s)) conga(R, t, 0.3, 196, { pan: 0.3 });
            else conga(R, t, 0.06 + rD() * 0.02, 160, { d: 0.07, pan: 0.3 });
          }
          if (maracas) for (let s = 0; s < 16; s += 2) { const t = T(s, rD); if (S.ok(t)) shaker(R, t, s % 4 === 0 ? 0.05 : 0.028, { f: 5600, d: 0.05, pan: -0.35 }); }
        }
        if (b >= intro) {
          const t = T(12, rD); if (S.ok(t)) kick(R, t, 0.34, { f0: 100, f1: 52, len: 0.28, clickV: 0.03 });
          // bell on the four beats in the mambo, a soft shell pattern (cascara) in the verses
          if (mambo) [0, 4, 8, 12, 14].forEach(s => { const t2 = T(s, rD, 0.002); if (S.ok(t2)) rim(R, t2, s % 8 === 0 ? 0.17 : 0.1, { f: 820, d: 0.07, pan: 0.15 }); });
          else (three ? [0, 4, 6, 10, 14] : [2, 4, 8, 10, 14]).forEach(s => { const t2 = T(s, rD, 0.002); if (S.ok(t2)) rim(R, t2, 0.07, { f: 3100, d: 0.02, pan: 0.4 }); });
        }
      }
      // horn-like stabs in the mambo, pushed off the beat
      if (on.chords && mambo && !S.inBreak(b)) {
        const notes = chordNotes(S, ch, 64).slice(0, 3);
        horns[three ? 0 : 1].forEach(s => { const t = T(s, rC, 0.004); if (S.ok(t)) notes.forEach((m, k) => pluck(R, t + k * 0.004, m, 0.075, { d: 0.22, cut: 4200, q: 1, delay: 0.05, pan: (k - 1) * 0.25 })); });
      }
      // melody in 8-bar blocks (A A B A)
      if (on.melody && b >= intro && (b - intro) % 8 === 0 && !F.melRest(b)) {
        playMelody(S, F.isB(b) ? melB : melA, b, 'minor', melBase, chordAt, (bar, step, m, len) => {
          const t = S.T(bar, step) + h(rM, 0.006); if (!S.ok(t)) return;
          const d = len * S.stepD * 0.92;
          if (leadVoice === 'vibe') vibe(R, t, m, Math.max(d, 0.4), 0.11);
          else lead(R, t, m, d, 0.11, { kind: 'flute', pan: 0.2, delay: 0.1, verb: 0.25 });
        });
      }
    }
  }

  const LOUNGE_PROGS = [
    [[0, 'm9'], [5, 'dom9']],
    [[0, 'm9'], [3, 'maj9'], [5, 'm9'], [7, 'm7']],
    [[0, 'm9'], [10, 'maj9'], [8, 'maj7'], [7, 'm7']],
    [[5, 'm9'], [0, 'm9'], [3, 'maj9'], [10, 'add9']],
    [[0, 'm9'], [8, 'maj9'], [10, 'dom9'], [0, 'm9']],
    [[3, 'maj9'], [5, 'm9'], [8, 'maj9'], [7, 'm7']],
    [[0, 'm9'], [0, 'm9'], [5, 'dom9'], [5, 'dom9']]
  ];
  // Rhodes stab rhythms: [step, length in steps]
  const STABS = [[[0, 3], [6, 2], [10, 3]], [[2, 2], [7, 3], [12, 2]], [[3, 2], [6, 2], [11, 4]], [[0, 2], [3, 2], [8, 3], [14, 2]]];

  function lounge(R, S) {
    const Fl = S.fl, sec = houseSections(S), B = sec.B, on = S.on;
    const rD = rnd(S.seed, 'drums'), rB = rnd(S.seed, 'bass'), rC = rnd(S.seed, 'chords'), rM = rnd(S.seed, 'melody'), rX = rnd(S.seed, 'fx');
    const prog = pick(rC, LOUNGE_PROGS), bpc = 2;
    const stabA = pick(rC, STABS), stabB = pick(rC, STABS), lo = pick(rC, [55, 57, 60]);
    const h = r => (r() - 0.5) * 2 * Fl.hum;
    const bassPat = [];
    for (let s = 0; s < 16; s++) {
      const p = s === 0 ? 0.5 : s % 4 === 2 ? 0.55 : s % 2 ? 0.22 : 0.12;
      if (rB() < p) { bassPat.push([s, pick(rB, [0, 0, 0, 12, 7, 10]), pick(rB, [1, 2, 2, 3])]); }
    }
    if (!bassPat.length) bassPat.push([2, 0, 2]);
    const congaPat = []; for (let s = 0; s < 16; s++) congaPat.push(rD() < (s % 2 ? 0.2 : 0.32) ? pick(rD, [200, 260, 340]) : 0);
    const melIn = Math.max(sec.intro, Math.floor(B * 0.35 / 2) * 2);
    const F = form(S, LOUNGE_PROGS, prog, bpc, melIn), chordAt = F.chordAt;
    const melA = melody8(rM, 0.45 * F.density), melB = melody8(rnd(S.seed, 'melodyB'), 0.45 * F.density);
    const padSound = pick(rnd(S.seed, 'padsound'), ['warm', 'strings', 'choir', 'glass', 'organ', 'saw']);

    return function (b) {
      const br = S.inBreak(b), bd = !!br, ch = chordAt(b), T = (s, r) => S.T(b, s) + (r ? h(r) : 0);
      if (on.drums && !bd) {
        [0, 4, 8, 12].forEach(s => { const t = T(s); if (S.ok(t)) { kick(R, t, 0.8, { f0: 125, f1: 50, len: 0.38, clickV: 0.1 }); R.duckAt(t, Fl.duck * 0.6); } });
        if (b >= sec.intro) {
          [4, 12].forEach(s => { const t = T(s, rD); if (S.ok(t)) clap(R, t, 0.22, { verb: 0.3 }); });
          if (S.flavour === 3 && rD() < 0.35) { const t = T(pick(rD, [7, 11, 15]), rD); if (S.ok(t)) rim(R, t, 0.14, { f: 2000, pan: 0.35, delay: 0.25 }); }
        }
        for (let s = 0; s < 16; s++) {
          const t = T(s, rD); if (!S.ok(t)) continue;
          shaker(R, t, (s % 2 ? 0.035 : 0.06) + rD() * 0.02, { pan: 0.3 });
          if (b >= sec.intro && s % 4 === 2 && !(S.flavour === 2 && rD() < 0.3)) hat(R, t, 0.07, { open: true, d: 0.14, pan: -0.15 });
          if (b >= sec.intro && congaPat[s]) conga(R, t, 0.16 + rD() * 0.1, congaPat[s], { pan: congaPat[s] > 230 ? 0.4 : -0.35 });
        }
      }
      if (on.bass && !bd && b >= sec.intro) {
        const root = rootNote(S, ch, 31);
        bassPat.forEach(([s, iv, len]) => { const t = T(s, rB); if (S.ok(t)) bass(R, t, root + iv, len * S.stepD * 0.9, 0.42, { type: 'sub', dec: 0.3, sus: 0.6, drift: Fl.drift }); });
      }
      if (on.chords) {
        const notes = chordNotes(S, ch, lo, true).slice(0, 4);
        const hits = bd ? [[0, 16]] : (b % 2 ? stabB : stabA);
        hits.forEach(([s, len]) => {
          const t = T(s, rC); if (!S.ok(t)) return;
          const v = (bd ? 0.05 : 0.065) * (0.9 + rC() * 0.2);
          notes.forEach((m, k) => epiano(R, t + k * 0.003, m, len * S.stepD * 0.95, v, { drift: Fl.drift, pan: (k - 1.5) * 0.12, delay: S.flavour === 1 ? 0 : 0.15 }));
        });
      }
      if (on.melody && b >= melIn && (b - melIn) % 8 === 0) {
        playMelody(S, F.isB(b) ? melB : melA, b, 'dorian', 60 + S.key + (S.key < 5 ? 12 : 0), chordAt, (bar, step, m, len) => {
          if (S.inBreak(bar) && step > 8) return;
          const t = S.T(bar, step) + h(rM); if (S.ok(t)) vibe(R, t, m, len * S.stepD, 0.09);
        });
      }
      if (on.extra) {
        if (b % bpc === 0) { const t = S.T(b, 0); if (S.ok(t)) pad(R, t, chordNotes(S, ch, 48 + (lo - 55)), Math.min(bpc, S.bars - b) * S.barD, bd ? 0.03 : 0.018, { sound: padSound, cut0: 900, a: 0.8, r: 1, det: 8, drift: Fl.drift, verb: 0.45, width: 0.8 }); }
        if (S.breaks.some(x => x[1] === b)) { const t = S.T(b, 0); if (S.ok(t)) crash(R, t, 0.12); }
        const rb = S.breaks.find(x => b === Math.max(x[0], x[1] - 2));
        if (rb) { const t = S.T(b, 0); if (S.ok(t)) riser(R, t, (rb[1] - b) * S.barD, 0.16); }
        if (S.flavour === 3 && b % 16 === 12 && rX() < 0.5) { const t = S.T(b, 0); if (S.ok(t)) swell(R, t, 4 * S.barD, 0.08, { f1: 2500 }); }
      }
    };
  }

  function minimal(R, S) {
    const Fl = S.fl, sec = houseSections(S), B = sec.B, on = S.on;
    const rD = rnd(S.seed, 'drums'), rB = rnd(S.seed, 'bass'), rC = rnd(S.seed, 'chords'), rM = rnd(S.seed, 'melody'), rX = rnd(S.seed, 'fx');
    const prog = pick(rC, [[[0, 'm7']], [[0, 'm7'], [0, 'm7'], [10, 'add9'], [0, 'm7']], [[0, 'm9'], [5, 'm7']], [[0, 'sus2'], [0, 'm7']]]);
    const bpc = 4, chordAt = b => prog[Math.floor(b / bpc) % prog.length];
    const h = r => (r() - 0.5) * 2 * Fl.hum;
    // percussion: a new pattern every 8 bars, so the groove slowly evolves
    const percs = [];
    for (let i = 0; i < 4; i++) { const a = []; for (let s = 0; s < 16; s++) a.push(rD() < (s % 4 === 0 ? 0.05 : s % 2 ? 0.28 : 0.2) ? pick(rD, ['rim', 'click', 'click', 'tom']) : null); percs.push(a); }
    const hatMask = []; for (let s = 0; s < 16; s++) hatMask.push(s % 4 === 2 || rD() < 0.7);
    const bassPat = []; for (let s = 0; s < 16; s++) if (s % 4 !== 0 && rB() < (s % 4 === 2 ? 0.55 : 0.25)) bassPat.push([s, pick(rB, [0, 0, 0, 12, 7])]);
    if (bassPat.length < 2) bassPat.push([2, 0], [10, 0]);
    const stabPat = []; for (let s = 0; s < 16; s++) if (rC() < (s % 2 ? 0.18 : 0.12)) stabPat.push(s);
    if (!stabPat.length) stabPat.push(pick(rC, [3, 6, 10]));
    const blipPat = []; for (let s = 0; s < 32; s++) if (rM() < 0.13) blipPat.push([s, pick(rM, [0, 3, 5, 7, 10]) + 12 * pick(rM, [0, 1])]);
    const stabIn = Math.max(sec.intro, B >= 16 ? 4 : 1), blipIn = Math.max(sec.intro, Math.floor(B * 0.25));
    const rP = rnd(S.seed, 'padsound'), stabSound = pick(rP, ['saw', 'hollow', 'glass', 'warm']), droneSound = pick(rP, ['saw', 'warm', 'choir', 'strings', 'glass', 'organ']), droneAir = rP() < 0.3;

    return function (b) {
      const br = S.inBreak(b), bd = !!br, ch = chordAt(b), T = (s, r) => S.T(b, s) + (r ? h(r) : 0);
      if (on.drums && !bd) {
        [0, 4, 8, 12].forEach(s => { const t = T(s); if (S.ok(t)) { kick(R, t, 0.95, { f0: 165, f1: 50, len: 0.32, clickV: 0.3 }); R.duckAt(t, Fl.duck * 0.5); } });
        if (b >= sec.intro) [4, 12].forEach(s => { const t = T(s, rD); if (S.ok(t)) { if (S.flavour === 3) rim(R, t, 0.24, { f: 1600, verb: 0.2 }); else clap(R, t, 0.24, { d: 0.12 }); } });
        const pp = percs[Math.floor(b / 8) % percs.length];
        for (let s = 0; s < 16; s++) {
          const t = T(s, rD); if (!S.ok(t)) continue;
          if (hatMask[s] && !(S.flavour === 2 && rD() < 0.25)) hat(R, t, s % 4 === 2 ? 0.09 : 0.025 + rD() * 0.04, { open: s % 4 === 2 && b >= sec.intro, d: s % 4 === 2 ? 0.09 : 0.025, pan: 0.15 });
          if (b >= sec.intro && pp[s]) {
            const pan = (s % 3 - 1) * 0.5;
            if (pp[s] === 'rim') rim(R, t, 0.12, { f: 2400, pan, delay: 0.25 });
            else if (pp[s] === 'click') blip(R, t, 88 + (s % 5), 0.05, { d: 0.015, ratio: 3.5, pan, delay: 0.2 });
            else conga(R, t, 0.16, pick(rD, [120, 160]), { pan, d: 0.18 });
          }
        }
      }
      if (on.bass && !bd && b >= sec.intro) {
        const root = rootNote(S, ch, 31);
        bassPat.forEach(([s, iv]) => { const t = T(s, rB); if (S.ok(t)) bass(R, t, root + iv, S.stepD * 0.8, 0.45, { type: 'sub', dec: 0.08, sus: 0.4, drift: Fl.drift }); });
      }
      if (on.chords && b >= stabIn) {
        const notes = chordNotes(S, ch, 57), cut = 600 + 1400 * (0.5 + 0.5 * Math.sin(b / 6));
        stabPat.forEach(s => { const t = T(s, rC); if (S.ok(t)) pad(R, t, notes, S.stepD * 0.9, Fl.padV * 1.5, { sound: stabSound, cut0: bd ? cut * 1.4 : cut, a: 0.004, r: 0.12, det: 6, delay: 0.45, verb: 0.25, width: 0.4, drift: Fl.drift }); });
      }
      if (on.melody && b >= blipIn && b % 8 < 6) {
        const base = 60 + S.key + (S.key > 6 ? -12 : 0) + 12;
        blipPat.forEach(([s, iv]) => { if (Math.floor(s / 16) !== b % 2) return; const t = T(s % 16, rM); if (S.ok(t)) blip(R, t, base + iv, 0.07, { pan: ((s % 4) - 1.5) * 0.3, delay: 0.4, d: 0.08 }); });
      }
      if (on.extra) {
        if (b % bpc === 0) { const t = S.T(b, 0); if (S.ok(t)) pad(R, t, chordNotes(S, ch, 48), Math.min(bpc, S.bars - b) * S.barD, bd ? 0.03 : 0.014, { sound: droneSound, air: droneAir, cut0: 500, a: 1.5, r: 1.5, det: 10, drift: Fl.drift, verb: 0.5, width: 0.9 }); }
        if (S.breaks.some(x => x[1] === b)) { const t = S.T(b, 0); if (S.ok(t)) crash(R, t, 0.14); }
        const rb = S.breaks.find(x => b === Math.max(x[0], x[1] - 2));
        if (rb) { const t = S.T(b, 0); if (S.ok(t)) riser(R, t, (rb[1] - b) * S.barD, 0.2); }
        if (S.flavour === 3 && b % 16 === 12 && rX() < 0.5) { const t = S.T(b, 0); if (S.ok(t)) swell(R, t, 4 * S.barD, 0.08, { f1: 2500 }); }
      }
    };
  }


  /* ---------- acid house: step-sequenced acid bass and a drum machine ---------- */
  // Metallic hi-hat source: six detuned square waves, calculated once per render.
  function metalBuf(R) {
    if (R.metal) return R.metal;
    const c = R.ctx, n = Math.floor(SR * 0.6), b = c.createBuffer(1, n, SR), d = b.getChannelData(0);
    const fs = [205.3, 304.4, 369.6, 522.7, 540, 800].map(f => f * 2.6);
    for (let i = 0; i < n; i++) { let x = 0; for (const f of fs) x += ((i * f / SR) % 1) < 0.5 ? 1 : -1; d[i] = x / 6; }
    return (R.metal = b);
  }
  function metalHat(R, t, v, o) {
    o = o || {};
    const c = R.ctx, d = o.open ? (o.d || 0.28) : (o.d || 0.045);
    END = t + d + 0.05;
    const src = c.createBufferSource(); src.buffer = metalBuf(R);
    const bp = F(c, 'bandpass', 10000, 0.7), hp = F(c, 'highpass', o.f || 7200, 0.7), g = G(c, 0);
    perc(g.gain, t, v, 0.0008, d);
    chain(src, bp, hp, g); out(R, g, R.drums, { pan: o.pan, verb: o.verb });
    src.start(t, R.nr() * 0.2); src.stop(t + d + 0.03);
  }
  // One bar of the acid line: a single voice, so slides glide without retriggering.
  // steps: 16 x { m (midi) | null, acc, slide }; ts: the 16 step times.
  function acidBar(R, ts, steps, stepD, o) {
    const c = R.ctx, first = steps.find(x => x.m != null); if (!first) return;
    const t0 = ts[0], end = ts[15] + stepD + 0.25;
    END = end + 0.05;
    const os = O(c, o.wave || 'sawtooth', mtof(first.m));
    const lp1 = F(c, 'lowpass', o.cut, o.res), lp2 = F(c, 'lowpass', o.cut, Math.max(0.7, o.res * 0.45)), g = G(c, 0);
    const ws = c.createWaveShaper(); ws.curve = satCurve(o.drive || 1.8);
    chain(os, lp1, lp2, g, ws);
    out(R, ws, R.music, { pan: 0, delay: o.delay || 0, verb: 0.08 });
    let prevSlide = false, lastF = mtof(first.m);
    for (let i = 0; i < 16; i++) {
      const st = steps[i], ti = ts[i];
      if (st.m == null) { prevSlide = false; continue; }
      const f = mtof(st.m), vel = o.v * (st.acc ? 1.4 : 1), nextOn = i < 15 && steps[i + 1].m != null, holds = st.slide && nextOn;
      if (prevSlide) {
        os.frequency.setValueAtTime(lastF, ti); os.frequency.linearRampToValueAtTime(f, ti + stepD * 0.55);
      } else {
        os.frequency.setValueAtTime(f, ti);
        g.gain.setValueAtTime(0, ti); g.gain.linearRampToValueAtTime(vel, ti + 0.003);
        // filter envelope: opens at the note start, closes quickly (faster and higher on accents)
        const peak = Math.min(16000, o.cut + o.env * (st.acc ? 1.8 : 1)), tau = st.acc ? 0.05 : 0.09 * (o.decay || 1);
        [lp1, lp2].forEach(lp => { lp.frequency.setValueAtTime(peak, ti); lp.frequency.setTargetAtTime(o.cut, ti + 0.004, tau); });
      }
      if (!holds) { g.gain.setValueAtTime(vel, ti + stepD * 0.62); g.gain.linearRampToValueAtTime(0, ti + stepD * 0.62 + 0.012); }
      prevSlide = holds; lastF = f;
    }
    os.start(t0); os.stop(end);
  }
  function acid(R, S) {
    const on = S.on, B = S.B;
    const rD = rnd(S.seed, 'drums'), rB = rnd(S.seed, 'bass'), rC = rnd(S.seed, 'chords'), rX = rnd(S.seed, 'fx');
    const intro = B >= 24 ? 8 : B >= 12 ? 4 : 0, acidIn = intro > 0 ? Math.min(intro, 4) : 0;
    // the variation picks the root movement (per 4 bars) and two 16-step patterns
    const roots = pick(rC, [[0], [0, 0, 0, 5], [0, 0, 10, 8], [0, 3], [0, 0, 5, 3]]);
    const pool = pick(rB, [[0, 0, 0, 12, 12, 3, 7, 10], [0, 0, 12, 7, 10, 3, 15, 5], [0, 0, 0, 12, -2, 3, 5, 7]]);
    const makePat = density => {
      const p = [];
      for (let i = 0; i < 16; i++) {
        const onStep = i === 0 || rB() < density;
        p.push(onStep ? { iv: pick(rB, pool) + (rB() < 0.12 ? 12 : 0), acc: rB() < 0.28, slide: rB() < 0.22 } : { iv: null });
      }
      return p;
    };
    const A = makePat(0.68 + rB() * 0.12), Bp = makePat(0.6 + rB() * 0.15);
    const wave = pick(rB, ['sawtooth', 'sawtooth', 'square']);
    const baseCut = 260 + rB() * 260, sweepP = pick(rX, [16, 24, 32]), envP = pick(rX, [12, 20, 28]), ph = rX() * 6.28;
    const kickV = pick(rD, [[0, 4, 8, 12], [0, 4, 8, 12], [0, 4, 8, 12, 14]]);
    const openHat = pick(rD, [true, true, false]), ride = rD() < 0.4;
    const stabPat = pick(rC, [[3, 10], [6, 14], [2, 10], [7]]);

    return function (b) {
      const br = S.inBreak(b), bd = !!br, T = s => S.T(b, s), root = rootNote(S, [roots[Math.floor(b / 4) % roots.length], 'm7'], 33);
      const lastBD = bd && b === br[1] - 1;
      // drum machine
      if (on.drums && !bd) {
        kickV.forEach(s => { const t = T(s); if (S.ok(t)) { kick(R, t, s === 14 ? 0.55 : 1, { f0: 210, f1: 48, pd: 0.05, len: 0.45, clickV: 0.45 }); R.duckAt(t, 0.32); } });
        if (b >= Math.min(intro, 4)) [4, 12].forEach(s => { const t = T(s); if (S.ok(t)) clap(R, t, 0.3, { d: 0.14 }); });
        for (let s = 0; s < 16; s++) {
          const t = T(s); if (!S.ok(t)) continue;
          if (s % 4 === 2) { if (openHat && b >= 2) metalHat(R, t, 0.12, { open: true, pan: -0.15 }); else metalHat(R, t, 0.09, { pan: -0.15 }); }
          else if (b >= 1 || s % 2 === 0) metalHat(R, t, s % 2 ? 0.05 : 0.07, { pan: 0.2 });
          if (ride && b >= intro && s % 4 === 0) metalHat(R, t, 0.05, { open: true, d: 0.5, f: 5200, pan: 0.35, verb: 0.15 });
        }
      }
      if (on.drums && lastBD) for (let s = 0; s < 16; s++) { const t = T(s); if (S.ok(t) && (s >= 8 || s % 2 === 0)) snare(R, t, 0.08 + 0.32 * s / 16, { verb: 0.25 }); }
      // the acid line: filter cutoff and envelope sweep slowly; in a break the resonance rises
      if (on.bass && b >= acidIn) {
        const pat = b % 4 === 3 ? Bp : A, ts = [];
        for (let s = 0; s < 16; s++) ts.push(T(s));
        if (ts[0] >= 0 && ts[0] < S.L - 0.05) {
          const sw = 0.5 + 0.5 * Math.sin(2 * Math.PI * b / sweepP + ph), ev = 0.5 + 0.5 * Math.sin(2 * Math.PI * b / envP + ph * 1.7);
          const intoBreak = bd ? (b - br[0] + 1) / (br[1] - br[0]) : 0;
          const cut = baseCut * Math.pow(2, 2.2 * sw) * (b < intro ? 0.6 + 0.4 * b / Math.max(1, intro) : 1) * (1 + intoBreak);
          const steps = pat.map(x => x.iv == null ? { m: null } : { m: root + x.iv, acc: x.acc, slide: x.slide });
          acidBar(R, ts, steps, S.stepD, { wave, cut, res: 9 + 7 * ev + (bd ? 6 * intoBreak : 0), env: 900 + 2600 * ev, decay: 0.8 + 0.6 * (1 - ev), v: 0.2, drive: 1.6 + ev, delay: bd ? 0.3 : 0.12 });
        }
      }
      // sparse chord stabs, every other bar
      if (on.chords && b >= intro && b % 2 === 1 && !bd) {
        const notes = chordNotes(S, [roots[Math.floor(b / 4) % roots.length], 'm7'], 57);
        stabPat.forEach(s => { const t = T(s); if (S.ok(t)) pad(R, t, notes, S.stepD * 0.8, 0.05, { sound: 'saw', cut0: 2200, a: 0.003, r: 0.15, det: 7, delay: 0.4, verb: 0.25, width: 0.5 }); });
      }
      if (on.extra) {
        if ((b === intro && b > 0) || S.breaks.some(x => x[1] === b)) { const t = T(0); if (S.ok(t)) crash(R, t, 0.16); }
        const rb = S.breaks.find(x => b === Math.max(x[0], x[1] - 2));
        if (rb) { const t = T(0); if (S.ok(t)) riser(R, t, (rb[1] - b) * S.barD, 0.22); }
      }
    };
  }

  function lofi(R, S) {
    const on = S.on, B = S.B;
    const rD = rnd(S.seed, 'drums'), rB = rnd(S.seed, 'bass'), rC = rnd(S.seed, 'chords'), rM = rnd(S.seed, 'melody');
    const progs = [
      [[0, 'maj7'], [9, 'm7'], [2, 'm7'], [7, 'dom9']],
      [[2, 'm9'], [7, 'dom9'], [0, 'maj9'], [0, 'maj9']],
      [[5, 'maj7'], [4, 'm7'], [2, 'm7'], [0, 'maj7']],
      [[0, 'maj9'], [5, 'maj9']],
      [[9, 'm9'], [2, 'm9'], [7, 'dom9'], [0, 'maj9']],
      [[5, 'maj9'], [7, 'dom9'], [4, 'm7'], [9, 'm9']],
      [[2, 'm9'], [4, 'm7'], [5, 'maj9'], [7, 'dom9']],
      [[0, 'maj9'], [4, 'm7'], [9, 'm9'], [5, 'maj9']]
    ];
    const prog = pick(rC, progs), bpc = pick(rnd(S.seed, 'arrange'), [1, 1, 2]);
    const kicks = pick(rD, [[0, 10], [0, 7, 10], [0, 3, 10], [0, 8, 10]]);
    const bassPat = pick(rB, [[[0, 0, 6], [10, 0, 4]], [[0, 0, 4], [7, 7, 2], [10, 0, 4]], [[0, 0, 3], [3, 12, 2], [10, 7, 4]], [[0, 0, 8], [8, 7, 6], [14, 12, 2]]]);
    // electric piano rhythm: held, held plus a push, or a laid-back off-beat comp
    const keysPat = pick(rC, [[[0, 15]], [[0, 10], [10, 6]], [[0, 6], [7, 9]], [[3, 5], [10, 6]]]);
    const melIn = B >= 12 ? 4 : B >= 6 ? 2 : 0;
    const F = form(S, progs, prog, bpc, melIn), chordAt = F.chordAt;
    const melA = melody8(rM, 0.5 * F.density), melB = melody8(rnd(S.seed, 'melodyB'), 0.5 * F.density);
    const loose = r => (r() - 0.5) * 0.016;

    return function (b) {
      const bd = !!S.inBreak(b), ch = chordAt(b), T = (s, r) => S.T(b, s) + (r ? loose(r) : 0);
      if (on.extra && b === 0) crackle(R, 0, S.L, 0.5);
      if (on.drums && !bd) {
        kicks.forEach(s => { const t = T(s, rD); if (S.ok(t)) kick(R, t, 0.75, { f0: 120, f1: 48, len: 0.35, clickV: 0.05 }); });
        [4, 12].forEach(s => { const t = T(s, rD); if (S.ok(t)) snare(R, t, 0.32, { body: 175, d: 0.22, verb: 0.12 }); });
        if (rD() < 0.3) { const t = T(15, rD); if (S.ok(t)) snare(R, t, 0.08, { body: 175, d: 0.1 }); }
        for (let s = 0; s < 16; s++) {
          const t = T(s, rD); if (!S.ok(t)) continue;
          if (s % 2 === 0) hat(R, t, s % 4 === 0 ? 0.07 : 0.05, { f: 6500, d: 0.03, pan: 0.2 });
          else if (rD() < 0.1) hat(R, t, 0.03, { f: 6500, d: 0.02, pan: 0.2 });
        }
      }
      if (on.bass && !bd) {
        const root = rootNote(S, ch, 36);
        bassPat.forEach(([s, iv, len]) => { const t = T(s, rB); if (S.ok(t)) bass(R, t, root + iv, len * S.stepD, 0.45, { type: 'upright', dec: 0.4, sus: 0.35 }); });
      }
      if (on.chords) {
        const notes = chordNotes(S, ch, 55, true).slice(0, 4);
        const hits = keysPat.length > 1 && rC() < 0.25 ? [[0, 15]] : keysPat;
        hits.forEach(([s, len]) => {
          const t = T(s, rC); if (!S.ok(t)) return;
          notes.forEach((m, k) => epiano(R, t + k * 0.012, m, len * S.stepD, s ? 0.045 : 0.06, { drift: 10, pan: (k - 1.5) * 0.1 }));
        });
      }
      if (on.melody && b >= melIn && (b - melIn) % 8 === 0 && !F.melRest(b)) {
        playMelody(S, F.isB(b) ? melB : melA, b, 'major', 60 + S.key + (S.key < 5 ? 12 : 0), chordAt, (bar, step, m, len) => {
          if (S.inBreak(bar)) return;
          const t = S.T(bar, step) + loose(rM); if (S.ok(t)) lead(R, t, m, len * S.stepD * 0.9, 0.06, { kind: 'flute', pan: 0.2, verb: 0.35, delay: 0.15 });
        });
      }
    };
  }

  function pop(R, S) {
    const on = S.on, B = S.B;
    const rD = rnd(S.seed, 'drums'), rC = rnd(S.seed, 'chords'), rM = rnd(S.seed, 'melody');
    const progs = [
      [[0, 'maj'], [7, 'maj'], [9, 'min'], [5, 'maj']], [[9, 'min'], [5, 'maj'], [0, 'maj'], [7, 'maj']],
      [[0, 'maj'], [9, 'min'], [5, 'maj'], [7, 'maj']], [[5, 'maj'], [7, 'maj'], [4, 'min'], [9, 'min']],
      [[0, 'maj'], [5, 'maj'], [9, 'min'], [7, 'maj']], [[2, 'min'], [5, 'maj'], [0, 'maj'], [7, 'maj']],
      [[9, 'min'], [7, 'maj'], [5, 'maj'], [7, 'maj']], [[0, 'maj'], [4, 'min'], [5, 'maj'], [7, 'sus2']]
    ];
    const rV = rnd(S.seed, 'arrange'), prog = pick(rC, progs), bpc = pick(rV, [1, 1, 2]);
    const pianoPat = pick(rC, [[0, 4, 8, 12], [0, 3, 6, 8, 11, 14], [0, 6, 8, 14], [0, 2, 4, 6, 8, 10, 12, 14], [0, 3, 6, 10, 12]]);
    const kicks = pick(rD, [[0, 8], [0, 8, 10], [0, 6, 8], [0, 3, 8, 10]]);
    // bass: eighths, offbeat octaves, or root-fifth quarters
    const bassMode = pick(rV, ['eighths', 'eighths', 'octaves', 'quarters']), openHat = pick(rV, [14, 14, 6, 2]);
    const intro = B >= 12 ? 2 : 0, melIn = B >= 16 ? 4 : B >= 8 ? 2 : 0;
    const F = form(S, progs, prog, bpc, melIn), chordAt = F.chordAt;
    const melA = melody8(rM, 0.85 * F.density), melB = melody8(rnd(S.seed, 'melodyB'), 0.85 * F.density);
    const padSound = pick(rnd(S.seed, 'padsound'), ['saw', 'warm', 'strings', 'glass', 'hollow']);

    return function (b) {
      const bd = !!S.inBreak(b), ch = chordAt(b), T = s => S.T(b, s);
      if (on.drums && !bd && b >= intro) {
        kicks.forEach(s => { const t = T(s); if (S.ok(t)) kick(R, t, 0.9); });
        [4, 12].forEach(s => { const t = T(s); if (S.ok(t)) { snare(R, t, 0.3); clap(R, t, 0.18, { verb: 0.15 }); } });
        for (let s = 0; s < 16; s += 2) { const t = T(s), op = s === openHat && b % 2 === 1; if (S.ok(t)) hat(R, t, s % 4 === 0 ? 0.07 : 0.05, { open: op, d: op ? 0.15 : 0.035, pan: 0.2 }); }
        if (b % 8 === 7) for (let s = 12; s < 16; s++) { const t = T(s); if (S.ok(t)) snare(R, t, 0.12 + (s - 12) * 0.05); }
      }
      if (on.bass && !bd && b >= intro) {
        const root = rootNote(S, ch, 33);
        const o = { type: 'roll', cut: 1400, q: 2, sus: 0.6 };
        if (bassMode === 'quarters') [0, 4, 8, 12].forEach(s => { const t = T(s); if (S.ok(t)) bass(R, t, root + (s === 8 ? 7 : 0), S.stepD * 3.2, 0.4, o); });
        else for (let s = 0; s < 16; s += 2) {
          const t = T(s); if (!S.ok(t)) continue;
          const up = bassMode === 'octaves' ? s % 4 === 2 : (s === 6 || s === 14) && b % 2;
          bass(R, t, root + (up ? 12 : 0), S.stepD * 1.6, 0.38, o);
        }
      }
      if (on.chords) {
        const notes = chordNotes(S, ch, 55);
        pianoPat.forEach((s, i) => {
          const t = T(s); if (!S.ok(t)) return;
          const len = (pianoPat[i + 1] != null ? pianoPat[i + 1] : 16) - s;
          notes.forEach((m, k) => piano(R, t + k * 0.003, m, len * S.stepD, s === 0 ? 0.065 : 0.05, { partials: 4 }));
        });
        const t = T(0); if (S.ok(t)) piano(R, t, rootNote(S, ch, 43), 16 * S.stepD, 0.07, { partials: 5 });
      }
      if (on.melody && b >= melIn && (b - melIn) % 8 === 0 && !F.melRest(b)) {
        playMelody(S, F.isB(b) ? melB : melA, b, 'major', melLift(F, 60 + S.key + (S.key < 5 ? 12 : 0), 96), chordAt, (bar, step, m, len) => {
          const t = S.T(bar, step); if (S.ok(t)) pluck(R, t, m, 0.1, { wave: 'triangle', cut: 3500, d: Math.min(0.6, len * S.stepD + 0.1), delay: 0.2, verb: 0.25, pan: 0.1 });
        });
      }
      if (on.extra && b >= intro) { const t = T(0); if (S.ok(t)) pad(R, t, chordNotes(S, ch, 60), S.barD, bd ? 0.03 : 0.018, { sound: padSound, cut0: 1500, a: 0.4, r: 0.4, det: 8, verb: 0.4, width: 0.8 }); }
    };
  }

  const PIANO_PROGS = [
    [[0, 'maj9'], [7, 'maj'], [9, 'm7'], [5, 'maj7']],
    [[0, 'maj7'], [4, 'm7'], [5, 'maj7'], [7, 'sus2']],
    [[9, 'm7'], [5, 'maj7'], [0, 'add9'], [7, 'maj']],
    [[0, 'add9'], [5, 'add9']],
    [[5, 'maj7'], [7, 'add9'], [4, 'm7'], [9, 'm7']],
    [[0, 'maj7'], [2, 'm7'], [4, 'm7'], [5, 'maj7']],
    [[9, 'm7'], [7, 'add9'], [5, 'maj7'], [7, 'sus2']],
    [[2, 'm7'], [5, 'maj7'], [0, 'add9'], [0, 'maj7']]
  ];
  // Left hand: [step, interval above the root (null = octave or fifth, per bar), length in steps, velocity]
  const PIANO_BASS = [[[0, 0, 16, 0.09], [8, null, 8, 0.055]], [[0, 0, 16, 0.09]], [[0, 0, 16, 0.09], [6, 7, 10, 0.05], [10, 12, 6, 0.045]], [[0, 0, 16, 0.09], [4, 7, 12, 0.045], [8, 12, 8, 0.05], [12, 7, 4, 0.04]]];

  function pianoSolo(R, S) {
    const on = S.on, B = S.B;
    const rB = rnd(S.seed, 'bass'), rC = rnd(S.seed, 'chords'), rM = rnd(S.seed, 'melody'), rV = rnd(S.seed, 'arrange');
    const prog = pick(rC, PIANO_PROGS);
    const bpc = pick(rC, [1, 2]);
    const arp = pick(rC, [[0, 1, 2, 3, 2, 1, 0, 1], [0, 2, 1, 3, 0, 2, 1, 3], [0, 1, 2, 3, 4, 3, 2, 1], [0, 2, 3, 1, 2, 4, 3, 2]]);
    // right hand: flowing eighths, slow arpeggios (quarters), held chords or broken chords (low note, then the rest)
    const hand = pick(rV, ['eighths', 'eighths', 'slow', 'held', 'broken']), bassPat = pick(rV, PIANO_BASS);
    const melIn = B >= 12 ? 4 : B >= 6 ? 2 : 0;
    const F = form(S, PIANO_PROGS, prog, bpc, melIn), chordAt = F.chordAt;
    const melA = melody8(rM, 0.55 * F.density), melB = melody8(rnd(S.seed, 'melodyB'), 0.55 * F.density);
    const melBase = melLift(F, 60 + S.key + (S.key < 5 ? 12 : 0), 96);
    const padSound = pick(rnd(S.seed, 'padsound'), ['strings', 'warm', 'choir', 'glass']);
    const rub = r => (r() - 0.5) * 0.016;

    return function (b) {
      const bd = !!S.inBreak(b), ch = chordAt(b), T = (s, r) => S.T(b, s) + (r ? rub(r) : 0);
      if (on.bass && !bd) {
        const root = rootNote(S, ch, 36);
        bassPat.forEach(([s, iv, len, v]) => { const t = T(s, rB); if (S.ok(t)) piano(R, t, root + (iv == null ? pick(rB, [7, 12]) : iv), len * S.stepD, v); });
      }
      if (on.chords) {
        const tones = chordNotes(S, ch, 55), all = tones.concat(tones.map(x => x + 12));
        if (hand === 'eighths') arp.forEach((idx, i) => { const t = T(i * 2, rC); if (S.ok(t)) piano(R, t, all[idx % all.length], 4 * S.stepD, i === 0 ? 0.055 : 0.042, { partials: 4 }); });
        else if (hand === 'slow') arp.slice(0, 4).forEach((idx, i) => { const t = T(i * 4, rC); if (S.ok(t)) piano(R, t, all[idx % all.length], 8 * S.stepD, i === 0 ? 0.055 : 0.045, { partials: 4 }); });
        else if (hand === 'held') { const t = T(0, rC); if (S.ok(t)) tones.slice(0, 4).forEach((m, k) => piano(R, t + k * 0.012, m, 16 * S.stepD, 0.042, { partials: 4 })); }
        else [0, 6, 8, 14].forEach((s, i) => {
          const t = T(s, rC); if (!S.ok(t)) return;
          if (i % 2 === 0) piano(R, t, tones[0], 6 * S.stepD, 0.05, { partials: 4 });
          else tones.slice(1, 4).forEach((m, k) => piano(R, t + k * 0.006, m, 2 * S.stepD, 0.036, { partials: 4 }));
        });
      }
      if (on.melody && b >= melIn && (b - melIn) % 8 === 0 && !F.melRest(b)) {
        playMelody(S, F.isB(b) ? melB : melA, b, 'major', melBase, chordAt, (bar, step, m, len) => {
          const t = S.T(bar, step) + rub(rM); if (S.ok(t)) piano(R, t, m, len * S.stepD, 0.085);
        });
      }
      if (on.extra && b % bpc === 0) { const t = T(0); if (S.ok(t)) pad(R, t, chordNotes(S, ch, 60), Math.min(bpc, S.bars - b) * S.barD, 0.015, { sound: padSound, cut0: 1200, a: 1.2, r: 1.2, det: 6, verb: 0.5, width: 0.9 }); }
    };
  }

  /* ---------- catalogue ---------- */
  const STYLES = {
    progressive: {
      label: 'Progressive house', blurb: 'Rolling bass, wide pads, a long build and a drop.',
      bpm: [116, 120, 132], flavourBpm: { 2: 128 }, flavourLabels: { 1: 'Deep and uplifting' }, key: 9, scale: 'minor', flavours: true, play: progressive, autoBreaks: progressiveAutoBreaks,
      layers: [['drums', 'Drums'], ['bass', 'Bass'], ['chords', 'Pads'], ['melody', 'Arp / lead'], ['extra', 'Risers & FX']],
      rig: (S, Fl) => ({ sat: ({ 1: 0.8, 3: 1.0 })[S.flavour] ?? Fl.sat, shelf: S.flavour === 2 || S.flavour === 3 ? 6 : 0, lp: ({ 2: 15000, 3: 16000 })[S.flavour] ?? Fl.lp, verbTime: Fl.verbTime, verbWet: Fl.verbWet, delayTime: S.beat * 0.75, delayWet: Fl.delayWet, delayFb: Fl.delayFb, delayWobble: Fl.delayWobble })
    },
    lounge: {
      label: 'Lounge house', blurb: 'Warm Rhodes chords, congas and a deep, soft groove.',
      bpm: [110, 118, 124], key: 2, scale: 'minor', flavours: true, play: lounge, autoBreaks: houseAutoBreaks,
      layers: [['drums', 'Drums'], ['bass', 'Bass'], ['chords', 'Rhodes'], ['melody', 'Vibraphone'], ['extra', 'Pads & FX']],
      rig: (S, Fl) => ({ sat: Fl.sat * 0.6, lp: Math.min(Fl.lp, 14000), verbTime: Fl.verbTime * 0.8, verbWet: Fl.verbWet * 0.8, delayTime: S.beat * 0.75, delayWet: Fl.delayWet * 0.8, delayFb: Fl.delayFb * 0.8, delayWobble: Fl.delayWobble })
    },
    minimal: {
      label: 'Minimal house', blurb: 'Clicks, short stabs and a hypnotic, stripped-back groove.',
      bpm: [118, 124, 130], key: 7, scale: 'minor', flavours: true, play: minimal, autoBreaks: houseAutoBreaks,
      layers: [['drums', 'Drums'], ['bass', 'Bass'], ['chords', 'Stabs'], ['melody', 'Blips'], ['extra', 'Pads & FX']],
      rig: (S, Fl) => ({ sat: Fl.sat, lp: Fl.lp, verbTime: Fl.verbTime * 0.9, verbWet: Fl.verbWet * 0.8, delayTime: S.beat * 0.75, delayWet: Math.max(0.32, Fl.delayWet), delayFb: 0.5, delayWobble: Fl.delayWobble })
    },
    acid: {
      label: 'Acid house', blurb: 'Squelchy acid bassline, a punchy drum machine and slow filter sweeps.',
      bpm: [118, 124, 134], key: 9, scale: 'minor', flavours: false, play: acid, swing: 0.04, autoBreaks: houseAutoBreaks,
      layers: [['drums', 'Drum machine'], ['bass', 'Acid line'], ['chords', 'Stabs'], ['extra', 'FX']],
      rig: S => ({ sat: 0.7, lp: 18000, verbTime: 1.8, verbWet: 0.16, delayTime: S.beat * 0.75, delayWet: 0.2, delayFb: 0.38 })
    },
    bossa: {
      label: 'Bossa nova', blurb: 'Nylon guitar, soft brushes and a melody on flute, guitar or piano.',
      bpm: [100, 128, 150], key: 2, scale: 'major', flavours: false, play: bossa, swing: 0,
      layers: [['drums', 'Percussion'], ['bass', 'Thumb bass'], ['chords', 'Guitar'], ['keys', 'Piano', false], ['melody', 'Melody'], ['extra', 'Soft strings']],
      rig: S => ({ verbTime: 1.8, verbWet: 0.22, delayTime: S.beat * 0.75, delayWet: 0.12, delayFb: 0.25, lp: 16000 })
    },
    salsa: {
      label: 'Salsa', blurb: 'Son clave, a piano montuno, tumbao bass and congas, with a flute or vibraphone melody.',
      bpm: [140, 180, 200], key: 9, scale: 'minor', flavours: false, play: salsa, swing: 0,
      layers: [['drums', 'Percussion'], ['bass', 'Tumbao bass'], ['chords', 'Horn stabs'], ['keys', 'Piano montuno'], ['melody', 'Melody']],
      rig: S => ({ verbTime: 1.6, verbWet: 0.18, delayTime: S.beat * 0.5, delayWet: 0.1, delayFb: 0.2, lp: 16500 })
    },
    lofi: {
      label: 'Lo-fi', blurb: 'Dusty beats, a wobbly electric piano and vinyl crackle.',
      bpm: [68, 78, 92], key: 5, scale: 'major', flavours: false, play: lofi, swing: 0.2,
      layers: [['drums', 'Drums'], ['bass', 'Upright bass'], ['chords', 'Electric piano'], ['melody', 'Melody'], ['extra', 'Vinyl crackle']],
      rig: S => ({ sat: 0.9, lp: 4200, verbTime: 1.6, verbWet: 0.2, delayTime: S.beat * 0.75, delayWet: 0.1, delayFb: 0.3 })
    },
    pop: {
      label: 'Synth-pop', blurb: 'Bright piano and synths, a steady beat and a catchy lead.',
      bpm: [96, 110, 124], key: 0, scale: 'major', flavours: false, play: pop, swing: 0, autoBreaks: houseAutoBreaks,
      layers: [['drums', 'Drums'], ['bass', 'Bass'], ['chords', 'Piano'], ['melody', 'Lead'], ['extra', 'Pad']],
      rig: S => ({ verbTime: 2, verbWet: 0.22, delayTime: S.beat * 0.5, delayWet: 0.12, delayFb: 0.3, lp: 17000 })
    },
    piano: {
      label: 'Piano', blurb: 'Solo piano: arpeggios or chords, a gentle melody and soft strings.',
      bpm: [60, 80, 100], key: 7, scale: 'major', flavours: false, play: pianoSolo, swing: 0,
      layers: [['bass', 'Left hand'], ['chords', 'Accompaniment'], ['melody', 'Melody'], ['extra', 'Soft strings', false]],
      rig: S => ({ verbTime: 2.6, verbWet: 0.35, delayTime: S.beat * 0.75, delayWet: 0.05, delayFb: 0.2, lp: 16000 })
    }
  };
  const FLAVOUR_LABELS = { 4: 'Neutral', 1: 'Deep and hypnotic', 2: 'Melodic and hazy', 3: 'Loose and organic' };

  // Seconds of silence at the start (e.g. when the instruments of the intro are switched off).
  function leadSilence(buf) {
    const a = buf.getChannelData(0), b = buf.numberOfChannels > 1 ? buf.getChannelData(1) : a;
    for (let i = 0; i < a.length; i++) if (Math.abs(a[i]) > 0.003 || Math.abs(b[i]) > 0.003) return Math.max(0, i / buf.sampleRate - 0.02);
    return 0;
  }
  // Renders the track; if it starts with silence, renders it again that much longer and cuts the
  // silence off, so the track keeps its length (and a set break its time).
  async function render(opts, onProgress) {
    const L = clamp(+opts.length || 60, 5, 600);
    let buf = await renderOnce(opts, onProgress), lead = leadSilence(buf);
    if (lead < 0.5) return buf;
    // Entries scale with the length, so a longer render starts later too: extend until it covers the silence.
    let extra = 0;
    for (let i = 0; i < 3 && lead > extra + 0.05; i++) {
      extra = Math.min(100, lead * 1.4 + 1);
      const o2 = Object.assign({}, opts, { length: L + extra });
      if (opts.break && opts.break.mode === 'at') o2.break = Object.assign({}, opts.break, { at: opts.break.at + extra });
      buf = await renderOnce(o2, onProgress); lead = leadSilence(buf);
    }
    // cut so that a set break keeps its time: the extra seconds (the break was moved by them), else the silence
    const cut = opts.break && opts.break.mode === 'at' ? extra : Math.min(lead, buf.duration - L);
    const from = Math.round(cut * buf.sampleRate), n = Math.min(Math.round(L * buf.sampleRate), buf.length - from);
    const out = new AudioBuffer({ length: n, numberOfChannels: buf.numberOfChannels, sampleRate: buf.sampleRate });
    for (let ch = 0; ch < buf.numberOfChannels; ch++) out.copyToChannel(buf.getChannelData(ch).subarray(from, from + n), ch);
    out.breaks = buf.breaks.map(x => [x[0] - cut, x[1] - cut]).filter(x => x[1] > 0).map(x => [Math.max(0, x[0]), Math.min(L, x[1])]);
    return out;
  }
  function renderOnce(opts, onProgress) {
    const st = STYLES[opts.style];
    if (!st) return Promise.reject(new Error('Unknown style ' + opts.style));
    const L = clamp(+opts.length || 60, 5, 700);
    const flavour = st.flavours ? clamp(+opts.flavour || 4, 1, 4) : 0, Fl = flavour ? FLAVOURS[flavour] : {};
    const bpm = clamp(+opts.bpm || (st.flavourBpm && st.flavourBpm[flavour]) || st.bpm[1], 40, 200);
    const Ctx = root.OfflineAudioContext || root.webkitOfflineAudioContext;
    const c = new Ctx(2, Math.ceil(L * SR), SR);
    const beat = 60 / bpm, stepD = beat / 4, barD = beat * 4;
    const swing = st.swing != null ? st.swing : (Fl.swing || 0);
    const layers = {}; st.layers.forEach(l => { layers[l[0]] = l[2] !== false; }); Object.assign(layers, opts.layers || {});
    // A break at a set time: shift the whole track so a bar starts exactly then
    // (the track may begin partway into its first bar).
    const bi = opts.break || {}, brk = { mode: bi.mode === 'none' || bi.mode === 'at' ? bi.mode : 'auto', bars: [2, 4, 8].includes(+bi.bars) ? +bi.bars : 4 };
    let t0 = 0.02;
    if (brk.mode === 'at') { const at = clamp(+bi.at || 0, 0.5, L - 1); brk.bar = Math.ceil((at - 0.02) / barD); t0 = at - brk.bar * barD; }
    const S = {
      key: ((+opts.key || 0) % 12 + 12) % 12, bpm, L, beat, stepD, barD, bars: Math.ceil((L - t0) / barD) + 1, B: Math.max(1, Math.floor((L - t0) / barD)),
      seed: (+opts.seed || 1) >>> 0, on: layers, fl: Fl, flavour, brk, style: opts.style,
      T: (b, s) => t0 + b * barD + s * stepD + (s % 2 ? swing * stepD : 0),
      ok: t => t >= 0 && t < L - 0.05
    };
    S.breaks = planBreaks(S, st.autoBreaks);
    S.inBreak = b => S.breaks.find(x => b >= x[0] && b < x[1]) || null;
    const R = rig(c, st.rig(S, Fl));
    R.duckAt = (t, depth) => { const p = R.duck.gain; p.setValueAtTime(1 - depth, t); p.setTargetAtTime(1, t + 0.01, beat * 0.12); };

    const fade = Math.min(6, Math.max(1.5, L * 0.1)), og = R.out.gain;
    og.setValueAtTime(0, 0); og.linearRampToValueAtTime(1, 0.01);
    og.setValueAtTime(1, L - fade); og.linearRampToValueAtTime(0, L - 0.01);

    // Schedule bar by bar while rendering: only notes near the render position exist,
    // which keeps the render time linear in the track length.
    const playBar = st.play(R, S);
    let next = 0;
    const until = t => { while (next < S.bars && S.T(next, 0) < t) playBar(next++); };
    const chunk = Math.max(2, Math.ceil(3 / barD)) * barD, ahead = 1;
    let lazy = typeof c.suspend === 'function';
    if (lazy) {
      until(chunk + ahead);
      try {
        for (let t = chunk; t < L; t += chunk) {
          const at = t;
          c.suspend(at).then(() => {
            R.live = R.live.filter(x => { if (x[0] > at) return true; for (let i = 1; i < x.length; i++) x[i].disconnect(); return false; });
            until(at + chunk + ahead); if (onProgress) onProgress(at / L); c.resume();
          }).catch(() => { until(Infinity); try { c.resume(); } catch (e) {} });
        }
      } catch (e) { lazy = false; }
    }
    if (!lazy) until(Infinity);
    return c.startRendering().then(buf => {
      let peak = 0;
      for (let ch = 0; ch < buf.numberOfChannels; ch++) { const d = buf.getChannelData(ch); for (let i = 0; i < d.length; i++) { const a = Math.abs(d[i]); if (a > peak) peak = a; } }
      if (peak > 0) { const k = Math.min(8, 0.891 / peak); for (let ch = 0; ch < buf.numberOfChannels; ch++) { const d = buf.getChannelData(ch); for (let i = 0; i < d.length; i++) d[i] *= k; } }
      if (onProgress) onProgress(1);
      buf.breaks = S.breaks.map(x => [S.T(x[0], 0), Math.min(L, S.T(x[1], 0))]); // seconds, for the player
      return buf;
    });
  }

  // 16-bit PCM WAV.
  function toWav(buf) {
    const ch = buf.numberOfChannels, len = buf.length, bytes = 44 + len * ch * 2, ab = new ArrayBuffer(bytes), v = new DataView(ab);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, bytes - 8, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true); v.setUint32(24, buf.sampleRate, true);
    v.setUint32(28, buf.sampleRate * ch * 2, true); v.setUint16(32, ch * 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, len * ch * 2, true);
    const data = []; for (let c = 0; c < ch; c++) data.push(buf.getChannelData(c));
    let o = 44;
    for (let i = 0; i < len; i++) for (let c = 0; c < ch; c++) { const s = clamp(data[c][i], -1, 1); v.setInt16(o, s < 0 ? s * 32768 : s * 32767, true); o += 2; }
    return ab;
  }

  const api = {
    KEYS, FLAVOUR_LABELS, render, toWav,
    // Electronic styles first, then the acoustic ones.
    styles: ['progressive', 'lounge', 'minimal', 'acid', 'lofi', 'pop', 'bossa', 'salsa', 'piano'].filter(id => STYLES[id]).map(id => ({ flavourBpm: STYLES[id].flavourBpm || null, flavourLabels: Object.assign({}, FLAVOUR_LABELS, STYLES[id].flavourLabels), group: id === 'bossa' || id === 'salsa' || id === 'piano' ? 'Acoustic' : 'Electronic', id, label: STYLES[id].label, blurb: STYLES[id].blurb, bpm: STYLES[id].bpm.slice(), key: STYLES[id].key, scale: STYLES[id].scale, flavours: STYLES[id].flavours, tempo: STYLES[id].tempo !== false, breaks: !!STYLES[id].autoBreaks, layers: STYLES[id].layers.map(l => ({ id: l[0], label: l[1], on: l[2] !== false })) }))
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MusicEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
