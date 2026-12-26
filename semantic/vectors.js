// semantic/vectors.js — indice de vectores: un Int8Array grande (pagina i -> fila i).
// Se guarda en v3 (store 'chunks', ids 'emb:<k>') pasando por el codec (cifrado en la F4).
import { $t } from '../i18n.js';
import { DIMS, MODEL } from './params.js';
import { getMeta, getChunks, putChunksWithMeta } from '../v3/store.js';
import { encodeChunk, decodeChunk, isSealedChunk, CHUNK_FORMAT } from '../v3/codec.js';
import { sha256, toHex } from '../sec/crypto.js';

export const PER_CHUNK = 2000;

export function emptyIndex() { return { count: 0, vecs: new Int8Array(0) }; }

export function ensureCapacity(idx, n) {
  if (idx.vecs.length >= n * DIMS) return;
  const v = new Int8Array(Math.max(n, Math.ceil(idx.count * 1.25) + 1024) * DIMS);
  v.set(idx.vecs.subarray(0, idx.count * DIMS));
  idx.vecs = v;
}

export function setVector(idx, i, q) {
  ensureCapacity(idx, i + 1);
  idx.vecs.set(q, i * DIMS);
  if (i + 1 > idx.count) idx.count = i + 1;
}

// Similitud del vector q con todas las paginas indexadas. Devuelve Float32Array (coseno aprox.).
export function scoreAll(idx, q) {
  const n = idx.count, v = idx.vecs, out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0; const o = i * DIMS;
    for (let k = 0; k < DIMS; k++) s += v[o + k] * q[k];
    out[i] = s / 16129;
  }
  return out;
}

const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const fromB64 = (b) => Uint8Array.from(atob(b), c => c.charCodeAt(0));

// Huella del orden de páginas por bloque (FNV-1a de las URLs): los vectores van por índice de página, así que
// si algún día cambia el orden (p. ej. una base reconstruida), los bloques que no cuadren se descartan y se
// recalculan solos en vez de devolver páginas equivocadas en la búsqueda por significado.
function blockPrint(pages, start, end) {
  let h = 0x811c9dc5;
  for (let i = start; i < end; i++) {
    const u = pages[i].url;
    for (let k = 0; k < u.length; k++) { h ^= u.charCodeAt(k); h = Math.imul(h, 16777619); }
    h ^= 10; h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36) + ':' + (end - start);
}
export function orderPrints(pages, count) {
  const out = [];
  for (let k = 0; k * PER_CHUNK < count; k++) out.push(blockPrint(pages, k * PER_CHUNK, Math.min(count, (k + 1) * PER_CHUNK)));
  return out;
}

// ---------- manifiesto cifrado de los vectores (v0.10.1, M3) ----------
// Con el cifrado activo, cada guardado escribe también 'emb:m' (cifrado, AAD con su id):
//   { v: 1, ver, model, dims, count, perChunk, chunks: ['emb:0'…], prints, hashes: [hex SHA-256 del texto
//     base64 de cada bloque] }
// y la meta 'emb' (en claro) lleva ver (contador que sube en cada guardado), manifest: 'emb:m' y enc. Al cargar
// se comprueba que la meta en claro cuadra con el manifiesto y que cada bloque descifrado tiene su huella: así
// un 'emb:k' antiguo (de otro guardado) o una lista tocada se detectan. Error claro si no cuadra.
export const EMB_MANIFEST = 'emb:m';
const badEmb = (why) => Object.assign(new Error($t`El índice de significado no cuadra con su manifiesto cifrado (${why}): posible manipulación.`), { code: 'IH_BAD_MANIFEST' });
const chunkB64 = (idx, k) => {
  const start = k * PER_CHUNK, end = Math.min(idx.count, start + PER_CHUNK);
  return toB64(new Uint8Array(idx.vecs.buffer, start * DIMS, (end - start) * DIMS));
};

// pages: páginas actuales (para comprobar que los vectores siguen alineados). Sin huella guardada (índices
// antiguos) se aceptan tal cual y la huella se guarda en el siguiente saveIndex.
export async function loadIndex(pages = null) {
  const meta = await getMeta('emb');
  const idx = emptyIndex();
  if (!meta || meta.model !== MODEL || meta.dims !== DIMS) return idx;
  const ids = meta.manifest ? [...meta.chunks, meta.manifest] : meta.chunks;
  const raw = await getChunks(ids);
  let man = null;
  if (meta.manifest) {
    if (meta.manifest !== EMB_MANIFEST || meta.chunks.includes(EMB_MANIFEST)) throw badEmb($t('manifiesto fuera de sitio'));
    if (!isSealedChunk(raw[EMB_MANIFEST])) throw badEmb($t('manifiesto ausente o sin cifrar'));
    man = await decodeChunk(raw[EMB_MANIFEST], EMB_MANIFEST);
    if (!man || man.v !== 1 || man.ver !== meta.ver) throw badEmb($t`versión ${meta.ver} en la meta y ${man && man.ver} en el manifiesto`);
    if (man.count !== meta.count || man.model !== meta.model || man.dims !== meta.dims || man.perChunk !== meta.perChunk) throw badEmb($t('recuentos'));
    if (JSON.stringify(man.chunks) !== JSON.stringify(meta.chunks) || JSON.stringify(man.prints || null) !== JSON.stringify(meta.prints || null)) throw badEmb($t('lista de bloques o huellas de orden'));
    if (!Array.isArray(man.hashes) || man.hashes.length !== meta.chunks.length) throw badEmb($t('huellas'));
  } else if (meta.enc || meta.chunks.some((id) => isSealedChunk(raw[id]))) {
    throw badEmb($t('falta el manifiesto'));
  }
  ensureCapacity(idx, meta.count);
  for (let k = 0; k < meta.chunks.length; k++) {
    const id = meta.chunks[k];
    if (raw[id] == null) throw new Error($t`Falta el bloque ${id} del índice de significado`);
    const b = await decodeChunk(raw[id], id);
    if (man && toHex(await sha256(String(b))) !== man.hashes[k]) throw badEmb($t`el bloque ${id} no es el de este guardado`);
    idx.vecs.set(new Int8Array(fromB64(b).buffer), k * PER_CHUNK * DIMS);
  }
  idx.count = meta.count;
  if (pages && Array.isArray(meta.prints)) {
    let ok = 0;
    for (let k = 0; k < meta.prints.length; k++) {
      const start = k * PER_CHUNK, end = Math.min(meta.count, start + PER_CHUNK);
      if (end > pages.length || blockPrint(pages, start, end) !== meta.prints[k]) break;
      ok++;
    }
    if (ok < meta.prints.length) {
      idx.count = ok * PER_CHUNK;
      idx.realigned = meta.count - idx.count;
      console.warn(`[Infinite History] Vectores desalineados desde la página ${idx.count}: se descartan ${idx.realigned} y se recalcularán.`);
    }
  }
  return idx;
}

// Bloques (pasados por el codec, AAD = 'emb:<k>') y meta 'emb' para guardar desde fromCount, sin escribir
// nada. pages: páginas actuales, para la huella de orden 'prints'. La usan también la activación del cifrado y
// la rotación (keys: claves explícitas). Con el cifrado activo añade el manifiesto 'emb:m'.
export async function indexRecs(idx, fromCount = 0, pages = null, { keys = null } = {}) {
  const nChunks = Math.ceil(idx.count / PER_CHUNK);
  const recs = [];
  const enc = (obj, id) => encodeChunk(obj, id, { keys });
  for (let k = Math.floor(fromCount / PER_CHUNK); k < nChunks; k++) {
    const id = `emb:${k}`;
    recs.push({ id, data: await enc(chunkB64(idx, k), id) });
  }
  const prevMeta = await getMeta('emb');
  const ver = ((prevMeta && Number.isSafeInteger(prevMeta.ver)) ? prevMeta.ver : 0) + 1;
  const meta = { key: 'emb', model: MODEL, dims: DIMS, count: idx.count, perChunk: PER_CHUNK,
    chunks: Array.from({ length: nChunks }, (_, k) => `emb:${k}`), updatedAt: Date.now(),
    prints: pages ? orderPrints(pages, idx.count) : undefined, ver };
  const hashes = [];
  for (let k = 0; k < nChunks; k++) hashes.push(toHex(await sha256(chunkB64(idx, k))));
  const man = { v: 1, ver, model: MODEL, dims: DIMS, count: idx.count, perChunk: PER_CHUNK, chunks: meta.chunks,
    prints: meta.prints === undefined ? null : meta.prints, hashes };
  const m = await enc(man, EMB_MANIFEST);
  if (isSealedChunk(m)) { recs.push({ id: EMB_MANIFEST, data: m }); meta.manifest = EMB_MANIFEST; meta.enc = CHUNK_FORMAT; }
  return { recs, meta };
}

// Guarda solo los bloques que han cambiado desde fromCount (y el manifiesto, si va cifrado).
export async function saveIndex(idx, fromCount = 0, pages = null) {
  const { recs, meta } = await indexRecs(idx, fromCount, pages);
  await putChunksWithMeta(recs, meta);
}
