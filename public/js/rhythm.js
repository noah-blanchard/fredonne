/*
 * Fredonne v2 : tempo, temps et grille.
 *
 * Suivi des temps par boucle à verrouillage de phase (phase + période corrigées à chaque attaque),
 * quantification bayésienne façon Cemgil : coût = erreur de timing² + complexité de la position
 * (temps < croche < double < triolet). Le tempo libre est choisi en minimisant le coût total
 * + un a priori log-gaussien centré sur 100 BPM (largeur 0,9 octave, d'après Ellis 2007).
 * Avec le métronome, le tempo est connu et seule la latence micro/haut-parleur est estimée.
 */

export const RP = { sigma: 0.1, c8: 1.0, c16: 2.4, c3: 2.8 }; // écart type de timing (en temps) et coûts de position

function fracTable(grid, triplets) {
  if (typeof grid === 'number' && grid > 0) {
    const out = [];
    const n = Math.max(1, Math.round(1 / grid));
    for (let k = 0; k < n; k++) out.push({ f: k / n, c: k === 0 ? 0 : (k * 2 === n ? 0.6 : 1.2) });
    return out;
  }
  const t = [{ f: 0, c: 0 }, { f: 0.5, c: RP.c8 }, { f: 0.25, c: RP.c16 }, { f: 0.75, c: RP.c16 }];
  if (triplets) t.push({ f: 1 / 3, c: RP.c3 }, { f: 2 / 3, c: RP.c3 });
  return t;
}

function quantize(u, table) {
  const fl = Math.floor(u);
  let best = null;
  for (const base of [fl - 1, fl, fl + 1]) {
    for (const x of table) {
      const q = base + x.f;
      const err = (u - q) / RP.sigma;
      const cost = 0.5 * err * err + x.c;
      if (!best || cost < best.cost) best = { q, cost, c: x.c };
    }
  }
  return best;
}

/** Suit les temps à partir d'une ancre (temps ta au temps qa) et d'une période P0. */
function track(on, w, P0, ta, qa, table, { etaPhi, etaP }) {
  let P = P0, cost = 0;
  const q = [], per = [];
  let lastQ = -Infinity;
  for (let i = 0; i < on.length; i++) {
    const u = qa + (on[i] - ta) / P;
    let r = quantize(u, table);
    if (r.q <= lastQ) { r = { q: lastQ + table.reduce((m, x) => (x.f > 0 && x.f < m ? x.f : m), 1), cost: 8, c: 2 }; }
    const e = on[i] - (ta + (r.q - qa) * P);
    cost += w[i] * r.cost;
    const span = Math.max(0.5, r.q - qa);
    ta = ta + (r.q - qa) * P + etaPhi * e;
    qa = r.q;
    P = Math.min(P0 * 1.12, Math.max(P0 / 1.12, P + (etaP * e) / span));
    cost += 4 * ((P - P0) / P0) ** 2;
    q.push(r.q); per.push(P);
    lastQ = r.q;
  }
  return { cost, q, per };
}

/**
 * notes : [{ start, end, vel }] triées.
 * opts : { bpm (connu, métronome) ou null, origin (temps du 1er temps fort, métronome), grid ('auto' | nombre en temps), triplets }
 * Retourne { bpm, latency, q: [{ s, e }] en temps (beats) }.
 */
export function analyzeRhythm(notes, opts = {}) {
  const n = notes.length;
  const table = fracTable(opts.grid, opts.triplets);
  if (!n) return { bpm: opts.bpm || 100, latency: 0, q: [] };
  const on = notes.map((x) => x.start);
  const w = notes.map((x) => 0.5 + 0.5 * Math.min(1, Math.max(0.1, (x.end - x.start) / 0.4)));
  let res = null;

  if (opts.bpm && Number.isFinite(opts.origin)) {
    // métronome : tempo connu, on cherche la latence
    const P0 = 60 / opts.bpm;
    for (let L = -0.06; L <= 0.36; L += 0.005) {
      const r = track(on, w, P0, opts.origin + L, 0, table, { etaPhi: 0.15, etaP: 0.02 });
      const c = r.cost + 0.5 * ((L - 0.08) / 0.15) ** 2;
      if (!res || c < res.c) res = { c, r, P0, latency: L };
    }
  } else if (opts.bpm) {
    // tempo imposé (réglé à la main ou ×2 / ÷2) : on cherche seulement la position de la 1re attaque
    const P0 = 60 / opts.bpm;
    for (const f0 of table) {
      for (const d of [-0.06, -0.03, 0, 0.03, 0.06]) {
        const r = track(on, w, P0, on[0] + d * P0, f0.f, table, { etaPhi: 0.3, etaP: 0.05 });
        const c = r.cost + f0.c;
        if (!res || c < res.c) res = { c, r, P0, latency: 0 };
      }
    }
  } else {
    for (let bpm = 50; bpm <= 200; bpm *= 1.01) {
      const P0 = 60 / bpm;
      const prior = 2.5 * (Math.log2(P0 / 0.6) / 0.9) ** 2;
      for (const f0 of table) {
        for (const d of [-0.06, 0, 0.06]) {
          const r = track(on, w, P0, on[0] + d * P0, f0.f, table, { etaPhi: 0.3, etaP: 0.05 });
          const c = r.cost + prior + f0.c;
          if (!res || c < res.c) res = { c, r, P0, latency: 0 };
        }
      }
    }
  }

  const { r, P0 } = res;
  const step = table.reduce((m, x) => (x.f > 0 && x.f < m ? x.f : m), 1);
  const q = [];
  for (let i = 0; i < n; i++) {
    const s = r.q[i];
    let e = s + (notes[i].end - notes[i].start) / r.per[i];
    e = Math.round(e / step) * step;
    if (e < s + step) e = s + step;
    if (i + 1 < n) {
      const nx = r.q[i + 1];
      if (e > nx) e = nx;
      if (nx - e < step * 0.99 && nx - e > 0 && notes[i + 1].start - notes[i].end < 0.12) e = nx;
    }
    q.push({ s, e });
  }
  return { bpm: Math.round((60 / P0) * 10) / 10, latency: res.latency, q };
}
