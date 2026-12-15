// Générateur de fredonnements synthétiques réalistes pour le banc d'essai.
// Source harmonique, vibrato, micro-instabilité, glissés, faux accordage, dérive,
// notes répétées avec creux, consonnes, décalages de timing, bruit (rose, secteur, chocs).

export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}
const gauss = (r) => { let u = 0, v = 0; while (!u) u = r(); v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };

export const MELODIES = {
  frere: { bpm: 96, notes: [[60,1],[62,1],[64,1],[60,1],[60,1],[62,1],[64,1],[60,1],[64,1],[65,1],[67,2],[64,1],[65,1],[67,2]] },
  clair: { bpm: 90, notes: [[67,1],[67,1],[67,1],[69,1],[71,2],[69,2],[67,1],[71,1],[69,1],[69,1],[67,4]] },
  mineur: { bpm: 110, notes: [[57,1],[60,0.5],[64,0.5],[69,1],[67,0.5],[65,0.5],[64,1],[62,1],[60,0.5],[59,0.5],[57,2],[null,1],[64,1],[69,2]] },
  synco: { bpm: 120, notes: [[62,0.5],[65,1],[62,0.5],[69,1],[67,0.5],[65,0.5],[64,1.5],[62,0.5],[null,0.5],[62,0.5],[64,0.5],[65,1],[62,1]] },
};

/**
 * Retourne { pcm (Float32Array à rate), truth: [{ start, end, midi, beat, beats }], bpm, lead }
 * opts : { rate, snr (dB, null = sans bruit), detune (demi-tons), drift (demi-tons sur la prise), seed, octave, tempoScale,
 *         hard, prenote (probabilité d'une note parasite à l'attaque) }
 */
export function hum(melody, opts = {}) {
  const rate = opts.rate || 48000;
  const r = rng(opts.seed || 1);
  const bpm = melody.bpm * (opts.tempoScale || 1);
  const beat = 60 / bpm;
  const lead = 0.6;
  const truth = [];
  let b = 0;
  for (const [m, d] of melody.notes) {
    if (m !== null) {
      const jit = gauss(r) * (opts.hard ? 0.035 : 0.022);
      const prevEnd = truth.length ? truth[truth.length - 1].end : 0;
      const start = Math.max(lead + b * beat + jit, prevEnd + 0.015);
      const legato = r() < 0.6;
      const gap = Math.min(0.3 * d * beat, legato ? 0.03 : 0.09 + r() * 0.06);
      const end = lead + (b + d) * beat - gap;
      truth.push({ start, end, midi: m + 12 * (opts.octave || 0), beat: b, beats: d, err: opts.hard ? Math.max(-0.4, Math.min(0.4, gauss(r) * 0.22)) : 0 });
    }
    b += d;
  }
  const dur = lead + b * beat + 0.6;
  const N = Math.ceil(dur * rate);
  const x = new Float32Array(N);
  const detune = opts.detune ?? 0.35, drift = opts.drift ?? 0.2;
  const nh = 14;
  const amp = []; for (let k = 1; k <= nh; k++) amp.push(Math.pow(k, -1.3) * (k === 2 ? 1.2 : 1));
  let phase = 0, jitter = 0;
  let prevMidi = truth.length ? truth[0].midi : 60;
  const vibRate = 5.2 + r() * 0.8;
  for (let i = 0; i < truth.length; i++) {
    const n = truth[i];
    const a = Math.floor(n.start * rate), e = Math.floor(n.end * rate);
    const repeated = i > 0 && truth[i - 1].midi === n.midi && n.start - truth[i - 1].end < 0.05;
    const glide = !repeated && i > 0 && n.start - truth[i - 1].end < 0.05 ? 0.045 : 0;
    const loud = 0.25 * (0.7 + 0.5 * r());
    // note parasite d'attaque (chanteur non entraîné) : 45 à 115 ms à 1 à 3 demi-tons, puis correction
    let pre = null;
    if (opts.prenote && r() < opts.prenote) {
      const sgn = r() < 0.7 ? -1 : 1;
      pre = { len: 0.045 + 0.07 * r(), off: sgn * (1 + 2 * r()) };
    }
    for (let s = a; s < e && s < N; s++) {
      const t = (s - a) / rate, T = (e - a) / rate;
      jitter = 0.995 * jitter + 0.004 * gauss(r);
      const vib = t > 0.15 ? 0.25 * Math.sin(2 * Math.PI * vibRate * t) * Math.min(1, (t - 0.15) / 0.2) : 0;
      let m = n.midi + n.err + detune + drift * (s / N) + vib + jitter * 0.6;
      if (glide && t < glide) m = prevMidi + (m - prevMidi) * (t / glide);
      // petit « scoop » d'attaque
      if (!glide && !pre && t < 0.04) m -= 0.4 * (1 - t / 0.04);
      if (pre && t < pre.len) m += pre.off * Math.min(1, (pre.len - t) / 0.025);
      const f = 440 * Math.pow(2, (m - 69) / 12);
      phase += (2 * Math.PI * f) / rate;
      const env = Math.min(1, t / 0.03) * Math.min(1, (T - t) / 0.04) * (1 - 0.15 * (t / Math.max(T, 0.2)));
      let v = 0;
      for (let k = 1; k <= nh; k++) { if (k * f > rate * 0.45) break; v += amp[k - 1] * Math.sin(k * phase); }
      x[s] += loud * env * v * 0.3;
    }
    // consonne / souffle à certaines attaques
    if (r() < 0.3) {
      const len = Math.floor(0.02 * rate);
      for (let s = a - len; s < a; s++) if (s >= 0) x[s] += 0.03 * gauss(r) * (1 - (a - s) / len);
    }
    prevMidi = n.midi + detune;
  }
  if (opts.hard) reverb(x, rate);
  if (opts.snr != null) addNoise(x, rate, opts.snr, r);
  return { pcm: x, truth, bpm, lead, rate };
}

function addNoise(x, rate, snr, r) {
  let ps = 0, cnt = 0;
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > 1e-4) { ps += x[i] * x[i]; cnt++; }
  ps /= Math.max(1, cnt);
  const n = new Float32Array(x.length);
  // bruit rose (Paul Kellet)
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n.length; i++) {
    const w = gauss(r);
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
    n[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362; b6 = w * 0.115926;
    n[i] += 0.8 * Math.sin((2 * Math.PI * 60 * i) / rate) + 0.3 * Math.sin((2 * Math.PI * 180 * i) / rate);
  }
  // chocs (clics, objets)
  for (let k = 0; k < 6; k++) {
    const p = Math.floor(r() * (n.length - rate * 0.01));
    for (let s = 0; s < rate * 0.006; s++) n[p + s] += 25 * gauss(r) * Math.exp(-s / (rate * 0.0015));
  }
  let pn = 0;
  for (let i = 0; i < n.length; i++) pn += n[i] * n[i];
  pn /= n.length;
  const g = Math.sqrt(ps / (pn * Math.pow(10, snr / 10)));
  for (let i = 0; i < x.length; i++) x[i] += g * n[i];
}

// réverbération de pièce simple (Schroeder : 4 peignes + 2 passe-tout), queue ~0,4 s
function reverb(x, rate) {
  const dry = Float32Array.from(x);
  const combs = [0.0297, 0.0371, 0.0411, 0.0437].map((d) => ({ d: Math.round(d * rate), g: Math.pow(10, (-3 * d) / 0.4) }));
  const wet = new Float32Array(x.length);
  for (const c of combs) {
    const buf = new Float32Array(c.d); let k = 0;
    for (let i = 0; i < x.length; i++) { const y = buf[k]; buf[k] = dry[i] + c.g * y; k = (k + 1) % c.d; wet[i] += y / 4; }
  }
  for (const d of [0.005, 0.0017]) {
    const n = Math.round(d * rate), buf = new Float32Array(n); let k = 0;
    for (let i = 0; i < x.length; i++) { const z = buf[k]; const v = wet[i] + 0.7 * z; buf[k] = v; wet[i] = z - 0.7 * v; k = (k + 1) % n; }
  }
  for (let i = 0; i < x.length; i++) x[i] = dry[i] + 0.35 * wet[i];
}
