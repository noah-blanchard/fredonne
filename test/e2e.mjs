// E2E headless : DOM jsdom + Web Audio simulé, le vrai worklet tourne sur un fredonnement synthétique.
import 'fake-indexeddb/auto';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ROOT = process.argv[2] || new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const html = readFileSync(ROOT + '/public/index.html', 'utf8').replace(/<script[^>]*><\/script>/g, '');
const dom = new JSDOM(html, { url: 'https://fredonne.example/', pretendToBeVisual: true });
const w = dom.window;
const errors = [];
w.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
process.on('unhandledRejection', (e) => errors.push('unhandled: ' + (e && e.stack || e)));

// --- worklet réel ---
const SR = 48000;
const wctx = { sampleRate: SR }; wctx.globalThis = wctx; vm.createContext(wctx);
vm.runInContext(readFileSync(ROOT + '/public/js/pitch-worklet.js', 'utf8'), wctx);
const midiToFreq = (m) => 440 * Math.pow(2, (m - 69) / 12);
const MEL = [48, 50, 52, 48, 48, 50, 52, 48, 52, 53, 55];
function hum() {
  const x = new Float32Array(Math.ceil(6 * SR)); let t = 0.3, ph = 0, s = 1;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (const m of MEL) {
    const f = midiToFreq(m), len = Math.floor(0.4 * SR), st = Math.floor(t * SR);
    for (let i = 0; i < len; i++) { const tt = i / SR; ph += 2 * Math.PI * f / SR; const env = Math.min(1, tt / 0.03) * Math.min(1, (0.4 - tt) / 0.04); let v = 0; for (let k = 1; k <= 8; k++) v += Math.sin(k * ph) / Math.pow(k, 1.6); x[st + i] += 0.2 * env * v; }
    t += 0.45;
  }
  for (let i = 0; i < x.length; i++) x[i] += 0.01 * (rnd() * 2 - 1);
  return x;
}

// --- Web Audio simulé ---
const P = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, setTargetAtTime() {} });
let started = 0, stoppedAll = 0;
class N { constructor() { this.gain = P(); this.frequency = P(); this.Q = P(); this.detune = P(); this.threshold = P(); this.ratio = P(); this.type = ''; } connect(n) { return n; } disconnect() {} start() { started++; } stop() { if (this.onended) setTimeout(() => this.onended(), 0); } }
class Ctx {
  constructor() { this.sampleRate = SR; this.state = 'running'; this.t0 = Date.now(); this.destination = new N(); this.audioWorklet = { addModule: async () => {} }; }
  get currentTime() { return (Date.now() - this.t0) / 1000; }
  async resume() {}
  createGain() { return new N(); } createBiquadFilter() { return new N(); } createOscillator() { return new N(); }
  createBufferSource() { return new N(); } createDynamicsCompressor() { return new N(); } createMediaStreamSource() { return new N(); }
  createBuffer(ch, len, sr) { const d = new Float32Array(len); return { sampleRate: sr, length: len, getChannelData: () => d, copyToChannel: (src) => d.set(src) }; }
}
class AWN extends N {
  constructor(ctx, name) {
    super();
    if (name !== 'fredonne-pitch') throw new Error('mauvais processeur ' + name);
    this.port = { onmessage: null, postMessage: (m) => { if (m.type === 'stop') this.stopped = true; } };
    const proc = new wctx.FredonneMPM.FredonneProcessor({});
    proc.frames = Math.round(ctx.currentTime * SR); // même horloge que le contexte audio
    proc.port = { postMessage: (m) => { if (!this.stopped && this.port.onmessage) this.port.onmessage({ data: m }); } };
    const x = hum();
    setTimeout(() => { for (let i = 0; i < x.length; i += 128) proc.process([[x.subarray(i, i + 128)]]); }, 20);
  }
}
w.AudioContext = Ctx; w.AudioWorkletNode = AWN;
Object.defineProperty(w.navigator, 'mediaDevices', { value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } });
w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: (o, k) => (k in o ? o[k] : () => {}), set: (o, k, v) => { o[k] = v; return true; } });
w.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, width: 360, height: 280 });
w.HTMLElement.prototype.setPointerCapture = () => {};
w.ResizeObserver = class { observe() {} };
if (!w.HTMLDialogElement.prototype.showModal) { w.HTMLDialogElement.prototype.showModal = function () { this.open = true; }; w.HTMLDialogElement.prototype.close = function () { this.open = false; }; }
let lastBlob = null;
globalThis.URL.createObjectURL = w.URL.createObjectURL = (b) => { lastBlob = b; return 'blob:x'; }; globalThis.URL.revokeObjectURL = w.URL.revokeObjectURL = () => {};
w.HTMLAnchorElement.prototype.click = function () { this.clickedDownload = this.download; };
w.FREDONNE_CONFIG = { googleClientId: '' };

for (const k of ['window', 'document', 'localStorage', 'HTMLElement', 'Option', 'requestAnimationFrame', 'ResizeObserver', 'AudioWorkletNode', 'getComputedStyle']) {
  globalThis[k] = k === 'window' ? w : (typeof w[k] === 'function' && !/^[A-Z]/.test(k) ? w[k].bind(w) : w[k]);
}
Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
globalThis.isSecureContext = true; w.isSecureContext = true;
globalThis.location = w.location;
globalThis.prompt = () => null; globalThis.confirm = () => true;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (id) => w.document.getElementById(id);
const check = (cond, msg) => { console.log((cond ? 'OK   ' : 'FAIL ') + msg); if (!cond) process.exitCode = 1; };
const click = (el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
const change = (el, v) => { el.value = v; el.dispatchEvent(new w.Event('change', { bubbles: true })); };

// le moteur WebAssembly est lu sur le disque (import.meta.url pointe vers file://)
{
  const { readFile } = await import('node:fs/promises');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    const s = String(u);
    if (s.startsWith('file://')) return new Response(await readFile(new URL(s)), { headers: { 'content-type': 'application/wasm' } });
    return realFetch(u, o);
  };
}
await import(ROOT + '/public/js/app.js');
const app = w.__fredonne;
check(!!app, 'app démarrée');
await sleep(150);
check(app.engine.name === 'rust', `moteur ${app.engine.name}${app.engine.error ? ' : ' + app.engine.error : ''}`);
check($('btnPlay').disabled && $('btnExport').disabled, 'lecture et export désactivés avant enregistrement');

click($('btnRec'));
await sleep(400);
check(app.recording, 'enregistrement en cours');
check($('btnRec').classList.contains('on'), 'bouton en mode stop');
await sleep(200);
click($('btnRec'));
await sleep(100);
check(!app.recording, 'enregistrement arrêté');
const take = app.take;
check(!!take, 'prise créée');
check(take.v === 2, 'prise analysée par la chaîne v2');
check(JSON.stringify(app.arranged.map((n) => n.midi)) === JSON.stringify(MEL), 'notes transcrites = Frère Jacques ' + JSON.stringify(app.arranged.map((n) => n.midi)));
check(!$('panel').hidden && !$('btnPlay').disabled && !$('btnExport').disabled, 'panneau et boutons actifs');
check(/Do majeur/.test($('keyLabel').textContent), 'tonalité détectée : ' + $('keyLabel').textContent);
check(Math.abs(take.settings.bpm - 133.3) < 4 || Math.abs(take.settings.bpm - 66.7) < 2, 'tempo estimé ' + take.settings.bpm + ' (attendu 133)');
check($('grid').value === 'auto', 'grille auto par défaut');
{
  const b0 = 60 / take.settings.bpm;
  check(app.arranged.every((n) => Math.abs(n.start / (b0 / 4) - Math.round(n.start / (b0 / 4))) < 1e-6), 'grille auto : attaques sur la grille');
  const iois = app.arranged.slice(1).map((n, i) => +((n.start - app.arranged[i].start) / b0).toFixed(3));
  check(iois.every((x) => x === iois[0]), 'grille auto : notes régulières ' + JSON.stringify(iois));
}
const bpm0 = take.settings.bpm;
click(document.querySelector('[data-tempo="0.5"]'));
check(take.settings.bpm === Math.round(bpm0 / 2), 'tempo ÷2 : ' + take.settings.bpm);
click(document.querySelector('[data-tempo="2"]'));
check(Math.abs(take.settings.bpm - bpm0) <= 1, 'tempo ×2 : ' + take.settings.bpm);

change($('grid'), '0.5');
const beat = 60 / take.settings.bpm;
check(app.arranged.every((n) => Math.abs(n.start / (beat / 2) - Math.round(n.start / (beat / 2))) < 1e-6), 'quantification à la croche');
change($('grid'), '0');

// v3 : onglets, recalcul de grille, requantification
click(document.querySelector('[data-tab="quantif"]'));
check(document.querySelector('[data-pane="quantif"]').classList.contains('active') && !document.querySelector('[data-pane="son"]').classList.contains('active'), 'onglet Quantif affiché seul');
click($('btnRegrid'));
check($('gridHyp').children.length >= 1, `recalcul de grille : ${$('gridHyp').children.length} hypothèses`);
check(Math.abs(take.settings.bpm - 133.3) < 4 || Math.abs(take.settings.bpm - 66.7) < 2 || Math.abs(take.settings.bpm - 266.7) < 8, 'grille recalculée cohérente ' + take.settings.bpm);
const rawU = app.arranged.map((n) => n.start);
const qs = $('qStrength'); qs.value = '0'; qs.dispatchEvent(new w.Event('input'));
check($('btnRequant').classList.contains('dirty'), 'requantifier signalé à appliquer');
click($('btnRequant'));
check(take.settings.qStrength === 0 && !$('btnRequant').classList.contains('dirty'), 'requantification force 0 appliquée');
const moved = app.arranged.some((n, k) => Math.abs(n.start - rawU[k]) > 1e-4);
check(moved, 'force 0 : notes rendues à leur jeu');
qs.value = '100'; qs.dispatchEvent(new w.Event('input')); click($('btnRequant'));
check(take.settings.qStrength === 1, 'requantification 100 %');

for (const b of $('instrument').children) { click(b); await sleep(5); }
check($('instrument').querySelector('.active').dataset.k === 'sawtooth', 'sélection d\'instrument');
click($('instrument').children[0]);
$('voice').checked = true; $('voice').dispatchEvent(new w.Event('change'));
const before = started;
click($('btnPlay'));
await sleep(100);
check(started - before >= MEL.length, `préécoute lancée (${started - before} sources)`);
check($('btnPlay').classList.contains('playing'), 'bouton lecture en mode stop');
click($('btnPlay'));
check(!$('btnPlay').classList.contains('playing'), 'lecture arrêtée');

document.querySelector('[data-tr="12"]').dispatchEvent(new w.MouseEvent('click'));
check(app.arranged[0].midi === 60, 'transposition +8ve');
document.querySelector('[data-tr="-12"]').dispatchEvent(new w.MouseEvent('click'));

$('strength').value = '100'; $('strength').dispatchEvent(new w.Event('input'));
check(app.arranged.length === MEL.length && take.settings.strength === 1, 'auto-tune 100 % sans perte');
$('strength').value = '0'; $('strength').dispatchEvent(new w.Event('input'));
check(JSON.stringify(app.arranged.map((n) => n.midi)) === JSON.stringify(MEL), 'auto-tune off : mêmes notes');

click($('btnExport'));
check($('exportDlg').open, 'feuille d\'export ouverte');
check($('btnDrive').hidden, 'bouton Drive caché sans identifiant Google');
click($('btnDownload'));
check(lastBlob && lastBlob.type === 'audio/midi', 'fichier .mid généré');
const { decodeMidi } = await import(ROOT + '/public/js/midi.js');
const bytes = new Uint8Array(await lastBlob.arrayBuffer());
const d = decodeMidi(bytes);
check(JSON.stringify(d.notes.map((n) => n.midi)) === JSON.stringify(MEL), 'MIDI décodé = mélodie');
check(!$('btnWav').hidden, 'export audio proposé');
click($('btnWav'));
check(lastBlob && lastBlob.type === 'audio/wav' && lastBlob.size > 44 + 2 * 24000, 'fichier .wav généré (' + (lastBlob && lastBlob.size) + ' octets)');

w.FREDONNE_CONFIG.googleClientId = '1234-abc.apps.googleusercontent.com';
$('exportDlg').close();
click($('btnExport'));
check(!$('btnDrive').hidden, 'bouton Drive visible avec identifiant Google');
$('exportDlg').close();

await sleep(600);
click($('btnLibrary'));
await sleep(200);
check($('libList').children.length === 1, 'prise dans la bibliothèque');
click($('btnNames'));
check($('btnNames').textContent === 'C D E', 'bascule notation anglaise');
$('libDlg').close();

// prise avec métronome : décompte, origine de grille connue
click($('btnMetro'));
check($('metroDlg').open, 'réglages du métronome ouverts');
$('metroOn').checked = true; $('metroOn').dispatchEvent(new w.Event('change'));
change($('metroBpm'), '133');
$('metroDlg').close();
const clicksBefore = started;
click($('btnRec'));
await sleep(2300);
click($('btnRec'));
await sleep(150);
const t2 = app.take;
check(t2 && t2 !== take && Number.isFinite(t2.settings.origin) && t2.settings.metroBpm === 133, 'prise métronome : origine ' + (t2 && t2.settings.origin && t2.settings.origin.toFixed(3)));
check(started - clicksBefore >= 4, 'clics du décompte joués (' + (started - clicksBefore) + ')');
check(app.arranged.length === MEL.length && t2.settings.bpm === 133, 'prise métronome : ' + app.arranged.length + ' notes à ' + t2.settings.bpm + ' BPM');

await sleep(100);
check(errors.length === 0, 'aucune erreur JS ' + errors.join(' | '));
process.exit(process.exitCode || 0);
