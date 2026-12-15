// Tests de la chaîne v2 : pYIN, HMM de notes, auto-tune, tempo et grille, WAV.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzePcm, estimateFloor } from '../public/js/pyin.js';
import { analyzeVoice, arrangeV2 } from '../public/js/pipeline.js';
import { tuningOffset, retune, keyOf, snapNotes } from '../public/js/autotune.js';
import { analyzeRhythm } from '../public/js/rhythm.js';
import { encodeWav } from '../public/js/wav.js';
import { FFT } from '../public/js/fft.js';
import { hum, MELODIES } from './hum.mjs';

const R = 24000;

test('FFT : aller-retour', () => {
  const f = new FFT(64);
  const re = Float64Array.from({ length: 64 }, (_, i) => Math.sin(i) + 0.3 * i), im = new Float64Array(64);
  const re0 = Float64Array.from(re);
  f.transform(re, im); f.transform(re, im, true);
  for (let i = 0; i < 64; i++) assert.ok(Math.abs(re[i] / 64 - re0[i]) < 1e-9);
});

test('pYIN : hauteur stable, silence non voisé', () => {
  const x = new Float32Array(R * 1.5);
  for (let i = 0; i < R; i++) { const t = i / R; let v = 0; for (let k = 1; k <= 6; k++) v += Math.sin(2 * Math.PI * 196 * k * t) / k; x[i] = 0.2 * v; }
  const f = analyzePcm(x, R);
  const mid = f.times.findIndex((t) => t > 0.5);
  assert.ok(Math.abs(f.f0[mid] - 196) < 1, `f0 ${f.f0[mid]}`);
  const sil = f.times.findIndex((t) => t > 1.25);
  assert.equal(f.f0[sil], 0);
});

test('plancher de bruit robuste', () => {
  const rms = [...Array(100).fill(0.001), ...Array(300).fill(0.05)];
  assert.ok(Math.abs(estimateFloor(rms) - 0.001) < 1e-6);
});

test('auto-tune : décalage global, dérive, tonalité, aimantation', () => {
  const notes = [60, 62, 64, 65, 67, 65, 64, 62, 60].map((m, i) => ({ start: i * 0.5, end: i * 0.5 + 0.4, pitch: m + 0.3 + i * 0.02 }));
  assert.ok(Math.abs(tuningOffset(notes) - 0.38) < 0.05, 'décalage ' + tuningOffset(notes));
  const tuned = retune(notes);
  assert.deepEqual(tuned.map(Math.round), [60, 62, 64, 65, 67, 65, 64, 62, 60]);
  const k = keyOf(tuned, notes.map(() => 0.4));
  assert.equal(k.tonic, 0);
  // note hors gamme à mi-chemin : aimantée vers la gamme à 100 %, gardée à 0 %
  const t2 = [60, 62, 63.45, 65];
  assert.deepEqual(snapNotes(t2, { tonic: 0, scale: 'major', strength: 1 }), [60, 62, 64, 65]);
  assert.equal(snapNotes(t2, { tonic: 0, scale: 'major', strength: 0 })[2], 63);
});

test('rythme : tempo libre retrouvé et grille croche', () => {
  const bpm = 104, b = 60 / bpm;
  const beats = [0, 1, 1.5, 2, 3, 4, 4.5, 5, 5.5, 6, 7];
  const notes = beats.map((q, i) => ({ start: 0.4 + q * b + (i % 3 - 1) * 0.015, end: 0.4 + (beats[i + 1] ?? q + 1) * b - 0.05 }));
  const r = analyzeRhythm(notes);
  assert.ok(Math.abs(r.bpm / bpm - 1) < 0.04, `bpm ${r.bpm}`);
  const q0 = r.q[0].s;
  assert.deepEqual(r.q.map((x) => x.s - q0), beats);
});

test('rythme : métronome, latence estimée', () => {
  const bpm = 90, b = 60 / bpm, lat = 0.12, origin = 2;
  const beats = [0, 1, 2, 2.5, 3, 4, 6];
  const notes = beats.map((q) => ({ start: origin + lat + q * b, end: origin + lat + q * b + 0.3 }));
  const r = analyzeRhythm(notes, { bpm, origin });
  assert.ok(Math.abs(r.latency - lat) < 0.03, `latence ${r.latency}`);
  assert.deepEqual(r.q.map((x) => x.s), beats);
});

test('chaîne complète sur fredonnement bruité (10 dB, faux de 35 cents, dérive)', () => {
  const h = hum(MELODIES.frere, { rate: R, snr: 10, seed: 4 });
  const { raw, key, bpm } = analyzeVoice(h.pcm, R);
  assert.equal(raw.length, h.truth.length);
  assert.equal(key.tonic, 0);
  assert.ok(Math.abs(bpm / h.bpm - 1) < 0.04, `bpm ${bpm}`);
  const arr = arrangeV2(raw, { tonic: key.tonic, scale: key.mode, strength: 0.6, bpm, grid: 'auto' });
  assert.deepEqual(arr.map((n) => n.midi), h.truth.map((n) => n.midi));
  const beat = 60 / bpm;
  assert.deepEqual(arr.map((n) => Math.round((n.start / beat) * 4) / 4), h.truth.map((n) => n.beat));
});

test('notes répétées « mm-mm » séparées', () => {
  const h = hum(MELODIES.clair, { rate: R, snr: 20, seed: 1 });
  const { raw } = analyzeVoice(h.pcm, R);
  assert.equal(raw.length, h.truth.length);
});

test('WAV : en-tête et taille', () => {
  const b = encodeWav(new Float32Array(1000).fill(0.5), 24000);
  assert.equal(String.fromCharCode(...b.slice(0, 4)), 'RIFF');
  assert.equal(b.length, 44 + 2000);
  assert.equal(new DataView(b.buffer).getUint32(24, true), 24000);
});
