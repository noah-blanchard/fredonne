/*
 * Fredonne v3 : chaîne complète, sur le moteur Rust / WebAssembly (repli JS v2).
 * analyzeVoice : PCM -> notes brutes (pYIN + HMM de notes + nettoyage des attaques)
 *                + hauteurs recalées + tonalité + tempo.
 * arrangeV2 : notes brutes + réglages -> notes MIDI (auto-tune, transposition, grille,
 *             force / tolérance / swing de quantification, temps fort).
 */
import { analyzePcm, transcribe, retune, keyOf, snapNotes, analyzeRhythm, tempoCandidates } from './engine.js';

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

/** Complète les notes brutes : hauteur recalée (tuned), tonalité, tempo estimé. */
export function describeNotes(raw, { bpm, origin } = {}) {
  const tuned = retune(raw);
  raw.forEach((n, i) => { n.tuned = tuned[i]; });
  const key = keyOf(tuned, raw.map((n) => n.end - n.start));
  const rh = raw.length ? analyzeRhythm(raw, bpm ? { bpm, origin } : {}) : { bpm: bpm || 100, latency: 0 };
  return { key, bpm: bpm || rh.bpm, latency: rh.latency || 0 };
}

/** feat : sortie de Analyzer.finish(). */
export function notesFromFeatures(feat, opts = {}) {
  const raw = transcribe(feat, opts);
  return { raw, ...describeNotes(raw, opts) };
}

export function analyzeVoice(pcm, rate, opts = {}) {
  const feat = analyzePcm(pcm, rate, opts);
  return { feat, ...notesFromFeatures(feat, opts) };
}

/** Hypothèses de grille pour « Recalculer la grille » (notes non supprimées). */
export function gridHypotheses(raw, s = {}) {
  const notes = raw.filter((n) => !n.deleted);
  if (notes.length < 2) return [];
  return tempoCandidates(notes, { grid: s.grid === 0 || s.grid === '0' ? 'auto' : s.grid, triplets: !!s.triplets, k: 4 });
}

/**
 * s : { tonic, scale, strength (0..1), transpose, bpm, grid ('auto' | 0 libre | fraction de temps),
 *       origin (s, 1er temps fort en mode métronome), triplets,
 *       qStrength (0..1, défaut 1), qRange (0..0,5 pas), swing (0,5..0,75), phase, downbeat (0..3) }
 * Retourne [{ start, end, midi, vel, i }] en secondes depuis le début de la mesure de la 1re note
 * (ou la 1re attaque en grille libre).
 */
export function arrangeV2(raw, s) {
  const keep = raw.map((n, i) => ({ n, i })).filter((x) => !x.n.deleted);
  if (!keep.length) return [];
  const tuned = keep.map((x) => (typeof x.n.tuned === 'number' ? x.n.tuned : x.n.pitch));
  const snapped = snapNotes(tuned, { tonic: s.tonic ?? 0, scale: s.scale || 'chromatic', strength: s.strength ?? 0.6 });
  const bpm = s.bpm || 100;
  const beat = 60 / bpm;
  let times;
  if (s.grid === 0 || s.grid === '0') {
    const t0 = keep[0].n.start;
    times = keep.map((x) => ({ start: x.n.start - t0, end: x.n.end - t0 }));
  } else {
    const metro = Number.isFinite(s.origin);
    const notes = keep.map((x) => x.n);
    const rh = analyzeRhythm(notes, {
      bpm,
      origin: metro ? s.origin : undefined,
      grid: s.grid === 'auto' || s.grid == null ? 'auto' : Number(s.grid),
      triplets: !!s.triplets,
      phase: !metro && Number.isFinite(s.phase) && s.phase >= 0 ? s.phase : undefined,
      strength: s.qStrength ?? 1,
      range: s.qRange ?? 0,
      swing: s.swing ?? 0.5,
    });
    // en mode métronome les temps comptent depuis le 1er temps fort ; sinon on cale la 1re note dans sa mesure
    let shift = 0;
    if (!metro && rh.q.length) shift = Math.floor(rh.q[0].s + 1e-6) - clamp(Math.round(s.downbeat || 0), 0, 3);
    times = rh.q.map((q) => ({ start: (q.s - shift) * beat, end: (q.e - shift) * beat }));
    if (metro && times.length) {
      const bar = 4 * beat;
      const first = Math.floor(times[0].start / bar) * bar;
      times = times.map((t) => ({ start: t.start - first, end: t.end - first }));
    }
  }
  const out = keep.map((x, k) => {
    let midi = typeof x.n.fixed === 'number' ? x.n.fixed : snapped[k];
    midi = clamp(midi + (s.transpose || 0), 0, 127);
    return { start: Math.max(0, times[k].start), end: Math.max(0, times[k].end), midi, vel: x.n.vel ?? 90, i: x.i };
  });
  out.sort((a, b) => a.start - b.start);
  const res = [];
  for (const n of out) {
    const prev = res[res.length - 1];
    if (prev && Math.abs(n.start - prev.start) < 1e-6) {
      if (n.end - n.start > prev.end - prev.start) res[res.length - 1] = n;
      continue;
    }
    if (prev && n.start < prev.end) prev.end = n.start;
    res.push(n);
  }
  return res.filter((n) => n.end - n.start > 1e-6);
}
