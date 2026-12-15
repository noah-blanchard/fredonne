// Tests du moteur : node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Transcriber, arrange, detectKey, estimateTempo, snapToScale, freqToMidi, midiToFreq, noteName } from '../public/js/notes.js';
import { encodeMidi, decodeMidi } from '../public/js/midi.js';

const workletSrc = readFileSync(new URL('../public/js/pitch-worklet.js', import.meta.url), 'utf8');

function loadWorklet(sr) {
  const ctx = { sampleRate: sr, globalThis: {} };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(workletSrc, ctx);
  return ctx.FredonneMPM;
}

// PRNG déterministe
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

/** Voix fredonnée synthétique : harmoniques décroissantes, vibrato, jitter, souffle, attaques. */
function hum(melody, sr, { seed = 1, noise = 0.01, gapsBetween = 0.05, vibrato = 0.25 } = {}) {
  const rand = rng(seed);
  const total = melody.reduce((a, n) => a + n.dur + gapsBetween, 0.3);
  const x = new Float32Array(Math.ceil(total * sr));
  let t = 0.15, phase = 0;
  for (const n of melody) {
    const f0 = midiToFreq(n.midi + (n.cents || 0) / 100);
    const len = Math.floor(n.dur * sr);
    const start = Math.floor(t * sr);
    const amp = n.amp ?? 0.3;
    for (let i = 0; i < len; i++) {
      const tt = i / sr;
      const vib = 1 + (vibrato / 100) * 5.8 * Math.sin(2 * Math.PI * 5.5 * tt) * Math.min(1, tt / 0.2) * 0.1;
      const f = f0 * vib * (1 + 0.002 * (rand() - 0.5));
      phase += (2 * Math.PI * f) / sr;
      const env = Math.min(1, tt / 0.03) * Math.min(1, (n.dur - tt) / 0.04);
      let s = 0;
      for (let k = 1; k <= 8; k++) s += Math.sin(k * phase) / Math.pow(k, 1.6) * (k === 2 ? 1.3 : 1);
      x[start + i] += amp * env * s * 0.6;
    }
    t += n.dur + gapsBetween;
  }
  for (let i = 0; i < x.length; i++) x[i] += noise * (rand() * 2 - 1);
  return x;
}

function runPipeline(x, sr, topts) {
  const M = loadWorklet(sr);
  const proc = new M.FredonneProcessor({});
  const frames = [];
  proc.onFrame = (m) => frames.push(m);
  for (let i = 0; i < x.length; i += 128) proc.process([[x.subarray(i, i + 128)]]);
  const tr = new Transcriber(topts);
  for (const f of frames) tr.push(f);
  return { frames, notes: tr.finish(), tr };
}

test('MPM : sinus et voix riche en harmoniques, erreur < 5 cents de 70 à 1000 Hz', () => {
  for (const sr of [44100, 48000]) {
    const M = loadWorklet(sr);
    const rate = sr / 2;
    const det = new M.MPMDetector(rate, { window: 1024 });
    for (const f of [70, 98, 147, 220, 330, 440, 523.25, 784, 1000]) {
      const x = new Float32Array(1024);
      for (let i = 0; i < 1024; i++) {
        let s = 0;
        for (let k = 1; k <= 6; k++) s += Math.sin((2 * Math.PI * k * f * i) / rate) / (k * k) * (k === 2 ? 2 : 1);
        x[i] = s;
      }
      const r = det.detect(x);
      const cents = 1200 * Math.log2(r.f / f);
      assert.ok(Math.abs(cents) < 5, `sr=${sr} f=${f} -> ${r.f.toFixed(2)} (${cents.toFixed(1)} c)`);
      assert.ok(r.c > 0.9, `clarté ${r.c}`);
    }
  }
});

test('MPM : bruit blanc non voisé', () => {
  const M = loadWorklet(48000);
  const det = new M.MPMDetector(24000, { window: 1024 });
  const rand = rng(7);
  let voiced = 0;
  for (let k = 0; k < 50; k++) {
    const x = Float32Array.from({ length: 1024 }, () => rand() * 2 - 1);
    const r = det.detect(x);
    if (r.f > 0 && r.c >= 0.8) voiced++;
  }
  assert.ok(voiced <= 2, `${voiced}/50 trames de bruit classées voisées`);
});

const FRERE = [ // Frère Jacques en Do, voix d'homme (Do3 = 48)
  { midi: 48, dur: 0.4 }, { midi: 50, dur: 0.4 }, { midi: 52, dur: 0.4 }, { midi: 48, dur: 0.4 },
  { midi: 48, dur: 0.4 }, { midi: 50, dur: 0.4 }, { midi: 52, dur: 0.4 }, { midi: 48, dur: 0.4 },
  { midi: 52, dur: 0.4 }, { midi: 53, dur: 0.4 }, { midi: 55, dur: 0.8 },
];

test('Pipeline complet : Frère Jacques fredonné (voix grave, 48 kHz)', () => {
  const x = hum(FRERE, 48000, { seed: 3, noise: 0.01 });
  const { notes, frames } = runPipeline(x, 48000);
  if (process.env.DBG) { console.log(JSON.stringify(notes.map(n=>[n.midi,+n.start.toFixed(3),+n.end.toFixed(3)]))); for (const f of frames) if (f.t>1.35&&f.t<1.56) console.log(f.t.toFixed(3), f.f?freqToMidi(f.f).toFixed(2):'-', f.c.toFixed(2), f.rms.toFixed(4)); }
  assert.deepEqual(notes.map((n) => n.midi), FRERE.map((n) => n.midi), JSON.stringify(notes.map((n) => [n.midi, n.start.toFixed(2), n.end.toFixed(2)])));
  // timing : attaques à ±30 ms
  let t = 0.15;
  FRERE.forEach((n, i) => {
    assert.ok(Math.abs(notes[i].start - t) < 0.03, `attaque ${i}: ${notes[i].start} vs ${t}`);
    t += n.dur + 0.05;
  });
});

test('Pipeline : voix aiguë, 44.1 kHz, plus de souffle, notes légèrement fausses', () => {
  const mel = [
    { midi: 69, dur: 0.3, cents: 20 }, { midi: 71, dur: 0.3, cents: -25 }, { midi: 72, dur: 0.6, cents: 10 },
    { midi: 76, dur: 0.3 }, { midi: 74, dur: 0.3, cents: -15 }, { midi: 72, dur: 0.9 },
  ];
  const x = hum(mel, 44100, { seed: 11, noise: 0.03 });
  const { notes } = runPipeline(x, 44100);
  assert.deepEqual(notes.map((n) => n.midi), mel.map((n) => n.midi));
});

test('Pipeline : notes liées sans silence (legato) et notes répétées ré-articulées', () => {
  const legato = [{ midi: 60, dur: 0.35 }, { midi: 62, dur: 0.35 }, { midi: 64, dur: 0.35 }, { midi: 62, dur: 0.35 }];
  const x1 = hum(legato, 48000, { seed: 5, gapsBetween: 0 });
  assert.deepEqual(runPipeline(x1, 48000).notes.map((n) => n.midi), [60, 62, 64, 62]);

  // "ta ta ta" : même hauteur, creux d'énergie de 25 ms sans silence complet
  const sr = 48000;
  const x2 = hum([{ midi: 57, dur: 1.2 }], sr, { seed: 9 });
  const s0 = Math.floor(0.15 * sr);
  for (const c of [0.4, 0.8]) {
    const ci = s0 + Math.floor(c * sr);
    for (let i = -Math.floor(0.03 * sr); i < Math.floor(0.03 * sr); i++) {
      const w = 0.15 + 0.85 * Math.abs(i) / (0.03 * sr);
      x2[ci + i] *= w;
    }
  }
  const rr = runPipeline(x2, sr); const rep = rr.notes;
  if (process.env.DBG) { console.log(JSON.stringify(rep.map(n=>[n.midi,+n.start.toFixed(3),+n.end.toFixed(3)]))); for (const f of rr.frames) if ((f.t>0.45&&f.t<0.65)||(f.t>0.85&&f.t<1.05)) console.log(f.t.toFixed(3), f.c.toFixed(2), f.rms.toFixed(4)); }
  assert.equal(rep.length, 3, JSON.stringify(rep));
  assert.ok(rep.every((n) => n.midi === 57));
});

test('Pipeline : un saut d\'octave transitoire de 30 ms est replié', () => {
  const sr = 48000;
  const mel = [{ midi: 55, dur: 0.8 }];
  const x = hum(mel, sr, { seed: 2 });
  // remplace 30 ms au milieu par l'octave supérieure
  const a = Math.floor((0.15 + 0.4) * sr), b = a + Math.floor(0.03 * sr);
  const f = midiToFreq(67);
  for (let i = a; i < b; i++) x[i] = 0.18 * Math.sin((2 * Math.PI * f * i) / sr);
  const { notes } = runPipeline(x, sr);
  assert.deepEqual(notes.map((n) => n.midi), [55]);
});

test('Tonalité, calage sur gamme, tempo, quantification', () => {
  const notes = FRERE.map((n, i) => ({ start: i * 0.3, end: i * 0.3 + 0.25, pitch: n.midi + 0.1, midi: n.midi, vel: 90 }));
  const k = detectKey(notes);
  assert.equal(k.tonic, 0);
  assert.equal(k.mode, 'major');
  assert.equal(snapToScale(60.8, 0, 'major'), 60);
  assert.equal(snapToScale(61.6, 0, 'major'), 62);
  assert.equal(snapToScale(66.4, 9, 'pentaMin'), 67);
  assert.equal(estimateTempo(notes), 100); // croches à 0.3 s = 100 BPM
  const q = arrange(notes.map((n) => ({ ...n, start: n.start + 0.02 })), { bpm: 100, grid: 0.5, snap: true, tonic: 0, scale: 'major', transpose: 12 });
  assert.equal(q.length, notes.length);
  q.forEach((n, i) => {
    assert.ok(Math.abs(n.start - i * 0.3) < 1e-9);
    assert.equal(n.midi, FRERE[i].midi + 12);
  });
});

test('arrange : monophonique, suppression et correction manuelle', () => {
  const raw = [
    { start: 0, end: 0.5, pitch: 60, vel: 80 },
    { start: 0.3, end: 0.6, pitch: 62, vel: 80, deleted: true },
    { start: 0.4, end: 0.9, pitch: 64.2, vel: 80, fixed: 65 },
  ];
  const a = arrange(raw, { bpm: 120, grid: 0 });
  assert.equal(a.length, 2);
  assert.ok(Math.abs(a[0].end - 0.4) < 1e-9);
  assert.equal(a[1].midi, 65);
});

test('MIDI : aller-retour encodage / décodage', () => {
  const notes = [
    { start: 0, end: 0.6, midi: 60, vel: 100 },
    { start: 0.6, end: 1.2, midi: 64, vel: 70 },
    { start: 1.5, end: 3, midi: 67, vel: 127 },
  ];
  const bytes = encodeMidi(notes, { bpm: 100, ppq: 480, program: 0, name: 'Test é' });
  assert.equal(String.fromCharCode(...bytes.slice(0, 4)), 'MThd');
  const d = decodeMidi(bytes);
  assert.equal(d.ppq, 480);
  assert.ok(Math.abs(d.bpm - 100) < 0.01);
  assert.deepEqual(d.notes.map((n) => [n.tick, n.dur, n.midi, n.vel]), [[0, 480, 60, 100], [480, 480, 64, 70], [1200, 1200, 67, 127]]);
});

test('noms de notes', () => {
  assert.equal(noteName(69), 'La4');
  assert.equal(noteName(60, false), 'C4');
  assert.ok(Math.abs(freqToMidi(261.6256) - 60) < 1e-3);
});

test('Robustesse : vibrato ±50 cents et trémolo ±25 % ne coupent pas la note', () => {
  const sr = 48000;
  const x = hum([{ midi: 62, dur: 1.5 }], sr, { seed: 4, vibrato: 0 });
  // ré-synthèse avec vibrato large et trémolo
  const f0 = midiToFreq(62);
  let ph = 0;
  const s0 = Math.floor(0.15 * sr), len = Math.floor(1.5 * sr);
  for (let i = 0; i < len; i++) {
    const tt = i / sr;
    const f = f0 * Math.pow(2, (0.5 * Math.sin(2 * Math.PI * 5.5 * tt)) / 12);
    ph += (2 * Math.PI * f) / sr;
    const env = Math.min(1, tt / 0.03) * Math.min(1, (1.5 - tt) / 0.04) * (1 + 0.25 * Math.sin(2 * Math.PI * 4 * tt));
    let s = 0;
    for (let k = 1; k <= 6; k++) s += Math.sin(k * ph) / Math.pow(k, 1.5);
    x[s0 + i] = 0.2 * env * s;
  }
  const { notes } = runPipeline(x, sr);
  assert.deepEqual(notes.map((n) => n.midi), [62], JSON.stringify(notes));
});

test('Performance : le worklet tourne bien plus vite que le temps réel', () => {
  const sr = 48000;
  const x = hum(FRERE, sr, { seed: 1 });
  const t0 = performance.now();
  runPipeline(x, sr);
  const ms = performance.now() - t0;
  const audioMs = (x.length / sr) * 1000;
  console.log(`# temps réel x${(audioMs / ms).toFixed(1)}`);
  assert.ok(audioMs / ms > 5);
});

test('Notes rapides : doubles croches legato à 140 BPM', () => {
  const mel = [60, 62, 64, 65, 67, 65, 64, 62].map((midi) => ({ midi, dur: 0.107 }));
  const x = hum(mel, 48000, { seed: 21, gapsBetween: 0 });
  assert.deepEqual(runPipeline(x, 48000).notes.map((n) => n.midi), mel.map((n) => n.midi));
});
