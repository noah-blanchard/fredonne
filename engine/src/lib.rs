//! Fredonne, ça note : moteur d'analyse en Rust, compilé en WebAssembly.
//!
//! Interface C minimale, sans dépendance : JS réserve des tampons dans la mémoire du module
//! (`alloc`), y copie ses tableaux, appelle une fonction, puis lit le résultat dans le tampon
//! de sortie partagé (`out_ptr`, `out_len`, en f64).

#![allow(clippy::missing_safety_doc, clippy::too_many_arguments)]

pub mod fft;
pub mod notes;
pub mod pyin;
pub mod rhythm;
pub mod tune;

use core::slice;

static mut OUT: Vec<f64> = Vec::new();

#[allow(static_mut_refs)]
fn set_out(v: Vec<f64>) -> usize {
    unsafe {
        OUT = v;
        OUT.len()
    }
}

#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn out_ptr() -> *const f64 {
    unsafe { OUT.as_ptr() }
}

#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn out_len() -> usize {
    unsafe { OUT.len() }
}

#[no_mangle]
pub extern "C" fn version() -> u32 {
    3_00
}

/// Tampon aligné sur 8 octets (convient aux Float64Array, Float32Array, Int32Array).
#[no_mangle]
pub extern "C" fn alloc(bytes: usize) -> *mut u8 {
    let n = bytes.div_ceil(8).max(1);
    let mut v: Vec<u64> = Vec::with_capacity(n);
    let p = v.as_mut_ptr();
    core::mem::forget(v);
    p as *mut u8
}

#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, bytes: usize) {
    let n = bytes.div_ceil(8).max(1);
    drop(Vec::from_raw_parts(ptr as *mut u64, 0, n));
}

unsafe fn sl<'a, T>(p: *const T, n: usize) -> &'a [T] {
    if n == 0 {
        &[]
    } else {
        slice::from_raw_parts(p, n)
    }
}

// ---------- analyseur pYIN en flux ----------

#[no_mangle]
pub extern "C" fn an_new(rate: f64, fmin: f64, fmax: f64) -> *mut pyin::Analyzer {
    let fmin = if fmin > 0.0 { fmin } else { 60.0 };
    let fmax = if fmax > 0.0 { fmax } else { 1300.0 };
    Box::into_raw(Box::new(pyin::Analyzer::new(rate, fmin, fmax)))
}

#[no_mangle]
pub unsafe extern "C" fn an_free(h: *mut pyin::Analyzer) {
    if !h.is_null() {
        drop(Box::from_raw(h));
    }
}

#[no_mangle]
pub unsafe extern "C" fn an_push(h: *mut pyin::Analyzer, p: *const f32, n: usize) -> usize {
    let a = &mut *h;
    a.push(sl(p, n));
    a.frame_count()
}

#[no_mangle]
pub unsafe extern "C" fn an_hop(h: *mut pyin::Analyzer) -> f64 {
    (*h).hop_sec()
}

#[no_mangle]
pub unsafe extern "C" fn an_frames(h: *mut pyin::Analyzer) -> usize {
    (*h).frame_count()
}

/// RMS de la dernière trame calculée (affichage en direct).
#[no_mangle]
pub unsafe extern "C" fn an_last_rms(h: *mut pyin::Analyzer) -> f64 {
    (*h).rms.last().map_or(0.0, |&v| v as f64)
}

/// Pendant l'enregistrement : 0 times (f64), 1 rms (f32), longueur = an_frames.
#[no_mangle]
pub unsafe extern "C" fn an_live(h: *mut pyin::Analyzer, which: u32) -> *const u8 {
    let a = &*h;
    if which == 0 {
        a.times.as_ptr() as *const u8
    } else {
        a.rms.as_ptr() as *const u8
    }
}

#[no_mangle]
pub unsafe extern "C" fn an_finish(h: *mut pyin::Analyzer, noise_floor: f64, snr_gate: f64) -> usize {
    let a = &mut *h;
    a.finish(noise_floor, snr_gate);
    a.out.times.len()
}

/// 0 times (f64), 1 f0, 2 vprob, 3 rms, 4 flux, 5 gate (f32).
#[no_mangle]
pub unsafe extern "C" fn an_get(h: *mut pyin::Analyzer, which: u32) -> *const u8 {
    let o = &(*h).out;
    match which {
        0 => o.times.as_ptr() as *const u8,
        1 => o.f0.as_ptr() as *const u8,
        2 => o.vprob.as_ptr() as *const u8,
        3 => o.rms.as_ptr() as *const u8,
        4 => o.flux.as_ptr() as *const u8,
        _ => o.gate.as_ptr() as *const u8,
    }
}

#[no_mangle]
pub unsafe extern "C" fn an_floor(h: *mut pyin::Analyzer) -> f64 {
    (*h).out.floor
}

#[no_mangle]
pub unsafe extern "C" fn estimate_floor(rms: *const f32, n: usize) -> f64 {
    pyin::estimate_floor(sl(rms, n))
}

// ---------- notes ----------

/// Sortie : 6 valeurs par note (start, end, pitch, vel, conf, cleaned). Retourne le nombre de notes.
#[no_mangle]
pub unsafe extern "C" fn transcribe(
    times: *const f64,
    f0: *const f32,
    vprob: *const f32,
    rms: *const f32,
    flux: *const f32,
    n: usize,
    hop: f64,
    min_dur: f64,
    cleanup: u32,
) -> usize {
    let fi = notes::FeatIn { times: sl(times, n), f0: sl(f0, n), vprob: sl(vprob, n), rms: sl(rms, n), flux: sl(flux, n), hop };
    let co = notes::CleanOpts { on: cleanup != 0, ..Default::default() };
    let md = if min_dur > 0.0 { min_dur } else { 0.06 };
    let ns = notes::transcribe(&fi, md, co);
    let mut out = Vec::with_capacity(ns.len() * 6);
    for x in &ns {
        out.extend_from_slice(&[x.start, x.end, x.pitch, x.vel, x.conf, x.cleaned as f64]);
    }
    set_out(out);
    ns.len()
}

// ---------- justesse ----------

#[no_mangle]
pub unsafe extern "C" fn retune(pitch: *const f64, dur: *const f64, n: usize, mu: f64) -> usize {
    set_out(tune::retune(sl(pitch, n), sl(dur, n), mu))
}

/// Sortie : [tonique, mode (0 majeur, 1 mineur), score].
#[no_mangle]
pub unsafe extern "C" fn key_of(pitch: *const f64, dur: *const f64, n: usize) -> usize {
    let (t, m, s) = tune::key_of(sl(pitch, n), sl(dur, n));
    set_out(vec![t as f64, m as f64, s])
}

#[no_mangle]
pub unsafe extern "C" fn snap(tuned: *const f64, n: usize, tonic: i32, mask: u32, strength: f64) -> usize {
    let v = tune::snap(sl(tuned, n), tonic, mask as u16, strength);
    set_out(v.into_iter().map(|x| x as f64).collect())
}

// ---------- rythme ----------

/// Sortie : [bpm, latence, coût] puis 3 valeurs par note (début, fin, position brute) en temps.
#[no_mangle]
pub unsafe extern "C" fn rhythm(
    starts: *const f64,
    ends: *const f64,
    n: usize,
    bpm: f64,
    origin: f64,
    grid: f64,
    triplets: u32,
    phase: f64,
    strength: f64,
    range: f64,
    swing: f64,
) -> usize {
    let o = rhythm::Opts { bpm, origin, grid, triplets: triplets != 0, phase, strength, range, swing };
    let r = rhythm::analyze(sl(starts, n), sl(ends, n), &o);
    let mut out = vec![r.bpm, r.latency, r.cost];
    for i in 0..r.s.len() {
        out.extend_from_slice(&[r.s[i], r.e[i], r.u[i]]);
    }
    set_out(out)
}

/// Sortie : 3 valeurs par hypothèse (bpm, phase de la 1re note, coût), de la meilleure à la moins bonne.
#[no_mangle]
pub unsafe extern "C" fn tempo_candidates(starts: *const f64, ends: *const f64, n: usize, grid: f64, triplets: u32, k: u32) -> usize {
    let c = rhythm::candidates(sl(starts, n), sl(ends, n), grid, triplets != 0, k as usize);
    let mut out = Vec::with_capacity(c.len() * 3);
    for x in &c {
        out.extend_from_slice(&[x.bpm, x.phase, x.cost]);
    }
    set_out(out);
    c.len()
}
