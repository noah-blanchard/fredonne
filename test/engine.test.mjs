// Moteur Rust / WebAssembly : parité avec le JS v2, nettoyage des attaques, outils de grille.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadEngine, useJsEngine, engine, analyzePcm, transcribe, retune, keyOf, snapNotes, analyzeRhythm, tempoCandidates } from '../public/js/engine.js';
import { hum, MELODIES } from './hum.mjs';

await loadEngine(readFileSync(new URL('../public/wasm/fredonne_engine.wasm', import.meta.url)));

function decimate(pcm48) { // 48 k -> 24 k, moyenne de 2 (suffit pour comparer les deux moteurs)
  const out = new Float32Array(pcm48.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = 0.5 * (pcm48[2 * i] + pcm48[2 * i + 1]);
  return out;
}

test('le module WebAssembly se charge', () => {
  assert.equal(engine.name, 'rust');
  assert.equal(engine.version, 300);
});

test('Rust sans nettoyage = JS v2, note pour note', () => {
  const h = hum(MELODIES.mineur, { snr: 10, seed: 2 });
  const pcm = decimate(h.pcm);
  const fr = analyzePcm(pcm, 24000);
  const r = transcribe(fr, { cleanup: false });
  useJsEngine(true);
  const fj = analyzePcm(pcm, 24000);
  const j = transcribe(fj, {});
  const tj = retune(j), kj = keyOf(tj, j.map((n) => n.end - n.start));
  const sj = snapNotes(tj, { tonic: kj.tonic, scale: kj.mode, strength: 0.6 });
  useJsEngine(false);
  assert.equal(fr.f0.length, fj.f0.length);
  for (let t = 0; t < fr.f0.length; t++) assert.ok(Math.abs(fr.f0[t] - fj.f0[t]) < 1e-3);
  assert.equal(r.length, j.length);
  r.forEach((n, i) => { assert.ok(Math.abs(n.start - j[i].start) < 1e-9); assert.ok(Math.abs(n.pitch - j[i].pitch) < 1e-6); });
  const tr = retune(r), kr = keyOf(tr, r.map((n) => n.end - n.start));
  assert.deepEqual({ t: kr.tonic, m: kr.mode }, { t: kj.tonic, m: kj.mode });
  assert.deepEqual(snapNotes(tr, { tonic: kr.tonic, scale: kr.mode, strength: 0.6 }), sj);
});

test('nettoyage des attaques : les notes parasites sont absorbées', () => {
  let extraRaw = 0, extraClean = 0, onRaw = 0, onClean = 0, nTruth = 0, cleaned = 0;
  for (const mel of Object.values(MELODIES)) {
    const h = hum(mel, { seed: 2, prenote: 0.7 });
    const feat = analyzePcm(decimate(h.pcm), 24000);
    const a = transcribe(feat, { cleanup: false }), b = transcribe(feat, {});
    const hits = (ns) => h.truth.filter((t) => ns.some((n) => Math.abs(n.start - t.start) < 0.05)).length;
    extraRaw += Math.max(0, a.length - h.truth.length); extraClean += Math.max(0, b.length - h.truth.length);
    onRaw += hits(a); onClean += hits(b); nTruth += h.truth.length;
    cleaned += b.filter((n) => n.cleaned).length;
  }
  assert.ok(extraClean < extraRaw, `notes en trop ${extraClean} >= ${extraRaw}`);
  assert.ok(onClean > onRaw, `attaques ${onClean} <= ${onRaw}`);
  assert.ok(cleaned >= 4, `fragments absorbés : ${cleaned}`);
  assert.ok(onClean / nTruth > 0.85, `attaques justes ${onClean}/${nTruth}`);
});

const grid = (bpm, beats) => { const b = 60 / bpm; let t = 0.5; return beats.map((d) => { const n = { start: t, end: t + d * b * 0.9 }; t += d * b; return n; }); };

test('hypothèses de grille : le bon tempo et ses voisins', () => {
  const notes = grid(100, [1, 1, 0.5, 0.5, 1, 2, 1, 1, 0.5, 0.5, 1, 2]);
  const c = tempoCandidates(notes, {});
  assert.ok(c.length >= 2);
  assert.ok(Math.abs(c[0].bpm / 100 - 1) < 0.03 || Math.abs(c[0].bpm / 200 - 1) < 0.03, `meilleur ${c[0].bpm}`);
  assert.ok(Math.abs(c.reduce((s, x) => s + x.prob, 0) - 1) < 1e-9);
});

test('requantifier : force, tolérance et swing', () => {
  const b = 60 / 120;
  const notes = [0, 0.5, 1, 1.5, 2, 2.5].map((q, i) => ({ start: 1 + q * b + (i % 2 ? 0.04 : -0.02), end: 1 + q * b + 0.2 }));
  const full = analyzeRhythm(notes, { bpm: 120, grid: 0.5 });
  full.q.forEach((x, i) => assert.ok(Math.abs(x.s - full.q[0].s - i * 0.5) < 1e-9));
  const half = analyzeRhythm(notes, { bpm: 120, grid: 0.5, strength: 0.5 });
  half.q.forEach((x, i) => { const target = full.q[i].s; assert.ok(Math.abs(x.s - target) <= Math.abs(x.u - target) * 0.5 + 1e-9); });
  const tol = analyzeRhythm(notes, { bpm: 120, grid: 0.5, range: 0.5 });
  tol.q.forEach((x) => assert.equal(x.s, x.u));
  const sw = analyzeRhythm(notes, { bpm: 120, grid: 0.5, swing: 2 / 3 });
  sw.q.forEach((x, i) => { const off = (full.q[i].s - full.q[0].s) % 1; if (Math.abs(off - 0.5) < 1e-6) assert.ok(Math.abs(x.s - full.q[i].s - 1 / 6) < 1e-9); });
});
