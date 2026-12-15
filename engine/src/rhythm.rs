//! Tempo, temps et grille, puis outils de quantification.
//!
//! Suivi des temps par boucle à verrouillage de phase (phase + période corrigées à chaque
//! attaque), quantification bayésienne façon Cemgil : coût = erreur de timing² + complexité
//! de la position (temps < croche < double < triolet). Tempo libre : coût total + a priori
//! log-gaussien centré sur 100 BPM (Ellis 2007). Métronome : tempo connu, latence estimée.
//!
//! v3 : hypothèses de grille classées (tempo, phase de la 1re note, probabilité) pour
//! « Recalculer la grille », et quantification réglable façon station audio pour
//! « Requantifier » : force (part du chemin vers la grille), zone de tolérance (les notes déjà
//! proches de la grille ne bougent pas) et swing (décalage des contretemps, 50 à 75 %).

const SIGMA: f64 = 0.1;
const C8: f64 = 1.0;
const C16: f64 = 2.4;
const C3: f64 = 2.8;

#[derive(Clone, Copy)]
struct Pos {
    f: f64,
    c: f64,
}

fn frac_table(grid: f64, triplets: bool) -> Vec<Pos> {
    if grid > 0.0 {
        let n = ((1.0 / grid).round() as usize).max(1);
        return (0..n)
            .map(|k| Pos { f: k as f64 / n as f64, c: if k == 0 { 0.0 } else if k * 2 == n { 0.6 } else { 1.2 } })
            .collect();
    }
    let mut t = vec![Pos { f: 0.0, c: 0.0 }, Pos { f: 0.5, c: C8 }, Pos { f: 0.25, c: C16 }, Pos { f: 0.75, c: C16 }];
    if triplets {
        t.push(Pos { f: 1.0 / 3.0, c: C3 });
        t.push(Pos { f: 2.0 / 3.0, c: C3 });
    }
    t
}

fn min_step(t: &[Pos]) -> f64 {
    t.iter().filter(|x| x.f > 0.0).fold(1.0, |m, x| if x.f < m { x.f } else { m })
}

fn quantize(u: f64, table: &[Pos]) -> (f64, f64) {
    let fl = u.floor();
    let mut best: Option<(f64, f64)> = None;
    for base in [fl - 1.0, fl, fl + 1.0] {
        for x in table {
            let q = base + x.f;
            let err = (u - q) / SIGMA;
            let cost = 0.5 * err * err + x.c;
            if best.map_or(true, |b| cost < b.1) {
                best = Some((q, cost));
            }
        }
    }
    best.unwrap()
}

struct Track {
    cost: f64,
    q: Vec<f64>,
    per: Vec<f64>,
    u: Vec<f64>,
}

fn track(on: &[f64], w: &[f64], p0: f64, mut ta: f64, mut qa: f64, table: &[Pos], eta_phi: f64, eta_p: f64) -> Track {
    let mut p = p0;
    let mut cost = 0.0;
    let mut q = Vec::with_capacity(on.len());
    let mut per = Vec::with_capacity(on.len());
    let mut us = Vec::with_capacity(on.len());
    let mut last_q = f64::NEG_INFINITY;
    let step = min_step(table);
    for i in 0..on.len() {
        let u = qa + (on[i] - ta) / p;
        let (mut rq, mut rc) = quantize(u, table);
        if rq <= last_q {
            rq = last_q + step;
            rc = 8.0;
        }
        let e = on[i] - (ta + (rq - qa) * p);
        cost += w[i] * rc;
        let span = (rq - qa).max(0.5);
        ta = ta + (rq - qa) * p + eta_phi * e;
        qa = rq;
        p = (p + eta_p * e / span).clamp(p0 / 1.12, p0 * 1.12);
        let dr = (p - p0) / p0;
        cost += 4.0 * dr * dr;
        q.push(rq);
        per.push(p);
        us.push(u);
        last_q = rq;
    }
    Track { cost, q, per, u: us }
}

pub struct Opts {
    pub bpm: f64,    // > 0 : tempo connu ou imposé
    pub origin: f64, // fini : 1er temps fort (métronome)
    pub grid: f64,   // <= 0 : automatique, sinon pas en temps
    pub triplets: bool,
    pub phase: f64,    // >= 0 : position imposée de la 1re note dans le temps (0, 0,25, 0,5...)
    pub strength: f64, // 0..1
    pub range: f64,    // 0..0,5 : tolérance, en pas de grille
    pub swing: f64,    // 0,5..0,75
}

pub struct Rhythm {
    pub bpm: f64,
    pub latency: f64,
    pub cost: f64,
    pub s: Vec<f64>,
    pub e: Vec<f64>,
    pub u: Vec<f64>,
}

pub struct Cand {
    pub bpm: f64,
    pub phase: f64,
    pub cost: f64,
}

fn weights(starts: &[f64], ends: &[f64]) -> Vec<f64> {
    starts.iter().zip(ends).map(|(s, e)| 0.5 + 0.5 * ((e - s) / 0.4).clamp(0.1, 1.0)).collect()
}

fn phase_ok(f: f64, phase: f64) -> bool {
    phase < 0.0 || (f - phase).abs() < 1e-6
}

struct Best {
    c: f64,
    r: Track,
    p0: f64,
    latency: f64,
}

/// Recherche libre : coût minimal par tempo (pas de 1 %), avec la phase retenue.
fn free_scan(on: &[f64], w: &[f64], table: &[Pos], phase: f64) -> Vec<(f64, f64, f64, Track)> {
    let mut out = Vec::new();
    let mut bpm = 50.0f64;
    while bpm <= 200.0 {
        let p0 = 60.0 / bpm;
        let lp = (p0 / 0.6).log2() / 0.9;
        let prior = 2.5 * lp * lp;
        let mut best: Option<(f64, f64, Track)> = None;
        for f0 in table {
            if !phase_ok(f0.f, phase) {
                continue;
            }
            for d in [-0.06, 0.0, 0.06] {
                let r = track(on, w, p0, on[0] + d * p0, f0.f, table, 0.3, 0.05);
                let c = r.cost + prior + f0.c;
                if best.as_ref().map_or(true, |b| c < b.0) {
                    best = Some((c, f0.f, r));
                }
            }
        }
        if let Some((c, f, r)) = best {
            out.push((bpm, c, f, r));
        }
        bpm *= 1.01;
    }
    out
}

pub fn analyze(starts: &[f64], ends: &[f64], o: &Opts) -> Rhythm {
    let n = starts.len();
    let table = frac_table(o.grid, o.triplets);
    if n == 0 {
        return Rhythm { bpm: if o.bpm > 0.0 { o.bpm } else { 100.0 }, latency: 0.0, cost: 0.0, s: vec![], e: vec![], u: vec![] };
    }
    let w = weights(starts, ends);
    let on = starts;
    let mut res: Option<Best> = None;
    let consider = |c: f64, r: Track, p0: f64, latency: f64, res: &mut Option<Best>| {
        if res.as_ref().map_or(true, |b| c < b.c) {
            *res = Some(Best { c, r, p0, latency });
        }
    };
    if o.bpm > 0.0 && o.origin.is_finite() {
        let p0 = 60.0 / o.bpm;
        let mut l = -0.06f64;
        while l <= 0.36 + 1e-9 {
            let r = track(on, &w, p0, o.origin + l, 0.0, &table, 0.15, 0.02);
            let z = (l - 0.08) / 0.15;
            let c = r.cost + 0.5 * z * z;
            consider(c, r, p0, l, &mut res);
            l += 0.005;
        }
    } else if o.bpm > 0.0 {
        let p0 = 60.0 / o.bpm;
        for f0 in &table {
            if !phase_ok(f0.f, o.phase) {
                continue;
            }
            for d in [-0.06, -0.03, 0.0, 0.03, 0.06] {
                let r = track(on, &w, p0, on[0] + d * p0, f0.f, &table, 0.3, 0.05);
                let c = r.cost + f0.c;
                consider(c, r, p0, 0.0, &mut res);
            }
        }
    }
    if res.is_none() {
        for (bpm, c, _, r) in free_scan(on, &w, &table, o.phase) {
            consider(c, r, 60.0 / bpm, 0.0, &mut res);
        }
    }
    let b = res.unwrap();
    let r = &b.r;
    let step = min_step(&table);
    let swing_unit = if o.grid > 0.0 { step.max(o.grid) } else { 0.5 };
    let swing = |t: f64| -> f64 {
        let sw = o.swing.clamp(0.5, 0.75);
        if sw <= 0.5 + 1e-9 {
            return t;
        }
        let k = (t / swing_unit).round();
        if (t - k * swing_unit).abs() < 1e-6 && (k as i64).rem_euclid(2) == 1 {
            t + swing_unit * (2.0 * sw - 1.0)
        } else {
            t
        }
    };
    let strength = o.strength.clamp(0.0, 1.0);
    let tol = o.range.clamp(0.0, 0.5) * step;
    let pull = |raw: f64, grid: f64| -> f64 {
        if strength >= 1.0 && tol <= 0.0 {
            grid
        } else if (raw - grid).abs() <= tol {
            raw
        } else {
            raw + strength * (grid - raw)
        }
    };
    let mut s_out = Vec::with_capacity(n);
    let mut e_out = Vec::with_capacity(n);
    for i in 0..n {
        let s = r.q[i];
        let len_beats = (ends[i] - starts[i]) / r.per[i];
        let mut e = s + len_beats;
        e = (e / step).round() * step;
        if e < s + step {
            e = s + step;
        }
        if i + 1 < n {
            let nx = r.q[i + 1];
            if e > nx {
                e = nx;
            }
            if nx - e < step * 0.99 && nx - e > 0.0 && starts[i + 1] - ends[i] < 0.12 {
                e = nx;
            }
        }
        let (sq, eq) = (swing(s), swing(e));
        let su = pull(r.u[i], sq);
        let eu = pull(r.u[i] + len_beats, eq);
        s_out.push(su);
        e_out.push(eu.max(su + 0.05 * step));
    }
    Rhythm { bpm: (60.0 / b.p0 * 10.0).round() / 10.0, latency: b.latency, cost: b.c, s: s_out, e: e_out, u: r.u.clone() }
}

/// Hypothèses de grille classées : minima locaux du coût sur le tempo, à plus de 4 % l'un de
/// l'autre, plus la 2e meilleure phase du meilleur tempo (attaque sur un contretemps).
pub fn candidates(starts: &[f64], ends: &[f64], grid: f64, triplets: bool, k: usize) -> Vec<Cand> {
    let n = starts.len();
    if n == 0 {
        return vec![];
    }
    let table = frac_table(grid, triplets);
    let w = weights(starts, ends);
    let scan = free_scan(starts, &w, &table, -1.0);
    let mut minima: Vec<(f64, f64, f64)> = Vec::new();
    for i in 0..scan.len() {
        let c = scan[i].1;
        let l = if i > 0 { scan[i - 1].1 } else { f64::INFINITY };
        let r = if i + 1 < scan.len() { scan[i + 1].1 } else { f64::INFINITY };
        if c <= l && c <= r {
            minima.push((scan[i].0, c, scan[i].2));
        }
    }
    minima.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap());
    let mut out: Vec<Cand> = Vec::new();
    for (bpm, c, f) in minima {
        if out.iter().any(|x| (x.bpm / bpm - 1.0).abs() < 0.04) {
            continue;
        }
        out.push(Cand { bpm: (bpm * 10.0).round() / 10.0, phase: f, cost: c });
        if out.len() >= k {
            break;
        }
    }
    // autre phase pour le meilleur tempo
    if let Some(best) = out.first() {
        let (bpm0, f_best) = (best.bpm, best.phase);
        let mut alt: Option<Cand> = None;
        for f0 in &table {
            if (f0.f - f_best).abs() < 1e-6 {
                continue;
            }
            let o = Opts { bpm: bpm0, origin: f64::NAN, grid, triplets, phase: f0.f, strength: 1.0, range: 0.0, swing: 0.5 };
            let r = analyze(starts, ends, &o);
            let lp = (60.0 / bpm0 / 0.6).log2() / 0.9;
            let c = r.cost + 2.5 * lp * lp;
            if alt.as_ref().map_or(true, |a| c < a.cost) {
                alt = Some(Cand { bpm: bpm0, phase: f0.f, cost: c });
            }
        }
        if let Some(a) = alt {
            out.push(a);
        }
    }
    out.sort_by(|a, b| a.cost.partial_cmp(&b.cost).unwrap());
    out.truncate(k.max(1));
    out
}
