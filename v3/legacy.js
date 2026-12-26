// v3/legacy.js — la base antigua v2 ('infinite_history', en claro). Tras activar el cifrado se borra y NO se
// debe volver a abrir: indexedDB.open('infinite_history') la crearía de nuevo (vacía).
import { $t } from '../i18n.js';
export const LEGACY_DB = 'infinite_history';
// Marca en chrome.storage.local (la misma que mira db.js): la v2 se borró y no se vuelve a abrir.
export const LEGACY_RETIRED_KEY = 'ih.v2Deleted';

// ¿Existe la base v2? Se mira con indexedDB.databases(), que no abre nada.
// Devuelve true/false, o null si el navegador no permite saberlo.
export async function legacyDbExists() {
  if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') return null;
  const list = await indexedDB.databases();
  return list.some((d) => d && d.name === LEGACY_DB);
}

// ¿Se borró ya (marca en chrome.storage.local)? Entonces no se vuelve a abrir.
export async function legacyRetired() {
  try {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return false;
    return !!(await chrome.storage.local.get(LEGACY_RETIRED_KEY))[LEGACY_RETIRED_KEY];
  } catch { return false; }
}

// Lee TODAS las entradas de la base v2 SOLO para leer y la cierra. No la crea: si no existe (o se borró y está
// la marca 'ih.v2Deleted'), devuelve null. Si el navegador no sabe listar bases, se abre sin versión y, si
// resulta que no existía (se iba a crear), se aborta la creación.
export async function readLegacyEntries() {
  if (await legacyRetired()) return null;
  const exists = await legacyDbExists();
  if (exists === false) return null;
  return new Promise((resolve, reject) => {
    let created = false;
    const req = indexedDB.open(LEGACY_DB);
    req.onupgradeneeded = () => { created = true; try { req.transaction.abort(); } catch { /* nada */ } };
    req.onerror = () => (created ? resolve(null) : reject(req.error || new Error($t('No se pudo abrir la base antigua'))));
    req.onsuccess = () => {
      const db = req.result;
      const close = () => { try { if (db.close) db.close(); } catch { /* nada */ } };
      db.onversionchange = close;                         // si otra página la quiere borrar, no se bloquea
      if (created) { close(); return resolve(null); }
      if (!db.objectStoreNames.contains('visits')) { close(); return resolve([]); }
      const out = [];
      const tx = db.transaction('visits', 'readonly');
      const cur = tx.objectStore('visits').openCursor();
      cur.onsuccess = () => { const c = cur.result; if (!c) return; out.push(c.value); c.continue(); };
      tx.oncomplete = () => { close(); resolve(out); };
      tx.onerror = () => { close(); reject(tx.error || new Error($t('No se pudo leer la base antigua'))); };
      tx.onabort = () => { close(); reject(tx.error || new Error($t('Lectura de la base antigua abortada'))); };
    };
  });
}
