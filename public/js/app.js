import {
  Transcriber, noteName, pitchClassName, SCALES, freqToMidi, median,
} from './notes.js';
import { Analyzer, loadEngine, engine } from './engine.js';
import { notesFromFeatures, describeNotes, arrangeV2, analyzeVoice, gridHypotheses } from './pipeline.js';
import { encodeWav } from './wav.js';
import { encodeMidi } from './midi.js';
import { Synth, INSTRUMENTS } from './synth.js';
import { uploadToDrive, driveConfigured, preloadDrive } from './drive.js';
import { listTakes, saveTake, deleteTake, saveVoice, loadVoice } from './store.js';

const $ = (id) => document.getElementById(id);
const canvas = $('roll');
const g2d = canvas.getContext('2d');

const PREFS_KEY = 'fredonne.prefs';
const prefs = (() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); } catch { return {}; } })();
const S = {
  fr: prefs.fr ?? true,
  instrument: INSTRUMENTS[prefs.instrument] ? prefs.instrument : 'piano',
  voice: prefs.voice ?? false,
  metro: { on: false, bpm: 100, click: true, ...(prefs.metro || {}) },
  tab: ['son', 'justesse', 'tempo', 'quantif'].includes(prefs.tab) ? prefs.tab : 'son',
};
const savePrefs = () => localStorage.setItem(PREFS_KEY, JSON.stringify(S));

const MAX_REC_S = 180;
const W_WIN = 1024, HOP = 256; // doivent correspondre au worklet

let ctx = null, synth = null, workletReady = false;
let rec = null;        // enregistrement en cours
let take = null;       // prise affichée
let voice = null;      // { rate, data, offset }
let arranged = [];
let firstStart = 0;
let selected = -1;     // index dans take.raw
let play = null;       // lecture en cours
let live = { f: 0, c: 0, rms: 0 };
let scrollX = 0;       // décalage horizontal (s) en mode revue
let library = [];

/* ---------------- Audio ---------------- */

async function ensureCtx() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC({ latencyHint: 'interactive' });
    synth = new Synth(ctx);
  }
  if (ctx.state !== 'running') await ctx.resume();
  if (!workletReady) {
    await ctx.audioWorklet.addModule('js/pitch-worklet.js');
    workletReady = true;
  }
  return ctx;
}

function micError(e) {
  if (!window.isSecureContext) return 'Le micro demande une connexion HTTPS.';
  if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) return 'Accès au micro refusé. Autorise le micro pour ce site dans les réglages du navigateur.';
  if (e && e.name === 'NotFoundError') return 'Aucun micro trouvé sur cet appareil.';
  return 'Impossible d\'ouvrir le micro.';
}

function audioSession(type) {
  // Safari 16.4+ : permet d'entendre la préécoute même téléphone en mode silencieux
  try { if (navigator.audioSession) navigator.audioSession.type = type; } catch { /* */ }
}

async function startRec() {
  stopPlay();
  audioSession('play-and-record');
  try {
    await ensureCtx();
  } catch (e) {
    toast('Ton navigateur ne gère pas l\'analyse audio en direct (AudioWorklet).');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
  } catch (e) {
    toast(micError(e));
    return;
  }
  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'fredonne-pitch', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  const sink = ctx.createGain();
  sink.gain.value = 0;
  src.connect(node);
  node.connect(sink).connect(ctx.destination);
  rec = {
    stream, src, node, sink, tr: new Transcriber(), pcm: [], rate: 24000, t0: null, lastT: 0, started: performance.now(),
    pa: null, pcmStartCtx: null, floorLive: 1, metro: null,
  };
  if (S.metro.on) startMetronome(rec);
  node.port.onmessage = (e) => onFrame(e.data);
  take = null; voice = null; arranged = []; selected = -1; scrollX = 0;
  $('btnRec').classList.add('on');
  $('btnRec').setAttribute('aria-label', 'Arrêter');
  $('hint').hidden = true;
  $('timer').hidden = false;
  $('panel').hidden = true;
  $('btnPlay').disabled = true;
  $('btnExport').disabled = true;
  $('keyLabel').textContent = '';
  vibrate(15);
}

/* Métronome : décompte d'une mesure puis clics (option), planifiés sur l'horloge audio. */
function startMetronome(r) {
  const bpm = Math.min(220, Math.max(40, S.metro.bpm || 100));
  const beat = 60 / bpm;
  const start = ctx.currentTime + 0.3;
  r.metro = { bpm, beat, start, bar0: start + 4 * beat, next: 0, timer: 0 };
  const tick = () => {
    const mt = r.metro;
    if (!mt || rec !== r) return;
    while (start + mt.next * beat < ctx.currentTime + 0.25) {
      const k = mt.next++;
      if (k < 4 || S.metro.click) synth.click(start + k * beat, k % 4 === 0);
    }
  };
  tick();
  r.metro.timer = setInterval(tick, 50);
}

function onFrame(m) {
  if (!rec) return;
  if (rec.t0 === null) rec.t0 = m.t;
  const t = m.t - rec.t0;
  rec.rate = m.rate;
  rec.pcm.push(m.pcm);
  if (!rec.pa) {
    rec.pa = new Analyzer({ rate: m.rate });
    // horloge audio du 1er échantillon PCM : fin de la 1re fenêtre (centre + W/2) moins le hop reçu
    rec.pcmStartCtx = m.t + (W_WIN / 2 - HOP) / m.rate;
  }
  rec.pa.push(m.pcm);
  // porte adaptative pour l'affichage en direct : plancher suivi par le bas, +10 dB
  rec.floorLive = m.rms < rec.floorLive ? m.rms : rec.floorLive * 1.0006;
  const gated = m.rms > Math.max(0.003, rec.floorLive * 3.2) ? m.f : 0;
  rec.tr.push({ t, f: gated, c: m.c, rms: m.rms });
  rec.lastT = t;
  live = { f: gated, c: m.c, rms: m.rms, t: m.t };
  if (t > MAX_REC_S) stopRec();
}

function stopRec() {
  const r = rec;
  if (!r) return;
  rec = null;
  try { r.node.port.postMessage({ type: 'stop' }); } catch { /* */ }
  r.src.disconnect();
  r.node.disconnect();
  r.stream.getTracks().forEach((t) => t.stop());
  $('btnRec').classList.remove('on');
  $('btnRec').setAttribute('aria-label', 'Enregistrer');
  $('timer').hidden = true;
  document.documentElement.style.setProperty('--level', 0);
  vibrate([10, 40, 10]);

  if (r.metro) clearInterval(r.metro.timer);
  const len = r.pcm.reduce((a, c) => a + c.length, 0);
  const data = new Float32Array(len);
  let o = 0;
  for (const c of r.pcm) { data.set(c, o); o += c.length; }
  if (!r.pa) { noNotes(); return; }
  setAnalysing(true);
  setTimeout(() => {
    try {
      // temps du 1er temps fort après le décompte, sur l'axe du PCM
      const origin = r.metro ? r.metro.bar0 - r.pcmStartCtx : undefined;
      let noiseFloor;
      if (r.metro && origin > 0.4) {
        const { times, rms } = r.pa.live();
        const v = [];
        for (let i = 0; i < times.length && times[i] < origin - 0.05; i++) v.push(rms[i]);
        if (v.length > 20) { v.sort((x, y) => x - y); noiseFloor = Math.max(2e-5, v[Math.floor(v.length * 0.3)]); }
      }
      const feat = r.pa.finish({ noiseFloor });
      buildTake({ feat, data, rate: r.rate, metro: r.metro ? { bpm: r.metro.bpm, origin } : null, dur: len / r.rate });
    } finally {
      setAnalysing(false);
    }
  }, 30);
}

function setAnalysing(on) {
  $('hz').textContent = on ? 'analyse de la prise...' : $('hz').textContent;
  $('btnRec').disabled = on;
}

function noNotes() {
  toast('Aucune note détectée. Fredonne un peu plus fort ou plus près du micro.');
  $('hint').hidden = false;
  setReadout(null);
}

/** Construit une prise v2 à partir des descripteurs pYIN et du PCM (enregistrement ou import). */
function buildTake({ feat, data, rate, metro, dur, name }) {
  const res = notesFromFeatures(feat, metro ? { bpm: metro.bpm, origin: metro.origin } : {});
  const raw = res.raw;
  if (!raw.length) { noNotes(); return; }
  const trace = [];
  for (let i = 0; i < feat.times.length; i++) {
    const f = feat.f0[i];
    trace.push({ t: +feat.times[i].toFixed(3), m: f > 0 && feat.vprob[i] > 0.3 ? +freqToMidi(f).toFixed(2) : null });
  }
  const now = new Date();
  const k = res.key;
  take = {
    v: 2,
    id: (crypto.randomUUID && crypto.randomUUID()) || now.getTime().toString(36),
    name: name || 'Mélodie du ' + now.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) + ' ' + now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
    created: now.getTime(),
    raw,
    trace,
    dur,
    detected: { tonic: k.tonic, mode: k.mode, bpm: res.bpm },
    settings: {
      bpm: Math.round(res.bpm), grid: 'auto', strength: 0.6, tonic: k.tonic, scale: k.mode, transpose: 0,
      ...(metro ? { origin: metro.origin, metroBpm: metro.bpm } : {}),
    },
    hasVoice: true,
  };
  const v = { rate, data, offset: 0 };
  voice = v;
  saveTake(take).then(() => saveVoice(take.id, v)).then(refreshLibrary).catch(() => toast('Prise non sauvegardée sur l\'appareil (stockage plein ?)'));
  openTake();
}

function stopPlay() {
  if (!play) return;
  synth && synth.stopAll();
  if (play.vsrc) { try { play.vsrc.stop(); } catch { /* */ } }
  play = null;
  $('btnPlay').classList.remove('playing');
  $('btnPlay').setAttribute('aria-label', 'Écouter');
}

async function startPlay() {
  if (!arranged.length) return;
  audioSession('playback');
  await ensureCtx();
  stopPlay();
  const when = ctx.currentTime + 0.1;
  for (const n of arranged) synth.note(S.instrument, n.midi, when + n.start, n.end - n.start, n.vel);
  let vsrc = null;
  if (S.voice && voice && voice.data.length) {
    const buf = ctx.createBuffer(1, voice.data.length, voice.rate);
    buf.copyToChannel(voice.data, 0);
    vsrc = ctx.createBufferSource();
    vsrc.buffer = buf;
    const gv = ctx.createGain();
    gv.gain.value = 1.4;
    vsrc.connect(gv).connect(ctx.destination);
    const rel = voice.offset - firstStart; // position de la voix sur l'axe des notes
    if (rel >= 0) vsrc.start(when + rel); else vsrc.start(when, -rel);
  }
  play = { when, end: arranged[arranged.length - 1].end, vsrc };
  $('btnPlay').classList.add('playing');
  $('btnPlay').setAttribute('aria-label', 'Arrêter la lecture');
}

async function audition(midi) {
  await ensureCtx();
  synth.note(S.instrument, midi, ctx.currentTime + 0.01, 0.45, 100);
}

/* ---------------- Prise ---------------- */

function rearrange(persist = true) {
  if (!take) return;
  arranged = arrangeV2(take.raw, take.settings);
  // décalage entre l'axe des notes arrangées et l'axe de la prise (pour la courbe et la voix)
  const first = arranged.length ? take.raw[arranged[0].i] : take.raw[0];
  firstStart = first ? first.start - (arranged.length ? arranged[0].start : 0) : 0;
  const st = take.settings;
  const d = take.detected;
  $('keyLabel').textContent = `tonalité détectée : ${pitchClassName(d.tonic, S.fr)} ${d.mode === 'major' ? 'majeur' : 'mineur'}`;
  const span = arranged.length ? arranged[arranged.length - 1].end : 0;
  $('stats').textContent = `${arranged.length} notes, ${span.toFixed(1)} s, ${st.bpm} BPM`;
  $('btnPlay').disabled = !arranged.length;
  $('btnExport').disabled = !arranged.length;
  if (persist) debounceSave();
  updateSelBar();
}

let saveTimer = 0;
function debounceSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { if (take) saveTake(take).then(refreshLibrary).catch(() => {}); }, 400);
}

/** Les prises v1 passent par la même chaîne (recalage, tonalité, grille) sans réanalyser l'audio. */
function migrateTake(tk) {
  if (tk.v === 2) return;
  describeNotes(tk.raw);
  const st = tk.settings;
  st.strength = st.snap ? 0.6 : 0;
  delete st.snap;
  tk.v = 2;
  saveTake(tk).catch(() => {});
}

function openTake() {
  migrateTake(take);
  hyps = [];
  selected = -1;
  scrollX = 0;
  $('hint').hidden = true;
  $('panel').hidden = false;
  syncControls();
  rearrange(false);
  setReadout(null);
}

function syncControls() {
  const st = take.settings;
  $('tonic').value = String(st.tonic);
  $('scale').value = st.scale;
  $('strength').value = String(Math.round((st.strength ?? 0.6) * 100));
  $('strengthOut').textContent = strengthLabel(st.strength ?? 0.6);
  $('transpose').textContent = (st.transpose > 0 ? '+' : '') + st.transpose;
  $('bpm').value = st.bpm;
  $('grid').value = String(st.grid);
  if ($('grid').value !== String(st.grid)) $('grid').value = 'auto';
  $('voice').checked = S.voice && !!voice;
  $('voice').disabled = !voice;
  syncQuant();
  document.querySelectorAll('[data-down]').forEach((b) => b.classList.toggle('active', Number(b.dataset.down) === (st.downbeat || 0)));
  renderHyps();
}

/* ---------------- Quantification (v3) ---------------- */
let hyps = [];
const pct = (x) => `${Math.round(x * 100)} %`;
function syncQuant() {
  const st = take.settings;
  $('qStrength').value = String(Math.round((st.qStrength ?? 1) * 100));
  $('qRange').value = String(Math.round((st.qRange ?? 0) * 100));
  $('swing').value = String(Math.round((st.swing ?? 0.5) * 100));
  quantLabels();
  $('btnRequant').classList.remove('dirty');
}
function quantLabels() {
  $('qStrengthOut').textContent = `${$('qStrength').value} %`;
  $('qRangeOut').textContent = `${$('qRange').value} %`;
  $('swingOut').textContent = `${$('swing').value} %`;
}
const phaseLabel = (f) => (f < 0 ? '' : Math.abs(f) < 1e-6 ? 'sur le temps' : Math.abs(f - 0.5) < 1e-6 ? 'contretemps' : Math.abs(f - 1 / 3) < 0.01 || Math.abs(f - 2 / 3) < 0.01 ? 'en triolet' : 'à la double');
function renderHyps() {
  const box = $('gridHyp');
  box.innerHTML = '';
  const st = take && take.settings;
  hyps.forEach((h, k) => {
    const b = document.createElement('button');
    b.type = 'button';
    const on = st && Math.round(h.bpm) === st.bpm && (h.phase < 0 || h.phase === st.phase);
    b.className = on ? 'active' : '';
    b.innerHTML = `${Math.round(h.bpm)} BPM<small>${phaseLabel(h.phase)}${h.phase >= 0 ? ' · ' : ''}${pct(h.prob)}</small>`;
    b.addEventListener('click', () => applyHyp(k));
    box.appendChild(b);
  });
}
function applyHyp(k) {
  const h = hyps[k], st = take.settings;
  if (!h) return;
  st.bpm = Math.min(240, Math.max(30, Math.round(h.bpm)));
  if (h.phase >= 0) st.phase = h.phase; else delete st.phase;
  if (st.grid === 0) st.grid = 'auto';
  $('bpm').value = st.bpm;
  $('grid').value = String(st.grid);
  rearrange();
  renderHyps();
}
function clearPhase() {
  if (!take) return;
  delete take.settings.phase;
  renderHyps();
}

function fillSelects() {
  const tonic = $('tonic');
  tonic.innerHTML = '';
  for (let i = 0; i < 12; i++) tonic.add(new Option(pitchClassName(i, S.fr), String(i)));
  const scale = $('scale');
  if (!scale.options.length) for (const [k, v] of Object.entries(SCALES)) scale.add(new Option(v.label, k));
  const seg = $('instrument');
  seg.innerHTML = '';
  for (const [k, v] of Object.entries(INSTRUMENTS)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = v.label;
    b.dataset.k = k;
    if (k === S.instrument) b.classList.add('active');
    seg.appendChild(b);
  }
}

/* ---------------- UI ---------------- */

function setReadout(midiFloat, hz) {
  const nn = $('noteName'), oct = $('noteOct'), needle = $('needle');
  if (midiFloat === null || midiFloat === undefined) {
    nn.textContent = '--'; oct.textContent = '';
    needle.style.opacity = 0;
    if (!rec) $('hz').textContent = take ? 'touche une note pour l\'écouter' : 'fredonne pour commencer';
    return;
  }
  const r = Math.round(midiFloat);
  const name = pitchClassName(r, S.fr);
  if (nn.textContent !== name) {
    nn.textContent = name;
    nn.parentElement.classList.add('pop');
    setTimeout(() => nn.parentElement.classList.remove('pop'), 90);
  }
  oct.textContent = String(Math.floor(r / 12) - 1);
  const cents = Math.round((midiFloat - r) * 100);
  needle.style.opacity = hz ? 1 : 0;
  needle.style.transform = `translateX(${(cents / 50) * 130}px)`;
  if (hz) $('hz').textContent = `${hz.toFixed(1)} Hz, ${cents >= 0 ? '+' : ''}${cents} cents`;
}

function updateSelBar() {
  const bar = $('selBar');
  const n = arranged.find((a) => a.i === selected);
  if (!n) { bar.hidden = true; if (selected !== -1) selected = -1; return; }
  bar.hidden = false;
  $('selName').textContent = noteName(n.midi, S.fr);
}

let toastTimer = 0;
function toast(msg, html = false) {
  const t = $('toast');
  if (html) t.innerHTML = msg; else t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), html ? 7000 : 3800);
}

function vibrate(p) { if (navigator.vibrate) navigator.vibrate(p); }

const strengthLabel = (x) => (x <= 0 ? 'off' : `${Math.round(x * 100)} %`);
const fileBase = () => (take.name || 'fredonne').replace(/[\\/:*?"<>|]+/g, '-').trim().slice(0, 60) || 'fredonne';
function midiBytes() {
  return encodeMidi(arranged, { bpm: take.settings.bpm, program: INSTRUMENTS[S.instrument].gm, name: take.name });
}

/* ---------------- Dessin ---------------- */

let dpr = 1, CW = 0, CH = 0;
const GUT = 36;
const yv = { lo: 52, hi: 72 };

function resize() {
  const r = canvas.getBoundingClientRect();
  dpr = Math.min(2, window.devicePixelRatio || 1);
  CW = r.width; CH = r.height;
  canvas.width = Math.round(CW * dpr);
  canvas.height = Math.round(CH * dpr);
}

function reviewScale() {
  const span = Math.max(1, (take ? take.dur : 5) + 0.4);
  const pps = Math.max((CW - GUT) / span, 70);
  return { pps, visible: (CW - GUT) / pps, span };
}

function viewX() {
  if (rec) {
    const x1 = Math.max(5, rec.lastT + 0.3);
    return { x0: x1 - 5, x1 };
  }
  const { visible, span } = reviewScale();
  scrollX = Math.min(Math.max(0, scrollX), Math.max(0, span - visible));
  return { x0: -0.2 + scrollX, x1: -0.2 + scrollX + visible };
}

function targetY() {
  let vals = [];
  if (rec) {
    const tr = rec.tr.trace;
    for (let i = tr.length - 1; i >= 0 && tr[i].t > rec.lastT - 3; i--) if (tr[i].m !== null) vals.push(tr[i].m);
    const c = vals.length ? median(vals) : (yv.lo + yv.hi) / 2;
    return { lo: c - 9, hi: c + 9 };
  }
  if (take && arranged.length) {
    vals = arranged.map((n) => n.midi);
    let lo = Math.min(...vals) - 3, hi = Math.max(...vals) + 3;
    if (hi - lo < 14) { const c = (lo + hi) / 2; lo = c - 7; hi = c + 7; }
    return { lo, hi };
  }
  return { lo: 52, hi: 72 };
}

const hue = (midi) => (((midi % 12) + 12) % 12) * 30 + 190;

function draw() {
  requestAnimationFrame(draw);
  if (!CW) resize();
  const c = g2d;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, CW, CH);

  const tgt = targetY();
  yv.lo += (tgt.lo - yv.lo) * 0.12;
  yv.hi += (tgt.hi - yv.hi) * 0.12;
  const { x0, x1 } = viewX();
  const mapX = (t) => GUT + ((t - x0) / (x1 - x0)) * (CW - GUT);
  const rh = CH / (yv.hi - yv.lo);
  const mapY = (m) => CH - (m - yv.lo) * rh;

  // lignes de touches
  const st = take && take.settings;
  const steps = st && st.strength > 0 ? SCALES[st.scale].steps : null;
  for (let m = Math.floor(yv.lo); m <= Math.ceil(yv.hi); m++) {
    const y = mapY(m) - rh / 2;
    const pc = ((m % 12) + 12) % 12;
    const black = [1, 3, 6, 8, 10].includes(pc);
    c.fillStyle = black ? 'rgba(0,0,0,0.22)' : 'rgba(255,255,255,0.025)';
    if (steps && steps.includes((((m - st.tonic) % 12) + 12) % 12)) c.fillStyle = 'rgba(139,107,255,0.10)';
    c.fillRect(GUT, y - rh, CW - GUT, rh);
    if (pc === 0) {
      c.fillStyle = 'rgba(255,255,255,0.12)';
      c.fillRect(GUT, y, CW - GUT, 1);
    }
    // clavier
    c.fillStyle = black ? '#1b1838' : '#cfcbe9';
    c.fillRect(0, y - rh + 0.5, GUT - 6, rh - 1);
    if (pc === 0 || rh > 15) {
      c.fillStyle = black ? '#a9a6d6' : '#141230';
      c.font = `600 ${Math.min(11, Math.max(8, rh * 0.6))}px system-ui`;
      c.textBaseline = 'middle';
      c.fillText(noteName(m, S.fr), 3, y - rh / 2);
    }
  }

  // repères temporels
  c.strokeStyle = 'rgba(255,255,255,0.06)';
  c.lineWidth = 1;
  if (take && String(st.grid) !== '0') {
    const beat = 60 / st.bpm;
    for (let b = Math.floor((x0 - firstStart) / beat); firstStart + b * beat < x1; b++) {
      const x = mapX(firstStart + b * beat);
      c.strokeStyle = b % 4 === 0 ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.05)';
      c.beginPath(); c.moveTo(x, 0); c.lineTo(x, CH); c.stroke();
    }
  } else {
    for (let s = Math.ceil(x0); s < x1; s++) { const x = mapX(s); c.beginPath(); c.moveTo(x, 0); c.lineTo(x, CH); c.stroke(); }
  }

  // notes
  const ph = play && ctx ? ctx.currentTime - play.when : null;
  const drawNote = (start, end, midi, isSel, isOn, alpha = 0.9) => {
    const xa = mapX(start), xb = Math.max(xa + 3, mapX(end));
    if (xb < GUT || xa > CW) return;
    const h = Math.max(6, rh * 0.8);
    const y = mapY(midi) - h / 2;
    const hh = hue(midi);
    c.fillStyle = `hsla(${hh}, 90%, ${isOn ? 75 : 62}%, ${alpha})`;
    c.shadowColor = `hsla(${hh}, 100%, 65%, 0.8)`;
    c.shadowBlur = isOn ? 18 : 8;
    roundRect(c, Math.max(GUT, xa), y, xb - Math.max(GUT, xa), h, Math.min(6, h / 2));
    c.fill();
    c.shadowBlur = 0;
    if (isSel) { c.strokeStyle = '#fff'; c.lineWidth = 2; c.stroke(); }
  };

  if (rec) {
    for (const n of rec.tr.notes) drawNote(n.start, n.end, Math.round(n.pitch), false, false, 0.75);
    const lv = rec.tr.live();
    if (lv) drawNote(lv.start, rec.lastT, Math.round(lv.pitch), false, true, 0.95);
  } else if (take) {
    for (const n of arranged) {
      const on = ph !== null && ph >= n.start && ph < n.end;
      drawNote(n.start + firstStart, n.end + firstStart, n.midi, n.i === selected, on);
    }
  }

  // courbe de hauteur
  const trace = rec ? rec.tr.trace : take ? take.trace : null;
  if (trace && trace.length) {
    const tr = st ? st.transpose : 0;
    c.lineWidth = 2.2;
    c.strokeStyle = rec ? 'rgba(124,247,255,0.95)' : 'rgba(124,247,255,0.55)';
    c.shadowColor = 'rgba(124,247,255,0.9)';
    c.shadowBlur = rec ? 10 : 4;
    c.beginPath();
    let pen = false, prev = null;
    let i = 0;
    while (i < trace.length && trace[i].t < x0 - 0.1) i++;
    for (; i < trace.length && trace[i].t <= x1 + 0.1; i++) {
      const p = trace[i];
      if (p.m === null || (prev !== null && Math.abs(p.m - prev) > 2.5)) { pen = false; prev = p.m; if (p.m === null) continue; }
      const x = mapX(p.t), y = mapY(p.m + tr);
      if (!pen) { c.moveTo(x, y); pen = true; } else c.lineTo(x, y);
      prev = p.m;
    }
    c.stroke();
    c.shadowBlur = 0;
  }

  // tête de lecture
  if (ph !== null) {
    const x = mapX(ph + firstStart);
    c.strokeStyle = '#ff5ecb';
    c.lineWidth = 2;
    c.beginPath(); c.moveTo(x, 0); c.lineTo(x, CH); c.stroke();
    // suivre la lecture
    const { visible } = reviewScale();
    if (ph + firstStart > x0 + visible * 0.8) scrollX = ph + firstStart - visible * 0.3 + 0.2;
    const cur = arranged.find((n) => ph >= n.start && ph < n.end);
    setReadout(cur ? cur.midi : null);
    if (ph > play.end + 0.6) { stopPlay(); setReadout(null); }
  }

  // affichage live
  if (rec) {
    const secs = Math.floor(rec.lastT);
    const mt = rec.metro;
    if (mt && ctx.currentTime < mt.bar0) {
      const k = Math.floor((ctx.currentTime - mt.start) / mt.beat);
      $('timer').textContent = k < 0 ? 'prêt' : `${Math.min(4, k + 1)} / 4`;
    } else $('timer').textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    document.documentElement.style.setProperty('--level', Math.min(1, live.rms * 7).toFixed(3));
    if (live.f > 0 && live.c > 0.8) setReadout(freqToMidi(live.f), live.f);
    else { $('needle').style.opacity = 0; $('hz').textContent = 'j\'écoute...'; }
  }
}

function roundRect(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

/* -------- interactions sur le piano roll -------- */

let drag = null;
canvas.addEventListener('pointerdown', (e) => {
  if (rec || !take) return;
  canvas.setPointerCapture(e.pointerId);
  drag = { x: e.clientX, y: e.clientY, s: scrollX, moved: false };
});
canvas.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x;
  if (Math.abs(dx) > 6) drag.moved = true;
  if (drag.moved) scrollX = drag.s - dx / reviewScale().pps;
});
canvas.addEventListener('pointerup', (e) => {
  if (!drag) return;
  const moved = drag.moved;
  drag = null;
  if (moved) return;
  const r = canvas.getBoundingClientRect();
  const px = e.clientX - r.left, py = e.clientY - r.top;
  const { x0, x1 } = viewX();
  const t = x0 + ((px - GUT) / (CW - GUT)) * (x1 - x0) - firstStart;
  const m = yv.lo + (CH - py) / (CH / (yv.hi - yv.lo));
  let best = null, bestD = 1.6;
  for (const n of arranged) {
    if (t < n.start - 0.05 || t > n.end + 0.05) continue;
    const d = Math.abs(n.midi - m);
    if (d < bestD) { bestD = d; best = n; }
  }
  if (best) {
    selected = best.i;
    audition(best.midi);
    setReadout(best.midi);
  } else selected = -1;
  updateSelBar();
});

/* ---------------- Bibliothèque ---------------- */

async function refreshLibrary() {
  try { library = await listTakes(); } catch { library = []; }
  const badge = $('libCount');
  badge.hidden = !library.length;
  badge.textContent = String(library.length);
}

function renderLibrary() {
  const ul = $('libList');
  ul.innerHTML = '';
  $('libEmpty').hidden = library.length > 0;
  for (const tk of library) {
    const li = document.createElement('li');
    if (take && tk.id === take.id) li.classList.add('current');
    const meta = document.createElement('div');
    meta.className = 'meta';
    const b = document.createElement('b');
    b.textContent = tk.name;
    const sm = document.createElement('small');
    const n = tk.raw.filter((x) => !x.deleted).length;
    sm.textContent = `${new Date(tk.created).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}, ${n} notes, ${tk.dur.toFixed(0)} s`;
    meta.append(b, sm);
    const open = btn('Ouvrir', async () => {
      stopPlay();
      take = tk;
      try { voice = await loadVoice(tk.id) || null; } catch { voice = null; }
      $('libDlg').close();
      openTake();
    });
    const ren = btn('Renommer', () => {
      const name = prompt('Nouveau nom', tk.name);
      if (name && name.trim()) { tk.name = name.trim().slice(0, 60); saveTake(tk).then(() => { refreshLibrary().then(renderLibrary); }); }
    });
    const del = btn('Suppr.', () => {
      if (!confirm(`Supprimer "${tk.name}" ?`)) return;
      deleteTake(tk.id).then(() => {
        if (take && take.id === tk.id) { take = null; voice = null; arranged = []; $('panel').hidden = true; $('hint').hidden = false; $('btnPlay').disabled = true; $('btnExport').disabled = true; $('keyLabel').textContent = ''; }
        return refreshLibrary();
      }).then(renderLibrary);
    });
    li.append(meta, open, ren, del);
    ul.appendChild(li);
  }
}

function btn(label, fn) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.addEventListener('click', fn);
  return b;
}

/* ---------------- Événements ---------------- */

$('btnRec').addEventListener('click', () => { if (rec) stopRec(); else startRec(); });
$('btnPlay').addEventListener('click', () => { if (play) { stopPlay(); setReadout(null); } else startPlay(); });

$('instrument').addEventListener('click', (e) => {
  const k = e.target.dataset && e.target.dataset.k;
  if (!k) return;
  S.instrument = k;
  savePrefs();
  for (const b of $('instrument').children) b.classList.toggle('active', b.dataset.k === k);
  const n = arranged.find((a) => a.i === selected) || arranged[0];
  audition(n ? n.midi : 60);
});

$('voice').addEventListener('change', (e) => { S.voice = e.target.checked; savePrefs(); if (play) startPlay(); });
$('strength').addEventListener('input', (e) => {
  take.settings.strength = Number(e.target.value) / 100;
  $('strengthOut').textContent = strengthLabel(take.settings.strength);
  rearrange();
});
$('tonic').addEventListener('change', (e) => { take.settings.tonic = Number(e.target.value); rearrange(); });
$('scale').addEventListener('change', (e) => { take.settings.scale = e.target.value; rearrange(); });
$('grid').addEventListener('change', (e) => { const v = e.target.value; take.settings.grid = v === 'auto' ? 'auto' : Number(v); rearrange(); });
$('bpm').addEventListener('change', (e) => {
  const v = Math.round(Number(e.target.value));
  take.settings.bpm = Math.min(240, Math.max(40, Number.isFinite(v) ? v : 100));
  e.target.value = take.settings.bpm;
  clearPhase();
  rearrange();
});
$('btnTempo').addEventListener('click', () => {
  const st = take.settings;
  st.bpm = st.metroBpm || Math.round(describeNotes(take.raw.filter((n) => !n.deleted)).bpm);
  $('bpm').value = st.bpm;
  clearPhase();
  rearrange();
  toast(`Tempo ${st.metroBpm ? 'du métronome' : 'estimé'} : ${st.bpm} BPM`);
});
document.querySelectorAll('[data-tempo]').forEach((b) => b.addEventListener('click', () => {
  const st = take.settings;
  st.bpm = Math.min(240, Math.max(30, Math.round(st.bpm * Number(b.dataset.tempo))));
  $('bpm').value = st.bpm;
  clearPhase();
  rearrange();
}));

/* Onglets du dock */
function setTab(name) {
  S.tab = name;
  document.querySelectorAll('[data-tab]').forEach((b) => { const on = b.dataset.tab === name; b.classList.toggle('active', on); b.setAttribute('aria-selected', String(on)); });
  document.querySelectorAll('[data-pane]').forEach((p) => p.classList.toggle('active', p.dataset.pane === name));
}
document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => { setTab(b.dataset.tab); savePrefs(); }));

/* Recalculer la grille : hypothèses tempo + phase classées par le moteur */
$('btnRegrid').addEventListener('click', () => {
  if (!take) return;
  const st = take.settings;
  if (Number.isFinite(st.origin)) { toast('Prise au métronome : la grille vient du clic.'); return; }
  hyps = gridHypotheses(take.raw, st);
  if (!hyps.length) { toast('Pas assez de notes pour trouver une grille.'); return; }
  applyHyp(0);
  const more = hyps.length - 1;
  toast(`Grille recalculée : ${st.bpm} BPM${more ? `, ${more} autre${more > 1 ? 's' : ''} possible${more > 1 ? 's' : ''}` : ''}`);
});
document.querySelectorAll('[data-down]').forEach((b) => b.addEventListener('click', () => {
  if (!take) return;
  take.settings.downbeat = Number(b.dataset.down);
  document.querySelectorAll('[data-down]').forEach((x) => x.classList.toggle('active', x === b));
  rearrange();
}));

/* Requantifier : force, tolérance et swing appliqués d'un coup */
['qStrength', 'qRange', 'swing'].forEach((id) => $(id).addEventListener('input', () => { quantLabels(); $('btnRequant').classList.add('dirty'); }));
$('btnRequant').addEventListener('click', () => {
  if (!take) return;
  const st = take.settings;
  st.qStrength = Number($('qStrength').value) / 100;
  st.qRange = Number($('qRange').value) / 100;
  st.swing = Number($('swing').value) / 100;
  if (st.grid === 0) { st.grid = 'auto'; $('grid').value = 'auto'; }
  $('btnRequant').classList.remove('dirty');
  rearrange();
  toast(`Requantifié : force ${pct(st.qStrength)}, tolérance ${pct(st.qRange)}, swing ${pct(st.swing)}`);
});

/* Métronome */
function syncMetro() {
  $('metroOn').checked = S.metro.on;
  $('metroBpm').value = S.metro.bpm;
  $('metroClick').checked = S.metro.click;
  $('btnMetro').classList.toggle('active', S.metro.on);
}
$('btnMetro').addEventListener('click', () => { syncMetro(); $('metroDlg').showModal(); });
$('metroOn').addEventListener('change', (e) => { S.metro.on = e.target.checked; savePrefs(); syncMetro(); });
$('metroClick').addEventListener('change', (e) => { S.metro.click = e.target.checked; savePrefs(); });
$('metroBpm').addEventListener('change', (e) => {
  const v = Math.round(Number(e.target.value));
  S.metro.bpm = Math.min(220, Math.max(40, Number.isFinite(v) ? v : 100));
  e.target.value = S.metro.bpm;
  savePrefs();
});
$('metroTest').addEventListener('click', async () => {
  await ensureCtx();
  const beat = 60 / S.metro.bpm;
  for (let k = 0; k < 4; k++) synth.click(ctx.currentTime + 0.05 + k * beat, k === 0);
});

/* Import d'un fichier audio */
$('btnImport').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  $('libDlg').close();
  stopPlay();
  try {
    await ensureCtx();
    toast('Analyse du fichier...');
    const dec = await ctx.decodeAudioData(await file.arrayBuffer());
    const RATE = 24000;
    const dur = Math.min(dec.duration, MAX_REC_S);
    if (dec.duration > MAX_REC_S) toast(`Fichier coupé à ${MAX_REC_S / 60} min`);
    const off = new OfflineAudioContext(1, Math.ceil(dur * RATE), RATE);
    const src = off.createBufferSource();
    src.buffer = dec;
    src.connect(off.destination);
    src.start();
    const out = await off.startRendering();
    const data = new Float32Array(out.getChannelData(0));
    const { feat } = analyzeVoice(data, RATE);
    buildTake({ feat, data, rate: RATE, metro: null, dur, name: file.name.replace(/\.[^.]+$/, '').slice(0, 60) });
  } catch {
    toast('Impossible de lire ce fichier audio.');
  }
});
document.querySelectorAll('[data-tr]').forEach((b) => b.addEventListener('click', () => {
  const st = take.settings;
  st.transpose = Math.max(-24, Math.min(24, st.transpose + Number(b.dataset.tr)));
  $('transpose').textContent = (st.transpose > 0 ? '+' : '') + st.transpose;
  rearrange();
}));
document.querySelectorAll('[data-sel]').forEach((b) => b.addEventListener('click', () => {
  const act = b.dataset.sel;
  const n = arranged.find((a) => a.i === selected);
  if (!n) return;
  const raw = take.raw[selected];
  if (act === 'del') { raw.deleted = true; selected = -1; }
  else if (act === 'close') selected = -1;
  else {
    raw.fixed = n.midi - take.settings.transpose + Number(act);
    audition(n.midi + Number(act));
  }
  rearrange();
}));

$('btnNames').addEventListener('click', () => {
  S.fr = !S.fr;
  savePrefs();
  $('btnNames').textContent = S.fr ? 'Do Ré Mi' : 'C D E';
  fillSelects();
  if (take) { syncControls(); rearrange(false); }
});

$('btnLibrary').addEventListener('click', async () => {
  await refreshLibrary();
  renderLibrary();
  $('libDlg').showModal();
});

$('btnExport').addEventListener('click', () => {
  if (!take) return;
  $('takeName').value = take.name;
  const file = new File([midiBytes()], fileBase() + '.mid', { type: 'audio/midi' });
  $('btnShare').hidden = !(navigator.canShare && navigator.canShare({ files: [file] }));
  $('btnWav').hidden = !(voice && voice.data && voice.data.length);
  const ok = driveConfigured();
  $('btnDrive').hidden = !ok;
  $('driveNote').hidden = !ok;
  $('driveNote').textContent = ok ? 'Le fichier va dans le dossier "Fredonne" de ton Drive.' : '';
  if (ok) preloadDrive().catch(() => {});
  $('exportDlg').showModal();
});
$('takeName').addEventListener('change', (e) => { take.name = e.target.value.trim().slice(0, 60) || take.name; debounceSave(); });

$('btnDownload').addEventListener('click', () => {
  const blob = new Blob([midiBytes()], { type: 'audio/midi' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileBase() + '.mid';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast('Fichier MIDI téléchargé');
});

$('btnWav').addEventListener('click', () => {
  if (!voice) return;
  const blob = new Blob([encodeWav(voice.data, voice.rate)], { type: 'audio/wav' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileBase() + '.wav';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast('Audio de la prise téléchargé');
});

$('btnShare').addEventListener('click', async () => {
  const file = new File([midiBytes()], fileBase() + '.mid', { type: 'audio/midi' });
  try { await navigator.share({ files: [file], title: take.name }); } catch (e) { if (e.name !== 'AbortError') toast('Partage impossible'); }
});

$('btnDrive').addEventListener('click', async () => {
  const b = $('btnDrive');
  b.disabled = true;
  $('driveNote').textContent = 'Envoi en cours...';
  try {
    const r = await uploadToDrive(midiBytes(), fileBase() + '.mid');
    $('driveNote').textContent = 'Envoyé dans Drive/Fredonne.';
    const link = r.webViewLink && /^https:\/\/drive\.google\.com\//.test(r.webViewLink) ? r.webViewLink : null;
    toast(link ? `Envoyé dans Drive. <a href="${link}" target="_blank" rel="noopener">Ouvrir</a>` : 'Envoyé dans Drive.', !!link);
  } catch (e) {
    $('driveNote').textContent = e.message || 'Échec de l\'envoi.';
  } finally {
    b.disabled = false;
  }
});

document.addEventListener('visibilitychange', () => { if (document.hidden && rec) stopRec(); });
window.addEventListener('resize', resize);
new ResizeObserver(resize).observe(canvas);

/* ---------------- Démarrage ---------------- */

$('btnNames').textContent = S.fr ? 'Do Ré Mi' : 'C D E';
// moteur Rust / WebAssembly ; repli automatique sur le moteur JS
loadEngine().then((e) => { document.documentElement.dataset.engine = e.name; $('engineTag').hidden = e.name !== 'rust'; });
setTab(S.tab);
fillSelects();
syncMetro();
refreshLibrary();
resize();
requestAnimationFrame(draw);
if (!navigator.mediaDevices || !window.AudioWorkletNode) {
  $('hint').innerHTML = '<p><b>Navigateur non compatible</b></p><p>Ouvre l\'app dans Safari (iOS 14.5+) ou Chrome récent, en HTTPS.</p>';
}
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// accès pour les tests de bout en bout
window.__fredonne = { engine, get take() { return take; }, get arranged() { return arranged; }, get recording() { return !!rec; } };
