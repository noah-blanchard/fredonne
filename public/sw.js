/* Service worker : coquille de l'app en cache, fonctionne hors ligne (sauf Drive). */
const VERSION = 'fredonne-v3';
const SHELL = [
  './', 'index.html', 'css/styles.css', 'manifest.webmanifest',
  'js/app.js', 'js/notes.js', 'js/midi.js', 'js/synth.js', 'js/drive.js', 'js/store.js', 'js/pitch-worklet.js',
  'js/fft.js', 'js/pyin.js', 'js/transcribe.js', 'js/autotune.js', 'js/rhythm.js', 'js/pipeline.js', 'js/wav.js', 'js/engine.js',
  'wasm/fredonne_engine.wasm',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // config.js : toujours le réseau d'abord (identifiant OAuth injecté au déploiement)
  if (url.pathname.endsWith('/config.js')) {
    e.respondWith(fetch(req).catch(() => caches.match(req)));
    return;
  }
  // le reste : cache d'abord, mise à jour en arrière-plan
  e.respondWith(caches.open(VERSION).then(async (cache) => {
    const hit = await cache.match(req, { ignoreSearch: true });
    const net = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => hit);
    return hit || net;
  }));
});
