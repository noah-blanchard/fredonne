/*
 * Fredonne v3 : façade du moteur d'analyse.
 *
 * Le moteur est écrit en Rust et compilé en WebAssembly (public/wasm/fredonne_engine.wasm,
 * sources dans engine/). Si le module ne se charge pas (navigateur très ancien, fichier
 * absent), la même interface retombe sur le moteur JavaScript v2, sans le nettoyage des
 * attaques ni les hypothèses de grille.
 */
import { PitchAnalyzer as JsAnalyzer, estimateFloor as jsFloor } from './pyin.js';
import { transcribe as jsTranscribe } from './transcribe.js';
import { retune as jsRetune, keyOf as jsKeyOf, snapNotes as jsSnap } from './autotune.js';
import { analyzeRhythm as jsRhythm } from './rhythm.js';
import { SCALES } from './notes.js';

let W = null;
export const engine = { name: 'js', version: 0, error: null };

/** src : URL du .wasm, ou ses octets (tests sous Node). */
export async function loadEngine(src) {
  if (W) return engine;
  try {
    let inst = null;
    if (src && (src instanceof ArrayBuffer || ArrayBuffer.isView(src))) {
      inst = (await WebAssembly.instantiate(src, {})).instance;
    } else {
      const url = src || new URL('../wasm/fredonne_engine.wasm', import.meta.url);
      if (typeof WebAssembly.instantiateStreaming === 'function') {
        try { inst = (await WebAssembly.instantiateStreaming(fetch(url), {})).instance; } catch { inst = null; }
      }
      if (!inst) {
        const r = await fetch(url);
        if (!r.ok) throw new Error(`moteur introuvable (${r.status})`);
        inst = (await WebAssembly.instantiate(await r.arrayBuffer(), {})).instance;
      }
    }
    W = inst.exports;
    engine.name = 'rust';
    engine.version = W.version();
    engine.error = null;
  } catch (e) {
    W = null;
    engine.name = 'js';
    engine.error = String(e && e.message ? e.message : e);
  }
  return engine;
}

/** Revient au moteur JS (tests de comparaison). */
export function useJsEngine(on = true) {
  if (on) { engine._w = W || engine._w; W = null; engine.name = 'js'; }
  else if (engine._w) { W = engine._w; engine.name = 'rust'; }
}

// ---------- échanges avec la mémoire du module ----------
function put(arr, Type) {
  const n = arr.length;
  const b = Math.max(8, n * Type.BYTES_PER_ELEMENT);
  const p = W.alloc(b);
  if (n) new Type(W.memory.buffer, p, n).set(arr);
  return { p, b };
}
function free(...bufs) { for (const x of bufs) W.dealloc(x.p, x.b); }
function out(n) { return new Float64Array(W.memory.buffer, W.out_ptr(), n).slice(); }

// ---------- analyse de hauteur ----------
export class Analyzer {
  constructor({ rate, fmin = 60, fmax = 1300 } = {}) {
    this.rate = rate;
    if (W) {
      this.w = W;
      this.h = W.an_new(rate, fmin, fmax);
      this.cap = 0; this.buf = 0;
    } else {
      this.js = new JsAnalyzer({ rate, fmin, fmax });
    }
  }
  get hopSec() { return this.js ? this.js.hopSec : this.w.an_hop(this.h); }
  get frameCount() { return this.js ? this.js.frameCount : this.w.an_frames(this.h); }
  push(chunk) {
    if (this.js) return this.js.push(chunk);
    const w = this.w, n = chunk.length;
    if (!n) return;
    if (n > this.cap) {
      if (this.buf) w.dealloc(this.buf, this.cap * 4);
      this.cap = Math.max(n, 4096);
      this.buf = w.alloc(this.cap * 4);
    }
    new Float32Array(w.memory.buffer, this.buf, n).set(chunk);
    w.an_push(this.h, this.buf, n);
  }
  /** Temps et RMS des trames déjà calculées (copies). */
  live() {
    if (this.js) return { times: Float64Array.from(this.js.times.view()), rms: Float32Array.from(this.js.rms.view()) };
    const w = this.w, n = w.an_frames(this.h);
    return { times: new Float64Array(w.memory.buffer, w.an_live(this.h, 0), n).slice(), rms: new Float32Array(w.memory.buffer, w.an_live(this.h, 1), n).slice() };
  }
  /** opts.noiseFloor : RMS du bruit (décompte). Retourne { hop, times, f0, vprob, rms, flux, floor, gate }. */
  finish(opts = {}) {
    if (this.js) return this.js.finish(opts);
    const w = this.w;
    const T = w.an_finish(this.h, opts.noiseFloor > 0 ? opts.noiseFloor : 0, opts.snrGate ?? 10);
    const f32 = (k) => new Float32Array(w.memory.buffer, w.an_get(this.h, k), T).slice();
    const feat = {
      hop: w.an_hop(this.h),
      times: new Float64Array(w.memory.buffer, w.an_get(this.h, 0), T).slice(),
      f0: f32(1), vprob: f32(2), rms: f32(3), flux: f32(4), gate: f32(5),
      floor: w.an_floor(this.h),
    };
    this.dispose();
    return feat;
  }
  dispose() {
    if (this.h) {
      if (this.buf) this.w.dealloc(this.buf, this.cap * 4);
      this.w.an_free(this.h);
      this.h = 0; this.buf = 0; this.cap = 0;
    }
  }
}

export function estimateFloor(rms) {
  if (!W) return jsFloor(rms);
  const a = put(rms, Float32Array);
  const v = W.estimate_floor(a.p, rms.length);
  free(a);
  return v;
}

export function analyzePcm(pcm, rate, opts = {}) {
  const a = new Analyzer({ rate, fmin: opts.fmin, fmax: opts.fmax });
  for (let i = 0; i < pcm.length; i += 4096) a.push(pcm.subarray(i, i + 4096));
  return a.finish(opts);
}

// ---------- notes ----------
/** opts : { minDur, cleanup (défaut true) }. Notes { start, end, pitch, vel, conf, cleaned }. */
export function transcribe(feat, opts = {}) {
  if (!W) return jsTranscribe(feat, opts);
  const T = feat.times.length;
  const bufs = [
    put(feat.times, Float64Array), put(feat.f0, Float32Array), put(feat.vprob, Float32Array),
    put(feat.rms, Float32Array), put(feat.flux, Float32Array),
  ];
  const n = W.transcribe(bufs[0].p, bufs[1].p, bufs[2].p, bufs[3].p, bufs[4].p, T, feat.hop, opts.minDur ?? 0.06, opts.cleanup === false ? 0 : 1);
  free(...bufs);
  const o = out(n * 6);
  const notes = [];
  for (let i = 0; i < n; i++) {
    const k = i * 6;
    notes.push({ start: o[k], end: o[k + 1], pitch: o[k + 2], vel: o[k + 3], conf: o[k + 4], cleaned: o[k + 5] });
  }
  return notes;
}

// ---------- justesse ----------
export function retune(notes, mu = 0.85) {
  if (!W) return jsRetune(notes, mu);
  const a = put(notes.map((n) => n.pitch), Float64Array);
  const b = put(notes.map((n) => n.end - n.start), Float64Array);
  const n = W.retune(a.p, b.p, notes.length, mu);
  free(a, b);
  return Array.from(out(n));
}

export function keyOf(pitches, durs) {
  if (!W) return jsKeyOf(pitches, durs);
  const a = put(pitches, Float64Array), b = put(durs, Float64Array);
  W.key_of(a.p, b.p, pitches.length);
  free(a, b);
  const o = out(3);
  return { tonic: o[0], mode: o[1] ? 'minor' : 'major', score: o[2] };
}

export function scaleMask(scale) {
  const steps = (SCALES[scale] || SCALES.chromatic).steps;
  return steps.reduce((m, s) => m | (1 << s), 0);
}

export function snapNotes(tuned, opts = {}) {
  if (!W) return jsSnap(tuned, opts);
  if (!tuned.length) return [];
  const a = put(tuned, Float64Array);
  const n = W.snap(a.p, tuned.length, opts.tonic || 0, scaleMask(opts.scale || 'chromatic'), opts.strength ?? 0.6);
  free(a);
  return Array.from(out(n));
}

// ---------- rythme ----------
/**
 * opts : { bpm, origin, grid ('auto' | pas en temps), triplets, phase (position imposée de la
 * 1re note), strength (0..1), range (0..0,5 pas), swing (0,5..0,75) }.
 * Retourne { bpm, latency, cost, q: [{ s, e, u }] } en temps.
 */
export function analyzeRhythm(notes, opts = {}) {
  const grid = opts.grid === 'auto' || opts.grid == null ? 0 : Number(opts.grid);
  if (!W) {
    const r = jsRhythm(notes, { ...opts, grid: grid > 0 ? grid : 'auto' });
    return { ...r, cost: 0, q: r.q.map((x) => ({ ...x, u: x.s })) };
  }
  const n = notes.length;
  const a = put(notes.map((x) => x.start), Float64Array);
  const b = put(notes.map((x) => x.end), Float64Array);
  const len = W.rhythm(a.p, b.p, n, opts.bpm || 0, Number.isFinite(opts.origin) ? opts.origin : NaN, grid, opts.triplets ? 1 : 0,
    Number.isFinite(opts.phase) ? opts.phase : -1, opts.strength ?? 1, opts.range ?? 0, opts.swing ?? 0.5);
  free(a, b);
  const o = out(len);
  const q = [];
  for (let i = 0; i < n; i++) q.push({ s: o[3 + i * 3], e: o[4 + i * 3], u: o[5 + i * 3] });
  return { bpm: o[0], latency: o[1], cost: o[2], q };
}

/** Hypothèses de grille : [{ bpm, phase, cost, prob }], la plus probable d'abord. */
export function tempoCandidates(notes, opts = {}) {
  const grid = opts.grid === 'auto' || opts.grid == null ? 0 : Number(opts.grid);
  let c;
  if (!W) {
    const r = jsRhythm(notes, { grid: grid > 0 ? grid : 'auto', triplets: opts.triplets });
    c = [r.bpm, r.bpm * 2, r.bpm / 2].filter((b) => b >= 40 && b <= 240).map((bpm, i) => ({ bpm, phase: -1, cost: i * 3 }));
  } else {
    const a = put(notes.map((x) => x.start), Float64Array);
    const b = put(notes.map((x) => x.end), Float64Array);
    const k = W.tempo_candidates(a.p, b.p, notes.length, grid, opts.triplets ? 1 : 0, opts.k || 4);
    free(a, b);
    const o = out(k * 3);
    c = [];
    for (let i = 0; i < k; i++) c.push({ bpm: o[i * 3], phase: o[i * 3 + 1], cost: o[i * 3 + 2] });
  }
  const m = Math.min(...c.map((x) => x.cost));
  let z = 0;
  for (const x of c) { x.prob = Math.exp(-(x.cost - m) / 2); z += x.prob; }
  for (const x of c) x.prob /= z || 1;
  return c;
}
