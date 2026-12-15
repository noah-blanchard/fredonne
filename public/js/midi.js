/*
 * Écriture d'un fichier MIDI standard (SMF format 0, une piste, canal 1).
 * notes : [{ start (s), end (s), midi, vel }], tempo constant.
 */

function vlq(n) {
  const bytes = [n & 0x7f];
  n >>>= 7;
  while (n > 0) { bytes.unshift((n & 0x7f) | 0x80); n >>>= 7; }
  return bytes;
}

const ascii = (s) => Array.from(new TextEncoder().encode(s));

export function encodeMidi(notes, { bpm = 100, ppq = 480, program = 0, name = 'Fredonne' } = {}) {
  const tick = (sec) => Math.max(0, Math.round((sec * bpm / 60) * ppq));
  const ev = [];
  for (const n of notes) {
    const a = tick(n.start);
    let b = tick(n.end);
    if (b <= a) b = a + 1;
    const vel = Math.max(1, Math.min(127, Math.round(n.vel ?? 90)));
    ev.push({ t: a, order: 1, data: [0x90, n.midi & 0x7f, vel] });
    ev.push({ t: b, order: 0, data: [0x80, n.midi & 0x7f, 0x40] });
  }
  ev.sort((x, y) => x.t - y.t || x.order - y.order);

  const usPerQ = Math.round(60000000 / bpm);
  const nameBytes = ascii(name).slice(0, 120);
  const trk = [
    0x00, 0xff, 0x03, ...vlq(nameBytes.length), ...nameBytes,
    0x00, 0xff, 0x51, 0x03, (usPerQ >> 16) & 0xff, (usPerQ >> 8) & 0xff, usPerQ & 0xff,
    0x00, 0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08,
    0x00, 0xc0, program & 0x7f,
  ];
  let last = 0;
  for (const e of ev) {
    trk.push(...vlq(e.t - last), ...e.data);
    last = e.t;
  }
  trk.push(0x00, 0xff, 0x2f, 0x00);

  const len = trk.length;
  const out = new Uint8Array(14 + 8 + len);
  out.set([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, (ppq >> 8) & 0xff, ppq & 0xff], 0);
  out.set([0x4d, 0x54, 0x72, 0x6b, (len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff], 14);
  out.set(trk, 22);
  return out;
}

/** Lecture minimale (tests et ré-import) : renvoie { ppq, bpm, notes:[{tick, dur, midi, vel}] }. */
export function decodeMidi(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const rd32 = (o) => ((u[o] << 24) | (u[o + 1] << 16) | (u[o + 2] << 8) | u[o + 3]) >>> 0;
  if (String.fromCharCode(...u.slice(0, 4)) !== 'MThd') throw new Error('pas un fichier MIDI');
  const ppq = (u[12] << 8) | u[13];
  let o = 14;
  if (String.fromCharCode(...u.slice(o, o + 4)) !== 'MTrk') throw new Error('piste manquante');
  const end = o + 8 + rd32(o + 4);
  o += 8;
  let t = 0, bpm = 120, status = 0;
  const open = new Map();
  const notes = [];
  const readV = () => { let v = 0, b; do { b = u[o++]; v = (v << 7) | (b & 0x7f); } while (b & 0x80); return v; };
  while (o < end) {
    t += readV();
    let st = u[o];
    if (st & 0x80) { o++; status = st; } else st = status;
    if (st === 0xff) {
      const type = u[o++]; const l = readV();
      if (type === 0x51) bpm = 60000000 / ((u[o] << 16) | (u[o + 1] << 8) | u[o + 2]);
      o += l;
      if (type === 0x2f) break;
    } else if ((st & 0xf0) === 0x90 || (st & 0xf0) === 0x80) {
      const key = u[o++], vel = u[o++];
      if ((st & 0xf0) === 0x90 && vel > 0) open.set(key, { tick: t, vel });
      else if (open.has(key)) { const s = open.get(key); notes.push({ tick: s.tick, dur: t - s.tick, midi: key, vel: s.vel }); open.delete(key); }
    } else if ((st & 0xf0) === 0xc0 || (st & 0xf0) === 0xd0) o += 1;
    else o += 2;
  }
  notes.sort((a, b) => a.tick - b.tick);
  return { ppq, bpm, notes };
}
