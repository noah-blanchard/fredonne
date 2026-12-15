/*
 * Préécoute : petits instruments Web Audio.
 *  - piano   : synthèse additive (partiels inharmoniques, décroissances par partiel), tampons en cache
 *  - pluck   : Karplus-Strong (corde pincée), tampons en cache
 *  - synth   : deux dents de scie désaccordées + filtre passe-bas à enveloppe
 *  - sine / triangle / square / sawtooth : oscillateur simple + ADSR
 */

import { midiToFreq } from './notes.js';

export const INSTRUMENTS = {
  piano: { label: 'Piano', gm: 0 },
  synth: { label: 'Synthé', gm: 81 },
  pluck: { label: 'Corde (Karplus-Strong)', gm: 25 },
  sine: { label: 'Onde sinus', gm: 79 },
  triangle: { label: 'Onde triangle', gm: 80 },
  square: { label: 'Onde carrée', gm: 80 },
  sawtooth: { label: 'Dent de scie', gm: 81 },
};

export class Synth {
  constructor(ctx) {
    this.ctx = ctx;
    this.out = ctx.createGain();
    this.out.gain.value = 0.8;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.ratio.value = 4;
    this.out.connect(comp).connect(ctx.destination);
    this.cache = new Map();
    this.voices = new Set();
  }

  buffer(kind, midi) {
    const key = kind + midi;
    if (this.cache.has(key)) return this.cache.get(key);
    const sr = this.ctx.sampleRate;
    const f = midiToFreq(midi);
    const len = Math.floor(sr * (kind === 'piano' ? 3 : 2.2));
    const buf = this.ctx.createBuffer(1, len, sr);
    const d = buf.getChannelData(0);
    if (kind === 'piano') {
      const B = 0.0004 * Math.pow(2, (midi - 60) / 24);
      const partials = Math.min(14, Math.floor(sr / 2 / f / 1.05));
      for (let k = 1; k <= partials; k++) {
        const fk = k * f * Math.sqrt(1 + B * k * k);
        if (fk > sr / 2) break;
        const amp = (1 / Math.pow(k, 1.1)) * (k === 1 ? 1 : 0.9);
        const decay = 1.1 + 0.55 * k + 0.012 * f;   // 1/s
        const ph = Math.random() * Math.PI * 2;
        const w = 2 * Math.PI * fk / sr;
        for (let i = 0; i < len; i++) d[i] += amp * Math.exp(-decay * i / sr) * Math.sin(w * i + ph);
      }
      // attaque du marteau (bruit filtré bref)
      let lp = 0;
      const atk = Math.floor(sr * 0.012);
      for (let i = 0; i < atk; i++) { lp += 0.25 * ((Math.random() * 2 - 1) - lp); d[i] += 0.25 * lp * (1 - i / atk); }
      for (let i = 0; i < 64; i++) d[i] *= i / 64;
    } else {
      // Karplus-Strong avec moyenneur et accord fin par passe-tout
      const N = sr / f - 0.5;
      const Ni = Math.floor(N);
      const frac = N - Ni;
      const C = (1 - frac) / (1 + frac);
      const ring = new Float32Array(Ni);
      for (let i = 0; i < Ni; i++) ring[i] = Math.random() * 2 - 1;
      let p = 0, prev = 0, apX = 0, apY = 0;
      const damp = 0.996 - 0.00002 * f;
      for (let i = 0; i < len; i++) {
        const x = ring[p];
        const avg = damp * 0.5 * (x + prev);
        prev = x;
        const y = C * avg + apX - C * apY; // passe-tout 1er ordre
        apX = avg; apY = y;
        ring[p] = y;
        d[i] = x;
        p = (p + 1) % Ni;
      }
    }
    let peak = 0;
    for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(d[i]));
    if (peak > 0) for (let i = 0; i < len; i++) d[i] /= peak;
    this.cache.set(key, buf);
    return buf;
  }

  /** Joue une note à l'instant `when` (horloge du contexte), durée `dur` (s). */
  note(kind, midi, when, dur, vel = 90) {
    const ctx = this.ctx;
    const g = ctx.createGain();
    const amp = 0.18 + 0.5 * (vel / 127);
    const end = when + Math.max(0.05, dur);
    g.connect(this.out);
    let src;
    const nodes = [g];
    if (kind === 'piano' || kind === 'pluck') {
      src = ctx.createBufferSource();
      src.buffer = this.buffer(kind, midi);
      g.gain.setValueAtTime(amp * 0.9, when);
      const rel = kind === 'piano' ? 0.12 : 0.08;
      g.gain.setValueAtTime(amp * 0.9, end);
      g.gain.exponentialRampToValueAtTime(0.0001, end + rel);
      src.connect(g);
      src.start(when);
      src.stop(end + rel + 0.02);
    } else if (kind === 'synth') {
      const f = midiToFreq(midi);
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.Q.value = 6;
      lp.frequency.setValueAtTime(f * 1.5, when);
      lp.frequency.exponentialRampToValueAtTime(Math.min(12000, f * 9), when + 0.04);
      lp.frequency.exponentialRampToValueAtTime(Math.min(8000, f * 3), when + 0.35);
      lp.connect(g);
      nodes.push(lp);
      const oscs = [-7, 7].map((cents) => {
        const o = ctx.createOscillator();
        o.type = 'sawtooth';
        o.frequency.value = f;
        o.detune.value = cents;
        o.connect(lp);
        return o;
      });
      g.gain.setValueAtTime(0, when);
      g.gain.linearRampToValueAtTime(amp * 0.45, when + 0.01);
      g.gain.setTargetAtTime(amp * 0.32, when + 0.01, 0.12);
      g.gain.setTargetAtTime(0, end, 0.06);
      oscs.forEach((o) => { o.start(when); o.stop(end + 0.4); });
      src = oscs[0];
      nodes.push(oscs[1]);
    } else {
      const o = ctx.createOscillator();
      o.type = kind;
      o.frequency.value = midiToFreq(midi);
      const level = { sine: 0.85, triangle: 0.75, square: 0.28, sawtooth: 0.32 }[kind] ?? 0.5;
      g.gain.setValueAtTime(0, when);
      g.gain.linearRampToValueAtTime(amp * level, when + 0.012);
      g.gain.setTargetAtTime(amp * level * 0.8, when + 0.012, 0.15);
      g.gain.setTargetAtTime(0, end, 0.04);
      o.connect(g);
      o.start(when);
      o.stop(end + 0.3);
      src = o;
    }
    const voice = { src, nodes };
    this.voices.add(voice);
    src.onended = () => { this.voices.delete(voice); nodes.forEach((n) => n.disconnect()); };
    return voice;
  }

  /** Clic de métronome : bruit bref filtré passe-haut (peu gênant pour la détection de hauteur). */
  click(when, accent = false) {
    const ctx = this.ctx;
    if (!this.clickBuf) {
      const n = Math.floor(ctx.sampleRate * 0.015);
      this.clickBuf = ctx.createBuffer(1, n, ctx.sampleRate);
      const d = this.clickBuf.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / (n * 0.25));
    }
    const src = ctx.createBufferSource();
    src.buffer = this.clickBuf;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = accent ? 2500 : 3500;
    const g = ctx.createGain();
    g.gain.value = accent ? 0.5 : 0.3;
    src.connect(hp).connect(g).connect(ctx.destination);
    src.start(Math.max(ctx.currentTime, when));
  }

  stopAll() {
    for (const v of this.voices) {
      try { v.src.stop(); } catch { /* déjà arrêtée */ }
      v.nodes.forEach((n) => { try { n.disconnect(); } catch { /* */ } });
    }
    this.voices.clear();
  }
}
