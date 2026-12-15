//! Justesse façon auto-tune.
//!
//! 1. Décalage d'accordage global : moyenne circulaire des écarts au demi-ton, pondérée par la durée.
//! 2. Référence qui suit la dérive (mémoire 0,85, Mauch, Frieler, Dixon 2014).
//! 3. Tonalité : profils Krumhansl-Kessler pondérés par la durée.
//! 4. Aimantation : Viterbi sur les notes, candidats chromatiques voisins,
//!    coût = écart de hauteur + hors gamme (selon la force) + probabilité d'intervalle.

use core::f64::consts::PI;

const KK_MAJOR: [f64; 12] = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MINOR: [f64; 12] = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const INTERVAL_P: [f64; 13] = [0.17, 0.15, 0.24, 0.11, 0.09, 0.08, 0.02, 0.05, 0.025, 0.02, 0.012, 0.008, 0.02];

fn interval_cost(d: i32) -> f64 {
    let k = (d.unsigned_abs() as usize).min(12);
    -INTERVAL_P[k].ln()
}

#[inline]
fn pc_of(m: f64) -> usize {
    ((js_round(m) as i64 % 12 + 12) % 12) as usize
}

/// JS Math.round : arrondi vers +inf pour les demis.
#[inline]
pub fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

pub fn tuning_offset(pitch: &[f64], dur: &[f64]) -> f64 {
    let (mut sx, mut sy) = (0.0, 0.0);
    for i in 0..pitch.len() {
        let w = dur[i].clamp(0.05, 1.5);
        let r = pitch[i] - js_round(pitch[i]);
        sx += w * (2.0 * PI * r).cos();
        sy += w * (2.0 * PI * r).sin();
    }
    if sx == 0.0 && sy == 0.0 {
        return 0.0;
    }
    sy.atan2(sx) / (2.0 * PI)
}

pub fn retune(pitch: &[f64], dur: &[f64], mu: f64) -> Vec<f64> {
    let mut r = tuning_offset(pitch, dur);
    let mut out = Vec::with_capacity(pitch.len());
    for &p in pitch {
        let d = p - r;
        let e = d - js_round(d);
        out.push(d);
        if e.abs() < 0.4 {
            r += (1.0 - mu) * e;
        }
    }
    out
}

fn pearson(a: &[f64; 12], b: &[f64; 12]) -> f64 {
    let ma = a.iter().sum::<f64>() / 12.0;
    let mb = b.iter().sum::<f64>() / 12.0;
    let (mut num, mut da, mut db) = (0.0, 0.0, 0.0);
    for i in 0..12 {
        let (x, y) = (a[i] - ma, b[i] - mb);
        num += x * y;
        da += x * x;
        db += y * y;
    }
    if da != 0.0 && db != 0.0 {
        num / (da * db).sqrt()
    } else {
        0.0
    }
}

/// (tonique, mode 0 majeur / 1 mineur, score)
pub fn key_of(pitches: &[f64], durs: &[f64]) -> (usize, u8, f64) {
    let mut hist = [0.0f64; 12];
    for i in 0..pitches.len() {
        hist[pc_of(pitches[i])] += durs[i].clamp(0.05, 1.5);
    }
    let mut best = (0usize, 0u8, -2.0f64);
    for tonic in 0..12 {
        let mut rmaj = [0.0; 12];
        let mut rmin = [0.0; 12];
        for i in 0..12 {
            rmaj[i] = KK_MAJOR[(i + 12 - tonic) % 12];
            rmin[i] = KK_MINOR[(i + 12 - tonic) % 12];
        }
        let smaj = pearson(&hist, &rmaj);
        let smin = pearson(&hist, &rmin);
        if smaj > best.2 {
            best = (tonic, 0, smaj);
        }
        if smin > best.2 {
            best = (tonic, 1, smin);
        }
    }
    best
}

/// Notes MIDI entières. mask : bits des degrés de la gamme (bit k = degré k depuis la tonique).
pub fn snap(tuned: &[f64], tonic: i32, mask: u16, strength: f64) -> Vec<i32> {
    let n = tuned.len();
    if n == 0 {
        return vec![];
    }
    let strength = strength.clamp(0.0, 1.0);
    let chromatic = mask & 0xfff == 0xfff;
    let in_scale = |m: i32| chromatic || (mask >> (((m - tonic) % 12 + 12) % 12)) & 1 == 1;
    let sigma = 0.28;
    let lam = if chromatic { 0.0 } else if strength >= 0.995 { 1e6 } else { strength * 5.0 };
    let w_int = 0.15 + 0.5 * strength;
    let cand: Vec<Vec<i32>> = tuned
        .iter()
        .map(|&x| {
            let r = js_round(x) as i32;
            (r - 2..=r + 2).filter(|&c| (c as f64 - x).abs() < 1.6).collect()
        })
        .collect();
    let cost = |i: usize, c: i32| {
        let e = tuned[i] - c as f64;
        e * e / (2.0 * sigma * sigma) + if in_scale(c) { 0.0 } else { lam }
    };
    let mut d: Vec<f64> = cand[0].iter().map(|&c| cost(0, c)).collect();
    let mut bk: Vec<Vec<usize>> = vec![vec![0; cand[0].len()]];
    for i in 1..n {
        let mut nd = Vec::with_capacity(cand[i].len());
        let mut nb = Vec::with_capacity(cand[i].len());
        for &c in &cand[i] {
            let mut best = f64::INFINITY;
            let mut bi = 0;
            for (j, &p) in cand[i - 1].iter().enumerate() {
                let v = d[j] + w_int * interval_cost(c - p);
                if v < best {
                    best = v;
                    bi = j;
                }
            }
            nd.push(best + cost(i, c));
            nb.push(bi);
        }
        d = nd;
        bk.push(nb);
    }
    let mut k = 0;
    for j in 1..d.len() {
        if d[j] < d[k] {
            k = j;
        }
    }
    let mut out = vec![0; n];
    for i in (0..n).rev() {
        out[i] = cand[i][k];
        k = bk[i][k];
    }
    out
}
