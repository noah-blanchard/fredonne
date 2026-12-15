/*
 * Fredonne, ça note : détecteur de hauteur temps réel (AudioWorklet).
 *
 * Chaîne : passe-bas biquad (anti-repliement) -> décimation (48k -> 24k)
 * -> fenêtre glissante W=1024 / hop=256 -> McLeod Pitch Method (NSDF)
 * -> pic par seuil relatif k=0.9 + interpolation parabolique.
 *
 * Chaque hop (~10.7 ms) envoie { t, f, c, rms, pcm } au thread principal :
 *   t   : temps (s, horloge AudioContext) du centre de la fenêtre
 *   f   : fréquence fondamentale (Hz), 0 si non voisé
 *   c   : clarté NSDF du pic retenu (0..1)
 *   rms : énergie de la fenêtre
 *   pcm : les `hop` nouveaux échantillons décimés (pour réécouter la voix)
 */

class MPMDetector {
  constructor(rate, opts = {}) {
    this.rate = rate;
    this.W = opts.window || 1024;
    this.k = opts.k || 0.9;
    this.minF = opts.minF || 60;
    this.maxF = opts.maxF || 1300;
    this.tauMin = Math.max(2, Math.floor(rate / this.maxF));
    this.tauMax = Math.min(this.W - 2, Math.ceil(rate / this.minF));
    this.nsdf = new Float32Array(this.tauMax + 2);
  }

  /** x : Float32Array de longueur W. Retourne { f, c }. */
  detect(x) {
    const W = this.W;
    const tauMax = this.tauMax;
    const n = this.nsdf;

    // m(0) = 2 * somme x^2, puis récurrence m(τ) = m(τ-1) - x[τ-1]^2 - x[W-τ]^2
    let m = 0;
    for (let j = 0; j < W; j++) m += x[j] * x[j];
    m *= 2;
    if (m <= 1e-12) return { f: 0, c: 0 };

    for (let tau = 0; tau <= tauMax + 1; tau++) {
      if (tau > 0) m -= x[tau - 1] * x[tau - 1] + x[W - tau] * x[W - tau];
      let r = 0;
      const lim = W - tau;
      // déroulage x4
      let j = 0;
      for (; j + 3 < lim; j += 4) {
        r += x[j] * x[j + tau] + x[j + 1] * x[j + 1 + tau] +
             x[j + 2] * x[j + 2 + tau] + x[j + 3] * x[j + 3 + tau];
      }
      for (; j < lim; j++) r += x[j] * x[j + tau];
      n[tau] = m > 1e-12 ? (2 * r) / m : 0;
    }

    // Maxima clés : un maximum par lobe positif après le premier passage à zéro négatif.
    const peaksTau = [];
    const peaksVal = [];
    let tau = 1;
    while (tau < tauMax && n[tau] > 0) tau++; // sortir du lobe central
    let inLobe = false;
    let bestT = 0;
    let bestV = -Infinity;
    for (; tau <= tauMax; tau++) {
      const v = n[tau];
      if (v > 0) {
        if (!inLobe) { inLobe = true; bestV = -Infinity; }
        if (v > bestV && tau >= this.tauMin) { bestV = v; bestT = tau; }
      } else if (inLobe) {
        inLobe = false;
        if (bestT > 0 && bestV > -Infinity) { peaksTau.push(bestT); peaksVal.push(bestV); }
        bestT = 0;
      }
    }
    if (inLobe && bestT > 0 && bestT < tauMax) { peaksTau.push(bestT); peaksVal.push(bestV); }
    if (peaksTau.length === 0) return { f: 0, c: 0 };

    let maxV = 0;
    for (const v of peaksVal) if (v > maxV) maxV = v;
    const thr = this.k * maxV;
    let i = 0;
    while (peaksVal[i] < thr) i++;
    const t0 = peaksTau[i];

    // interpolation parabolique
    const a = n[t0 - 1], b = n[t0], c = n[t0 + 1];
    const den = a - 2 * b + c;
    let shift = 0;
    let peak = b;
    if (Math.abs(den) > 1e-12) {
      shift = 0.5 * (a - c) / den;
      if (shift > 0.5) shift = 0.5; else if (shift < -0.5) shift = -0.5;
      peak = b - 0.25 * (a - c) * shift;
    }
    const period = t0 + shift;
    const f = this.rate / period;
    if (f < this.minF || f > this.maxF) return { f: 0, c: 0 };
    return { f, c: Math.min(1, peak) };
  }
}

/** Biquad passe-bas (RBJ), forme directe II transposée. */
class Lowpass {
  constructor(rate, fc, q = 0.7071) {
    const w0 = 2 * Math.PI * fc / rate;
    const alpha = Math.sin(w0) / (2 * q);
    const cw = Math.cos(w0);
    const a0 = 1 + alpha;
    this.b0 = (1 - cw) / 2 / a0;
    this.b1 = (1 - cw) / a0;
    this.b2 = (1 - cw) / 2 / a0;
    this.a1 = -2 * cw / a0;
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

const AWP = (typeof AudioWorkletProcessor !== 'undefined') ? AudioWorkletProcessor : class {};

class FredonneProcessor extends AWP {
  constructor(options) {
    super(options);
    const sr = (typeof sampleRate !== 'undefined') ? sampleRate : 48000;
    this.inRate = sr;
    this.decim = sr >= 32000 ? 2 : 1;
    this.rate = sr / this.decim;
    this.lp1 = new Lowpass(sr, 4200);
    this.lp2 = new Lowpass(sr, 4200); // 4e ordre
    this.W = 1024;
    this.hop = 256;
    this.buf = new Float32Array(this.W);
    this.ring = new Float32Array(this.W);
    this.wpos = 0;
    this.frames = 0;
    this.fill = 0;        // échantillons décimés depuis le dernier hop
    this.total = 0;       // échantillons décimés au total
    this.phase = 0;       // compteur de décimation
    this.pcm = new Float32Array(this.hop);
    this.detector = new MPMDetector(this.rate, { window: this.W });
    this.active = true;
    if (this.port) {
      this.port.onmessage = (e) => {
        if (e.data && e.data.type === 'stop') this.active = false;
      };
    }
  }

  process(inputs) {
    if (!this.active) return false;
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) return true;
    const ch = input[0];
    const blockStart = (typeof currentFrame !== 'undefined') ? currentFrame : this.frames;
    for (let i = 0; i < ch.length; i++) {
      const y = this.lp2.step(this.lp1.step(ch[i]));
      if (++this.phase < this.decim) continue;
      this.phase = 0;
      this.ring[this.wpos] = y;
      this.wpos = (this.wpos + 1) % this.W;
      this.pcm[this.fill++] = y;
      this.total++;
      if (this.fill === this.hop) {
        this.fill = 0;
        // dérouler le tampon circulaire dans buf (ordre chronologique)
        this.buf.set(this.ring.subarray(this.wpos), 0);
        this.buf.set(this.ring.subarray(0, this.wpos), this.W - this.wpos);
        this.analyse(blockStart + i + 1);
      }
    }
    this.frames = blockStart + ch.length;
    return true;
  }

  analyse(endInputFrame) {
    const x = this.buf;
    let e = 0;
    for (let j = 0; j < this.W; j++) e += x[j] * x[j];
    const rms = Math.sqrt(e / this.W);
    let f = 0, c = 0;
    if (this.total >= this.W && rms > 0.0015) {
      const r = this.detector.detect(x);
      f = r.f; c = r.c;
    }
    // temps du centre de la fenêtre, en secondes (horloge du contexte audio)
    const t = (endInputFrame - (this.W / 2) * this.decim) / this.inRate;
    const pcm = this.pcm.slice();
    const msg = { t, f, c, rms, pcm, rate: this.rate };
    if (this.port) this.port.postMessage(msg, [pcm.buffer]);
    else if (this.onFrame) this.onFrame(msg);
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('fredonne-pitch', FredonneProcessor);
}
if (typeof globalThis !== 'undefined') {
  globalThis.FredonneMPM = { MPMDetector, Lowpass, FredonneProcessor };
}
