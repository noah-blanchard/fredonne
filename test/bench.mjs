// Banc d'essai v1 / v2 sur fredonnements synthétiques bruités.
// node test/bench.mjs [--quick]
import '../public/js/pitch-worklet.js';
import { Transcriber, detectKey, snapToScale, estimateTempo } from '../public/js/notes.js';
import { PitchAnalyzer } from '../public/js/pyin.js';
import { notesFromFeatures, arrangeV2 } from '../public/js/pipeline.js';
import { snapNotes } from '../public/js/autotune.js';
import { hum, MELODIES } from './hum.mjs';

const { FredonneProcessor } = globalThis.FredonneMPM;
const quick = process.argv.includes('--quick');
const hard = process.argv.includes('--hard');

function runWorklet(pcm48) {
  const p = new FredonneProcessor({});
  const frames = [];
  p.onFrame = (m) => frames.push(m);
  for (let i = 0; i < pcm48.length; i += 128) p.process([[pcm48.subarray(i, i + 128)]]);
  return frames;
}

function v1(frames) {
  const tr = new Transcriber();
  for (const m of frames) tr.push({ t: m.t, f: m.f, c: m.c, rms: m.rms });
  const raw = tr.finish();
  const k = detectKey(raw);
  const midi = raw.map((n) => snapToScale(n.pitch, k.tonic, k.mode));
  return { notes: raw.map((n, i) => ({ start: n.start, end: n.end, midi: midi[i] })), bpm: estimateTempo(raw) };
}

function v2(frames) {
  const a = new PitchAnalyzer({ rate: frames[0].rate });
  for (const m of frames) a.push(m.pcm);
  const feat = a.finish({});
  const r = notesFromFeatures(feat);
  const midi = snapNotes(r.raw.map((n) => n.tuned), { tonic: r.key.tonic, scale: r.key.mode, strength: 0.6 });
  const arr = arrangeV2(r.raw, { tonic: r.key.tonic, scale: r.key.mode, strength: 0.6, bpm: r.bpm, grid: 'auto' });
  return { notes: r.raw.map((n, i) => ({ start: n.start, end: n.end, midi: midi[i] })), bpm: r.bpm, arr };
}

function score(det, truth) {
  const used = new Set();
  let on = 0, cnp = 0;
  const pairs = [];
  for (let i = 0; i < truth.length; i++) {
    let best = -1, bd = 0.05;
    det.forEach((d, j) => { if (!used.has(j) && Math.abs(d.start - truth[i].start) < bd) { bd = Math.abs(d.start - truth[i].start); best = j; } });
    if (best >= 0) { used.add(best); on++; pairs.push([i, best]); }
  }
  // fredonner n'a pas de référence absolue : une transposition globale d'un demi-ton n'est pas une erreur de note
  for (const sh of [0, -1, 1]) cnp = Math.max(cnp, pairs.filter(([i, j]) => det[j].midi + sh === truth[i].midi).length);
  const f = (k) => (2 * k) / (det.length + truth.length);
  return { onF: f(on), noteF: f(cnp), pairs, n: det.length };
}

function tempoOk(est, ref) {
  const r = est / ref;
  if (Math.abs(r - 1) < 0.04) return 'ok';
  if (Math.abs(r - 2) < 0.08 || Math.abs(r - 0.5) < 0.02) return 'x2';
  return 'faux';
}

function rhythmAcc(arr, truth, pairs, bpmEst, bpmRef) {
  // écarts entre attaques successives appariées, en temps, au facteur ×2/÷2 près
  const beat = 60 / bpmEst;
  let ratio = 1;
  const rr = bpmEst / bpmRef;
  if (Math.abs(rr - 2) < 0.15) ratio = 2; else if (Math.abs(rr - 0.5) < 0.04) ratio = 0.5;
  const byRaw = new Map(arr.map((n) => [n.i, n.start / beat / ratio]));
  let ok = 0;
  for (let k = 1; k < pairs.length; k++) {
    const [ti0, di0] = pairs[k - 1], [ti1, di1] = pairs[k];
    if (!byRaw.has(di0) || !byRaw.has(di1)) continue;
    if (Math.abs((byRaw.get(di1) - byRaw.get(di0)) - (truth[ti1].beat - truth[ti0].beat)) < 0.01) ok++;
  }
  return ok / Math.max(1, truth.length - 1);
}

const snrs = quick ? [null, 10] : [null, 20, 10, 5];
const seeds = quick ? [1] : [1, 2, 3];
const rows = [];
const agg = {};
for (const [name, mel] of Object.entries(MELODIES)) {
  for (const snr of snrs) {
    for (const seed of seeds) {
      const h = hum(mel, { snr, seed, hard, octave: seed === 3 ? -1 : 0 });
      const frames = runWorklet(h.pcm);
      const t1 = performance.now();
      const a = v1(frames);
      const t2 = performance.now();
      const b = v2(frames);
      const t3 = performance.now();
      const s1 = score(a.notes, h.truth), s2 = score(b.notes, h.truth);
      const key = snr == null ? 'propre' : `${snr} dB`;
      agg[key] ||= { n: 0, on1: 0, on2: 0, nf1: 0, nf2: 0, t1: 0, t2: 0, ry: 0, ms: 0 };
      const g = agg[key];
      g.n++; g.on1 += s1.onF; g.on2 += s2.onF; g.nf1 += s1.noteF; g.nf2 += s2.noteF;
      g.t1 += tempoOk(a.bpm, h.bpm) === 'ok' ? 1 : 0;
      g.t2 += tempoOk(b.bpm, h.bpm) !== 'faux' ? 1 : 0;
      g.ry += rhythmAcc(b.arr, h.truth, s2.pairs, b.bpm, h.bpm);
      g.ms += (t3 - t2) / (h.pcm.length / 48000);
      rows.push(`${name.padEnd(7)} ${key.padEnd(7)} s${seed}  v1 notes ${s1.n}/${h.truth.length} F ${s1.noteF.toFixed(2)} bpm ${a.bpm}  |  v2 notes ${s2.n}/${h.truth.length} F ${s2.noteF.toFixed(2)} att ${s2.onF.toFixed(2)} bpm ${b.bpm} (${h.bpm}) ${tempoOk(b.bpm, h.bpm)} rythme ${rhythmAcc(b.arr, h.truth, s2.pairs, b.bpm, h.bpm).toFixed(2)}`);
    }
  }
}
console.log(rows.join('\n'));
console.log('\nMoyennes        v1 notes justes | v2 notes justes | v2 attaques | tempo v1 | tempo v2 (x2 accepté) | rythme v2 | ms calcul v2 par s');
for (const [k, g] of Object.entries(agg)) {
  console.log(`${k.padEnd(8)}  ${(g.nf1 / g.n * 100).toFixed(0).padStart(5)} %        | ${(g.nf2 / g.n * 100).toFixed(0).padStart(5)} %        | ${(g.on2 / g.n * 100).toFixed(0).padStart(5)} %    | ${(g.t1 / g.n * 100).toFixed(0).padStart(4)} %   | ${(g.t2 / g.n * 100).toFixed(0).padStart(4)} %               | ${(g.ry / g.n * 100).toFixed(0).padStart(4)} %   | ${(g.ms / g.n).toFixed(0)}`);
}
