/* Bibliothèque de prises : IndexedDB (prises + voix enregistrée), tout reste sur l'appareil. */

const DB = 'fredonne';
let dbp = null;

function db() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('takes', { keyPath: 'id' });
      r.result.createObjectStore('voices');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}

function tx(store, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req && req.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

export const listTakes = () => tx('takes', 'readonly', (s) => s.getAll()).then((a) => (a || []).sort((x, y) => y.created - x.created));
export const saveTake = (take) => tx('takes', 'readwrite', (s) => s.put(take));
export const deleteTake = (id) => Promise.all([tx('takes', 'readwrite', (s) => s.delete(id)), tx('voices', 'readwrite', (s) => s.delete(id))]);
export const saveVoice = (id, voice) => tx('voices', 'readwrite', (s) => s.put(voice, id));
export const loadVoice = (id) => tx('voices', 'readonly', (s) => s.get(id));
