/*
 * Fredonne, ça note : de la courbe de hauteur aux notes.
 *
 * Transcriber (temps réel) : voisement (clarté + énergie), médiane glissante 5 trames,
 * machine à états (attaque confirmée sur 3 trames, tolérance aux trous courts,
 * changement de note sur déviation soutenue, ré-articulation sur creux d'énergie,
 * correction des sauts d'octave transitoires).
 *
 * arrange() (hors ligne, non destructif) : tonalité (Krumhansl-Kessler),
 * calage sur la gamme, transposition, tempo estimé, quantification monophonique.
 */

export const NOTE_NAMES_EN = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const NOTE_NAMES_FR = ['Do', 'Do#', 'Ré', 'Ré#', 'Mi', 'Fa', 'Fa#', 'Sol', 'Sol#', 'La', 'La#', 'Si'];

export const SCALES = {
  chromatic: { label: 'Chromatique', steps: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
  major: { label: 'Majeur', steps: [0, 2, 4, 5, 7, 9, 11] },
  minor: { label: 'Mineur', steps: [0, 2, 3, 5, 7, 8, 10] },
  dorian: { label: 'Dorien', steps: [0, 2, 3, 5, 7, 9, 10] },
  pentaMaj: { label: 'Penta majeure', steps: [0, 2, 4, 7, 9] },
  pentaMin: { label: 'Penta mineure', steps: [0, 3, 5, 7, 10] },
  blues: { label: 'Blues', steps: [0, 3, 5, 6, 7, 10] },
};

export const freqToMidi = (f) => 69 + 12 * Math.log2(f / 440);
export const midiToFreq = (m) => 440 * Math.pow(2, (m - 69) / 12);

export function pitchClassName(pc, fr = true) {
  return (fr ? NOTE_NAMES_FR : NOTE_NAMES_EN)[((pc % 12) + 12) % 12];
}

export function noteName(midi, fr = true) {
  const r = Math.round(midi);
  return pitchClassName(r, fr) + (Math.floor(r / 12) - 1);
}

export function median(arr) {
  if (arr.length === 0) return NaN;
  const s = Float64Array.from(arr).sort();
  const h = s.length >> 1;
  return s.length % 2 ? s[h] : 0.5 * (s[h - 1] + s[h]);
}

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);

export class Transcriber {
  constructor(opts = {}) {
    this.minClarity = opts.minClarity ?? 0.8;
    this.minRms = opts.minRms ?? 0.006;
    this.minDur = opts.minDur ?? 0.07;
    this.maxGap = opts.maxGap ?? 0.05;
    this.splitSemis = opts.splitSemis ?? 0.7;
    this.splitTime = opts.splitTime ?? 0.06;   // déviation soutenue avant changement de note
    this.onsetTime = opts.onsetTime ?? 0.03;   // voisement soutenu avant attaque
    this.octaveHold = opts.octaveHold ?? 0.1;  // un saut d'octave plus court est replié
    this.dipRatio = opts.dipRatio ?? 0.55;
    this.riseRatio = opts.riseRatio ?? 1.5;
    this.reset();
  }

  reset() {
    this.trace = [];   // { t, m } (m = null si non voisé), courbe filtrée
    this.notes = [];   // notes brutes finalisées { start, end, pitch, midi, vel }
    this.cur = null;
    this.pending = [];
    this.win = [];
    this.hop = 0.0107;
    this.lastT = null;
  }

  /** frame : { t, f, c, rms } issue du worklet. */
  push(frame) {
    const { t, f, c, rms } = frame;
    if (this.lastT !== null) {
      const dt = t - this.lastT;
      if (dt > 0 && dt < 0.1) this.hop = 0.9 * this.hop + 0.1 * dt;
    }
    this.lastT = t;
    const voiced = f > 0 && c >= this.minClarity && rms >= this.minRms;
    this.win.push({ t, m: voiced ? freqToMidi(f) : null, rms });
    if (this.win.length > 5) this.win.shift();
    if (this.win.length < 3) return;
    // trame centrale (retard de 2 hops si fenêtre pleine)
    const center = this.win[this.win.length >= 5 ? 2 : this.win.length - 1];
    let m = null;
    if (center.m !== null) {
      const vals = [];
      for (const w of this.win) if (w.m !== null) vals.push(w.m);
      m = vals.length >= 2 ? median(vals) : center.m;
    }
    this.step(center.t, m, center.rms);
  }

  step(t, m, rms) {
    this.trace.push({ t, m });
    const cur = this.cur;

    if (!cur) {
      if (m === null) { this.pending.length = 0; return; }
      this.pending.push({ t, m, rms });
      // les trames en attente doivent être cohérentes entre elles
      const p0 = this.pending[0];
      if (Math.abs(m - p0.m) > 1.5) this.pending = [{ t, m, rms }];
      if (this.pending[this.pending.length - 1].t - this.pending[0].t >= this.onsetTime - 1e-9) {
        this.open(this.pending);
        this.pending = [];
      }
      return;
    }

    if (m === null) {
      if (t - cur.lastVoiced > this.maxGap) this.close(cur.lastVoiced + this.hop / 2);
      return;
    }

    // ré-articulation sur la même hauteur ("ta ta ta") : creux d'énergie puis remontée
    cur.env = Math.max(rms, cur.env * 0.99);
    if (!cur.dip && rms < this.dipRatio * cur.env && cur.frames.length > 4) {
      cur.dip = { t, min: rms, envAt: cur.env, rise: null };
    } else if (cur.dip) {
      const dip = cur.dip;
      if (rms < dip.min) { dip.min = rms; dip.t = t; dip.rise = null; }
      else if (dip.rise === null && rms > 1.25 * dip.min) dip.rise = t;
      if (rms > this.riseRatio * dip.min && rms > 0.7 * dip.envAt) {
        cur.dip = null;
        if (Math.abs(m - cur.ref) <= this.splitSemis && t - dip.t < 0.25) {
          this.close(dip.t);
          this.open([{ t: dip.rise ?? t, m, rms }]);
          return;
        }
      }
    }

    // fold octave transitoire
    const ref = cur.ref;
    let d = m - ref;
    if (Math.abs(d) > this.splitSemis) {
      cur.dev.push({ t, m, rms });
      const span = t - cur.dev[0].t;
      const devMed = median(cur.dev.map((x) => x.m));
      const octave = Math.abs(Math.abs(devMed - ref) - 12) < 1;
      const coherent = cur.dev.every((x) => Math.abs(x.m - devMed) < 1.2);
      if (!coherent) {
        // glissando ou bruit : on garde la dernière trame comme nouvelle amorce
        cur.dev = [{ t, m, rms }];
        return;
      }
      if (span >= (octave ? this.octaveHold : this.splitTime) - 1e-9) {
        const dev = cur.dev;
        cur.dev = [];
        this.close(dev[0].t);
        this.open(dev);
      }
      return;
    }

    // trame conforme : les déviations en attente étaient transitoires
    if (cur.dev.length) {
      for (const x of cur.dev) {
        const dd = x.m - ref;
        if (Math.abs(Math.abs(dd) - 12) < 1) cur.frames.push({ t: x.t, m: x.m - 12 * Math.sign(dd), rms: x.rms });
      }
      cur.dev = [];
    }
    cur.frames.push({ t, m, rms });
    cur.lastVoiced = t;
    cur.peak = Math.max(cur.peak, rms);
    if (cur.frames.length <= 40 || cur.frames.length % 4 === 0) {
      cur.ref = median(cur.frames.slice(-40).map((x) => x.m));
    }
  }

  open(frames) {
    const ms = frames.map((x) => x.m);
    this.cur = {
      start: frames[0].t - this.hop / 2,
      lastVoiced: frames[frames.length - 1].t,
      frames: frames.slice(),
      ref: median(ms),
      dev: [],
      peak: Math.max(...frames.map((x) => x.rms)),
      env: Math.max(...frames.map((x) => x.rms)),
      dip: null,
    };
  }

  close(end) {
    const cur = this.cur;
    this.cur = null;
    if (!cur) return;
    const frames = cur.frames.filter((x) => x.t <= end + 1e-9);
    if (frames.length === 0) return;
    const realEnd = Math.min(end, frames[frames.length - 1].t + this.hop / 2);
    if (realEnd - cur.start < this.minDur) return;
    const pitch = median(frames.map((x) => x.m));
    const db = 20 * Math.log10(Math.max(cur.peak, 1e-6));
    const vel = Math.round(clamp(30 + (db + 42) * (90 / 36), 30, 120));
    this.notes.push({ start: cur.start, end: realEnd, pitch, midi: Math.round(pitch), vel });
  }

  /** Note en cours (pour l'affichage live). */
  live() {
    if (!this.cur) return null;
    return { start: this.cur.start, end: this.cur.lastVoiced, pitch: this.cur.ref };
  }

  finish() {
    if (this.cur) this.close(this.cur.lastVoiced + this.hop / 2);
    this.pending = [];
    return this.notes;
  }
}

/* ---------- Tonalité ---------- */

const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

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

/** Retourne { tonic (0-11), mode ('major'|'minor'), score }. */
export function detectKey(notes) {
  const hist = new Array(12).fill(0);
  for (const n of notes) hist[((Math.round(n.pitch ?? n.midi) % 12) + 12) % 12] += Math.max(0.05, n.end - n.start);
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

export function snapToScale(pitch, tonic, scale) {
  const steps = (SCALES[scale] || SCALES.chromatic).steps;
  const base = Math.floor(pitch) - 12;
  let best = Math.round(pitch);
  let bestD = Infinity;
  for (let m = base; m <= base + 25; m++) {
    const pc = (((m - tonic) % 12) + 12) % 12;
    if (!steps.includes(pc)) continue;
    const d = Math.abs(m - pitch);
    if (d < bestD) { bestD = d; best = m; }
  }
  return best;
}

/* ---------- Tempo ---------- */

/** Estime un tempo plausible (BPM) d'après les attaques, grille à la croche. */
export function estimateTempo(notes) {
  if (notes.length < 3) return 100;
  const t0 = notes[0].start;
  const on = notes.map((n) => n.start - t0);
  const w = notes.map((n) => Math.sqrt(Math.max(0.05, n.end - n.start)));
  let best = 100, bestS = -Infinity;
  for (let bpm = 60; bpm <= 180; bpm += 0.5) {
    const p = 30 / bpm; // croche
    let s = 0, ws = 0;
    for (let i = 0; i < on.length; i++) { s += w[i] * Math.cos((2 * Math.PI * on[i]) / p); ws += w[i]; }
    s /= ws;
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 100) / 0.6, 2));
    const score = s * (0.6 + 0.4 * prior);
    if (score > bestS) { bestS = score; best = bpm; }
  }
  return Math.round(best);
}

/* ---------- Arrangement ---------- */

/**
 * settings : { tonic, scale, snap, transpose, bpm, grid } (grid en temps : 0 = libre, 1 = noire, 0.5 = croche, 0.25 = double)
 * Retourne des notes { start, end, midi, vel, i } avec start relatif à la première attaque.
 */
export function arrange(raw, s) {
  if (!raw.length) return [];
  const t0 = raw[0].start;
  const beat = 60 / (s.bpm || 100);
  const g = s.grid > 0 ? s.grid * beat : 0;
  let out = raw.map((n, i) => {
    let midi = s.snap && s.scale !== 'chromatic' ? snapToScale(n.pitch ?? n.midi, s.tonic ?? 0, s.scale) : Math.round(n.pitch ?? n.midi);
    if (typeof n.fixed === 'number') midi = n.fixed; // correction manuelle (avant transposition)
    midi = clamp(midi + (s.transpose || 0), 0, 127);
    let start = n.start - t0;
    let end = n.end - t0;
    if (g) {
      start = Math.round(start / g) * g;
      end = Math.round(end / g) * g;
      if (end <= start) end = start + g;
    }
    return { start, end, midi, vel: n.vel ?? 90, i };
  }).filter((n) => !raw[n.i].deleted);

  // monophonique : pas de chevauchement, doublons quantifiés résolus au profit de la plus longue
  out.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const res = [];
  for (const n of out) {
    const prev = res[res.length - 1];
    if (prev && Math.abs(n.start - prev.start) < 1e-6) continue;
    if (prev && n.start < prev.end) prev.end = n.start;
    res.push(n);
  }
  return res.filter((n) => n.end - n.start > 1e-6);
}
