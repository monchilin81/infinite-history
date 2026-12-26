// v3/backup.js — copias completas del historial (exportar e importar). Funciones puras, sin IndexedDB,
// para poder probarlas con node (tools/test-backup.mjs). La parte que toca la base está en ui/backup-ui.js.
//
// FORMATO DE LA COPIA (versión 3), JSON:
//   { format: 'infinite-history', version: 3, exported_at: '2026-11-21T18:00:00.000Z', app_version: '0.8.1',
//     counts: { pages, visits },
//     pages:  [[url, title, first, last, n], …],      // mismo orden que la base: el índice de página importa
//     visits: [[t, p, tr, vid, ref], …],              // p = posición en «pages»; ordenadas por t
//     epochs: [] }
// - first = 0 significa «desconocido» (igual que en la instantánea de store.js).
// - «counts» sirve para detectar un archivo cortado o editado a mano: si no cuadra, se rechaza.
// - No lleva los vectores del buscador por significado: se regeneran solos (indexNewPages).
// - Cada fila va en su propia línea para que el archivo se pueda revisar o comparar con un editor.
//
// Se acepta también la exportación ANTIGUA de la interfaz vieja (versión 1):
//   { version: 1, exported_at, entries: [{ url, title, title_lc, first_seen, last_visit_time, visit_count, visits: [t…] }] }
//
// REGLAS DE LA FUSIÓN (mergeBackup):
// - Nada de lo que ya hay se borra ni se reordena. Las páginas nuevas van AL FINAL (los vectores de
//   significado están alineados por índice de página).
// - Una visita se identifica igual que en upsertVisit: (página, ms redondeado). Si ya existe, no se duplica:
//   solo se completan tr/vid/ref que falten (nunca se pisa un valor que ya tenga).
// - Visitas repetidas (misma página y mismo ms varias veces): buildFromLegacy las CONSERVA todas (la base
//   v2 tiene muchas: el mismo instante repetido dentro de visits[]). Para que importar la v1 en una base
//   vacía dé exactamente lo mismo que buildFromLegacy, y que importar dos veces no duplique, se cuentan como
//   multiconjunto: si el archivo trae k visitas con esa clave y la base ya tiene m, solo se añaden k − m.
//   Dentro de cada clave se empareja primero por id de visita de Brave (vid), luego con visitas de la base
//   que no tengan vid, y las que no traen vid con cualquiera (prefiriendo mismo tipo de transición).
// - Títulos: una página que ya existe conserva su título; solo se rellena si estaba vacío.
// - first/last: mínimo y máximo de lo que había, lo que trae el archivo y las visitas añadidas.
// - n (visitas conocidas): max(n actual + visitas añadidas, n del archivo).
// - epochs: se añaden las que no estén ya (comparando su JSON).
// - Antes de tocar el modelo se valida TODO el archivo; si algo no cuadra se lanza un error y el modelo
//   queda intacto.
// - v0.10.1 (M6): al importar se quitan de las direcciones los datos de inicio de sesión (sanitizeUrl, igual que
//   en la migración). Las páginas se agrupan antes por su dirección ORIGINAL y luego se sanean: si dos quedan
//   iguales, se conservan las dos (como en la migración). Al fusionar, la k-ésima página del archivo con una
//   dirección va a la k-ésima de la base con esa dirección (o a una nueva al final): así reimportar no duplica.

import { $t } from '../i18n.js';
import { AAD, seal, open, toB64, fromB64, utf8, fromUtf8, importAes, kekFromPassword, PBKDF2_MIN, PBKDF2_MAX } from '../sec/crypto.js';
import { sanitizeUrl } from './sanitize.js';

export const BACKUP_FORMAT = 'infinite-history';
export const BACKUP_VERSION = 3;
export const BACKUP_ENC = 'aesgcm-v1';
const MAX_ITER = PBKDF2_MAX;                 // tope al leer un archivo (el mismo que en sec/crypto.js)

const MIN_T = Date.UTC(1995, 0, 1);         // antes no hay historial de navegador que valga
const FUTURE_SLACK = 2 * 86400000;          // margen por relojes desajustados
const MAX_ID = Number.MAX_SAFE_INTEGER;
const MAX_TR = 1000;

export class BackupError extends Error {
  constructor(msg) { super(msg); this.name = 'BackupError'; }
}
const fail = (msg) => { throw new BackupError(msg); };

// ---------------------------------------------------------------- exportar

// Copia completa del modelo. No modifica el modelo (serialize sí ordena las visitas en su sitio).
export function makeBackup(model, { now = Date.now(), appVersion = '' } = {}) {
  const pages = model.pages.map(p => [p.url, p.title || '', Number.isFinite(p.first) ? p.first : 0, p.last || 0, p.n || 0]);
  const visits = model.visits.map(v => [v[0], v[1], v[2] || 0, v[3] || 0, v[4] || 0]);
  visits.sort((a, b) => a[0] - b[0]);
  const out = { format: BACKUP_FORMAT, version: BACKUP_VERSION, exported_at: new Date(now).toISOString() };
  if (appVersion) out.app_version = appVersion;
  out.counts = { pages: pages.length, visits: visits.length };
  out.pages = pages;
  out.visits = visits;
  out.epochs = Array.isArray(model.epochs) ? model.epochs : [];
  return out;
}

// JSON con una fila por línea (pages y visits). Es JSON válido normal.
export function backupToJSON(b) {
  const head = {};
  for (const k of Object.keys(b)) if (k !== 'pages' && k !== 'visits' && k !== 'epochs') head[k] = b[k];
  const rows = (a) => (a.length ? '\n' + a.map(r => JSON.stringify(r)).join(',\n') + '\n' : '');
  const h = JSON.stringify(head);
  return h.slice(0, -1) +
    ',\n"pages":[' + rows(b.pages) + ']' +
    ',\n"visits":[' + rows(b.visits) + ']' +
    ',\n"epochs":' + JSON.stringify(b.epochs || []) + '\n}\n';
}

// «infinite-history-AAAA-MM-DD.json» con la fecha local.
export function backupFileName(d = new Date()) {
  const z = (x) => String(x).padStart(2, '0');
  return `infinite-history-${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}.json`;
}

// ---------------------------------------------------------------- copia cifrada (F4)
// Desde la F4 las copias se exportan SIEMPRE cifradas. Archivo JSON:
//   { format: 'infinite-history', version: 3, enc: 'aesgcm-v1',
//     kdf: { name: 'PBKDF2-SHA256', iter, salt: base64 },      // copiados de la meta 'crypto'
//     wrapRec: { iv: base64, d: base64 },                       // la DEK envuelta con la contraseña de recuperación
//     iv: base64, data: base64 }                                // AES-256-GCM(DEK, texto JSON de la copia v3), AAD 'ih/backup/v1'
// Se exporta sin teclear nada (basta la DEK desbloqueada). Para abrirla: la DEK actual si es de esta instalación;
// si no, la contraseña de recuperación (la de cuando se exportó).
export const isEncryptedBackup = (d) => isObj(d) && d.format === BACKUP_FORMAT && d.enc !== undefined;

export async function encryptBackupText(text, dek, cryptoMeta) {
  if (!cryptoMeta || !cryptoMeta.kdf || !cryptoMeta.wrapRec) throw new Error($t('Falta la configuración de cifrado.'));
  const box = await seal(dek, utf8(text), AAD.backup);
  const { kdf, wrapRec } = cryptoMeta;
  return JSON.stringify({
    format: BACKUP_FORMAT, version: BACKUP_VERSION, enc: BACKUP_ENC,
    kdf: { name: kdf.name, iter: kdf.iter, salt: toB64(kdf.salt) },
    wrapRec: { iv: toB64(wrapRec.iv), d: toB64(wrapRec.d) },
    iv: toB64(box.iv), data: toB64(box.d),
  }) + '\n';
}

function envelope(d) {
  if (d.enc !== BACKUP_ENC) fail($t`Copia cifrada con un formato desconocido (${JSON.stringify(d.enc)}).`);
  if (d.version !== BACKUP_VERSION) fail($t`Versión de copia no admitida: ${JSON.stringify(d.version)}.`);
  const b = (x, what) => { try { return fromB64(x); } catch { fail($t`Copia cifrada dañada (${what}).`); } };
  const k = d.kdf, w = d.wrapRec;
  if (!isObj(k) || k.name !== 'PBKDF2-SHA256' || !Number.isSafeInteger(k.iter) || k.iter < PBKDF2_MIN || k.iter > MAX_ITER) fail($t('Copia cifrada dañada (kdf).'));
  if (!isObj(w)) fail($t('Copia cifrada dañada (wrapRec).'));
  const env = { kdf: { name: k.name, iter: k.iter, salt: b(k.salt, 'salt') }, wrapRec: { iv: b(w.iv, 'wrapRec'), d: b(w.d, 'wrapRec') },
    box: { iv: b(d.iv, 'iv'), d: b(d.data, 'data') } };
  if (env.box.iv.length !== 12 || env.wrapRec.iv.length !== 12 || env.kdf.salt.length < 16) fail($t('Copia cifrada dañada (iv/salt).'));
  return env;
}

// Descifra una copia cifrada y devuelve el texto JSON de la copia v3 que lleva dentro.
//   dek: clave de esta instalación (CryptoKey) o null; password: contraseña de recuperación o null.
// Errores (BackupError): code 'IH_NEED_PASSWORD' (no la abre la DEK actual: hay que pedir la contraseña),
// 'IH_BAD_PASSWORD' (contraseña incorrecta o envoltura dañada), 'IH_TAMPERED' (datos dañados o manipulados).
export async function decryptBackup(d, { dek = null, password = null } = {}) {
  const env = envelope(d);
  if (dek) {
    try { return fromUtf8(await open(dek, env.box, AAD.backup)); } catch { /* no es de esta instalación (o está dañada) */ }
  }
  if (password === null || password === undefined || password === '')
    throw Object.assign(new BackupError(dek ? $t('Esta copia no es de esta instalación (o está dañada): escribe la contraseña de recuperación con la que se exportó.') : $t('Copia cifrada: escribe la contraseña de recuperación.')), { code: 'IH_NEED_PASSWORD' });
  let raw;
  try { raw = await open(await kekFromPassword(password, env.kdf), env.wrapRec, AAD.wrapRec); }
  catch { throw Object.assign(new BackupError($t('Contraseña de recuperación incorrecta (o el archivo está dañado).')), { code: 'IH_BAD_PASSWORD' }); }
  const key = await importAes(raw, false);
  raw.fill(0);
  try { return fromUtf8(await open(key, env.box, AAD.backup)); }
  catch { throw Object.assign(new BackupError($t('El archivo está dañado o ha sido manipulado: no se ha importado nada.')), { code: 'IH_TAMPERED' }); }
}

// ---------------------------------------------------------------- leer y validar

export function parseBackupText(text) {
  if (typeof text !== 'string' || !text.trim()) fail($t('El archivo está vacío.'));
  let data;
  try { data = JSON.parse(text); } catch (e) { fail($t('El archivo no es JSON válido (¿está cortado o no es una copia?).')); }
  return data;
}

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isId = (x) => Number.isSafeInteger(x) && x >= 0 && x <= MAX_ID;

function timeChecker(now) {
  const max = now + FUTURE_SLACK;
  const fmt = (t) => { try { return new Date(t).toISOString(); } catch { return String(t); } };
  // Fecha obligatoria (visita).
  const req = (t, where) => {
    if (typeof t !== 'number' || !Number.isFinite(t)) fail($t`${where}: la fecha no es un número válido.`);
    if (t < MIN_T || t > max) fail($t`${where}: fecha fuera de rango (${fmt(t)}).`);
    return t;
  };
  // Fecha opcional: null/undefined/0 = desconocida.
  const opt = (t, where) => (t === undefined || t === null || t === 0 ? 0 : req(t, where));
  return { req, opt };
}

function checkExportedAt(x) {
  if (x === undefined || x === null) return;
  const ok = (typeof x === 'number' && Number.isFinite(x)) || (typeof x === 'string' && !Number.isNaN(Date.parse(x)));
  if (!ok) fail($t('«exported_at» no es una fecha válida.'));
}

// Convierte cualquier versión admitida a una forma común, validándolo todo:
//   { version, pages: [{url,title,first,last,n}], visits: [[t, pi, tr, vid, ref]], epochs }
// (pi = posición en pages de esta forma común). Lanza BackupError si algo no cuadra.
// sanitize: función que quita secretos de una URL (por defecto sanitizeUrl); null = dejarlas tal cual.
export function normalizeBackup(data, { now = Date.now(), sanitize = sanitizeUrl } = {}) {
  if (!isObj(data)) fail($t('El archivo no contiene un objeto JSON de copia.'));
  const T = timeChecker(now);
  let norm = null;
  if (data.format === BACKUP_FORMAT) {
    if (data.enc !== undefined) fail($t('Es una copia cifrada: hay que descifrarla antes (decryptBackup).'));
    if (data.version === BACKUP_VERSION) norm = normalizeV3(data, T);
    else if (typeof data.version === 'number' && data.version > BACKUP_VERSION) fail($t`La copia es de una versión más nueva (${data.version}); actualiza la extensión.`);
    else fail($t`Versión de copia no admitida: ${JSON.stringify(data.version)}.`);
  } else if (data.format === undefined && data.version === 1 && Array.isArray(data.entries)) norm = normalizeV1(data, T);
  else if (data.format !== undefined) fail($t`No es una copia de Infinite History (format = ${JSON.stringify(data.format)}).`);
  else fail($t('No es una copia de Infinite History reconocible (ni versión 3 ni la exportación antigua versión 1).'));
  if (sanitize) {
    let changed = 0;
    for (const p of norm.pages) {
      let u = p.url;
      try { u = sanitize(p.url); } catch { u = p.url; }
      if (typeof u === 'string' && u && u !== p.url) { p.url = u; changed++; }
    }
    norm.sanitized = changed;
  }
  return norm;
}

function normalizeV3(d, T) {
  checkExportedAt(d.exported_at);
  if (!Array.isArray(d.pages)) fail($t('Falta la lista «pages».'));
  if (!Array.isArray(d.visits)) fail($t('Falta la lista «visits».'));
  if (d.epochs !== undefined && !Array.isArray(d.epochs)) fail($t('«epochs» debería ser una lista.'));
  if (d.counts !== undefined) {
    if (!isObj(d.counts)) fail($t('«counts» no es válido.'));
    if (d.counts.pages !== d.pages.length || d.counts.visits !== d.visits.length)
      fail($t`El archivo está incompleto o alterado: dice tener ${d.counts.pages} páginas y ${d.counts.visits} visitas, pero trae ${d.pages.length} y ${d.visits.length}.`);
  }
  const pages = [];
  d.pages.forEach((r, i) => {
    const w = $t`Página ${i + 1}`;
    if (!Array.isArray(r) || r.length < 5) fail($t`${w}: debería ser [url, título, primera, última, n].`);
    const [url, title, first, last, n] = r;
    if (typeof url !== 'string' || !url) fail($t`${w}: la URL no es un texto.`);
    // URL repetida: desde la F4 puede pasar (al quitar los datos de inicio de sesión dos páginas pueden quedar
    // con la misma dirección y se conservan las dos). Al fusionar, cada una va a su página (ver arriba).
    if (typeof title !== 'string') fail($t`${w}: el título no es un texto.`);
    if (!Number.isSafeInteger(n) || n < 0) fail($t`${w}: el número de visitas no es válido.`);
    pages.push({ url, title, first: T.opt(first, w), last: T.opt(last, w), n });
  });
  const np = pages.length;
  const visits = new Array(d.visits.length);
  for (let j = 0; j < d.visits.length; j++) {
    const r = d.visits[j];
    const w = $t`Visita ${j + 1}`;
    if (!Array.isArray(r) || r.length < 2 || r.length > 5) fail($t`${w}: debería ser [t, página, tr, vid, ref].`);
    const t = T.req(r[0], w);
    const p = r[1];
    if (!Number.isInteger(p) || p < 0 || p >= np) fail($t`${w}: apunta a una página que no existe (${JSON.stringify(p)}).`);
    const tr = r[2] ?? 0, vid = r[3] ?? 0, ref = r[4] ?? 0;
    if (!Number.isInteger(tr) || tr < 0 || tr > MAX_TR) fail($t`${w}: tipo de transición no válido.`);
    if (!isId(vid) || !isId(ref)) fail($t`${w}: identificador de visita no válido.`);
    visits[j] = [t, p, tr, vid, ref];
  }
  return { version: 3, pages, visits, epochs: d.epochs ? d.epochs : [] };
}

// La v1 es un registro por URL con todas sus fechas. Se lee como buildFromLegacy: cada fecha de visits[]
// es una visita (también las repetidas); sin visits[] se usa last_visit_time como única visita.
function normalizeV1(d, T) {
  checkExportedAt(d.exported_at);
  const pages = [];
  const index = new Map();
  const visits = [];
  const count = new Map();   // página -> visitas leídas (para n)
  d.entries.forEach((e, i) => {
    const w = $t`Entrada ${i + 1}`;
    if (!isObj(e)) fail($t`${w}: no es un objeto.`);
    if (typeof e.url !== 'string' || !e.url) fail($t`${w}: la URL no es un texto.`);
    if (e.title !== undefined && e.title !== null && typeof e.title !== 'string') fail($t`${w}: el título no es un texto.`);
    if (e.visits !== undefined && e.visits !== null && !Array.isArray(e.visits)) fail($t`${w}: «visits» debería ser una lista.`);
    if (e.visit_count !== undefined && e.visit_count !== null && (!Number.isSafeInteger(e.visit_count) || e.visit_count < 0))
      fail($t`${w}: «visit_count» no es válido.`);
    const first = T.opt(e.first_seen, w + ' (first_seen)');
    const last = T.opt(e.last_visit_time, w + ' (last_visit_time)');
    const ts = (Array.isArray(e.visits) && e.visits.length) ? e.visits : (last ? [last] : []);
    const tsOk = ts.map((t, k) => T.req(t, $t`${w}, visita ${k + 1}`));
    let pi = index.get(e.url);
    if (pi === undefined) {
      pi = pages.length;
      index.set(e.url, pi);
      pages.push({ url: e.url, title: e.title || '', first: 0, last: 0, n: 0 });
    } else if (e.title) {
      pages[pi].title = e.title;            // como pageIndex: el último título no vacío gana
    }
    const p = pages[pi];
    if (first && (!p.first || first < p.first)) p.first = first;
    if (last > p.last) p.last = last;
    for (const t of tsOk) visits.push([t, pi, 0, 0, 0]);
    count.set(pi, (count.get(pi) || 0) + tsOk.length);
    p.n = Math.max(p.n, e.visit_count || 0, count.get(pi));
  });
  return { version: 1, pages, visits, epochs: [] };
}

// ---------------------------------------------------------------- fusionar

// Fusiona una copia (objeto JSON ya leído, versión 3 o 1) en el modelo. Valida antes de tocar nada.
// Devuelve { version, pagesAdded, visitsAdded, skipped, completed, pagesInFile, visitsInFile }:
//   skipped = visitas del archivo que ya estaban; completed = visitas existentes a las que se les
//   completó tr/vid/ref.
export function mergeBackup(model, data, opts = {}) {
  const norm = normalizeBackup(data, opts);          // si lanza, el modelo no se ha tocado
  return mergeNormalized(model, norm);
}

// Igual, pero con la copia ya validada por normalizeBackup (la interfaz valida antes de abrir la base).
export function mergeNormalized(m, norm) {
  const V = m.visits;
  const res = { version: norm.version, pagesAdded: 0, visitsAdded: 0, skipped: 0, completed: 0,
    pagesInFile: norm.pages.length, visitsInFile: norm.visits.length };

  // 1. Páginas: las existentes conservan su índice; las nuevas, al final y en el orden del archivo.
  //    La k-ésima aparición de una dirección en el archivo va a la k-ésima página de la base con esa dirección
  //    (desde la F4 puede haber dos páginas con la misma dirección saneada; se conservan las dos).
  const map = new Int32Array(norm.pages.length);
  const byUrl = new Map();
  m.pages.forEach((p, i) => { const a = byUrl.get(p.url); if (a) a.push(i); else byUrl.set(p.url, [i]); });
  const seen = new Map();
  norm.pages.forEach((q, k) => {
    const occ = seen.get(q.url) || 0;
    seen.set(q.url, occ + 1);
    const list = byUrl.get(q.url);
    let i = list ? list[occ] : undefined;
    if (i === undefined) {
      i = m.pages.length;
      m.pages.push({ url: q.url, title: q.title || '', first: Infinity, last: 0, n: 0 });
      if (!m.index.has(q.url)) m.index.set(q.url, i);
      if (list) list.push(i); else byUrl.set(q.url, [i]);
      res.pagesAdded++;
    } else if (!m.pages[i].title && q.title) {
      m.pages[i].title = q.title;
    }
    map[k] = i;
  });

  // 2. Visitas: agrupadas por (página, ms redondeado), como en upsertVisit.
  const K = new Map();
  for (let j = 0; j < V.length; j++) {
    const k = V[j][1] + '|' + Math.round(V[j][0]);
    const a = K.get(k);
    if (a) a.push(j); else K.set(k, [j]);
  }
  const groups = new Map();      // clave -> [[pos, [t, p, tr, vid, ref]], …] (pos = orden en el archivo)
  norm.visits.forEach((v, pos) => {
    const p = map[v[1]];
    const k = p + '|' + Math.round(v[0]);
    const g = groups.get(k);
    const item = [pos, [v[0], p, v[2], v[3], v[4]]];
    if (g) g.push(item); else groups.set(k, [item]);
  });

  const complete = (j, v) => {
    const e = V[j]; let ch = false;
    if (!e[2] && v[2]) { e[2] = v[2]; ch = true; }
    if (!e[3] && v[3]) { e[3] = v[3]; ch = true; }
    if (!e[4] && v[4]) { e[4] = v[4]; ch = true; }
    if (ch) res.completed++;
    res.skipped++;
  };

  const toAdd = [];
  for (const [k, items] of groups) {
    const E = K.get(k) || [];
    const used = new Set();
    const free = (pred) => E.find(j => !used.has(j) && pred(V[j]));
    const take = (j, v) => { used.add(j); complete(j, v); };
    const withVid = [], noVid = [];
    const seenVid = new Set();
    // a) mismo id de visita de Brave: es la misma visita
    for (const it of items) {
      const v = it[1];
      if (!v[3]) { noVid.push(it); continue; }
      if (seenVid.has(v[3])) { res.skipped++; continue; }       // repetida dentro del propio archivo
      seenVid.add(v[3]);
      const j = free(e => e[3] === v[3]);
      if (j !== undefined) take(j, v); else withVid.push(it);
    }
    // b) con vid, contra visitas de la base que aún no tienen vid
    for (const it of withVid) {
      const v = it[1];
      const j = free(e => !e[3] && e[2] === v[2]) ?? free(e => !e[3] && !e[2]) ?? free(e => !e[3]);
      if (j !== undefined) take(j, v); else toAdd.push(it);
    }
    // c) sin vid: primero las que encajan exactamente (mismo tr), luego el resto
    const rest = [];
    for (const it of noVid) {
      const v = it[1];
      const j = free(e => e[2] === v[2]);
      if (j !== undefined) take(j, v); else rest.push(it);
    }
    for (const it of rest) {
      const v = it[1];
      const j = free(e => !e[2]) ?? free(() => true);
      if (j !== undefined) take(j, v); else toAdd.push(it);
    }
  }

  // 3. Añadir las nuevas en el orden del archivo y actualizar las páginas.
  toAdd.sort((a, b) => a[0] - b[0]);
  const addedPer = new Map();
  for (const [, v] of toAdd) {
    V.push(v);
    const p = m.pages[v[1]];
    if (v[0] < p.first) p.first = v[0];
    if (v[0] > p.last) p.last = v[0];
    addedPer.set(v[1], (addedPer.get(v[1]) || 0) + 1);
  }
  res.visitsAdded = toAdd.length;
  norm.pages.forEach((q, k) => {
    const i = map[k], p = m.pages[i];
    if (q.first && q.first < p.first) p.first = q.first;
    if (q.last && q.last > p.last) p.last = q.last;
    const n = (p.n || 0) + (addedPer.get(i) || 0);
    p.n = Math.max(n, q.n || 0);
    addedPer.delete(i);                   // por si una URL saliera dos veces: sumar una sola vez
  });

  // 4. Orden por tiempo (estable; es lo que hace serialize) e índice interno de upsertVisit a rehacer.
  if (toAdd.length) V.sort((a, b) => a[0] - b[0]);
  m._keys = null;

  // 5. epochs nuevas
  if (norm.epochs && norm.epochs.length) {
    if (!Array.isArray(m.epochs)) m.epochs = [];
    const have = new Set(m.epochs.map(e => JSON.stringify(e)));
    for (const e of norm.epochs) { const s = JSON.stringify(e); if (!have.has(s)) { m.epochs.push(e); have.add(s); } }
  }
  return res;
}
