/*
 * Export Google Drive : Google Identity Services (jeton OAuth côté navigateur)
 * + Drive API v3, portée drive.file (l'app ne voit que les fichiers qu'elle crée).
 * L'identifiant client OAuth vient de config.js, généré au démarrage du conteneur
 * depuis la variable d'environnement GOOGLE_CLIENT_ID.
 */

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_NAME = 'Fredonne';
const FOLDER_KEY = 'fredonne.driveFolder';

const clientId = () => (window.FREDONNE_CONFIG && window.FREDONNE_CONFIG.googleClientId) || '';
export const driveConfigured = () => /^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId());

let gisPromise = null;
let token = null;
let tokenExp = 0;

export function preloadDrive() {
  if (!driveConfigured() || gisPromise) return gisPromise;
  gisPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { gisPromise = null; reject(new Error('Impossible de charger la connexion Google')); };
    document.head.appendChild(s);
  });
  return gisPromise;
}

async function getToken() {
  if (token && Date.now() < tokenExp - 60000) return token;
  await preloadDrive();
  return new Promise((resolve, reject) => {
    const tc = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId(),
      scope: SCOPE,
      callback: (r) => {
        if (r.error) return reject(new Error(r.error_description || r.error));
        token = r.access_token;
        tokenExp = Date.now() + (Number(r.expires_in) || 3600) * 1000;
        resolve(token);
      },
      error_callback: (e) => reject(new Error(e && e.type === 'popup_closed' ? 'Connexion Google annulée' : (e && e.message) || 'Connexion Google impossible')),
    });
    tc.requestAccessToken({ prompt: '' });
  });
}

async function api(url, opts = {}) {
  const t = await getToken();
  const res = await fetch(url, { ...opts, headers: { Authorization: `Bearer ${t}`, ...(opts.headers || {}) } });
  if (res.status === 401) { token = null; }
  if (!res.ok) {
    const err = new Error(`Drive ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function folderId() {
  const cached = localStorage.getItem(FOLDER_KEY);
  if (cached) return cached;
  const q = encodeURIComponent(`name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  const found = await api(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&spaces=drive`);
  let id = found.files && found.files[0] && found.files[0].id;
  if (!id) {
    const made = await api('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    });
    id = made.id;
  }
  localStorage.setItem(FOLDER_KEY, id);
  return id;
}

/** Envoie le fichier dans Drive/Fredonne. Retourne { id, name, webViewLink }. */
export async function uploadToDrive(bytes, filename, mime = 'audio/midi') {
  if (!driveConfigured()) throw new Error('Google Drive n\'est pas configuré sur ce serveur');
  const send = async () => {
    const parent = await folderId();
    const boundary = 'fredonne' + Math.random().toString(36).slice(2);
    const meta = { name: filename, mimeType: mime, parents: [parent] };
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
      `--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`,
      bytes,
      `\r\n--${boundary}--`,
    ]);
    return api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
  };
  try {
    return await send();
  } catch (e) {
    // dossier supprimé ou jeton expiré : on réessaie une fois
    if (e.status === 404 || e.status === 401) {
      localStorage.removeItem(FOLDER_KEY);
      return send();
    }
    throw e;
  }
}
