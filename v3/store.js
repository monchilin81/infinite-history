// v3/store.js — IndexedDB 'ih3': diario de solo anadir + instantanea por bloques.
import { $t } from '../i18n.js';
import {
  CODEC, CHUNK_FORMAT, encodeChunk, decodeChunk, sealRecord, openRecord, isSealedChunk, isSealedRecord, journalPolicy,
  getKeys, getWriteKeys, cryptoState, cryptoStateError, sealQuarantine,
} from './codec.js';
import { serialize, deserialize, applyJournal } from './model.js';

const DB = 'ih3', VER = 1;
const DAY = 86400000;
let dbp = null, dbFactory = null;

export function openV3() {
  // dbFactory: las pruebas de node cambian de IndexedDB falso; en el navegador siempre es el mismo.
  if (dbp && dbFactory === globalThis.indexedDB) return dbp;
  dbFactory = globalThis.indexedDB;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('journal')) db.createObjectStore('journal', { autoIncrement: true });
      if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { dbp = null; reject(req.error); };
  });
  return dbp;
}

const done = (tx) => new Promise((res, rej) => {
  tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error || new Error($t('Error en la transaccion')));
  tx.onabort = () => rej(tx.error || new Error($t('Transaccion abortada')));
});

// Lo usa el service worker en cada visita. No lee nada: solo anade.
export async function appendJournal(rec) {
  const sealed = await sealRecord(rec);
  const db = await openV3();
  const tx = db.transaction('journal', 'readwrite');
  tx.objectStore('journal').add(sealed);
  await done(tx);
}

// v0.11 (F5): varias visitas de una vez (las que la limpieza del historial de Brave añade antes de borrar). Se
// sellan todas antes de abrir la transacción y se escriben en UNA: o entran todas o ninguna. Devuelve sus claves.
export async function appendJournalMany(recs) {
  if (!recs.length) return [];
  const sealed = [];
  for (const r of recs) sealed.push(await sealRecord(r));
  const db = await openV3();
  const tx = db.transaction('journal', 'readwrite');
  const store = tx.objectStore('journal');
  const keys = new Array(sealed.length);
  sealed.forEach((s, i) => { const q = store.add(s); q.onsuccess = () => { keys[i] = q.result; }; });
  await done(tx);
  return keys;
}

// Abre los registros del diario uno a uno. Un registro que no se puede abrir (corrupto o, en la F4,
// sellado sin la extension desbloqueada) no impide abrir el resto: se cuenta y se marca.
//   rec = objeto -> registro valido;  rec = null y bad = true -> ilegible (NO se puede borrar);
//   rec = null y bad = false -> abierto pero no es un registro (basura sin datos: se puede borrar).
// upTo = ultima clave que se puede dar por integrada y borrar sin perder nada: la anterior al primer
// registro ilegible (o la ultima clave leida si no hay ilegibles).
// v0.10.1 (M1): tras migrar al cifrado, un registro EN CLARO con clave mayor que la de la migracion no se
// integra: cuenta como ilegible (plainAfter) hasta que quarantineJournal() lo aparta a la cuarentena.
async function openRows(rows, afterKey, policy = null) {
  let skipped = 0, invalid = 0, plainAfter = 0, upTo = afterKey, blocked = false;
  if (!policy && rows.length) policy = await journalPolicy();
  for (const r of rows) {
    r.bad = false;
    if (policy && policy.migrated && !isSealedRecord(r.raw) && !(policy.threshold !== null && r.key <= policy.threshold)) {
      r.rec = null; r.bad = true; r.plainAfter = true; skipped++; plainAfter++; blocked = true;
      continue;
    }
    try {
      const rec = await openRecord(r.raw);
      r.rec = (rec && typeof rec === 'object') ? rec : null;
      if (!r.rec) invalid++;
    } catch (e) {
      r.rec = null; r.bad = true; skipped++; blocked = true;
    }
    if (!blocked) upTo = r.key;
  }
  if (skipped) console.warn(`[Infinite History] diario v3: ${skipped} registro(s) ilegibles${plainAfter ? ` (${plainAfter} en claro tras activar el cifrado)` : ''}; se conservan sin integrar.`);
  if (invalid) console.warn(`[Infinite History] diario v3: ${invalid} registro(s) sin datos de visita; se ignoran.`);
  return { skipped, invalid, upTo, plainAfter };
}

function cursorAll(store, range, out) {
  const req = store.openCursor(range);
  req.onsuccess = () => { const c = req.result; if (!c) return; out.push({ key: c.key, raw: c.value }); c.continue(); };
}

const after = (k) => (k > 0 ? IDBKeyRange.lowerBound(k, true) : null);

// Devuelve los registros validos con clave > afterKey hasta el primer ilegible (sin incluirlo), para que
// quien calcule la clave hasta la que borrar con el ultimo devuelto (migrate.js) nunca borre un
// registro que no se ha podido leer. Ademas: .skipped, .invalid, .upTo y .heldBack (validos posteriores
// al primer ilegible que no se devuelven y se quedan en el diario).
export async function readJournal(afterKey = 0) {
  const db = await openV3();
  const rows = [];
  const tx = db.transaction('journal', 'readonly');
  cursorAll(tx.objectStore('journal'), after(afterKey), rows);
  await done(tx);
  const info = await openRows(rows, afterKey);
  const out = rows.filter(r => r.rec && r.key <= info.upTo);
  out.skipped = info.skipped; out.invalid = info.invalid; out.upTo = info.upTo; out.plainAfter = info.plainAfter;
  out.heldBack = rows.filter(r => r.rec && r.key > info.upTo).length;
  return out;
}

export async function getMeta(key) {
  const db = await openV3();
  return new Promise((resolve, reject) => {
    const req = db.transaction('meta', 'readonly').objectStore('meta').get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

// Lee instantanea, bloques y diario pendiente en UNA transaccion de lectura, para tener una vista
// coherente: antes se leian por separado y si otra pestana guardaba una instantanea entre medias se
// podian perder los bloques (ya borrados) o leer un diario que no correspondia a esa instantanea.
async function readState() {
  const db = await openV3();
  const st = { meta: null, raw: {}, rows: [] };
  const tx = db.transaction(['meta', 'chunks', 'journal'], 'readonly');
  const mr = tx.objectStore('meta').get('snapshot');
  mr.onsuccess = () => {
    const meta = st.meta = mr.result || null;
    if (!meta) return;
    const chunks = tx.objectStore('chunks');
    for (const id of meta.chunks) {
      const r = chunks.get(id);
      r.onsuccess = () => { st.raw[id] = r.result ? r.result.data : undefined; };
    }
    cursorAll(tx.objectStore('journal'), after(meta.journalUpTo || 0), st.rows);
  };
  await done(tx);
  return st;
}

async function decodeRequired(raw, id) {
  if (raw[id] === undefined) throw new Error($t`Falta el bloque ${id} de la instantanea`);
  return decodeChunk(raw[id], id);
}

// ---------- manifiesto cifrado de la instantanea (v0.10.1, M3) ----------
// Con el cifrado activo, saveSnapshot guarda ademas el bloque '<gen>:m' (cifrado, AAD con su id):
//   { v: 1, gen, pagesChunk, visitChunks: [ids], journalUpTo, counts: { pages, visits }, epochs }
// y la meta 'snapshot' (en claro) lleva manifest: '<gen>:m' y enc: 'aesgcm-v1'. Al cargar se comprueba que la
// meta en claro cuadra con el manifiesto (bloques quitados o añadidos, recuentos tocados, generacion cambiada)
// y que lo descifrado tiene esos recuentos. Si los bloques van cifrados y falta el manifiesto, error.
export const MANIFEST_V = 1;
const sameList = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
const badManifest = (why) => Object.assign(new Error($t`La instantánea no cuadra con su manifiesto cifrado (${why}): posible manipulación. No se carga nada.`), { code: 'IH_BAD_MANIFEST' });

async function checkManifest(meta, raw) {
  const sealed = meta.chunks.some((id) => isSealedChunk(raw[id]));
  if (!meta.manifest) {
    if (sealed || meta.enc) throw badManifest($t('falta el manifiesto'));
    return null;
  }
  if (!meta.chunks.includes(meta.manifest) || meta.manifest !== `${String(meta.pagesChunk).split(':')[0]}:m`) throw badManifest($t('manifiesto fuera de la lista'));
  if (!isSealedChunk(raw[meta.manifest])) throw badManifest($t('manifiesto sin cifrar'));
  const man = await decodeRequired(raw, meta.manifest);
  if (!man || man.v !== MANIFEST_V) throw badManifest($t('versión del manifiesto'));
  if (man.gen !== meta.gen) throw badManifest($t`generación ${meta.gen} en la meta y ${man.gen} en el manifiesto`);
  if (man.pagesChunk !== meta.pagesChunk || !sameList(man.visitChunks, meta.visitChunks)) throw badManifest($t('lista de bloques'));
  const want = [man.pagesChunk, ...man.visitChunks, meta.manifest];
  if (!sameList([...meta.chunks].sort(), [...want].sort())) throw badManifest($t('lista de bloques'));
  if (man.journalUpTo !== meta.journalUpTo) throw badManifest($t('clave del diario'));
  if (!meta.counts || man.counts.pages !== meta.counts.pages || man.counts.visits !== meta.counts.visits) throw badManifest($t('recuentos'));
  if (JSON.stringify(man.epochs || []) !== JSON.stringify(meta.epochs || [])) throw badManifest('epochs');
  for (const id of meta.chunks) {
    if (typeof raw[id] === 'string') throw Object.assign(new Error($t`Bloque en claro (${id}) en una instantánea cifrada: se rechaza.`), { code: 'IH_PLAIN_AFTER_MIGRATION' });
    if (!isSealedChunk(raw[id])) throw badManifest($t`bloque ${id} ausente o con formato desconocido`);
  }
  return man;
}

// Carga instantanea + diario pendiente en memoria.
// pending = registros del diario pendientes; lastKey = ultima clave leida; upTo = clave hasta la que
// se puede borrar sin perder registros ilegibles; skipped/invalid = registros ilegibles/sin datos.
// Regla unica en toda la extension: el diario se integra en orden de clave y SOLO hasta antes del primer
// registro ilegible (los posteriores esperan). Asi el indice de cada pagina nueva es siempre el mismo
// aqui, en la cache de busqueda (search/cache.js, via readJournal) y en los vectores de significado.
// maxKey (opcional): no integrar registros con clave mayor (lo usa la compactacion para seguir a la cache).
export async function loadModel({ maxKey = Infinity } = {}) {
  const { meta, raw, rows } = await readState();
  if (!meta) return { model: null, meta: null, pending: 0 };
  const man = await checkManifest(meta, raw);
  const pages = await decodeRequired(raw, meta.pagesChunk);
  const visitChunks = [];
  for (const id of meta.visitChunks) visitChunks.push(await decodeRequired(raw, id));
  if (man) {
    const nv = visitChunks.reduce((s, c) => s + c.length, 0);
    if (pages.length !== man.counts.pages || nv !== man.counts.visits) throw badManifest($t`descifradas ${pages.length} páginas y ${nv} visitas`);
  }
  const model = deserialize({ pages, visitChunks, epochs: meta.epochs });
  const info = await openRows(rows, meta.journalUpTo || 0);
  const upTo = Math.min(info.upTo, maxKey);
  const use = rows.filter(r => r.rec && r.key <= upTo);
  applyJournal(model, use.map(r => r.rec));
  const lastKey = rows.length ? rows[rows.length - 1].key : (meta.journalUpTo || 0);
  const heldBack = rows.filter(r => r.rec && r.key > upTo).length;
  return { model, meta, pending: use.length, lastKey, upTo, skipped: info.skipped, invalid: info.invalid, plainAfter: info.plainAfter, heldBack };
}

// Escribe una instantanea nueva y borra el diario ya incluido. Todo en una transaccion: si algo falla,
// no cambia nada (ni bloques, ni meta, ni diario).
// expectGen (opcional): solo guarda si la instantanea actual es esa gen (si otra pestana guardo
// entretanto, aborta con err.code = 'IH3_CONFLICT' sin tocar nada).
// keys (opcional): cifrar con estas claves en vez de las de la sesion (rotacion de la clave).
// extra (opcional, lo usan la activacion del cifrado y la rotacion para que todo vaya en UNA transaccion):
//   objeto o funcion async (gen) => objeto, con
//   { chunks: [{ id, data }] a escribir, metas: [objetos meta] a escribir, deleteMeta: [claves de meta a borrar],
//     prune: true -> borra todo bloque que no sea de la instantanea nueva ni de extra.chunks (p. ej. la cache
//     de busqueda y restos en claro),
//     expectCrypto: { createdAt, keyGen } -> aborta si la meta 'crypto' ya no es esa (otra pestana la cambio) }
export async function saveSnapshot(model, journalUpTo, { expectGen, extra = null, keys = null } = {}) {
  const s = serialize(model);
  // gen estrictamente mayor que la anterior: con dos guardados en el mismo ms los ids de los bloques
  // coincidian y el borrado de los viejos se llevaba los nuevos.
  const prev = await getMeta('snapshot');
  const gen = Math.max(Date.now(), prev ? prev.gen + 1 : 0);
  const enc = (obj, id) => encodeChunk(obj, id, { keys });
  const recs = [{ id: `${gen}:p`, data: await enc(s.pages, `${gen}:p`) }];
  const visitIds = [];
  for (let k = 0; k < s.visitChunks.length; k++) {
    const id = `${gen}:v:${k}`;
    visitIds.push(id);
    recs.push({ id, data: await enc(s.visitChunks[k], id) });
  }
  const counts = { pages: s.pages.length, visits: model.visits.length };
  const meta = {
    key: 'snapshot', v: 3, codec: CODEC, gen, createdAt: Date.now(),
    pagesChunk: `${gen}:p`, visitChunks: visitIds, chunks: null,
    journalUpTo, epochs: s.epochs, counts
  };
  const sealed = isSealedChunk(recs[0].data);
  if (sealed) {
    const mid = `${gen}:m`;
    const man = { v: MANIFEST_V, gen, pagesChunk: meta.pagesChunk, visitChunks: visitIds, journalUpTo, counts, epochs: s.epochs };
    recs.push({ id: mid, data: await enc(man, mid) });
    meta.manifest = mid; meta.enc = CHUNK_FORMAT;
  }
  meta.chunks = recs.map(r => r.id);
  const ex = typeof extra === 'function' ? await extra(gen) : extra;
  const db = await openV3();
  const tx = db.transaction(['chunks', 'meta', 'journal'], 'readwrite');
  let conflict = null;
  const fin = new Promise((res, rej) => {
    tx.oncomplete = () => res();
    tx.onerror = () => rej(conflict || tx.error || new Error($t('Error en la transaccion')));
    tx.onabort = () => rej(conflict || tx.error || new Error($t('Transaccion abortada')));
  });
  // La instantanea anterior se lee DENTRO de la transaccion: asi se borran los bloques de la que
  // realmente se sustituye (antes, si otra pestana guardaba entre medias, sus bloques quedaban huerfanos).
  const mstore = tx.objectStore('meta');
  const write = (old) => {
    if (expectGen !== undefined && (old ? old.gen : null) !== expectGen) {
      conflict = Object.assign(new Error($t('Otra pestana ha guardado una instantanea a la vez')), { code: 'IH3_CONFLICT' });
      tx.abort();
      return;
    }
    if (old && old.gen >= gen) {
      // Con manifiesto la gen va dentro del bloque cifrado: no se puede cambiar aqui; se aborta (otra pestana).
      if (sealed) { conflict = Object.assign(new Error($t('Otra pestana ha guardado una instantanea a la vez')), { code: 'IH3_CONFLICT' }); tx.abort(); return; }
      meta.gen = old.gen + 1;                           // solo como orden; los ids ya son unicos
    }
    const chunks = tx.objectStore('chunks');
    for (const r of recs) chunks.put(r);
    mstore.put(meta);
    const keep = new Set(meta.chunks);
    if (old) for (const id of old.chunks) if (!keep.has(id)) chunks.delete(id);
    if (journalUpTo > 0) tx.objectStore('journal').delete(IDBKeyRange.upperBound(journalUpTo));
    if (ex) {
      for (const r of ex.chunks || []) { chunks.put(r); keep.add(r.id); }
      for (const m of ex.metas || []) mstore.put(m);
      for (const k of ex.deleteMeta || []) mstore.delete(k);
      if (ex.prune) {
        const cur = chunks.openCursor();
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c) return;
          if (!keep.has(c.key)) chunks.delete(c.key);
          c.continue();
        };
      }
    }
  };
  const g = mstore.get('snapshot');
  g.onsuccess = () => {
    const old = g.result || null;
    if (!ex || !ex.expectCrypto) return write(old);
    const gc = mstore.get('crypto');
    gc.onsuccess = () => {
      const cur = gc.result;
      if (!cur || cur.createdAt !== ex.expectCrypto.createdAt || (cur.keyGen || 0) !== (ex.expectCrypto.keyGen || 0)) {
        conflict = new Error($t('La configuración de cifrado ha cambiado entretanto (¿otra pestaña?). No se ha tocado nada.'));
        tx.abort();
        return;
      }
      write(old);
    };
  };
  await fin;
  return meta;
}

// ---------- rastros de cifrado (para detectar que falta la meta 'crypto') ----------
// Lectura barata, en una transaccion: meta 'snapshot' con manifest/enc, 'emb' o 'sidx' con enc, entradas de la
// cuarentena y primer registro del diario sellado. Devuelve una lista de textos (vacia = sin rastros).
// v0.10.2 (N3): ademas mira el FORMATO REAL de los bloques: el de paginas de la instantanea, el primer 'emb:*' y,
// si no hay meta de instantanea, el primer bloque que haya. Asi, para que parezca «sin cifrar» hay que destruir
// el texto cifrado, no basta con editar las metas en claro. El resultado se recuerda mientras no cambien esas
// metas (el bloque de paginas puede pesar varios MB y el service worker lo pregunta en cada visita).
let probeCache = null;            // { key, sealed }
export async function traceInfo() {
  const db = await openV3();
  const out = [];
  let snap = null, emb = null;
  const tx = db.transaction(['meta', 'journal'], 'readonly');
  const ms = tx.objectStore('meta');
  const gs = ms.get('snapshot');
  gs.onsuccess = () => { snap = gs.result || null; if (snap && (snap.manifest || snap.enc)) out.push($t('instantánea cifrada')); };
  const ge = ms.get('emb');
  ge.onsuccess = () => { emb = ge.result || null; if (emb && (emb.manifest || emb.enc)) out.push($t('vectores cifrados')); };
  const gx = ms.get('sidx');
  gx.onsuccess = () => { const m = gx.result; if (m && m.enc) out.push($t('caché cifrada')); };
  const gq = ms.openCursor(IDBKeyRange.bound('q:', 'q:\uffff'));
  gq.onsuccess = () => { if (gq.result) out.push($t('cuarentena')); };
  const gj = tx.objectStore('journal').openCursor();
  gj.onsuccess = () => { const c = gj.result; if (c && isSealedRecord(c.value)) out.push($t('diario sellado')); };
  await done(tx);
  const firstEmb = emb && Array.isArray(emb.chunks) ? emb.chunks[0] : null;
  const key = JSON.stringify([snap && snap.gen, snap && snap.pagesChunk, firstEmb, emb && emb.updatedAt, emb && emb.ver]);
  let sealed;
  if (probeCache && probeCache.key === key && probeCache.db === db) sealed = probeCache.sealed;
  else {
    sealed = false;
    const ptx = db.transaction('chunks', 'readonly');
    const cs = ptx.objectStore('chunks');
    const look = (r) => { r.onsuccess = () => { const v = r.result; if (v && isSealedChunk(v.data)) sealed = true; }; };
    if (snap && snap.pagesChunk) look(cs.get(snap.pagesChunk));
    if (firstEmb) look(cs.get(firstEmb));
    if (!snap) { const c = cs.openCursor(); c.onsuccess = () => { const r = c.result; if (r && isSealedChunk(r.value && r.value.data)) sealed = true; }; }
    await done(ptx);
    probeCache = { key, sealed, db };
  }
  if (sealed) out.push($t('bloques cifrados'));
  return out;
}

// Cambia la meta 'crypto' en una transaccion solo si sigue siendo la misma configuracion (createdAt + keyGen).
// fn(cur) devuelve la meta nueva. Lanza si cambio entretanto.
export async function putCryptoMetaIf(id, fn) {
  const db = await openV3();
  const tx = db.transaction('meta', 'readwrite');
  const ms = tx.objectStore('meta');
  let problem = null;
  const g = ms.get('crypto');
  g.onsuccess = () => {
    const cur = g.result;
    if (!cur || cur.createdAt !== id.createdAt || (cur.keyGen || 0) !== (id.keyGen || 0)) { problem = new Error($t('La configuración de cifrado ha cambiado entretanto. No se ha tocado nada.')); tx.abort(); return; }
    ms.put(fn(cur));
  };
  await new Promise((res, rej) => {
    tx.oncomplete = () => res();
    tx.onabort = () => rej(problem || tx.error || new Error($t('Transaccion abortada')));
    tx.onerror = () => {};
  });
}

// Para el service worker: texto del problema si el cifrado esta en un estado en el que no se puede guardar
// nada (falta la configuracion o es antigua); null si todo va bien.
export async function cryptoAlert() {
  const st = await cryptoState({ fresh: true });
  return (st.state === 'missing' || st.state === 'stale' || st.state === 'tampered') ? cryptoStateError(st).message : null;
}

// ---------- cuarentena del diario (v0.10.1, M1 y M8) ----------
// Registros del diario que no se deben integrar ni pueden bloquear para siempre la integracion y la compactacion
// se apartan al store 'meta' con clave 'q:<clave del diario>' (nunca se borran):
//   { key: 'q:<k>', v: 1, jkey: k, reason, at, firstBadAt,
//     raw:  registro sellado 'ecies-v1' TAL CUAL   (reason 'unreadable': ilegible con la extension desbloqueada
//                                                   durante mas de 7 dias)
//     box:  { iv, d } = AES-GCM(DEK, JSON del registro), AAD 'ih/quarantine/v1|q:<k>'
//                                                  (reason 'plain-after-migration': registro en claro escrito
//                                                   despues de cifrar el historial; se cifra al apartarlo) }
// Meta 'jwatch' = { key: 'jwatch', seen: { '<k>': primera vez que se vio ilegible estando desbloqueado } }.
// Con la extension BLOQUEADA no se aparta nada (los sellados solo esperan).
export const QUARANTINE_AFTER_MS = 7 * DAY;
const QRANGE = () => IDBKeyRange.bound('q:', 'q:\uffff');

export async function listQuarantine() {
  const db = await openV3();
  const out = [];
  const tx = db.transaction('meta', 'readonly');
  const r = tx.objectStore('meta').openCursor(QRANGE());
  r.onsuccess = () => { const c = r.result; if (!c) return; out.push(c.value); c.continue(); };
  await done(tx);
  return out;
}

const withLock = async (fn, locked) => {
  const locks = typeof navigator !== 'undefined' && navigator.locks;
  if (locked || !locks || typeof locks.request !== 'function') return fn();
  return locks.request('ih3-snapshot', { ifAvailable: true }, (l) => (l ? fn() : { moved: 0, reason: $t('Otra pestaña está guardando') }));
};

export async function quarantineJournal({ now = Date.now(), graceMs = QUARANTINE_AFTER_MS, locked = false } = {}) {
  return withLock(async () => {
    let keys = await getKeys();
    if (!keys) return { moved: 0, watching: 0, reason: $t('bloqueado: no se aparta nada') };
    try { keys = await getWriteKeys(); } catch (e) { return { moved: 0, watching: 0, reason: e.message }; }
    const policy = await journalPolicy();
    if (policy.state !== 'ok') return { moved: 0, watching: 0, reason: $t('cifrado no configurado') };
    const db = await openV3();
    const rows = [];
    let watch = {};
    const tx = db.transaction(['journal', 'meta'], 'readonly');
    cursorAll(tx.objectStore('journal'), null, rows);
    const gw = tx.objectStore('meta').get('jwatch');
    gw.onsuccess = () => { watch = (gw.result && gw.result.seen) || {}; };
    await done(tx);
    const move = [], seen = {};
    for (const r of rows) {
      const k = String(r.key);
      if (!isSealedRecord(r.raw)) {
        if (policy.migrated && !(policy.threshold !== null && r.key <= policy.threshold)) {
          const qid = 'q:' + k;
          const box = await sealQuarantine(keys, r.raw, qid);
          move.push({ key: qid, v: 1, jkey: r.key, reason: 'plain-after-migration', at: now, firstBadAt: now, box });
        }
        continue;
      }
      try { await openRecord(r.raw, { keys }); continue; } catch { /* ilegible con la clave correcta */ }
      const first = Number(watch[k]) || now;
      if (now - first >= graceMs) move.push({ key: 'q:' + k, v: 1, jkey: r.key, reason: 'unreadable', at: now, firstBadAt: first, raw: r.raw });
      else seen[k] = first;
    }
    const changedWatch = JSON.stringify(seen) !== JSON.stringify(watch);
    if (!move.length && !changedWatch) return { moved: 0, watching: Object.keys(seen).length };
    const wtx = db.transaction(['journal', 'meta'], 'readwrite');
    const js = wtx.objectStore('journal'), ms = wtx.objectStore('meta');
    let moved = 0;
    for (const q of move) {
      const g = js.get(q.jkey);
      g.onsuccess = () => { if (g.result === undefined) return; ms.put(q); js.delete(q.jkey); moved++; };
    }
    if (Object.keys(seen).length) ms.put({ key: 'jwatch', seen }); else ms.delete('jwatch');
    await done(wtx);
    if (moved) console.warn(`[Infinite History] diario v3: ${moved} registro(s) apartados a la cuarentena.`);
    return { moved, watching: Object.keys(seen).length };
  }, locked);
}

// Compactacion del diario: integra el diario pendiente en una instantanea nueva y lo borra, para que
// loadModel() no tenga que aplicar un diario cada vez mas largo. Pensada para la pagina completa.
//
// Seguridad frente al service worker (que sigue anadiendo visitas mientras tanto):
//  - El diario se lee en la misma transaccion de lectura que la instantanea (readState) y se apunta la
//    ultima clave leida (upTo). Las claves del diario son autoIncrement: crecen siempre y no se
//    reutilizan aunque se borren registros, y las transacciones de escritura sobre 'journal' se
//    ejecutan en orden, asi que toda visita que no vimos en esa lectura tiene clave > upTo.
//  - saveSnapshot borra solo IDBKeyRange.upperBound(upTo) y guarda meta.journalUpTo = upTo: lo que
//    llegue despues de la lectura (aunque se confirme antes del guardado) se queda en el diario y la
//    proxima carga lo aplica encima de la instantanea nueva.
//  - Si hay registros ilegibles, upTo se queda justo antes del primero: nunca se borra lo que no se ha
//    podido leer. Los validos posteriores se vuelven a aplicar en la proxima carga (es idempotente:
//    upsertVisit no duplica la misma pagina y ms).
// Dos pestanas a la vez: navigator.locks con ifAvailable (la segunda no espera: lo dice y sale). Sin
// Web Locks, saveSnapshot se hace con expectGen: si otra guardo antes, aborta sin tocar nada.
// Fallo a mitad: todo el guardado es una sola transaccion; si aborta, queda todo como estaba.
//
// Devuelve { compacted, records, pages, visits, ms, reason } (+ skipped, invalid, gen si aplica).
// maxKey: compactar solo hasta esa clave del diario (p. ej. hasta donde llega la cache de busqueda, para que
// siga valiendo). after(prevGen, newMeta): se ejecuta DENTRO del candado justo despues de guardar.
export async function compactIfNeeded({ minRecords = 500, maxAgeMs = 7 * DAY, force = false, maxKey = Infinity, after = null, locked = false } = {}) {
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const t0 = now();
  const res = (compacted, reason, extra = {}) =>
    ({ compacted, records: 0, pages: 0, visits: 0, ms: Math.round(now() - t0), reason, ...extra });

  const run = async () => {
    try {
      // Antes de nada, lo que deba ir a la cuarentena (solo desbloqueado; nunca borra nada).
      try { await quarantineJournal({ locked: true }); } catch (e) { console.warn('[Infinite History] cuarentena:', e); }
      const chk = await pendingInfo();
      if (!chk.meta) return res(false, $t('No hay instantanea v3 todavia (falta construir la v3)'));
      if (!chk.count) return res(false, $t('Diario vacio: no hace falta compactar'));
      const age = Math.max(0, Date.now() - chk.oldest), days = (age / DAY).toFixed(1);
      let why = null;
      if (force) why = $t('forzada');
      else if (chk.count >= minRecords) why = $t`${chk.count} registros pendientes (>= ${minRecords})`;
      else if (age >= maxAgeMs) why = $t`el registro pendiente mas antiguo tiene ${days} dias`;
      if (!why) return res(false, $t`No hace falta: ${chk.count} registros pendientes, el mas antiguo de hace ${days} dias`);

      const { model, meta, upTo, skipped, invalid } = await loadModel({ maxKey });
      if (!model) return res(false, $t('No hay instantanea v3 todavia (falta construir la v3)'));
      const from = meta.journalUpTo || 0;
      if (upTo <= from) return res(false, skipped ? $t`Hay ${skipped} registro(s) ilegibles al principio del diario: no se compacta para no perderlos` : $t('Nada que compactar hasta la clave pedida'), { skipped, invalid });
      // Comprobacion defensiva: las paginas solo se anaden al final (los vectores 'emb' van por indice).
      const oldPages = meta.counts ? meta.counts.pages : 0, oldVisits = meta.counts ? meta.counts.visits : 0;
      if (model.pages.length < oldPages || model.visits.length < oldVisits)
        return res(false, $t`Abortada: el modelo cargado tiene menos paginas (${model.pages.length} < ${oldPages}) o visitas (${model.visits.length} < ${oldVisits}) que la instantanea`);
      const records = await countRange(from, upTo);
      const saved = await saveSnapshot(model, upTo, { expectGen: meta.gen });
      let afterResult;
      if (after) { try { afterResult = await after(meta.gen, saved); } catch (e) { afterResult = { error: String(e && e.message || e) }; } }
      return res(true, why, { records, pages: saved.counts.pages, visits: saved.counts.visits, skipped, invalid, prevGen: meta.gen, gen: saved.gen, afterResult });
    } catch (e) {
      if (e && e.code === 'IH3_CONFLICT') return res(false, $t('Otra pestana ha compactado a la vez; no se ha tocado nada'));
      return res(false, 'Error: ' + (e && e.message ? e.message : e), { error: e });
    }
  };

  const locks = typeof navigator !== 'undefined' && navigator.locks;
  if (locked || !locks || typeof locks.request !== 'function') return run();   // locked: quien llama ya lo tiene
  return locks.request('ih3-snapshot', { ifAvailable: true },   // mismo candado que la importacion
    (lock) => (lock ? run() : res(false, $t('Otra pestana esta compactando'))));
}

// Comprobacion barata: cuantos registros hay pendientes y la fecha del mas antiguo (sin cargar el modelo).
async function pendingInfo() {
  const db = await openV3();
  const st = { meta: null, count: 0, first: undefined };
  const tx = db.transaction(['meta', 'journal'], 'readonly');
  const mr = tx.objectStore('meta').get('snapshot');
  mr.onsuccess = () => {
    st.meta = mr.result || null;
    if (!st.meta) return;
    const store = tx.objectStore('journal'), range = after(st.meta.journalUpTo || 0);
    const cr = store.count(range);
    cr.onsuccess = () => { st.count = cr.result; };
    const c = store.openCursor(range);
    c.onsuccess = () => { if (c.result) st.first = c.result.value; };
  };
  await done(tx);
  // Fecha del mas antiguo: la de la visita si se puede abrir el registro; si no (sellado), la de la instantanea.
  st.oldest = st.meta ? st.meta.createdAt : Date.now();
  if (st.first !== undefined) {
    try { const r = await openRecord(st.first); if (r && Number.isFinite(r.t)) st.oldest = r.t; } catch (e) { /* se usa createdAt */ }
  }
  return st;
}

// Registros del diario con clave en (from, upTo].
async function countRange(from, upTo) {
  const db = await openV3();
  const tx = db.transaction('journal', 'readonly');
  const r = tx.objectStore('journal').count(IDBKeyRange.bound(from, upTo, true, false));
  let n = 0;
  r.onsuccess = () => { n = r.result; };
  await done(tx);
  return n;
}

// Utilidades genericas (indice de vectores y futuros indices).
export async function getChunks(ids) {
  const db = await openV3();
  return new Promise((resolve, reject) => {
    const store = db.transaction('chunks', 'readonly').objectStore('chunks');
    const res = {};
    let left = ids.length;
    if (!left) return resolve(res);
    for (const id of ids) {
      const r = store.get(id);
      r.onsuccess = () => { res[id] = r.result && r.result.data; if (--left === 0) resolve(res); };
      r.onerror = () => reject(r.error);
    }
  });
}

export async function putChunksWithMeta(recs, meta) {
  const db = await openV3();
  const tx = db.transaction(['chunks', 'meta'], 'readwrite');
  const chunks = tx.objectStore('chunks');
  for (const r of recs) chunks.put(r);
  tx.objectStore('meta').put(meta);
  await done(tx);
}
