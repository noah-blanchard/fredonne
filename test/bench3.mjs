// Banc d'essai v3 : moteur JS v2 / moteur Rust (sans et avec nettoyage des attaques).
// node test/bench3.mjs [--quick] [--hard] [--prenote=0.6]
import { readFileSync } from 'node:fs';
import '../public/js/pitch-worklet.js';
import { loadEngine, useJsEngine, Analyzer, transcribe } from '../public/js/engine.js';
import { describeNotes, arrangeV2 } from '../public/js/pipeline.js';
import { snapNotes } from '../public/js/engine.js';
import { hum, MELODIES } from './hum.mjs';

const { FredonneProcessor } = globalThis.FredonneMPM;
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? Number(a.split('=')[1]) : d; };
const quick = process.argv.includes('--quick');
const hard = process.argv.includes('--hard');
const prenote = arg('prenote', 0);
await loadEngine(readFileSync(new URL('../public/wasm/fredonne_engine.wasm', import.meta.url)));

function runWorklet(pcm48) {
  const p = new FredonneProcessor({});
  const frames = [];
  p.onFrame = (m) => frames.push(m);
  for (let i = 0; i < pcm48.length; i += 128) p.process([[pcm48.subarray(i, i + 128)]]);
  return frames;
}

function run(frames, mode) {
  useJsEngine(mode === 'js');
  const t0 = performance.now();
  const a = new Analyzer({ rate: frames[0].rate });
  for (const m of frames) a.push(m.pcm);
  const feat = a.finish({});
  const raw = transcribe(feat, { cleanup: mode === 'rust+' });
  const d = describeNotes(raw);
  const midi = snapNotes(raw.map((n) => n.tuned), { tonic: d.key.tonic, scale: d.key.mode, strength: 0.6 });
  const arr = arrangeV2(raw, { tonic: d.key.tonic, scale: d.key.mode, strength: 0.6, bpm: d.bpm, grid: 'auto' });
  const ms = performance.now() - t0;
  useJsEngine(false);
  return { notes: raw.map((n, i) => ({ start: n.start, end: n.end, midi: midi[i] })), bpm: d.bpm, arr, ms };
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
  for (const sh of [0, -1, 1]) cnp = Math.max(cnp, pairs.filter(([i, j]) => det[j].midi + sh === truth[i].midi).length);
  const f = (k) => (2 * k) / (det.length + truth.length);
  return { onF: f(on), noteF: f(cnp), pairs, n: det.length };
}
const tempoOk = (est, ref) => { const r = est / ref; return Math.abs(r - 1) < 0.04 || Math.abs(r - 2) < 0.08 || Math.abs(r - 0.5) < 0.02; };
function rhythmAcc(arr, truth, pairs, bpmEst, bpmRef) {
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

const modes = ['js', 'rust', 'rust+'];
const snrs = quick ? [null, 10] : [null, 20, 10, 5];
const seeds = quick ? [1] : [1, 2, 3];
const agg = {};
let same = 0, cmp = 0;
for (const [name, mel] of Object.entries(MELODIES)) {
  for (const snr of snrs) {
    for (const seed of seeds) {
      const h = hum(mel, { snr, seed, hard, prenote, octave: seed === 3 ? -1 : 0 });
      const frames = runWorklet(h.pcm);
      const secs = h.pcm.length / 48000;
      const res = {};
      for (const m of modes) {
        const r = run(frames, m);
        const s = score(r.notes, h.truth);
        res[m] = r;
        const key = `${snr == null ? 'propre' : `${snr} dB`}|${m}`;
        const g = (agg[key] ||= { n: 0, nf: 0, on: 0, extra: 0, t: 0, ry: 0, ms: 0 });
        g.n++; g.nf += s.noteF; g.on += s.onF; g.extra += Math.max(0, s.n - h.truth.length);
        g.t += tempoOk(r.bpm, h.bpm) ? 1 : 0; g.ry += rhythmAcc(r.arr, h.truth, s.pairs, r.bpm, h.bpm); g.ms += r.ms / secs;
      }
      cmp++;
      if (JSON.stringify(res.js.notes.map((n) => [n.start.toFixed(4), n.midi])) === JSON.stringify(res.rust.notes.map((n) => [n.start.toFixed(4), n.midi]))) same++;
    }
  }
}
console.log(`prises : ${cmp}${hard ? ', difficiles' : ''}${prenote ? `, notes parasites ${prenote * 100} %` : ''}. Notes identiques JS v2 / Rust sans nettoyage : ${same}/${cmp}`);
console.log('condition | moteur | notes justes | attaques | notes en trop | tempo | rythme | ms par s');
for (const [k, g] of Object.entries(agg)) {
  const [c, m] = k.split('|');
  console.log(`${c.padEnd(7)} | ${m.padEnd(5)} | ${(g.nf / g.n * 100).toFixed(1).padStart(5)} % | ${(g.on / g.n * 100).toFixed(1).padStart(5)} % | ${(g.extra / g.n).toFixed(2).padStart(5)} | ${(g.t / g.n * 100).toFixed(0).padStart(3)} % | ${(g.ry / g.n * 100).toFixed(0).padStart(3)} % | ${(g.ms / g.n).toFixed(1)}`);
}
