// sec/scrub.js — quita los restos sin cifrar de antes de activar el cifrado.
//
// Al cifrar, IndexedDB sustituye los datos en claro, pero LevelDB (los archivos de debajo) conserva los valores
// viejos hasta que reorganiza sus archivos, y con un historial pequeño eso puede tardar meses: quien copiara la
// carpeta del perfil podría leerlos. Aquí se fuerza esa reorganización: se escriben 128 MB al azar en una base
// aparte (no toca la del historial) y se borra. Medido en Chrome 151: con 48 MB a veces no basta; con 64 o más, sí.
// Tarda menos de un segundo; el espacio se libera solo, como tarde al reiniciar el navegador.
export const SCRUBBED_KEY = 'ih.scrubbedAt';
export const SCRUB_DB = 'ih3-relleno';
const VALUE = 32000;                 // por debajo de 64 KB: por encima, IndexedDB lo guarda en un archivo aparte
const PER_TX = 32, TXS = 128;        // 128 transacciones de ~1 MB

const drop = () => new Promise((ok, no) => {
  const r = indexedDB.deleteDatabase(SCRUB_DB);
  r.onsuccess = () => ok(); r.onerror = () => no(r.error); r.onblocked = () => no(new Error('scrub: base ocupada'));
});

async function fill() {
  await drop();                      // por si una limpieza anterior se quedó a medias
  const db = await new Promise((ok, no) => {
    const r = indexedDB.open(SCRUB_DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('x');
    r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
  });
  try {
    for (let i = 0; i < TXS; i++) {
      await new Promise((ok, no) => {
        const tx = db.transaction('x', 'readwrite'), st = tx.objectStore('x');
        for (let k = 0; k < PER_TX; k++) st.put(crypto.getRandomValues(new Uint8Array(VALUE)), i * PER_TX + k);
        tx.oncomplete = () => ok(); tx.onerror = tx.onabort = () => no(tx.error);
      });
    }
  } finally { db.close(); await drop(); }
}

// Una sola vez por instalación. Devuelve true si se ha hecho ahora. Si falla (disco lleno…), lanza y se reintenta
// la próxima vez que se desbloquee.
export async function scrubLeftovers(local) {
  const locks = typeof navigator !== 'undefined' && navigator.locks;
  if (!locks || !local || (await local.get(SCRUBBED_KEY))[SCRUBBED_KEY]) return false;
  return locks.request('ih3-scrub', { ifAvailable: true }, async (lock) => {
    if (!lock) return false;         // lo está haciendo otra pestaña
    await fill();
    await local.set({ [SCRUBBED_KEY]: Date.now() });
    return true;
  });
}
