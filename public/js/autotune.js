/*
 * Fredonne v2 : justesse façon auto-tune.
 *
 * 1. Décalage d'accordage global : moyenne circulaire des écarts au demi-ton, pondérée par la durée.
 * 2. Référence qui suit la dérive (mémoire 0,85, Mauch, Frieler, Dixon 2014).
 * 3. Tonalité : profils Krumhansl-Kessler pondérés par la durée, sur les hauteurs recalées.
 * 4. Aimantation : Viterbi sur les notes, candidats chromatiques voisins,
 *    coût = écart de hauteur + hors gamme (selon la force) + probabilité d'intervalle mélodique.
 */
import { SCALES } from './notes.js';

const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

// probabilité d'un intervalle mélodique (demi-tons, valeur absolue), ordre de grandeur des corpus de chansons
const INTERVAL_P = [0.17, 0.15, 0.24, 0.11, 0.09, 0.08, 0.02, 0.05, 0.025, 0.02, 0.012, 0.008, 0.02];
const intervalCost = (d) => -Math.log(INTERVAL_P[Math.min(12, Math.abs(d))] || 0.005);

const pcOf = (m) => ((Math.round(m) % 12) + 12) % 12;

/** Décalage d'accordage en demi-tons, dans [-0,5, 0,5). */
export function tuningOffset(notes) {
  let sx = 0, sy = 0;
  for (const n of notes) {
    const w = Math.min(1.5, Math.max(0.05, n.end - n.start));
    const r = n.pitch - Math.round(n.pitch);
    sx += w * Math.cos(2 * Math.PI * r);
    sy += w * Math.sin(2 * Math.PI * r);
  }
  if (!sx && !sy) return 0;
  return Math.atan2(sy, sx) / (2 * Math.PI);
}

/** Hauteurs recalées : décalage global puis suivi de dérive. */
export function retune(notes, mu = 0.85) {
  let ref = tuningOffset(notes);
  const out = [];
  for (const n of notes) {
    const d = n.pitch - ref;
    const e = d - Math.round(d);
    out.push(d);
    if (Math.abs(e) < 0.4) ref += (1 - mu) * e;
  }
  return out;
}

function pearson(a, b) {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

/** Tonalité d'après des hauteurs (déjà recalées) et des durées. */
export function keyOf(pitches, durs) {
  const hist = new Array(12).fill(0);
  pitches.forEach((p, i) => { hist[pcOf(p)] += Math.min(1.5, Math.max(0.05, durs[i])); });
  let best = { tonic: 0, mode: 'major', score: -2 };
  for (let tonic = 0; tonic < 12; tonic++) {
    const rot = (p) => p.map((_, i) => p[(i - tonic + 12) % 12]);
    const sMaj = pearson(hist, rot(KK_MAJOR));
    const sMin = pearson(hist, rot(KK_MINOR));
    if (sMaj > best.score) best = { tonic, mode: 'major', score: sMaj };
    if (sMin > best.score) best = { tonic, mode: 'minor', score: sMin };
  }
  return best;
}

/**
 * Notes MIDI entières.
 * opts : { tonic, scale, strength (0..1) }. strength 0 : arrondi chromatique après recalage.
 */
export function snapNotes(tuned, opts = {}) {
  const N = tuned.length;
  if (!N) return [];
  const strength = Math.max(0, Math.min(1, opts.strength ?? 0.6));
  const steps = (SCALES[opts.scale] || SCALES.chromatic).steps;
  const chromatic = steps.length === 12;
  const inScale = (m) => chromatic || steps.includes((((m - (opts.tonic || 0)) % 12) + 12) % 12);
  const sigma = 0.28;
  const lam = chromatic ? 0 : (strength >= 0.995 ? 1e6 : strength * 5);
  const wInt = 0.15 + 0.5 * strength;
  const cand = tuned.map((x) => {
    const r = Math.round(x);
    return [r - 2, r - 1, r, r + 1, r + 2].filter((c) => Math.abs(c - x) < 1.6);
  });
  const cost = (i, c) => ((tuned[i] - c) ** 2) / (2 * sigma * sigma) + (inScale(c) ? 0 : lam);
  let D = cand[0].map((c) => cost(0, c));
  const B = [cand[0].map(() => -1)];
  for (let i = 1; i < N; i++) {
    const nd = [], nb = [];
    for (const c of cand[i]) {
      let best = Infinity, bi = 0;
      cand[i - 1].forEach((p, j) => {
        const v = D[j] + wInt * intervalCost(c - p);
        if (v < best) { best = v; bi = j; }
      });
      nd.push(best + cost(i, c)); nb.push(bi);
    }
    D = nd; B.push(nb);
  }
  let k = 0;
  for (let j = 1; j < D.length; j++) if (D[j] < D[k]) k = j;
  const out = new Array(N);
  for (let i = N - 1; i >= 0; i--) { out[i] = cand[i][k]; k = B[i][k]; }
  return out;
}
