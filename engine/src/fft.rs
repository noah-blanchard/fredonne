//! FFT radix-2 complexe en place (itérative, tables précalculées).

pub struct Fft {
    n: usize,
    rev: Vec<u32>,
    cos: Vec<f64>,
    sin: Vec<f64>,
}

impl Fft {
    pub fn new(n: usize) -> Fft {
        assert!(n.is_power_of_two());
        let bits = n.trailing_zeros();
        let mut rev = vec![0u32; n];
        for (i, r) in rev.iter_mut().enumerate() {
            let mut v = 0u32;
            for b in 0..bits {
                v |= (((i >> b) & 1) as u32) << (bits - 1 - b);
            }
            *r = v;
        }
        let half = n / 2;
        let mut cos = vec![0.0; half];
        let mut sin = vec![0.0; half];
        for i in 0..half {
            let a = 2.0 * core::f64::consts::PI * i as f64 / n as f64;
            cos[i] = a.cos();
            sin[i] = -a.sin();
        }
        Fft { n, rev, cos, sin }
    }

    /// Transformée directe en place ; inverse = true : inverse non normalisée.
    pub fn transform(&self, re: &mut [f64], im: &mut [f64], inverse: bool) {
        let n = self.n;
        for i in 0..n {
            let j = self.rev[i] as usize;
            if j > i {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        let sgn = if inverse { -1.0 } else { 1.0 };
        let mut size = 2;
        while size <= n {
            let half = size >> 1;
            let step = n / size;
            let mut start = 0;
            while start < n {
                let mut w = 0;
                for k in 0..half {
                    let wr = self.cos[w];
                    let wi = sgn * self.sin[w];
                    let a = start + k;
                    let b = a + half;
                    let xr = re[b] * wr - im[b] * wi;
                    let xi = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - xr;
                    im[b] = im[a] - xi;
                    re[a] += xr;
                    im[a] += xi;
                    w += step;
                }
                start += size;
            }
            size <<= 1;
        }
    }
}
