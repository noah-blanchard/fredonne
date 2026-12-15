/*
 * Fredonne v2 : analyse de hauteur robuste (pYIN, Mauch et Dixon 2014).
 *
 * Étape 1 (en flux, pendant l'enregistrement) :
 *   passe-haut 70 Hz -> différence YIN par FFT -> CMNDF -> creux ->
 *   distribution de seuils (bêta, moyenne 0,15) -> plusieurs candidats (f, p) par trame.
 *   En parallèle : RMS, et flux spectral à filtre maximum (SuperFlux, Böck 2013)
 *   dans la bande de la voix (80 à 2000 Hz) pour les attaques.
 *
 * Étape 2 (à la fin de la prise) :
 *   plancher de bruit (décompte ou statistiques minimales) -> porte douce sur le SNR ->
 *   HMM voisé / non voisé décodé par Viterbi, transitions en triangle sur la hauteur.
 */
import { FFT } from './fft.js';

const LN = Math.log;

/** Prior bêta discrétisé sur 100 seuils (0,01 à 1,00). */
function betaPrior(alpha, beta) {
  const out = new Float64Array(100);
  let sum = 0;
  for (let i = 0; i < 100; i++) {
    const s = (i + 1) / 100;
    const v = s < 1 ? Math.pow(s, alpha - 1) * Math.pow(1 - s, beta - 1) : 0;
    out[i] = v; sum += v;
  }
  for (let i = 0; i < 100; i++) out[i] /= sum;
  return out;
}
const PRIOR = betaPrior(2, 11.33);
const P_ABS_MIN = 0.01;

class Highpass {
  constructor(rate, fc, q = 0.7071) {
    const w0 = (2 * Math.PI * fc) / rate;
    const alpha = Math.sin(w0) / (2 * q);
    const cw = Math.cos(w0);
    const a0 = 1 + alpha;
    this.b0 = (1 + cw) / 2 / a0;
    this.b1 = -(1 + cw) / a0;
    this.b2 = (1 + cw) / 2 / a0;
    this.a1 = (-2 * cw) / a0;
    this.a2 = (1 - alpha) / a0;
    this.z1 = 0; this.z2 = 0;
  }
  step(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

const nextPow2 = (n) => { let p = 1; while (p < n) p <<= 1; return p; };

class Grow {
  constructor(Type, cap = 1024) { this.T = Type; this.a = new Type(cap); this.n = 0; }
  push(v) {
    if (this.n === this.a.length) { const b = new this.T(this.a.length * 2); b.set(this.a); this.a = b; }
    this.a[this.n++] = v;
  }
  view() { return this.a.subarray(0, this.n); }
}

export class PitchAnalyzer {
  constructor({ rate, fmin = 60, fmax = 1300 } = {}) {
    this.rate = rate;
    this.fmin = fmin;
    this.fmax = fmax;
    this.hop = Math.max(64, Math.round(rate * 0.010667));
    this.W = Math.round(rate * 0.04267);
    this.tauMin = Math.max(2, Math.floor(rate / fmax));
    this.tauMax = Math.ceil(rate / fmin);
    this.N = this.W + this.tauMax + 2;
    this.L = nextPow2(this.N);
    this.fft = new FFT(this.L);
    this.re = new Float64Array(this.L);
    this.im = new Float64Array(this.L);
    this.d = new Float64Array(this.tauMax + 2);
    this.cm = new Float64Array(this.tauMax + 2);
    this.pre = new Float64Array(this.N + 1);
    // spectre pour le flux
    this.Lf = nextPow2(Math.round(this.W * 0.9));
    this.fftF = new FFT(this.Lf);
    this.fr = new Float64Array(this.Lf);
    this.fi = new Float64Array(this.Lf);
    this.win = new Float64Array(this.Lf);
    for (let i = 0; i < this.Lf; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / this.Lf);
    const binHz = rate / this.Lf;
    this.k0 = Math.max(1, Math.ceil(80 / binHz));
    this.k1 = Math.min(this.Lf / 2 - 2, Math.floor(2000 / binHz));
    this.specHist = [];
    this.hp = new Highpass(rate, 70);
    this.x = new Grow(Float32Array, 1 << 16);
    this.next = 0; // début de la prochaine trame
    // sorties
    this.times = new Grow(Float64Array);
    this.rms = new Grow(Float32Array);
    this.flux = new Grow(Float32Array);
    this.cStart = new Grow(Int32Array);
    this.cF = new Grow(Float32Array);
    this.cP = new Grow(Float32Array);
    this.dmin = new Grow(Float32Array);
  }

  get frameCount() { return this.times.n; }
  get hopSec() { return this.hop / this.rate; }

  /** Ajoute des échantillons (Float32Array) et calcule les trames disponibles. */
  push(chunk) {
    for (let i = 0; i < chunk.length; i++) this.x.push(this.hp.step(chunk[i]));
    const n = this.x.n;
    while (this.next + this.N <= n) {
      this.frame(this.next);
      this.next += this.hop;
    }
  }

  frame(s) {
    const x = this.x.a;
    const { W, N, L, re, im, d, cm, pre, tauMin, tauMax } = this;
    // énergie et préfixes
    pre[0] = 0;
    for (let j = 0; j < N; j++) pre[j + 1] = pre[j] + x[s + j] * x[s + j];
    const e0 = pre[W];
    const rms = Math.sqrt(e0 / W);
    // corrélation croisée a (W premiers) avec b (N) par une seule FFT complexe
    for (let j = 0; j < L; j++) {
      re[j] = j < W ? x[s + j] : 0;
      im[j] = j < N ? x[s + j] : 0;
    }
    this.fft.transform(re, im);
    // produit conj(A) * B
    for (let k = 0; k <= L / 2; k++) {
      const k2 = (L - k) % L;
      const zr = re[k], zi = im[k], wr = re[k2], wi = im[k2];
      const Ar = 0.5 * (zr + wr), Ai = 0.5 * (zi - wi);
      const Br = 0.5 * (zi + wi), Bi = 0.5 * (wr - zr);
      const pr = Ar * Br + Ai * Bi, pi = Ar * Bi - Ai * Br;
      re[k] = pr; im[k] = pi;
      if (k2 !== k) { re[k2] = pr; im[k2] = -pi; }
    }
    this.fft.transform(re, im, true);
    // différence et CMNDF
    let run = 0;
    cm[0] = 1;
    for (let tau = 1; tau <= tauMax + 1; tau++) {
      const et = pre[tau + W] - pre[tau];
      const v = Math.max(0, e0 + et - (2 * re[tau]) / L);
      d[tau] = v;
      run += v;
      cm[tau] = run > 0 ? (v * tau) / run : 1;
    }
    // creux
    const tr = [];
    let gmin = Infinity, gi = -1;
    if (rms > 1e-5) {
      for (let tau = tauMin; tau <= tauMax; tau++) {
        const v = cm[tau];
        if (v < cm[tau - 1] && v <= cm[tau + 1]) {
          tr.push(tau);
          if (v < gmin) { gmin = v; gi = tr.length - 1; }
        }
      }
    }
    this.cStart.push(this.cF.n);
    if (tr.length) {
      const prob = new Float64Array(tr.length);
      let ti = 0;
      for (let i = 0; i < 100; i++) {
        const thr = (i + 1) / 100;
        while (ti < tr.length && cm[tr[ti]] >= thr) ti++;
        // premier creux sous le seuil
        let found = -1;
        for (let k = 0; k < tr.length; k++) if (cm[tr[k]] < thr) { found = k; break; }
        if (found >= 0) prob[found] += PRIOR[i];
        else prob[gi] += PRIOR[i] * P_ABS_MIN;
      }
      for (let k = 0; k < tr.length; k++) {
        if (prob[k] < 1e-4) continue;
        const t0 = tr[k];
        const a = cm[t0 - 1], b = cm[t0], c = cm[t0 + 1];
        const den = a - 2 * b + c;
        let sh = 0;
        if (Math.abs(den) > 1e-12) sh = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
        const f = this.rate / (t0 + sh);
        if (f < this.fmin * 0.97 || f > this.fmax * 1.03) continue;
        this.cF.push(f);
        this.cP.push(prob[k]);
      }
    }
    this.dmin.push(gmin === Infinity ? 1 : gmin);
    // flux spectral à filtre maximum (bande voix)
    const { Lf, fr, fi, win, k0, k1 } = this;
    for (let j = 0; j < Lf; j++) { fr[j] = x[s + j] * win[j]; fi[j] = 0; }
    this.fftF.transform(fr, fi);
    const spec = new Float32Array(k1 - k0 + 1);
    for (let k = k0; k <= k1; k++) spec[k - k0] = LN(1 + 1000 * Math.hypot(fr[k], fi[k]));
    let fl = 0;
    const hist = this.specHist;
    if (hist.length >= 2) {
      const ref = hist[hist.length - 2];
      for (let k = 0; k < spec.length; k++) {
        const m = Math.max(ref[k], k > 0 ? ref[k - 1] : 0, k + 1 < ref.length ? ref[k + 1] : 0);
        const v = spec[k] - m;
        if (v > 0) fl += v;
      }
    }
    hist.push(spec);
    if (hist.length > 3) hist.shift();
    this.flux.push(fl);
    this.rms.push(rms);
    this.times.push((s + W / 2) / this.rate);
  }

  /**
   * Décodage final. opts.noiseFloor : RMS du bruit (mesuré au décompte), sinon estimé.
   * Retourne { hop, times, f0, vprob, rms, flux, floor }.
   */
  finish(opts = {}) {
    const T = this.times.n;
    const rms = this.rms.view();
    const floor = opts.noiseFloor > 0 ? opts.noiseFloor : estimateFloor(rms);
    const snrMid = opts.snrGate ?? 10; // dB au-dessus du plancher où la porte est à mi-course
    const cS = this.cStart.view(), cF = this.cF.view(), cP = this.cP.view();
    const nC = this.cF.n;
    const gate = new Float32Array(T);
    for (let t = 0; t < T; t++) {
      const snr = 20 * Math.log10(Math.max(rms[t], 1e-9) / floor);
      gate[t] = 1 / (1 + Math.exp(-(snr - snrMid) / 2));
    }
    const { f0, vprob } = viterbi(T, (t) => {
      const a = cS[t], b = t + 1 < T ? cS[t + 1] : nC;
      const out = [];
      for (let i = a; i < b; i++) out.push({ f: cF[i], p: cP[i] * gate[t] });
      return out;
    }, { fmin: this.fmin, fmax: this.fmax, hopSec: this.hopSec });
    return {
      hop: this.hopSec,
      times: Float64Array.from(this.times.view()),
      f0, vprob,
      rms: Float32Array.from(rms),
      flux: Float32Array.from(this.flux.view()),
      floor,
      gate,
    };
  }
}

/** Plancher de bruit : 10e centile des RMS, sans dépasser le 90e centile moins 25 dB. */
export function estimateFloor(rms) {
  if (!rms.length) return 1e-4;
  const s = Float32Array.from(rms).sort();
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  const p10 = q(0.1), p90 = q(0.9);
  return Math.max(2e-5, Math.min(p10, p90 / 17.8));
}

/**
 * HMM pYIN simplifié : par trame, un état voisé par candidat + un état non voisé.
 * Exact pour le chemin le plus probable dès que la mémoire de hauteur pendant le silence
 * n'importe pas (ce qui est le cas pour la segmentation en notes qui suit).
 */
export function viterbi(T, candsAt, { fmin, fmax, hopSec }) {
  const ps = 0.01;            // changement de voisement
  const lStay = LN(1 - ps), lSw = LN(ps);
  const J = 3 * (hopSec / 0.0107); // largeur du triangle (demi-tons par trame)
  const M = Math.log2(fmax / fmin) * 120; // nombre de cases de 10 cents
  const yinTrust = 0.5;
  const lFloor = LN(1e-3);
  const delta = [];
  const back = [];
  const cands = [];
  let prevD = null, prevM = null;
  for (let t = 0; t < T; t++) {
    const cs = candsAt(t);
    let psum = 0;
    for (const c of cs) psum += c.p;
    psum = Math.min(1, psum);
    const K = cs.length;
    const m = new Float64Array(K);
    for (let k = 0; k < K; k++) m[k] = 69 + 12 * Math.log2(cs[k].f / 440);
    const obs = new Float64Array(K + 1);
    for (let k = 0; k < K; k++) obs[k] = LN(yinTrust * cs[k].p + 1e-300);
    obs[K] = LN(Math.max(1e-300, (1 - yinTrust * psum) / M));
    const dl = new Float64Array(K + 1);
    const bk = new Int16Array(K + 1);
    if (!prevD) {
      for (let k = 0; k <= K; k++) dl[k] = LN(0.5) + obs[k];
      bk.fill(-1);
    } else {
      const PK = prevD.length - 1;
      for (let k = 0; k < K; k++) {
        // depuis le non voisé
        let best = prevD[PK] + lSw, bi = PK;
        for (let j = 0; j < PK; j++) {
          const dd = Math.abs(m[k] - prevM[j]);
          const kr = dd < J ? Math.max(LN(1 - dd / J), lFloor) : lFloor;
          const v = prevD[j] + lStay + kr;
          if (v > best) { best = v; bi = j; }
        }
        dl[k] = best + obs[k];
        bk[k] = bi;
      }
      let best = prevD[PK] + lStay, bi = PK;
      for (let j = 0; j < PK; j++) { const v = prevD[j] + lSw; if (v > best) { best = v; bi = j; } }
      dl[K] = best + obs[K];
      bk[K] = bi;
      // normalisation
      let mx = -Infinity;
      for (let k = 0; k <= K; k++) if (dl[k] > mx) mx = dl[k];
      for (let k = 0; k <= K; k++) dl[k] -= mx;
    }
    delta.push(dl); back.push(bk); cands.push({ cs, psum, m });
    prevD = dl; prevM = m;
  }
  const f0 = new Float32Array(T);
  const vprob = new Float32Array(T);
  if (!T) return { f0, vprob };
  let s = 0, mx = -Infinity;
  const last = delta[T - 1];
  for (let k = 0; k < last.length; k++) if (last[k] > mx) { mx = last[k]; s = k; }
  for (let t = T - 1; t >= 0; t--) {
    const { cs, psum } = cands[t];
    vprob[t] = psum;
    f0[t] = s < cs.length ? cs[s].f : 0;
    s = back[t][s];
    if (s < 0) break;
  }
  return { f0, vprob };
}

/** Analyse hors ligne d'un signal complet (import de fichier, tests). */
export function analyzePcm(pcm, rate, opts = {}) {
  const a = new PitchAnalyzer({ rate, fmin: opts.fmin, fmax: opts.fmax });
  const step = 4096;
  for (let i = 0; i < pcm.length; i += step) a.push(pcm.subarray(i, i + step));
  return a.finish(opts);
}
