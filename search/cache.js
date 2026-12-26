// search/cache.js — caché del índice de búsqueda, para que el buscador esté listo al abrirlo sin cargar
// el modelo completo ni recalcular el índice (que con decenas de miles de páginas tarda casi un segundo).
//
// Qué se guarda: lo que search() necesita y nada más (tabla de páginas url/título/last/n, vocabulario y
// postings, hay/hayN, host, gkey, untitled/isSearch, visitas por página off/times). Los arreglos numéricos
// van en base64 (typed arrays) y las cadenas como listas JSON: así leerla es casi solo JSON.parse.
// frec depende de la hora: se recalcula al cargar.
//
// Validez (meta 'sidx'): gen = instantánea de la que sale y upTo = última clave del diario incluida.
// Vale si gen coincide con la instantánea actual; el diario posterior a upTo se aplica encima
// (applyJournalToIndex), con el mismo resultado que reconstruir el índice desde el modelo.
//
// Las funciones puras (serializeIndex, deserializeIndex, applyJournalToIndex) se prueban en node
// (tools/test-cache.mjs); la parte de IndexedDB (openSearchCache, saveSearchCache, followCompaction) es fina.
import { $t } from '../i18n.js';
import { pageEntry, frecOf, stem } from './engine.js';
import { CODEC, CHUNK_FORMAT, encodeChunk, decodeChunk, isSealedChunk } from '../v3/codec.js';
import { openV3, getMeta, getChunks, readJournal } from '../v3/store.js';

export const SIDX_FORMAT = 1;

// ---------- base64 de typed arrays (nativo si el navegador lo tiene) ----------
function toB64(view) {
  const u8 = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  if (typeof u8.toBase64 === 'function') return u8.toBase64();
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(b, Type) {
  let u8;
  if (typeof Uint8Array.fromBase64 === 'function') u8 = Uint8Array.fromBase64(b);
  else { const s = atob(b); u8 = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i); }
  if (u8.byteOffset || u8.byteLength !== u8.buffer.byteLength) u8 = u8.slice();
  return Type === Uint8Array ? u8 : new Type(u8.buffer, 0, u8.byteLength / Type.BYTES_PER_ELEMENT);
}

// ---------- serializar / deserializar ----------
// Devuelve varias partes (una por bloque) para que ningún registro de IndexedDB sea enorme.
export function serializeIndex(idx) {
  const { N, pages, postings } = idx;
  const url = new Array(N), title = new Array(N), last = new Float64Array(N), n = new Float64Array(N);
  for (let i = 0; i < N; i++) { const p = pages[i]; url[i] = p.url; title[i] = p.title || ''; last[i] = p.last; n[i] = p.n; }
  const hostIx = new Map(), hosts = [], hid = new Int32Array(N);
  for (let i = 0; i < N; i++) {
    let k = hostIx.get(idx.host[i]);
    if (k === undefined) { k = hosts.length; hosts.push(idx.host[i]); hostIx.set(idx.host[i], k); }
    hid[i] = k;
  }
  const plen = new Int32Array(postings.length); let tot = 0;
  for (let k = 0; k < postings.length; k++) { plen[k] = postings[k].length; tot += plen[k]; }
  const post = new Int32Array(tot);
  for (let k = 0, o = 0; k < postings.length; k++) { post.set(postings[k], o); o += plen[k]; }
  return [
    { v: SIDX_FORMAT, N, last: toB64(last), n: toB64(n), hosts, hid: toB64(hid), untitled: toB64(idx.untitled),
      isSearch: toB64(idx.isSearch), vocab: idx.vocab, plen: toB64(plen), post: toB64(post),
      off: toB64(idx.off), times: toB64(idx.times) },
    { url, title },
    { hay: idx.hay },
    { hayN: idx.hayN, gkey: idx.gkey },
  ];
}

export function deserializeIndex(parts, now = Date.now()) {
  const t0 = Date.now();
  const o = Object.assign({}, ...parts);
  if (o.v !== SIDX_FORMAT) throw new Error($t('Formato de caché de búsqueda desconocido'));
  const N = o.N;
  const last = fromB64(o.last, Float64Array), n = fromB64(o.n, Float64Array);
  const pages = new Array(N);
  for (let i = 0; i < N; i++) pages[i] = { url: o.url[i], title: o.title[i], last: last[i], n: n[i] };
  const hid = fromB64(o.hid, Int32Array), host = new Array(N);
  for (let i = 0; i < N; i++) host[i] = o.hosts[hid[i]];
  const plen = fromB64(o.plen, Int32Array), post = fromB64(o.post, Int32Array);
  const postings = new Array(plen.length);
  for (let k = 0, p = 0; k < plen.length; k++) { postings[k] = post.subarray(p, p + plen[k]); p += plen[k]; }
  return {
    model: null, pages, N, vocab: o.vocab, vstem: o.vocab.map(stem), postings, hay: o.hay, hayN: o.hayN, host,
    gkey: o.gkey, untitled: fromB64(o.untitled, Uint8Array), isSearch: fromB64(o.isSearch, Uint8Array),
    off: fromB64(o.off, Int32Array), times: fromB64(o.times, Float64Array), frec: frecOf(pages, now),
    buildMs: Date.now() - t0,
  };
}

// ---------- aplicar el diario encima del índice ----------
// Mismas reglas que v3/model.js (upsertVisit): una visita es nueva si la página no tiene otra en el mismo
// ms redondeado; el título se actualiza si el registro trae uno; las páginas nuevas van al final (mismo
// índice de página que en el modelo). El resultado es idéntico a buildSearchIndex() con el modelo al día,
// incluido el orden del vocabulario (que decide los empates).
export function applyJournalToIndex(idx, records, now = Date.now()) {
  const pages = idx.pages, N0 = idx.N;
  if (!idx.urlIx) { idx.urlIx = new Map(); for (let i = 0; i < N0; i++) if (!idx.urlIx.has(pages[i].url)) idx.urlIx.set(pages[i].url, i); }
  const ix = idx.urlIx;
  const extra = new Map();        // página -> tiempos de visitas nuevas
  const before = new Map();       // página ya indexada -> título antes del diario
  let added = 0;
  for (const r of records) {
    if (!r || !r.url || !Number.isFinite(r.t)) continue;
    let i = ix.get(r.url);
    if (i === undefined) { i = pages.length; pages.push({ url: r.url, title: r.title || '', last: 0, n: 0 }); ix.set(r.url, i); }
    else if (r.title) { if (i < N0 && !before.has(i)) before.set(i, pages[i].title); pages[i].title = r.title; }
    const p = pages[i], ex = extra.get(i);
    if (!hasVisit(idx, i < N0 ? i : -1, ex, r.t)) { if (ex) ex.push(r.t); else extra.set(i, [r.t]); p.n += 1; added++; }
    if (r.t > p.last) p.last = r.t;
  }
  const N = pages.length;
  const retitled = [];
  for (const [i, old] of before) if (pages[i].title !== old) retitled.push(i);
  if (retitled.length) retitle(idx, retitled.sort((a, b) => a - b), before);
  if (N > N0) appendPages(idx, N0, N);
  if (added) rebuildTimes(idx, N0, N, extra, added);
  idx.N = N;
  idx.frec = frecOf(pages, now);
  return { added, newPages: N - N0, retitled: retitled.length };
}

// ¿Tiene ya la página i una visita en el mismo ms redondeado? (times está ordenado dentro de cada página)
function hasVisit(idx, i, ex, t) {
  const r = Math.round(t);
  if (ex) for (const x of ex) if (Math.round(x) === r) return true;
  if (i < 0) return false;
  let lo = idx.off[i], hi = idx.off[i + 1];
  while (lo < hi) { const m = (lo + hi) >> 1; if (idx.times[m] < r - 0.5) lo = m + 1; else hi = m; }
  for (let j = lo; j < idx.off[i + 1] && idx.times[j] < r + 1; j++) if (Math.round(idx.times[j]) === r) return true;
  return false;
}

function rebuildTimes(idx, N0, N, extra, added) {
  const off = new Int32Array(N + 1), times = new Float64Array(idx.times.length + added);
  let w = 0;
  for (let i = 0; i < N; i++) {
    off[i] = w;
    if (i < N0) { const a = idx.off[i], b = idx.off[i + 1]; times.set(idx.times.subarray(a, b), w); w += b - a; }
    const ex = extra.get(i);
    if (ex) {
      const start = off[i];
      for (const t of ex) times[w++] = t;
      times.subarray(start, w).sort();
    }
  }
  off[N] = w;
  idx.off = off; idx.times = times;
}

function setEntry(idx, i, e) {
  idx.host[i] = e.host; idx.gkey[i] = e.gkey; idx.hay[i] = e.hay; idx.hayN[i] = e.hayN;
  idx.untitled[i] = e.untitled; idx.isSearch[i] = e.isSearch;
}

// Páginas nuevas (índices N0..N-1): sus palabras van al final de cada posting y las palabras nuevas al
// final del vocabulario, en el orden en que aparecen. Es justo lo que haría buildSearchIndex.
function appendPages(idx, N0, N) {
  const grow = (a) => { const b = new Uint8Array(N); b.set(a.subarray(0, N0)); return b; };
  idx.untitled = grow(idx.untitled); idx.isSearch = grow(idx.isSearch);
  const pos = new Map(); idx.vocab.forEach((w, k) => pos.set(w, k));
  const add = new Map();          // palabra -> códigos nuevos (en orden de primera aparición)
  for (let i = N0; i < N; i++) {
    const e = pageEntry(idx.pages[i]);
    setEntry(idx, i, e);
    for (let k = 0; k < e.words.length; k++) {
      const w = e.words[k], a = add.get(w);
      if (a) a.push(i * 2 + e.inTitle[k]); else add.set(w, [i * 2 + e.inTitle[k]]);
    }
  }
  for (const [w, codes] of add) {
    const k = pos.get(w);
    if (k === undefined) { idx.vocab.push(w); idx.vstem.push(stem(w)); idx.postings.push(Int32Array.from(codes)); continue; }
    const old = idx.postings[k], a = new Int32Array(old.length + codes.length);
    a.set(old); a.set(codes, old.length); idx.postings[k] = a;
  }
}

// Páginas ya indexadas cuyo título ha cambiado. Se rehacen los postings de las palabras afectadas y se
// recolocan en el vocabulario. El vocabulario de buildSearchIndex está ordenado por (primera página que
// tiene la palabra, puesto de la palabra en esa página): las palabras no afectadas mantienen su clave y su
// orden, y las afectadas se insertan donde les toca.
function retitle(idx, list, before) {
  const { pages } = idx;
  const pos = new Map(); idx.vocab.forEach((w, k) => pos.set(w, k));
  const words = new Map();                    // página -> Map palabra -> puesto (con el título actual)
  const wordsOf = (p) => {
    let m = words.get(p);
    if (!m) { m = new Map(); pageEntry(pages[p]).words.forEach((w, r) => m.set(w, r)); words.set(p, m); }
    return m;
  };
  const touched = new Map();                  // palabra -> códigos (array editable)
  const get = (w) => {
    let a = touched.get(w);
    if (!a) { const k = pos.get(w); a = k === undefined ? [] : Array.from(idx.postings[k]); touched.set(w, a); }
    return a;
  };
  for (const i of list) {
    const old = pageEntry({ url: pages[i].url, title: before.get(i) });
    const now = pageEntry(pages[i]);
    setEntry(idx, i, now);
    const m = new Map(); now.words.forEach((w, r) => m.set(w, r)); words.set(i, m);
    for (const w of old.words) { const a = get(w), k = a.findIndex((c) => (c >> 1) === i); if (k >= 0) a.splice(k, 1); }
    for (let k = 0; k < now.words.length; k++) get(now.words[k]).push(i * 2 + now.inTitle[k]);
  }
  const keyOf = (w, first) => { const p = first >> 1, r = wordsOf(p).get(w); return [p, r === undefined ? Infinity : r]; };
  const cmp = (a, b) => a[0] - b[0] || a[1] - b[1];
  const moved = [];
  for (const [w, a] of touched) {
    if (!a.length) continue;                  // ya no está en ninguna página: sale del vocabulario
    a.sort((x, y) => x - y);
    moved.push({ w, post: Int32Array.from(a), key: keyOf(w, a[0]) });
  }
  moved.sort((a, b) => cmp(a.key, b.key));
  const keep = [];
  for (let k = 0; k < idx.vocab.length; k++) if (!touched.has(idx.vocab[k])) keep.push(k);
  const vocab = [], vstem = [], postings = [];
  const take = (k) => { vocab.push(idx.vocab[k]); vstem.push(idx.vstem[k]); postings.push(idx.postings[k]); };
  let lo = 0, r = 0;                           // lo: hueco donde va la siguiente; r: siguientes de keep por copiar
  for (const mv of moved) {
    let hi = keep.length;                      // primera palabra que se queda con clave mayor (moved va ordenado)
    while (lo < hi) {
      const mid = (lo + hi) >> 1, k = keep[mid];
      if (cmp(keyOf(idx.vocab[k], idx.postings[k][0]), mv.key) < 0) lo = mid + 1; else hi = mid;
    }
    while (r < lo) take(keep[r++]);
    vocab.push(mv.w); vstem.push(stem(mv.w)); postings.push(mv.post);
  }
  while (r < keep.length) take(keep[r++]);
  idx.vocab = vocab; idx.vstem = vstem; idx.postings = postings;
}

// ---------- IndexedDB ----------
const done = (tx) => new Promise((res, rej) => {
  tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
  tx.onabort = () => rej(tx.error || new Error($t('Transacción abortada')));
});
// La caché depende también del código que indexa (engine.js, semantic/text.js…): se liga a la versión
// de la extensión, así que cualquier actualización la invalida y se rehace sola.
const APP = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest) ? chrome.runtime.getManifest().version : 'dev';
const fits = (m, gen) => m && m.v === SIDX_FORMAT && m.codec === CODEC && m.app === APP && m.gen === gen;

// Abre la caché si vale para la instantánea actual y le aplica el diario pendiente.
// Devuelve { idx, gen, upTo, pending, applied } o null si no hay caché que valga.
// v0.10.1: con el cifrado activo, la parte 0 lleva dentro (cifrado) su propio manifiesto
// man = { gen, upTo, ids, N }: si la meta 'sidx' en claro no cuadra con él (lista de bloques, upTo, gen más
// antigua que la de origen), la caché no vale y se rehace desde la instantánea (que sí está comprobada).
export async function openSearchCache(now = Date.now()) {
  const [snap, meta] = await Promise.all([getMeta('snapshot'), getMeta('sidx')]);
  if (!snap || !fits(meta, snap.gen) || !(meta.upTo >= (snap.journalUpTo || 0))) return null;
  const [raw, pend] = await Promise.all([getChunks(meta.chunks), readJournal(meta.upTo)]);
  const again = await getMeta('snapshot');
  if (!again || again.gen !== snap.gen) return null;          // se compactó mientras leíamos
  const parts = [];
  for (const id of meta.chunks) { if (raw[id] == null) return null; parts.push(await decodeChunk(raw[id], id)); }
  const sealed = meta.enc || meta.chunks.some((id) => isSealedChunk(raw[id]));
  if (sealed) {
    const man = parts[0] && parts[0].man;
    const ok = man && JSON.stringify(man.ids) === JSON.stringify(meta.chunks) && man.upTo === meta.upTo && Number.isFinite(man.gen) && man.gen <= meta.gen;
    if (!ok) { console.warn('[Infinite History] caché de búsqueda: no cuadra con su manifiesto cifrado; se rehace.'); return null; }
  }
  const idx = deserializeIndex(parts, now);
  const applied = pend.length ? applyJournalToIndex(idx, pend.map((p) => p.rec), now) : null;
  return { idx, gen: snap.gen, upTo: pend.length ? pend[pend.length - 1].key : meta.upTo, pending: pend.length, applied,
    skipped: pend.skipped || 0 };
}

// Bloques y meta 'sidx' para guardar (sin escribir). keys: claves explícitas (rotación).
export async function searchCacheRecs(idx, gen, upTo, { keys = null, parts = null } = {}) {
  parts = parts || serializeIndex(idx);
  const stamp = Date.now(), salt = Math.random().toString(36).slice(2, 8);   // ids únicos aunque coincida el ms
  const ids = parts.map((_, k) => `sidx:${stamp}${salt}:${k}`);
  const recs = [];
  for (let k = 0; k < parts.length; k++) {
    const part = k === 0 ? { ...parts[0], man: { gen, upTo, ids, N: parts[0].N } } : parts[k];
    recs.push({ id: ids[k], data: await encodeChunk(part, ids[k], { keys }) });
  }
  const meta = { key: 'sidx', v: SIDX_FORMAT, codec: CODEC, app: APP, gen, upTo, chunks: ids,
    counts: idx ? { pages: idx.N, visits: idx.times.length } : (parts[0] ? { pages: parts[0].N } : {}), createdAt: stamp };
  if (isSealedChunk(recs[0] && recs[0].data)) meta.enc = CHUNK_FORMAT;
  return { recs, meta };
}

// Guarda la caché del índice (hecho con la instantánea gen + el diario hasta upTo). No la guarda si la
// instantánea ha cambiado entretanto o si ya hay una igual o más al día. Todo en una transacción.
export async function saveSearchCache(idx, gen, upTo) {
  const { recs, meta } = await searchCacheRecs(idx, gen, upTo);
  const keep = new Set(meta.chunks);
  const db = await openV3();
  const tx = db.transaction(['chunks', 'meta'], 'readwrite');
  const metas = tx.objectStore('meta'), chunks = tx.objectStore('chunks');
  let saved = false;
  const rs = metas.get('snapshot');
  rs.onsuccess = () => {
    if (!rs.result || rs.result.gen !== gen) return;
    const ro = metas.get('sidx');
    ro.onsuccess = () => {
      const old = ro.result;
      if (fits(old, gen) && old.upTo >= upTo) return;
      for (const r of recs) chunks.put(r);
      metas.put(meta);
      if (old) for (const id of old.chunks || []) if (!keep.has(id)) chunks.delete(id);
      saved = true;
    };
  };
  await done(tx);
  return saved;
}

// Para la rotación de la clave: las partes descifradas de la caché actual si sigue valiendo para la instantánea
// actual (gen) e incluye el diario justo hasta upTo; si no, null (se borra y se rehace sola).
export async function readSearchCacheParts(gen, upTo) {
  const meta = await getMeta('sidx');
  if (!fits(meta, gen) || meta.upTo !== upTo) return null;
  const raw = await getChunks(meta.chunks);
  const parts = [];
  for (const id of meta.chunks) { if (raw[id] == null) return null; parts.push(await decodeChunk(raw[id], id)); }
  if (meta.enc) {
    const man = parts[0] && parts[0].man;
    if (!man || JSON.stringify(man.ids) !== JSON.stringify(meta.chunks) || man.upTo !== meta.upTo) return null;
  }
  if (parts[0]) delete parts[0].man;
  return parts;
}

// Tras compactar (instantánea nueva = la anterior + el diario hasta newMeta.journalUpTo, sin más cambios),
// la caché sigue valiendo si ya incluía ese diario: solo se cambia su gen. Si no, se reconstruirá.
export async function followCompaction(prevGen, newMeta) {
  const db = await openV3();
  const tx = db.transaction('meta', 'readwrite');
  const metas = tx.objectStore('meta');
  let ok = false;
  // Dentro de la misma transacción se comprueba que la instantánea actual sea la recién compactada: si
  // otra pestaña (p. ej. una importación) guardó otra entretanto, la caché no se toca y se rehará.
  const rs = metas.get('snapshot');
  rs.onsuccess = () => {
    if (!rs.result || rs.result.gen !== newMeta.gen) return;
    const ro = metas.get('sidx');
    ro.onsuccess = () => {
      const m = ro.result;
      if (!fits(m, prevGen) || !(m.upTo >= (newMeta.journalUpTo || 0))) return;
      metas.put({ ...m, gen: newMeta.gen });
      ok = true;
    };
  };
  await done(tx);
  return ok;
}
