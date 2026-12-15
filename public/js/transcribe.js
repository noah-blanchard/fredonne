/*
 * Fredonne v2 : de la courbe pYIN aux notes.
 *
 * HMM de notes de Tony / pYIN (MonoNote, Mauch et al. 2015) :
 *   3 hauteurs par demi-ton, 3 états par hauteur (attaque, stable, silence).
 *   Paramètres publiés (pas de 5,8 ms) ramenés à notre pas d'analyse.
 * Puis : coupure des notes répétées sur les attaques SuperFlux + remontée d'énergie,
 * hauteur de note = médiane de la partie stable, durée minimale 60 ms.
 */

const LN = Math.log;
const SQ2PI = Math.sqrt(2 * Math.PI);
const normPdf = (x, mu, s) => Math.exp(-0.5 * ((x - mu) / s) ** 2) / (s * SQ2PI);

const PAR = {
  nPPS: 3, nSPP: 3,
  pAttackSelf: 0.9, pStableSelf: 0.99, pSilentSelf: 0.9999,
  sigma2Note: 0.7, maxJump: 13, minSemitoneDistance: 0.5,
  priorPitchedProb: 0.7, priorWeight: 0.5,
  sigmaAttack: 5, sigmaStable: 0.8, yinTrust: 0.1,
  refHop: 256 / 44100,
};

function median(a) {
  if (!a.length) return NaN;
  const s = Float64Array.from(a).sort();
  const h = s.length >> 1;
  return s.length % 2 ? s[h] : 0.5 * (s[h - 1] + s[h]);
}

/**
 * features : sortie de PitchAnalyzer.finish().
 * Retourne des notes { start, end, pitch (MIDI fractionnaire), vel, conf }.
 */
export function transcribe(feat, opts = {}) {
  const { times, f0, vprob, rms, flux, hop } = feat;
  const T = times.length;
  if (!T) return [];
  const minDur = opts.minDur ?? 0.06;
  const midi = new Float64Array(T);
  let lo = 200, hi = -1;
  for (let t = 0; t < T; t++) {
    midi[t] = f0[t] > 0 ? 69 + 12 * Math.log2(f0[t] / 440) : NaN;
    if (f0[t] > 0) { lo = Math.min(lo, midi[t]); hi = Math.max(hi, midi[t]); }
  }
  if (hi < 0) return [];
  const states = noteViterbi(midi, vprob, hop, Math.floor(lo) - 2, Math.ceil(hi) + 2);

  // regroupement des trames en notes (les trous non voisés courts restent dans la note)
  const segs = [];
  let cur = null;
  const close = () => {
    if (cur && cur.lastV >= cur.a) { cur.b = cur.lastV; segs.push(cur); }
    cur = null;
  };
  for (let t = 0; t < T; t++) {
    const s = states[t];
    const kind = s % 3;
    const p = (s / 3) | 0;
    if (kind === 2) { close(); continue; }
    if (cur && (cur.p !== p || (kind === 0 && cur.lastKind === 1))) close();
    // trou non voisé avec creux d'énergie dans une même note : nouvelle articulation (« mm-mm »)
    if (cur && f0[t] > 0 && t - cur.lastV - 1 >= 4) {
      const g0 = cur.lastV + 1, g1 = t - 1;
      let mn = Infinity, mb = 0, ma = 0;
      for (let k = g0; k <= g1; k++) mn = Math.min(mn, rms[k]);
      for (let k = Math.max(cur.a, g0 - 10); k < g0; k++) mb = Math.max(mb, rms[k]);
      for (let k = t; k < Math.min(T, t + 10); k++) ma = Math.max(ma, rms[k]);
      if (t - cur.lastV - 1 >= 9 || (mn < 0.6 * mb && mn < 0.6 * ma)) close();
    }
    if (!cur) {
      if (!(f0[t] > 0)) continue;
      cur = { a: t, b: t, lastV: t, p, lastKind: kind };
    }
    cur.lastKind = kind;
    if (f0[t] > 0) cur.lastV = t;
  }
  close();

  // coupure des notes répétées (même hauteur, nouvelle attaque)
  const onsets = pickOnsets(flux, rms, vprob, hop);
  const split = [];
  for (const sg of segs) {
    let a = sg.a;
    for (const o of onsets) {
      if (o <= a + Math.round(0.08 / hop) || o >= sg.b - Math.round(0.06 / hop)) continue;
      // creux d'énergie avant l'attaque, remontée après
      let mn = Infinity;
      for (let k = Math.max(a, o - 6); k <= o; k++) mn = Math.min(mn, rms[k]);
      let mxBefore = 0;
      for (let k = Math.max(a, o - 15); k < o - 2; k++) mxBefore = Math.max(mxBefore, rms[k]);
      let mxAfter = 0;
      for (let k = o; k <= Math.min(sg.b, o + 5); k++) mxAfter = Math.max(mxAfter, rms[k]);
      if (mxAfter > 1.6 * mn && mn < 0.55 * mxBefore) {
        split.push({ a, b: o - 1 });
        a = o;
      }
    }
    split.push({ a, b: sg.b });
  }

  // hauteur et vélocité
  let peakAll = 1e-9;
  for (let t = 0; t < T; t++) if (f0[t] > 0) peakAll = Math.max(peakAll, rms[t]);
  const notes = [];
  for (const sg of split) {
    const start = times[sg.a] - hop / 2;
    const end = times[sg.b] + hop / 2;
    if (end - start < minDur) continue;
    // partie stable : on retire 20 % au début (attaque, glissé) et 10 % à la fin
    const n = sg.b - sg.a + 1;
    const ia = sg.a + Math.floor(n * 0.2), ib = sg.b - Math.floor(n * 0.1);
    const vals = [];
    let pk = 0, conf = 0;
    for (let t = ia; t <= ib; t++) if (f0[t] > 0) vals.push(midi[t]);
    for (let t = sg.a; t <= sg.b; t++) { pk = Math.max(pk, rms[t]); conf += vprob[t]; }
    if (!vals.length) for (let t = sg.a; t <= sg.b; t++) if (f0[t] > 0) vals.push(midi[t]);
    if (!vals.length) continue;
    const db = 20 * Math.log10(pk / peakAll);
    const vel = Math.round(Math.max(40, Math.min(120, 110 + db * 2)));
    notes.push({ start, end, pitch: median(vals), vel, conf: conf / n });
  }
  return mergeTiny(notes, minDur);
}

/** Fusionne les notes collées à la même hauteur arrondie séparées par moins de 40 ms sans attaque. */
function mergeTiny(notes) {
  const out = [];
  for (const n of notes) {
    const p = out[out.length - 1];
    if (p && n.start - p.end < 0.03 && Math.abs(n.pitch - p.pitch) < 0.35 && n.end - n.start < 0.1) {
      p.end = n.end;
      continue;
    }
    out.push({ ...n });
  }
  return out;
}

/** Attaques : pics du flux spectral (SuperFlux) seuillés de façon adaptative. */
export function pickOnsets(flux, rms, vprob, hop) {
  const T = flux.length;
  const odf = new Float64Array(T);
  // on ne garde que le flux là où il y a de la voix
  for (let t = 0; t < T; t++) odf[t] = flux[t] * Math.min(1, vprob[t] * 1.5 + (t + 1 < T ? vprob[t + 1] : 0));
  const voicedVals = [];
  for (let t = 0; t < T; t++) if (vprob[t] > 0.5) voicedVals.push(odf[t]);
  const base = Math.max(1e-6, median(voicedVals) || 1);
  const pre = Math.round(0.03 / hop), post = Math.round(0.03 / hop), avg = Math.round(0.1 / hop);
  const out = [];
  let last = -1e9;
  for (let t = 1; t < T - 1; t++) {
    const v = odf[t];
    let isMax = true;
    for (let k = Math.max(0, t - pre); k <= Math.min(T - 1, t + post); k++) if (odf[k] > v) { isMax = false; break; }
    if (!isMax) continue;
    let m = 0, c = 0;
    for (let k = Math.max(0, t - avg); k <= Math.min(T - 1, t + avg); k++) { m += odf[k]; c++; }
    m /= c;
    if (v > 2.5 * base && v > 1.6 * m && t - last > Math.round(0.07 / hop)) { out.push(t); last = t; }
  }
  return out;
}

/** Viterbi du HMM de notes. Retourne l'état (pitchIdx*3 + kind) par trame. */
export function noteViterbi(midi, vprob, hop, minPitch, maxPitch) {
  const T = midi.length;
  const { nPPS } = PAR;
  const nP = Math.max(1, (maxPitch - minPitch) * nPPS + 1);
  const S = nP * 3;
  const r = hop / PAR.refHop;
  const pA = Math.pow(PAR.pAttackSelf, r);
  const pS = Math.pow(PAR.pStableSelf, r);
  const pSil = Math.pow(PAR.pSilentSelf, r);
  const lAA = LN(pA), lAS = LN(1 - pA), lSS = LN(pS), lSQ = LN(1 - pS), lQQ = LN(pSil);
  const pitchOf = (i) => minPitch + i / nPPS;
  // transitions silence -> attaque
  const jumps = [];
  {
    let sum = 0;
    const w = [];
    const maxD = Math.round(PAR.maxJump * nPPS);
    for (let d = -maxD; d <= maxD; d++) {
      const sd = Math.abs(d) / nPPS;
      if (sd === 0 || (sd > PAR.minSemitoneDistance && sd < PAR.maxJump)) {
        const v = normPdf(sd, 0, PAR.sigma2Note);
        w.push({ d, v }); sum += v;
      }
    }
    for (const x of w) jumps.push({ d: x.d, l: LN((x.v / sum) * (1 - pSil)) });
  }
  let delta = new Float64Array(S);
  let next = new Float64Array(S);
  const back = new Int32Array(T * S);
  const obs = new Float64Array(S);
  const init = LN(1 / S);
  for (let i = 0; i < S; i++) delta[i] = init;
  const kObs = Math.max(1, hop / PAR.refHop);
  const lsilent = (p) => LN(Math.max(1e-300, p));

  const obsAt = (t) => {
    let pPitched = Number.isNaN(midi[t]) ? 0 : vprob[t];
    pPitched = pPitched * (1 - PAR.priorWeight) + PAR.priorPitchedProb * PAR.priorWeight;
    let sum = 0;
    for (let i = 0; i < nP; i++) {
      const mu = pitchOf(i);
      let a = 1, s = 1;
      if (!Number.isNaN(midi[t])) {
        const tr = Math.pow(Math.max(vprob[t], 1e-6), PAR.yinTrust);
        a = tr * normPdf(midi[t], mu, PAR.sigmaAttack);
        s = tr * normPdf(midi[t], mu, PAR.sigmaStable);
      }
      obs[i * 3] = a; obs[i * 3 + 1] = s;
      sum += a + s;
    }
    const silent = lsilent((1 - pPitched) / nP);
    // chaque trame vaut kObs trames du modèle d'origine (pas de 5,8 ms) : même poids de preuve par seconde
    for (let i = 0; i < nP; i++) {
      obs[i * 3] = kObs * LN(Math.max(1e-300, (obs[i * 3] / sum) * pPitched));
      obs[i * 3 + 1] = kObs * LN(Math.max(1e-300, (obs[i * 3 + 1] / sum) * pPitched));
      obs[i * 3 + 2] = kObs * silent;
    }
  };

  for (let t = 0; t < T; t++) {
    obsAt(t);
    const bo = t * S;
    if (t === 0) {
      for (let i = 0; i < S; i++) { next[i] = delta[i] + obs[i]; back[bo + i] = i; }
    } else {
      for (let i = 0; i < nP; i++) {
        const A = i * 3, St = A + 1, Q = A + 2;
        // attaque : depuis attaque (soi) ou silence d'une hauteur voisine
        let best = delta[A] + lAA, bi = A;
        for (const j of jumps) {
          const src = i - j.d;
          if (src < 0 || src >= nP) continue;
          const v = delta[src * 3 + 2] + j.l;
          if (v > best) { best = v; bi = src * 3 + 2; }
        }
        next[A] = best + obs[A]; back[bo + A] = bi;
        // stable : depuis attaque ou stable
        const v1 = delta[A] + lAS, v2 = delta[St] + lSS;
        if (v1 > v2) { next[St] = v1 + obs[St]; back[bo + St] = A; } else { next[St] = v2 + obs[St]; back[bo + St] = St; }
        // silence : depuis stable ou silence
        const q1 = delta[St] + lSQ, q2 = delta[Q] + lQQ;
        if (q1 > q2) { next[Q] = q1 + obs[Q]; back[bo + Q] = St; } else { next[Q] = q2 + obs[Q]; back[bo + Q] = Q; }
      }
    }
    let mx = -Infinity;
    for (let i = 0; i < S; i++) if (next[i] > mx) mx = next[i];
    for (let i = 0; i < S; i++) next[i] -= mx;
    const tmp = delta; delta = next; next = tmp;
  }
  const path = new Int32Array(T);
  let s = 0, mx = -Infinity;
  for (let i = 0; i < S; i++) if (delta[i] > mx) { mx = delta[i]; s = i; }
  for (let t = T - 1; t >= 0; t--) {
    path[t] = s;
    s = back[t * S + s];
  }
  return path;
}
