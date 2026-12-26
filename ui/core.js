// ui/core.js — datos y búsqueda para la ventana flotante y la página completa.
// El modelo de significado (200 MB) solo se carga cuando hace falta (import dinámico).
import { $t } from '../i18n.js';
import { loadModel, compactIfNeeded } from '../v3/store.js';
import { TR } from '../v3/model.js';
import { buildSearchIndex, parseQuery, search } from '../search/engine.js';
import { openSearchCache, saveSearchCache, followCompaction } from '../search/cache.js';
import { loadIndex, saveIndex, setVector, scoreAll, PER_CHUNK } from '../semantic/vectors.js';
import { docInput, queryInput, searchQueryOf } from '../semantic/text.js';
import { ensureUnlocked as keyState } from '../sec/keys.js';

// Defensa extra: con el cifrado activado y bloqueado no se intenta leer nada (la interfaz pide antes el
// desbloqueo con sec/lock-ui.js).
async function assertReadable() {
  const st = await keyState();
  if (st.configured && !st.unlocked) throw Object.assign(new Error($t('El historial está bloqueado.')), { code: 'IH_LOCKED' });
}

// Con tantos registros del diario aplicados sobre la caché, se vuelve a guardar (si no, se aplican al abrir).
const CACHE_RESAVE = 100;

// Modelo completo (instantánea + diario pendiente). Solo hace falta para los detalles de un resultado y
// para reconstruir la caché de búsqueda. Si aquí se compacta (instantánea nueva), llamar después a
// followCompaction(gen anterior, meta nueva) de search/cache.js para que la caché siga valiendo.
let modelP = null;
export function loadFullModel() {
  if (!modelP) modelP = (async () => {
    await assertReadable();
    const r = await loadModel();
    if (!r.model) throw new Error($t('No hay datos v3 todavía. Abre verify.html y pulsa «Construir v3».'));
    return r;
  })();
  modelP.catch(() => { modelP = null; });
  return modelP;
}

// Trabajo que no corre prisa (guardar la caché): cuando el navegador esté libre, sin bloquear la búsqueda.
function later(fn) {
  const run = () => fn().catch((e) => console.warn('[Infinite History] caché de búsqueda:', e));
  if (self.requestIdleCallback) requestIdleCallback(run, { timeout: 1500 }); else setTimeout(run, 300);
}

// Datos para buscar: { sidx, pages, visits, from, loadMs }. pages[i] = { url, title, last, n }.
//  1. Caché de búsqueda (search/cache.js): si vale para la instantánea actual, se le aplica el diario
//     pendiente y se busca sin cargar el modelo completo.
//  2. Sin caché que valga (la primera vez o tras una instantánea nueva): modelo completo + índice, como
//     antes, y la caché se guarda en segundo plano.
let dataP = null;
export function loadData({ quick = false } = {}) {
  if (!dataP) dataP = (async () => {
    await assertReadable();
    const t0 = performance.now();
    let sidx = null, from = 'cache', gen = null, upTo = 0, skipped = 0;
    // En la ventana flotante no se espera a que el navegador esté libre para guardar: suele cerrarse antes.
    const save = quick ? (fn) => setTimeout(() => fn().catch((e) => console.warn('[Infinite History] caché de búsqueda:', e)), 0) : later;
    try {
      const c = await openSearchCache();
      if (c) {
        sidx = c.idx; gen = c.gen; upTo = c.upTo; skipped = c.skipped;
        if (c.pending >= CACHE_RESAVE) save(() => saveSearchCache(c.idx, c.gen, c.upTo));
      }
    } catch (e) { console.warn('[Infinite History] caché de búsqueda:', e); }
    if (!sidx) {
      const r = await loadFullModel();
      sidx = buildSearchIndex(r.model);
      from = 'model'; gen = r.meta.gen; upTo = r.upTo; skipped = r.skipped || 0;
      save(() => saveSearchCache(sidx, gen, upTo));   // upTo: nunca más allá de un registro ilegible
    }
    return { sidx, pages: sidx.pages, visits: sidx.times.length, from, gen, upTo, skipped, loadMs: Math.round(performance.now() - t0) };
  })();
  dataP.catch(() => { dataP = null; });
  return dataP;
}

// Compactación del diario (solo desde la página completa). Para que la caché de búsqueda siga valiendo:
//  1. se guarda la caché tal como está (con el diario hasta data.upTo);
//  2. se compacta SOLO hasta data.upTo (maxKey), y
//  3. dentro del mismo candado se pasa la caché a la instantánea nueva (followCompaction comprueba además
//     que la instantánea actual sea esa).
// Si esta apertura ya tuvo que cargar el modelo completo (sin caché), no se compacta ahora: serían dos
// copias del historial en memoria a la vez; se hará la próxima vez.
export async function compactInBackground(data) {
  if (!data || data.from !== 'cache') return { compacted: false, reason: $t('Esta vez se cargó el modelo completo: se compactará en la próxima apertura') };
  await saveSearchCache(data.sidx, data.gen, data.upTo).catch((e) => console.warn('[Infinite History] caché de búsqueda:', e));
  return compactIfNeeded({ maxKey: data.upTo, after: (prevGen, newMeta) => followCompaction(prevGen, newMeta) });
}

let vecP = null;
export function loadVectors() { if (!vecP) { vecP = loadData().then((d) => loadIndex(d.pages)); vecP.catch(() => { vecP = null; }); } return vecP; }

let embP = null;
function loadEmbedRaw() { if (!embP) { embP = import('../semantic/embed.js'); embP.catch(() => { embP = null; }); } return embP; }
// El modelo no admite dos cálculos a la vez: la búsqueda espera a que acabe el lote en curso del índice.
let lock = Promise.resolve();
function locked(fn) { const p = lock.then(fn); lock = p.catch(() => {}); return p; }
export async function loadEmbedModule() {
  const m = await loadEmbedRaw();
  return { embed: (texts) => locked(() => m.embed(texts)) };
}

export { parseQuery, search };

// Notas de significado de todas las páginas para un texto (null si no hay índice).
const semCache = new Map();
export async function semanticScores(text) {
  if (semCache.has(text)) return semCache.get(text);
  const idx = await loadVectors();
  if (!idx.count) return null;                  // sin índice no hace falta cargar el modelo
  const { embed } = await loadEmbedModule();
  const [qv] = await embed([queryInput(text)]);
  const s = scoreAll(idx, qv);
  if (semCache.size > 20) semCache.clear();
  semCache.set(text, s);
  return s;
}

// Añade al índice de significado las páginas nuevas desde la última vez (en segundo plano).
// model: el modelo o los datos de loadData (solo usa pages).
export async function indexNewPages(model, onProgress = () => {}) {
  const idx = await loadVectors();
  const total = model.pages.length;
  if (idx.count >= total) return 0;
  const { embed } = await loadEmbedModule();
  const from = idx.count; let lastSaved = idx.count;
  for (let i = from; i < total; i += 32) {
    const batch = model.pages.slice(i, Math.min(total, i + 32));
    const vecs = await embed(batch.map(docInput));
    vecs.forEach((v, k) => setVector(idx, i + k, v));
    onProgress(i + batch.length - from, total - from);
    if (idx.count - lastSaved >= PER_CHUNK) { await saveIndex(idx, lastSaved, model.pages); lastSaved = idx.count; }
  }
  await saveIndex(idx, lastSaved, model.pages);
  semCache.clear();
  return total - from;
}

// ---- Contexto de una página: visitas, cómo llegaste, qué viste antes y después ----
let ctx = null;
function context(model) {
  if (ctx && ctx.model === model) return ctx;
  const order = Array.from(model.visits.keys()).sort((a, b) => model.visits[a][0] - model.visits[b][0]);
  const pos = new Int32Array(model.visits.length);
  order.forEach((j, k) => { pos[j] = k; });
  const byVid = new Map();
  model.visits.forEach((v, j) => { if (v[3]) byVid.set(v[3], j); });
  ctx = { model, order, pos, byVid };
  return ctx;
}

function howArrived(model, c, v) {
  const tr = v[2], ref = v[4];
  if (ref && c.byVid.has(ref)) {
    const src = model.visits[c.byVid.get(ref)];
    const p = model.pages[src[1]];
    const q = searchQueryOf(p.url);
    if (q) return { kind: 'search', text: q, url: p.url };
    return { kind: 'page', text: p.title || p.url, url: p.url, page: src[1] };
  }
  if (tr === TR.typed) return { kind: 'typed', text: $t('Escribiste la dirección') };
  if (tr === TR.auto_bookmark) return { kind: 'bookmark', text: $t('Desde un marcador') };
  if (tr === TR.generated || tr === TR.keyword) return { kind: 'omnibox', text: $t('Desde la barra de direcciones') };
  if (tr === TR.reload) return { kind: 'reload', text: $t('Recargaste la página') };
  if (tr === TR.form_submit) return { kind: 'form', text: $t('Al enviar un formulario') };
  return null;
}

const baseUrl = (u) => { const k = u.indexOf('#'); return k < 0 ? u : u.slice(0, k); };
const pageKey = (p) => (p.title && p.title.trim() ? 't:' + p.title.trim().toLowerCase() : 'u:' + baseUrl(p.url));
const dayStart = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

// members: índices de página del grupo. Devuelve visitas por día, cómo llegaste, qué viste justo antes y
// después (misma sesión, sin repetir), y las variantes reales (sin contar lo que va tras «#»).
export function pageDetails(model, members) {
  const c = context(model);
  const set = new Set(members);
  const own = new Set(members.map((m) => pageKey(model.pages[m])));
  const vis = [];
  model.visits.forEach((v, j) => { if (set.has(v[1])) vis.push(j); });
  vis.sort((a, b) => model.visits[b][0] - model.visits[a][0]);
  // Visitas por día (más reciente primero): { day, first, last, n }
  const days = [];
  for (const j of vis) {
    const t = model.visits[j][0], d = dayStart(t), cur = days[days.length - 1];
    if (cur && cur.day === d) { cur.n++; if (t < cur.first) cur.first = t; } else days.push({ day: d, first: t, last: t, n: 1 });
  }
  const neigh = (j, dir) => {
    const out = []; const seen = new Set(own);
    for (let k = c.pos[j] + dir; k >= 0 && k < c.order.length && out.length < 3; k += dir) {
      const v = model.visits[c.order[k]];
      if (Math.abs(v[0] - model.visits[j][0]) > 45 * 60000) break;     // misma sesión: 45 min
      const key = pageKey(model.pages[v[1]]);
      if (seen.has(key)) continue; seen.add(key);
      out.push({ t: v[0], page: v[1] });
    }
    return dir < 0 ? out.reverse() : out;
  };
  // Para «antes» se mira desde la primera visita de la última sesión; para «después», desde la última.
  let first = vis[0];
  for (let k = 1; k < vis.length && model.visits[vis[k - 1]][0] - model.visits[vis[k]][0] <= 45 * 60000; k++) first = vis[k];
  // Cómo llegaste: primero la entrada de la última sesión; si no hay dato, la visita más reciente que lo tenga.
  let arrived = null;
  for (const j of [first, ...vis.slice(0, 30)]) { if (j === undefined) continue; arrived = howArrived(model, c, model.visits[j]); if (arrived) { arrived.t = model.visits[j][0]; break; } }
  const variants = [];
  const seenV = new Set();
  for (const m of members) { const b = baseUrl(model.pages[m].url); if (!seenV.has(b)) { seenV.add(b); variants.push({ page: m, url: b }); } }
  return {
    total: vis.length, days,
    arrived,
    before: first !== undefined ? neigh(first, -1) : [],
    after: vis[0] !== undefined ? neigh(vis[0], +1) : [],
    variants,
  };
}
