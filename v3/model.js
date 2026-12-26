// v3/model.js — modelo en memoria. Funciones puras (sin IndexedDB) para poder probarlas.
// pages[i] = { url, title, first, last, n }   (n = total de visitas conocidas)
// visits[j] = [t, pageIndex, tr, vid, ref]     (t en ms; tr = tipo de transicion; vid/ref = ids de visita de Brave)

export const TR = { link: 1, typed: 2, auto_bookmark: 3, auto_subframe: 4, manual_subframe: 5,
  generated: 6, auto_toplevel: 7, form_submit: 8, reload: 9, keyword: 10, keyword_generated: 11 };
export const trCode = (s) => TR[s] || 0;
export const TR_NAME = Object.fromEntries(Object.entries(TR).map(([k, v]) => [v, k]));

export function emptyModel() {
  return { pages: [], index: new Map(), visits: [], epochs: [], _keys: null };
}

function pageIndex(m, url, title) {
  let i = m.index.get(url);
  if (i === undefined) {
    i = m.pages.length;
    m.pages.push({ url, title: title || '', first: Infinity, last: 0, n: 0 });
    m.index.set(url, i);
  } else if (title) {
    m.pages[i].title = title;
  }
  return i;
}

function touch(p, t) {
  if (t < p.first) p.first = t;
  if (t > p.last) p.last = t;
}

// Indice (pagina, ms redondeado) -> posiciones en visits. Para no duplicar.
function keys(m) {
  if (!m._keys) {
    m._keys = new Map();
    m.visits.forEach((v, j) => {
      const k = v[1] + '|' + Math.round(v[0]);
      const a = m._keys.get(k);
      if (a) a.push(j); else m._keys.set(k, [j]);
    });
  }
  return m._keys;
}

// Anade una visita si no existe ya (misma pagina y mismo ms). Si existe, la completa con tr/vid/ref.
// Devuelve true si la visita es nueva.
export function upsertVisit(m, url, title, t, tr = 0, vid = 0, ref = 0) {
  if (!url || !Number.isFinite(t)) return false;
  const i = pageIndex(m, url, title);
  const p = m.pages[i];
  const K = keys(m);
  const k = i + '|' + Math.round(t);
  const same = K.get(k);
  if (same) {
    const free = same.find(j => !m.visits[j][3]);           // una sin id de Brave todavia
    // Misma pagina y mismo ms = la misma visita (aunque Brave le de otro id): se completa, no se duplica.
    // Asi el diario da el mismo resultado aqui que en la cache de busqueda (search/cache.js).
    let j = free !== undefined ? free : (vid ? same.find(j => m.visits[j][3] === vid) : undefined);
    if (j === undefined) j = same[0];
    {
      const v = m.visits[j];
      if (!v[2] && tr) v[2] = tr;
      if (!v[3] && vid) v[3] = vid;
      if (!v[4] && ref) v[4] = ref;
      touch(p, t);
      return false;
    }
  }
  m.visits.push([t, i, tr, vid, ref]);
  if (same) same.push(m.visits.length - 1); else K.set(k, [m.visits.length - 1]);
  touch(p, t);
  p.n += 1;
  return true;
}

// Migracion desde la base v2 (un registro por URL con visits[]).
export function buildFromLegacy(entries) {
  const m = emptyModel();
  for (const e of entries) {
    if (!e || !e.url) continue;
    const i = pageIndex(m, e.url, e.title || '');
    const p = m.pages[i];
    const ts = (Array.isArray(e.visits) && e.visits.length) ? e.visits : (e.last_visit_time ? [e.last_visit_time] : []);
    for (const t of ts) { if (Number.isFinite(t)) { m.visits.push([t, i, 0, 0, 0]); touch(p, t); } }
    if (Number.isFinite(e.first_seen) && e.first_seen < p.first) p.first = e.first_seen;
    if (Number.isFinite(e.last_visit_time) && e.last_visit_time > p.last) p.last = e.last_visit_time;
    p.n = Math.max(p.n, e.visit_count || 0, ts.length);
  }
  m.visits.sort((a, b) => a[0] - b[0]);
  return m;
}

// Visitas que devuelve chrome.history.getVisits (relleno de los ultimos 90 dias).
export function mergeChromeVisits(m, url, title, chromeVisits) {
  let added = 0;
  for (const cv of chromeVisits || []) {
    if (upsertVisit(m, url, title, cv.visitTime, trCode(cv.transition),
      Number(cv.visitId) || 0, Number(cv.referringVisitId) || 0)) added++;
  }
  return added;
}

// Registros del diario: { t, url, title, tr, vid, ref }
export function applyJournal(m, records) {
  let added = 0;
  for (const r of records) if (upsertVisit(m, r.url, r.title, r.t, r.tr || 0, r.vid || 0, r.ref || 0)) added++;
  return added;
}

const VISITS_PER_CHUNK = 25000;

export function serialize(m) {
  m.visits.sort((a, b) => a[0] - b[0]);
  m._keys = null;
  const pages = m.pages.map(p => [p.url, p.title, Number.isFinite(p.first) ? p.first : 0, p.last, p.n]);
  const visitChunks = [];
  for (let i = 0; i < m.visits.length; i += VISITS_PER_CHUNK) visitChunks.push(m.visits.slice(i, i + VISITS_PER_CHUNK));
  return { pages, visitChunks, epochs: m.epochs || [] };
}

export function deserialize({ pages, visitChunks, epochs }) {
  const m = emptyModel();
  for (const [url, title, first, last, n] of pages) {
    // URL repetida (desde la F4, al sanear direcciones): el índice apunta a la PRIMERA, como pageIndex y la
    // caché de búsqueda, para que el diario vaya a la misma página en todas partes.
    if (!m.index.has(url)) m.index.set(url, m.pages.length);
    m.pages.push({ url, title, first: first || Infinity, last, n });
  }
  for (const c of visitChunks) for (const v of c) m.visits.push(v);
  m.epochs = epochs || [];
  return m;
}
