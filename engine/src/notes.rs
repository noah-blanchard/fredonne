//! De la courbe pYIN aux notes.
//!
//! HMM de notes de Tony / pYIN (MonoNote, Mauch et al. 2015) : 3 hauteurs par demi-ton,
//! 3 états par hauteur (attaque, stable, silence), paramètres publiés ramenés à notre pas.
//! Puis : coupure des notes répétées (attaques SuperFlux + remontée d'énergie),
//! nettoyage des attaques (v3, voir `cleanup`), hauteur = médiane de la partie stable.

const N_PPS: usize = 3;
const P_ATTACK_SELF: f64 = 0.9;
const P_STABLE_SELF: f64 = 0.99;
const P_SILENT_SELF: f64 = 0.9999;
const SIGMA2_NOTE: f64 = 0.7;
const MAX_JUMP: f64 = 13.0;
const MIN_SEMITONE_DISTANCE: f64 = 0.5;
const PRIOR_PITCHED_PROB: f64 = 0.7;
const PRIOR_WEIGHT: f64 = 0.5;
const SIGMA_ATTACK: f64 = 5.0;
const SIGMA_STABLE: f64 = 0.8;
const YIN_TRUST: f64 = 0.1;
const REF_HOP: f64 = 256.0 / 44100.0;
const SQ2PI: f64 = 2.5066282746310002;

#[inline]
fn norm_pdf(x: f64, mu: f64, s: f64) -> f64 {
    let z = (x - mu) / s;
    (-0.5 * z * z).exp() / (s * SQ2PI)
}

pub fn median(v: &[f64]) -> f64 {
    if v.is_empty() {
        return f64::NAN;
    }
    let mut s = v.to_vec();
    s.sort_by(|a, b| a.partial_cmp(b).unwrap_or(core::cmp::Ordering::Equal));
    let h = s.len() >> 1;
    if s.len() % 2 == 1 {
        s[h]
    } else {
        0.5 * (s[h - 1] + s[h])
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Note {
    pub start: f64,
    pub end: f64,
    pub pitch: f64,
    pub vel: f64,
    pub conf: f64,
    /// 1 si un fragment d'attaque a été absorbé, 2 si une chute de fin l'a été.
    pub cleaned: u8,
}

pub struct FeatIn<'a> {
    pub times: &'a [f64],
    pub f0: &'a [f32],
    pub vprob: &'a [f32],
    pub rms: &'a [f32],
    pub flux: &'a [f32],
    pub hop: f64,
}

#[derive(Clone, Copy, Debug)]
struct Seg {
    a: usize,  // première trame (temps d'attaque)
    pa: usize, // première trame pour la hauteur
    b: usize,
    cleaned: u8,
}

/// Réglages du nettoyage des attaques.
#[derive(Clone, Copy)]
pub struct CleanOpts {
    pub on: bool,
    pub max_frag: f64,  // durée maximale d'un fragment (s)
    pub max_jump: f64,  // écart de hauteur maximal fragment -> note (demi-tons)
    pub rel: f64,       // fragment / durée médiane des notes
    pub stable_tol: f64, // tolérance de la zone stable (demi-tons)
}

impl Default for CleanOpts {
    fn default() -> Self {
        CleanOpts { on: true, max_frag: 0.16, max_jump: 4.0, rel: 0.4, stable_tol: 0.6 }
    }
}

pub fn transcribe(f: &FeatIn, min_dur: f64, co: CleanOpts) -> Vec<Note> {
    let t_n = f.times.len();
    if t_n == 0 {
        return vec![];
    }
    let hop = f.hop;
    let voiced = |t: usize| f.f0[t] > 0.0;
    let mut midi = vec![f64::NAN; t_n];
    let (mut lo, mut hi) = (200.0f64, -1.0f64);
    for t in 0..t_n {
        if voiced(t) {
            midi[t] = 69.0 + 12.0 * (f.f0[t] as f64 / 440.0).log2();
            lo = lo.min(midi[t]);
            hi = hi.max(midi[t]);
        }
    }
    if hi < 0.0 {
        return vec![];
    }
    let min_pitch = lo.floor() as i32 - 2;
    let max_pitch = hi.ceil() as i32 + 2;
    let states = note_viterbi(&midi, f.vprob, hop, min_pitch, max_pitch);
    let rms = |t: usize| f.rms[t] as f64;

    // regroupement des trames en notes (les trous non voisés courts restent dans la note)
    struct Cur {
        a: usize,
        last_v: usize,
        p: usize,
        last_kind: usize,
    }
    let mut segs: Vec<Seg> = Vec::new();
    let mut cur: Option<Cur> = None;
    let close = |cur: &mut Option<Cur>, segs: &mut Vec<Seg>| {
        if let Some(c) = cur.take() {
            if c.last_v >= c.a {
                segs.push(Seg { a: c.a, pa: c.a, b: c.last_v, cleaned: 0 });
            }
        }
    };
    for t in 0..t_n {
        let s = states[t] as usize;
        let kind = s % 3;
        let p = s / 3;
        if kind == 2 {
            close(&mut cur, &mut segs);
            continue;
        }
        if let Some(c) = &cur {
            if c.p != p || (kind == 0 && c.last_kind == 1) {
                close(&mut cur, &mut segs);
            }
        }
        // trou non voisé avec creux d'énergie dans une même note : nouvelle articulation
        if let Some(c) = &cur {
            if voiced(t) && t >= c.last_v + 5 {
                let g0 = c.last_v + 1;
                let g1 = t - 1;
                let mut mn = f64::INFINITY;
                let (mut mb, mut ma) = (0.0f64, 0.0f64);
                for k in g0..=g1 {
                    mn = mn.min(rms(k));
                }
                for k in c.a.max(g0.saturating_sub(10))..g0 {
                    mb = mb.max(rms(k));
                }
                for k in t..t_n.min(t + 10) {
                    ma = ma.max(rms(k));
                }
                if t - c.last_v - 1 >= 9 || (mn < 0.6 * mb && mn < 0.6 * ma) {
                    close(&mut cur, &mut segs);
                }
            }
        }
        if cur.is_none() {
            if !voiced(t) {
                continue;
            }
            cur = Some(Cur { a: t, last_v: t, p, last_kind: kind });
        }
        let c = cur.as_mut().unwrap();
        c.last_kind = kind;
        if voiced(t) {
            c.last_v = t;
        }
    }
    close(&mut cur, &mut segs);

    // coupure des notes répétées (même hauteur, nouvelle attaque)
    let onsets = pick_onsets(f.flux, f.rms, f.vprob, hop);
    let r08 = (0.08 / hop).round() as usize;
    let r06 = (0.06 / hop).round() as usize;
    let mut split: Vec<Seg> = Vec::new();
    for sg in &segs {
        let mut a = sg.a;
        for &o in &onsets {
            if o <= a + r08 || o + r06 >= sg.b {
                continue;
            }
            let mut mn = f64::INFINITY;
            for k in a.max(o.saturating_sub(6))..=o {
                mn = mn.min(rms(k));
            }
            let mut mx_before = 0.0f64;
            let lo_k = a.max(o.saturating_sub(15));
            if o >= 2 {
                for k in lo_k..o - 2 {
                    mx_before = mx_before.max(rms(k));
                }
            }
            let mut mx_after = 0.0f64;
            for k in o..=sg.b.min(o + 5) {
                mx_after = mx_after.max(rms(k));
            }
            if mx_after > 1.6 * mn && mn < 0.55 * mx_before {
                split.push(Seg { a, pa: a, b: o - 1, cleaned: 0 });
                a = o;
            }
        }
        split.push(Seg { a, pa: a, b: sg.b, cleaned: 0 });
    }

    if co.on {
        split = cleanup(split, &midi, f, &onsets, co);
    }

    // hauteur et vélocité
    let mut peak_all = 1e-9f64;
    for t in 0..t_n {
        if voiced(t) {
            peak_all = peak_all.max(rms(t));
        }
    }
    let mut notes: Vec<Note> = Vec::new();
    for sg in &split {
        let start = f.times[sg.a] - hop / 2.0;
        let end = f.times[sg.b] + hop / 2.0;
        if end - start < min_dur {
            continue;
        }
        let n = sg.b - sg.a + 1;
        let pitch = if co.on { stable_pitch(&midi, sg.pa, sg.b, co.stable_tol) } else { legacy_pitch(&midi, sg.a, sg.b) };
        if !pitch.is_finite() {
            continue;
        }
        let (mut pk, mut conf) = (0.0f64, 0.0f64);
        for t in sg.a..=sg.b {
            pk = pk.max(rms(t));
            conf += f.vprob[t] as f64;
        }
        let db = 20.0 * (pk / peak_all).log10();
        let vel = (110.0 + db * 2.0).clamp(40.0, 120.0).round();
        notes.push(Note { start, end, pitch, vel, conf: conf / n as f64, cleaned: sg.cleaned });
    }
    merge_tiny(notes)
}

/// Hauteur v2 : médiane après avoir retiré 20 % au début et 10 % à la fin.
fn legacy_pitch(midi: &[f64], a: usize, b: usize) -> f64 {
    let n = b - a + 1;
    let ia = a + n * 2 / 10;
    let ib = b - n / 10;
    let mut vals: Vec<f64> = (ia..=ib).map(|t| midi[t]).filter(|v| v.is_finite()).collect();
    if vals.is_empty() {
        vals = (a..=b).map(|t| midi[t]).filter(|v| v.is_finite()).collect();
    }
    median(&vals)
}

/// Hauteur v3 : référence = médiane du cœur (30 à 90 % de la note) ; on écarte l'attaque
/// tant qu'elle n'est pas entrée durablement (3 trames) dans la tolérance, puis médiane
/// des trames stables jusqu'à 90 %.
fn stable_pitch(midi: &[f64], a: usize, b: usize, tol: f64) -> f64 {
    let n = b - a + 1;
    let all: Vec<f64> = (a..=b).map(|t| midi[t]).filter(|v| v.is_finite()).collect();
    if all.is_empty() {
        return f64::NAN;
    }
    if n < 6 {
        return median(&all);
    }
    let ca = a + n * 3 / 10;
    let cb = (a + n * 9 / 10).max(ca);
    let core: Vec<f64> = (ca..=cb).map(|t| midi[t]).filter(|v| v.is_finite()).collect();
    let refp = if core.is_empty() { median(&all) } else { median(&core) };
    let ok = |t: usize| midi[t].is_finite() && (midi[t] - refp).abs() < tol;
    let mut first = a;
    let mut run = 0;
    for t in a..=b {
        if ok(t) {
            run += 1;
            if run == 3 {
                first = t - 2;
                break;
            }
        } else {
            run = 0;
        }
    }
    let last = b - n / 10;
    let vals: Vec<f64> = (first..=last.max(first)).filter(|&t| ok(t)).map(|t| midi[t]).collect();
    if vals.len() >= 3 {
        median(&vals)
    } else {
        refp
    }
}

fn contour_stats(midi: &[f64], a: usize, b: usize) -> (f64, f64, f64, usize) {
    // (médiane, hauteur de début, hauteur de fin, trames voisées)
    let v: Vec<f64> = (a..=b).map(|t| midi[t]).filter(|x| x.is_finite()).collect();
    if v.is_empty() {
        return (f64::NAN, f64::NAN, f64::NAN, 0);
    }
    let k = (v.len() / 3).max(1);
    (median(&v), median(&v[..k]), median(&v[v.len() - k..]), v.len())
}

/// Nettoyage des attaques (v3).
///
/// Un chanteur non entraîné attaque souvent à côté (un « scoop » ou une note parasite de
/// 40 à 150 ms un ou deux demi-tons trop haut ou trop bas) puis se corrige. Le HMM en fait
/// une note à part, ou la jette parce qu'elle est trop courte, ce qui retarde l'attaque.
/// Règles (CREPE Notes, Riley et Dixon 2023 ; ROSVOT 2024 ; segmentation par stabilité) :
/// un segment court, collé au suivant sans creux d'énergie ni nouvelle attaque, proche en
/// hauteur, et court devant la durée typique des notes de la prise, est absorbé par la note
/// suivante : on garde son temps d'attaque, la hauteur vient de la partie stable.
/// Symétrique pour une chute de fin collée à la note précédente.
/// Les minuscules segments isolés et faibles (souffle, consonne) sont retirés.
fn cleanup(segs: Vec<Seg>, midi: &[f64], f: &FeatIn, onsets: &[usize], co: CleanOpts) -> Vec<Seg> {
    let hop = f.hop;
    let rms = |t: usize| f.rms[t] as f64;
    // 0. creux d'énergie à l'intérieur d'un segment suivi d'un changement de hauteur :
    //    le HMM a gardé la même note (écart < 1 demi-ton) ; on rouvre une note au creux.
    let med_range = |a: usize, b: usize| -> f64 {
        let v: Vec<f64> = (a..=b).map(|t| midi[t]).filter(|x| x.is_finite()).collect();
        if v.len() < 2 { f64::NAN } else { median(&v) }
    };
    let mut segs0: Vec<Seg> = Vec::with_capacity(segs.len() + 4);
    for sg in segs {
        let mut a = sg.a;
        let mut t = sg.a + 4;
        while t + 4 <= sg.b {
            let v = rms(t);
            let local_min = v <= rms(t - 1) && v <= rms(t + 1);
            if local_min {
                let mb = (t.saturating_sub(12).max(a)..t).map(|k| rms(k)).fold(0.0f64, f64::max);
                let ma = (t + 1..=(t + 12).min(sg.b)).map(|k| rms(k)).fold(0.0f64, f64::max);
                if v < 0.35 * mb.min(ma) {
                    let pb = med_range(t.saturating_sub(6).max(a), t - 1);
                    let pa = med_range((t + 3).min(sg.b), (t + 9).min(sg.b));
                    if pb.is_finite() && pa.is_finite() && (pa - pb).abs() > 0.6 && t >= a + 3 {
                        segs0.push(Seg { a, pa: a, b: t - 1, cleaned: 0 });
                        a = t;
                        t += 4;
                        continue;
                    }
                }
            }
            t += 1;
        }
        segs0.push(Seg { a, pa: a, b: sg.b, cleaned: sg.cleaned });
    }
    let segs = segs0;
    if segs.len() < 2 {
        return segs;
    }
    let dur = |s: &Seg| (s.b - s.a + 1) as f64 * hop;
    let peak = |a: usize, b: usize| (a..=b).map(|t| rms(t)).fold(0.0f64, f64::max);
    // durée typique : médiane des segments de plus de 100 ms
    let longs: Vec<f64> = segs.iter().map(dur).filter(|&d| d >= 0.1).collect();
    let med_dur = if longs.is_empty() { 0.3 } else { median(&longs) };
    let gap_max = (0.04 / hop).round() as usize;
    let near_onset = |t: usize, w: usize| onsets.iter().any(|&o| o + w >= t && o <= t + w);
    let peaks: Vec<f64> = segs.iter().map(|s| peak(s.a, s.b)).collect();
    let mut sorted_peaks = peaks.clone();
    sorted_peaks.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let med_peak = sorted_peaks[sorted_peaks.len() / 2];

    // articulation entre deux segments : creux d'énergie ou attaque propre au second
    let articulated = |x: &Seg, y: &Seg| -> bool {
        let lo = x.b.saturating_sub(1);
        let hi = (y.a + 1).min(f.rms.len() - 1);
        let mn = (lo..=hi).map(|t| rms(t)).fold(f64::INFINITY, f64::min);
        let px = peak(x.a, x.b);
        let py = peak(y.a, (y.a + (0.12 / hop) as usize).min(y.b));
        let dip = mn < 0.6 * px.min(py);
        let onset_y = near_onset(y.a, 2) && !near_onset(x.a, 3);
        dip || onset_y
    };
    let jump_ok = |x: &Seg, y: &Seg| -> Option<(f64, f64, f64, f64)> {
        let (mx, sx, ex, nx) = contour_stats(midi, x.a, x.b);
        let (my, _, _, _) = contour_stats(midi, y.pa, y.b);
        if nx == 0 || !my.is_finite() || (mx - my).abs() > co.max_jump {
            return None;
        }
        Some((mx, sx, ex, my))
    };

    // 1. fragments d'attaque absorbés par la note suivante
    let mut out: Vec<Seg> = Vec::with_capacity(segs.len());
    let mut i = 0;
    while i < segs.len() {
        let x = segs[i];
        if i + 1 < segs.len() {
            let y = segs[i + 1];
            let dx = dur(&x);
            let contiguous = y.a <= x.b + 1 + gap_max;
            if contiguous && dx <= co.max_frag && dur(&y) >= 1.5 * dx {
                if let Some((_, sx, ex, my)) = jump_ok(&x, &y) {
                    let glide = (ex - my).abs() + 0.25 < (sx - my).abs();
                    let rel = dx / med_dur;
                    let tiny = dx < 0.06;
                    let short = rel < co.rel;
                    let gliding = glide && rel < 1.5 * co.rel && dx <= co.max_frag + 0.04;
                    if tiny || (!articulated(&x, &y) && (short || gliding)) {
                        out.push(Seg { a: x.a, pa: y.a, b: y.b, cleaned: 1 });
                        i += 2;
                        continue;
                    }
                }
            }
        }
        out.push(x);
        i += 1;
    }

    // 2. chutes de fin absorbées par la note précédente
    let mut out2: Vec<Seg> = Vec::with_capacity(out.len());
    for y in out {
        if let Some(x) = out2.last().copied() {
            let dy = dur(&y);
            let contiguous = y.a <= x.b + 1 + gap_max;
            if contiguous && dy <= 0.12 && dur(&x) >= 2.0 * dy {
                let (my, sy, ey, ny) = contour_stats(midi, y.a, y.b);
                let (mxp, _, _, _) = contour_stats(midi, x.pa, x.b);
                let falling = peak(y.a, y.b) < 0.8 * peak(x.a, x.b);
                if ny > 0 && mxp.is_finite() && (my - mxp).abs() <= co.max_jump && falling {
                    let away = (ey - mxp).abs() > (sy - mxp).abs() + 0.25; // s'éloigne : chute / relâchement
                    let rel = dy / med_dur;
                    if !articulated(&x, &y) && (rel < 0.3 || away) {
                        let l = out2.len() - 1;
                        out2[l].b = y.b;
                        out2[l].cleaned |= 2;
                        continue;
                    }
                }
            }
        }
        out2.push(y);
    }

    // 3. souffles isolés : très court, faible, loin de toute note
    let n = out2.len();
    let mut out3: Vec<Seg> = Vec::with_capacity(n);
    for k in 0..n {
        let s = out2[k];
        let d = dur(&s);
        let alone_prev = k == 0 || s.a > out2[k - 1].b + 1 + gap_max;
        let alone_next = k + 1 >= n || out2[k + 1].a > s.b + 1 + gap_max;
        if d < 0.09 && alone_prev && alone_next && peak(s.a, s.b) < 0.3 * med_peak {
            continue;
        }
        out3.push(s);
    }
    out3
}

/// Fusionne les notes collées à la même hauteur séparées par moins de 30 ms (notes de moins de 100 ms).
fn merge_tiny(notes: Vec<Note>) -> Vec<Note> {
    let mut out: Vec<Note> = Vec::with_capacity(notes.len());
    for n in notes {
        if let Some(p) = out.last_mut() {
            if n.start - p.end < 0.03 && (n.pitch - p.pitch).abs() < 0.35 && n.end - n.start < 0.1 {
                p.end = n.end;
                continue;
            }
        }
        out.push(n);
    }
    out
}

/// Attaques : pics du flux spectral (SuperFlux) seuillés de façon adaptative.
pub fn pick_onsets(flux: &[f32], _rms: &[f32], vprob: &[f32], hop: f64) -> Vec<usize> {
    let t_n = flux.len();
    let mut odf = vec![0.0f64; t_n];
    for t in 0..t_n {
        let nx = if t + 1 < t_n { vprob[t + 1] as f64 } else { 0.0 };
        odf[t] = flux[t] as f64 * (vprob[t] as f64 * 1.5 + nx).min(1.0);
    }
    let voiced_vals: Vec<f64> = (0..t_n).filter(|&t| vprob[t] > 0.5).map(|t| odf[t]).collect();
    let md = median(&voiced_vals);
    let base = (if md.is_finite() && md != 0.0 { md } else { 1.0 }).max(1e-6);
    let pre = (0.03 / hop).round() as usize;
    let post = (0.03 / hop).round() as usize;
    let avg = (0.1 / hop).round() as usize;
    let min_gap = (0.07 / hop).round() as i64;
    let mut out = Vec::new();
    let mut last: i64 = -1_000_000_000;
    if t_n < 3 {
        return out;
    }
    for t in 1..t_n - 1 {
        let v = odf[t];
        let lo = t.saturating_sub(pre);
        let hi = (t + post).min(t_n - 1);
        if (lo..=hi).any(|k| odf[k] > v) {
            continue;
        }
        let lo2 = t.saturating_sub(avg);
        let hi2 = (t + avg).min(t_n - 1);
        let m = (lo2..=hi2).map(|k| odf[k]).sum::<f64>() / (hi2 - lo2 + 1) as f64;
        if v > 2.5 * base && v > 1.6 * m && t as i64 - last > min_gap {
            out.push(t);
            last = t as i64;
        }
    }
    out
}

/// Viterbi du HMM de notes. Retourne l'état (indice de hauteur * 3 + type) par trame.
pub fn note_viterbi(midi: &[f64], vprob: &[f32], hop: f64, min_pitch: i32, max_pitch: i32) -> Vec<i32> {
    let t_n = midi.len();
    let n_p = (((max_pitch - min_pitch) as usize) * N_PPS + 1).max(1);
    let s_n = n_p * 3;
    let r = hop / REF_HOP;
    let p_a = P_ATTACK_SELF.powf(r);
    let p_s = P_STABLE_SELF.powf(r);
    let p_sil = P_SILENT_SELF.powf(r);
    let (l_aa, l_as, l_ss, l_sq, l_qq) = (p_a.ln(), (1.0 - p_a).ln(), p_s.ln(), (1.0 - p_s).ln(), p_sil.ln());
    let pitch_of = |i: usize| min_pitch as f64 + i as f64 / N_PPS as f64;
    let mut jumps: Vec<(i64, f64)> = Vec::new();
    {
        let max_d = (MAX_JUMP * N_PPS as f64).round() as i64;
        let mut w = Vec::new();
        let mut sum = 0.0;
        for d in -max_d..=max_d {
            let sd = d.unsigned_abs() as f64 / N_PPS as f64;
            if sd == 0.0 || (sd > MIN_SEMITONE_DISTANCE && sd < MAX_JUMP) {
                let v = norm_pdf(sd, 0.0, SIGMA2_NOTE);
                w.push((d, v));
                sum += v;
            }
        }
        for (d, v) in w {
            jumps.push((d, (v / sum * (1.0 - p_sil)).ln()));
        }
    }
    let mut delta = vec![(1.0 / s_n as f64).ln(); s_n];
    let mut next = vec![0.0f64; s_n];
    let mut back = vec![0i32; t_n * s_n];
    let mut obs = vec![0.0f64; s_n];
    let k_obs = (hop / REF_HOP).max(1.0);
    for t in 0..t_n {
        // observation
        let m = midi[t];
        let mut p_pitched = if m.is_nan() { 0.0 } else { vprob[t] as f64 };
        p_pitched = p_pitched * (1.0 - PRIOR_WEIGHT) + PRIOR_PITCHED_PROB * PRIOR_WEIGHT;
        let mut sum = 0.0;
        let tr = if m.is_nan() { 1.0 } else { (vprob[t] as f64).max(1e-6).powf(YIN_TRUST) };
        for i in 0..n_p {
            let mu = pitch_of(i);
            let (a, s) = if m.is_nan() { (1.0, 1.0) } else { (tr * norm_pdf(m, mu, SIGMA_ATTACK), tr * norm_pdf(m, mu, SIGMA_STABLE)) };
            obs[i * 3] = a;
            obs[i * 3 + 1] = s;
            sum += a + s;
        }
        let silent = ((1.0 - p_pitched) / n_p as f64).max(1e-300).ln();
        for i in 0..n_p {
            obs[i * 3] = k_obs * (obs[i * 3] / sum * p_pitched).max(1e-300).ln();
            obs[i * 3 + 1] = k_obs * (obs[i * 3 + 1] / sum * p_pitched).max(1e-300).ln();
            obs[i * 3 + 2] = k_obs * silent;
        }
        let bo = t * s_n;
        if t == 0 {
            for i in 0..s_n {
                next[i] = delta[i] + obs[i];
                back[bo + i] = i as i32;
            }
        } else {
            for i in 0..n_p {
                let (a, st, q) = (i * 3, i * 3 + 1, i * 3 + 2);
                let mut best = delta[a] + l_aa;
                let mut bi = a;
                for &(d, l) in &jumps {
                    let src = i as i64 - d;
                    if src < 0 || src >= n_p as i64 {
                        continue;
                    }
                    let v = delta[src as usize * 3 + 2] + l;
                    if v > best {
                        best = v;
                        bi = src as usize * 3 + 2;
                    }
                }
                next[a] = best + obs[a];
                back[bo + a] = bi as i32;
                let v1 = delta[a] + l_as;
                let v2 = delta[st] + l_ss;
                if v1 > v2 {
                    next[st] = v1 + obs[st];
                    back[bo + st] = a as i32;
                } else {
                    next[st] = v2 + obs[st];
                    back[bo + st] = st as i32;
                }
                let q1 = delta[st] + l_sq;
                let q2 = delta[q] + l_qq;
                if q1 > q2 {
                    next[q] = q1 + obs[q];
                    back[bo + q] = st as i32;
                } else {
                    next[q] = q2 + obs[q];
                    back[bo + q] = q as i32;
                }
            }
        }
        let mx = next.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
        for v in next.iter_mut() {
            *v -= mx;
        }
        core::mem::swap(&mut delta, &mut next);
    }
    let mut path = vec![0i32; t_n];
    let mut s = 0usize;
    let mut mx = f64::NEG_INFINITY;
    for (i, &v) in delta.iter().enumerate() {
        if v > mx {
            mx = v;
            s = i;
        }
    }
    for t in (0..t_n).rev() {
        path[t] = s as i32;
        s = back[t * s_n + s] as usize;
    }
    path
}
