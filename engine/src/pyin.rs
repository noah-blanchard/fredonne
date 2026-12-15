//! Analyse de hauteur robuste (pYIN, Mauch et Dixon 2014), en flux.
//!
//! Étape 1, pendant l'enregistrement : passe-haut 70 Hz, différence YIN par FFT, CMNDF,
//! creux, distribution de seuils bêta(2 ; 11,33), plusieurs candidats (f, p) par trame.
//! En parallèle : RMS et flux spectral à filtre maximum (SuperFlux, Böck 2013), bande 80 à 2000 Hz.
//! Étape 2, à la fin : plancher de bruit, porte douce sur le SNR, HMM voisé / non voisé (Viterbi).

use crate::fft::Fft;
use std::collections::VecDeque;

fn beta_prior(alpha: f64, beta: f64) -> [f64; 100] {
    let mut out = [0.0; 100];
    let mut sum = 0.0;
    for (i, o) in out.iter_mut().enumerate() {
        let s = (i + 1) as f64 / 100.0;
        let v = if s < 1.0 { s.powf(alpha - 1.0) * (1.0 - s).powf(beta - 1.0) } else { 0.0 };
        *o = v;
        sum += v;
    }
    for o in out.iter_mut() {
        *o /= sum;
    }
    out
}

const P_ABS_MIN: f64 = 0.01;

struct Highpass {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl Highpass {
    fn new(rate: f64, fc: f64, q: f64) -> Highpass {
        let w0 = 2.0 * core::f64::consts::PI * fc / rate;
        let alpha = w0.sin() / (2.0 * q);
        let cw = w0.cos();
        let a0 = 1.0 + alpha;
        Highpass {
            b0: (1.0 + cw) / 2.0 / a0,
            b1: -(1.0 + cw) / a0,
            b2: (1.0 + cw) / 2.0 / a0,
            a1: (-2.0 * cw) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }
    #[inline]
    fn step(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

/// Descripteurs d'une prise, alignés trame par trame.
#[derive(Default)]
pub struct Features {
    pub hop: f64,
    pub times: Vec<f64>,
    pub f0: Vec<f32>,
    pub vprob: Vec<f32>,
    pub rms: Vec<f32>,
    pub flux: Vec<f32>,
    pub gate: Vec<f32>,
    pub floor: f64,
}

pub struct Analyzer {
    rate: f64,
    fmin: f64,
    fmax: f64,
    hop: usize,
    w: usize,
    tau_min: usize,
    tau_max: usize,
    n: usize,
    l: usize,
    fft: Fft,
    re: Vec<f64>,
    im: Vec<f64>,
    cm: Vec<f64>,
    pre: Vec<f64>,
    lf: usize,
    fft_f: Fft,
    fr: Vec<f64>,
    fi: Vec<f64>,
    win: Vec<f64>,
    k0: usize,
    k1: usize,
    spec_hist: VecDeque<Vec<f32>>,
    hp: Highpass,
    x: Vec<f32>,
    x_off: usize, // échantillons déjà jetés devant x
    next: usize,  // début absolu de la prochaine trame
    prior: [f64; 100],
    pub times: Vec<f64>,
    pub rms: Vec<f32>,
    pub flux: Vec<f32>,
    c_start: Vec<u32>,
    c_f: Vec<f32>,
    c_p: Vec<f32>,
    pub out: Features,
}

impl Analyzer {
    pub fn new(rate: f64, fmin: f64, fmax: f64) -> Analyzer {
        let hop = ((rate * 0.010667).round() as usize).max(64);
        let w = (rate * 0.04267).round() as usize;
        let tau_min = ((rate / fmax).floor() as usize).max(2);
        let tau_max = (rate / fmin).ceil() as usize;
        let n = w + tau_max + 2;
        let l = n.next_power_of_two();
        let lf = ((w as f64 * 0.9).round() as usize).next_power_of_two();
        let mut win = vec![0.0; lf];
        for (i, v) in win.iter_mut().enumerate() {
            *v = 0.5 - 0.5 * (2.0 * core::f64::consts::PI * i as f64 / lf as f64).cos();
        }
        let bin_hz = rate / lf as f64;
        let k0 = ((80.0 / bin_hz).ceil() as usize).max(1);
        let k1 = (lf / 2 - 2).min((2000.0 / bin_hz).floor() as usize);
        Analyzer {
            rate,
            fmin,
            fmax,
            hop,
            w,
            tau_min,
            tau_max,
            n,
            l,
            fft: Fft::new(l),
            re: vec![0.0; l],
            im: vec![0.0; l],
            cm: vec![0.0; tau_max + 2],
            pre: vec![0.0; n + 1],
            lf,
            fft_f: Fft::new(lf),
            fr: vec![0.0; lf],
            fi: vec![0.0; lf],
            win,
            k0,
            k1,
            spec_hist: VecDeque::new(),
            hp: Highpass::new(rate, 70.0, core::f64::consts::FRAC_1_SQRT_2),
            x: Vec::with_capacity(1 << 16),
            x_off: 0,
            next: 0,
            prior: beta_prior(2.0, 11.33),
            times: Vec::new(),
            rms: Vec::new(),
            flux: Vec::new(),
            c_start: Vec::new(),
            c_f: Vec::new(),
            c_p: Vec::new(),
            out: Features::default(),
        }
    }

    pub fn hop_sec(&self) -> f64 {
        self.hop as f64 / self.rate
    }

    pub fn frame_count(&self) -> usize {
        self.times.len()
    }

    pub fn push(&mut self, chunk: &[f32]) {
        for &v in chunk {
            let y = self.hp.step(v as f64);
            self.x.push(y as f32);
        }
        while self.next + self.n <= self.x_off + self.x.len() {
            let s = self.next - self.x_off;
            self.frame(s);
            self.next += self.hop;
        }
        // on jette ce qui ne servira plus
        let keep_from = self.next - self.x_off;
        if keep_from > (1 << 16) {
            self.x.drain(..keep_from);
            self.x_off += keep_from;
        }
    }

    fn frame(&mut self, s: usize) {
        let (w, n, l, tau_min, tau_max) = (self.w, self.n, self.l, self.tau_min, self.tau_max);
        let x = &self.x;
        let pre = &mut self.pre;
        pre[0] = 0.0;
        for j in 0..n {
            let v = x[s + j] as f64;
            pre[j + 1] = pre[j] + v * v;
        }
        let e0 = pre[w];
        let rms = (e0 / w as f64).sqrt();
        let (re, im) = (&mut self.re, &mut self.im);
        for j in 0..l {
            re[j] = if j < w { x[s + j] as f64 } else { 0.0 };
            im[j] = if j < n { x[s + j] as f64 } else { 0.0 };
        }
        self.fft.transform(re, im, false);
        for k in 0..=l / 2 {
            let k2 = (l - k) % l;
            let (zr, zi, wr, wi) = (re[k], im[k], re[k2], im[k2]);
            let ar = 0.5 * (zr + wr);
            let ai = 0.5 * (zi - wi);
            let br = 0.5 * (zi + wi);
            let bi = 0.5 * (wr - zr);
            let pr = ar * br + ai * bi;
            let pi = ar * bi - ai * br;
            re[k] = pr;
            im[k] = pi;
            if k2 != k {
                re[k2] = pr;
                im[k2] = -pi;
            }
        }
        self.fft.transform(re, im, true);
        let cm = &mut self.cm;
        let mut run = 0.0;
        cm[0] = 1.0;
        for tau in 1..=tau_max + 1 {
            let et = pre[tau + w] - pre[tau];
            let v = (e0 + et - (2.0 * re[tau]) / l as f64).max(0.0);
            run += v;
            cm[tau] = if run > 0.0 { v * tau as f64 / run } else { 1.0 };
        }
        // creux
        let mut tr: Vec<usize> = Vec::new();
        let mut gmin = f64::INFINITY;
        let mut gi = 0usize;
        if rms > 1e-5 {
            for tau in tau_min..=tau_max {
                let v = cm[tau];
                if v < cm[tau - 1] && v <= cm[tau + 1] {
                    tr.push(tau);
                    if v < gmin {
                        gmin = v;
                        gi = tr.len() - 1;
                    }
                }
            }
        }
        self.c_start.push(self.c_f.len() as u32);
        if !tr.is_empty() {
            let mut prob = vec![0.0f64; tr.len()];
            for i in 0..100 {
                let thr = (i + 1) as f64 / 100.0;
                match tr.iter().position(|&t| cm[t] < thr) {
                    Some(k) => prob[k] += self.prior[i],
                    None => prob[gi] += self.prior[i] * P_ABS_MIN,
                }
            }
            for (k, &t0) in tr.iter().enumerate() {
                if prob[k] < 1e-4 {
                    continue;
                }
                let (a, b, c) = (cm[t0 - 1], cm[t0], cm[t0 + 1]);
                let den = a - 2.0 * b + c;
                let mut sh = 0.0;
                if den.abs() > 1e-12 {
                    sh = (0.5 * (a - c) / den).clamp(-0.5, 0.5);
                }
                let f = self.rate / (t0 as f64 + sh);
                if f < self.fmin * 0.97 || f > self.fmax * 1.03 {
                    continue;
                }
                self.c_f.push(f as f32);
                self.c_p.push(prob[k] as f32);
            }
        }
        // flux spectral à filtre maximum (bande voix)
        let (lf, k0, k1) = (self.lf, self.k0, self.k1);
        for j in 0..lf {
            self.fr[j] = x[s + j] as f64 * self.win[j];
            self.fi[j] = 0.0;
        }
        self.fft_f.transform(&mut self.fr, &mut self.fi, false);
        let mut spec = vec![0f32; k1 - k0 + 1];
        for k in k0..=k1 {
            spec[k - k0] = (1.0 + 1000.0 * self.fr[k].hypot(self.fi[k])).ln() as f32;
        }
        let mut fl = 0.0f64;
        let hl = self.spec_hist.len();
        if hl >= 2 {
            let r = &self.spec_hist[hl - 2];
            let m = r.len();
            for k in 0..spec.len() {
                let mut mx = r[k];
                if k > 0 && r[k - 1] > mx {
                    mx = r[k - 1];
                }
                if k + 1 < m && r[k + 1] > mx {
                    mx = r[k + 1];
                }
                let v = spec[k] as f64 - mx as f64;
                if v > 0.0 {
                    fl += v;
                }
            }
        }
        self.spec_hist.push_back(spec);
        if self.spec_hist.len() > 3 {
            self.spec_hist.pop_front();
        }
        self.flux.push(fl as f32);
        self.rms.push(rms as f32);
        self.times.push((self.next as f64 + w as f64 / 2.0) / self.rate);
    }

    /// Décodage final. noise_floor > 0 : RMS du bruit mesuré au décompte, sinon estimé.
    pub fn finish(&mut self, noise_floor: f64, snr_gate: f64) {
        let t_n = self.times.len();
        let floor = if noise_floor > 0.0 { noise_floor } else { estimate_floor(&self.rms) };
        let snr_mid = if snr_gate.is_finite() { snr_gate } else { 10.0 };
        let mut gate = vec![0f32; t_n];
        for t in 0..t_n {
            let snr = 20.0 * ((self.rms[t] as f64).max(1e-9) / floor).log10();
            gate[t] = (1.0 / (1.0 + (-(snr - snr_mid) / 2.0).exp())) as f32;
        }
        let nc = self.c_f.len();
        let mut cands: Vec<Vec<(f64, f64)>> = Vec::with_capacity(t_n);
        for t in 0..t_n {
            let a = self.c_start[t] as usize;
            let b = if t + 1 < t_n { self.c_start[t + 1] as usize } else { nc };
            cands.push((a..b).map(|i| (self.c_f[i] as f64, self.c_p[i] as f64 * gate[t] as f64)).collect());
        }
        let (f0, vprob) = viterbi(&cands, self.fmin, self.fmax, self.hop_sec());
        self.out = Features {
            hop: self.hop_sec(),
            times: self.times.clone(),
            f0,
            vprob,
            rms: self.rms.clone(),
            flux: self.flux.clone(),
            gate,
            floor,
        };
    }
}

/// Plancher de bruit : 10e centile des RMS, sans dépasser le 90e centile moins 25 dB.
pub fn estimate_floor(rms: &[f32]) -> f64 {
    if rms.is_empty() {
        return 1e-4;
    }
    let mut s = rms.to_vec();
    s.sort_by(|a, b| a.partial_cmp(b).unwrap_or(core::cmp::Ordering::Equal));
    let q = |p: f64| s[((p * s.len() as f64).floor() as usize).min(s.len() - 1)] as f64;
    let (p10, p90) = (q(0.1), q(0.9));
    p10.min(p90 / 17.8).max(2e-5)
}

/// HMM pYIN simplifié : par trame, un état voisé par candidat + un état non voisé.
pub fn viterbi(cands: &[Vec<(f64, f64)>], fmin: f64, fmax: f64, hop_sec: f64) -> (Vec<f32>, Vec<f32>) {
    let t_n = cands.len();
    let ps = 0.01f64;
    let (l_stay, l_sw) = ((1.0 - ps).ln(), ps.ln());
    let jw = 3.0 * (hop_sec / 0.0107);
    let m_bins = (fmax / fmin).log2() * 120.0;
    let yin_trust = 0.5;
    let l_floor = (1e-3f64).ln();
    let mut back: Vec<Vec<i16>> = Vec::with_capacity(t_n);
    let mut psums: Vec<f64> = Vec::with_capacity(t_n);
    let mut prev_d: Vec<f64> = Vec::new();
    let mut prev_m: Vec<f64> = Vec::new();
    for (t, cs) in cands.iter().enumerate() {
        let psum = cs.iter().map(|c| c.1).sum::<f64>().min(1.0);
        let k_n = cs.len();
        let m: Vec<f64> = cs.iter().map(|c| 69.0 + 12.0 * (c.0 / 440.0).log2()).collect();
        let mut obs = vec![0.0; k_n + 1];
        for k in 0..k_n {
            obs[k] = (yin_trust * cs[k].1 + 1e-300).ln();
        }
        obs[k_n] = ((1.0 - yin_trust * psum) / m_bins).max(1e-300).ln();
        let mut dl = vec![0.0; k_n + 1];
        let mut bk = vec![-1i16; k_n + 1];
        if t == 0 {
            for k in 0..=k_n {
                dl[k] = 0.5f64.ln() + obs[k];
            }
        } else {
            let pk = prev_d.len() - 1;
            for k in 0..k_n {
                let mut best = prev_d[pk] + l_sw;
                let mut bi = pk;
                for j in 0..pk {
                    let dd = (m[k] - prev_m[j]).abs();
                    let kr = if dd < jw { (1.0 - dd / jw).ln().max(l_floor) } else { l_floor };
                    let v = prev_d[j] + l_stay + kr;
                    if v > best {
                        best = v;
                        bi = j;
                    }
                }
                dl[k] = best + obs[k];
                bk[k] = bi as i16;
            }
            let mut best = prev_d[pk] + l_stay;
            let mut bi = pk;
            for j in 0..pk {
                let v = prev_d[j] + l_sw;
                if v > best {
                    best = v;
                    bi = j;
                }
            }
            dl[k_n] = best + obs[k_n];
            bk[k_n] = bi as i16;
            let mx = dl.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
            for v in dl.iter_mut() {
                *v -= mx;
            }
        }
        back.push(bk);
        psums.push(psum);
        prev_d = dl;
        prev_m = m;
    }
    let mut f0 = vec![0f32; t_n];
    let mut vprob = vec![0f32; t_n];
    if t_n == 0 {
        return (f0, vprob);
    }
    let mut s = 0usize;
    let mut mx = f64::NEG_INFINITY;
    for (k, &v) in prev_d.iter().enumerate() {
        if v > mx {
            mx = v;
            s = k;
        }
    }
    let mut t = t_n;
    while t > 0 {
        t -= 1;
        vprob[t] = psums[t] as f32;
        f0[t] = if s < cands[t].len() { cands[t][s].0 as f32 } else { 0.0 };
        let b = back[t][s];
        if b < 0 {
            break;
        }
        s = b as usize;
    }
    (f0, vprob)
}
