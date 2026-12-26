// search/engine.js — motor de búsqueda híbrido (palabras + significado + fechas). Funciones puras.
//
// Operadores:
//   espacio = todas las palabras · coma = cualquiera de los grupos · +palabra = obligatoria
//   "frase exacta" · -palabra = excluir · site:dominio
// Fechas en lenguaje natural (search/dates.js): «ayer», «en marzo», «hace 2 semanas», «el verano pasado»,
//   «los lunes por la noche»… Lo que va entre comillas nunca es una fecha.
//
// Flujo: idx = buildSearchIndex(model) una vez · q = parseQuery(texto) · si q.semanticText, el llamador
// calcula sem = scoreAll(vectores, embed(q.semanticText)) · search(idx, q, { sem }).
// Sin sem, devuelve ya resultados por palabras (se pinta y luego se refina con el significado).
// El índice se guarda ya hecho en IndexedDB (search/cache.js) para no recalcularlo cada vez que se abre.
import { $t, LANG } from '../i18n.js';
import { fold, searchQueryOf } from '../semantic/text.js';
import { parseDates, dateOk } from './dates.js';

const DAY = 86400000;
const STOP = new Set(('a al ante con de del desde el en entre la las le lo los me mi mis o para por que se sin su sus un una unos unas y e u ' +
  'sobre donde como cuando cual quien este esta estos estas ese esa eso esto hay era fue muy mas pero porque tambien otro otra ya algo uno tu tus ' +
  'the of and or to in on for with is my at by').split(' ')
  .concat(LANG === 'es' ? [] : ('a an i we you it that this these those what which where when who how was were did does had have has ' +
    'from about as be been are not there their our your me some any').split(' ')));
const SEM_MIN = 0.25;          // por debajo, el significado no aporta
const SEM_UNTITLED = 0.03;     // las páginas sin título (solo URL) puntúan de más: se les resta esto
const SEM_TOP_FLOOR = 0.45;   // la mejor nota de significado se toma como mínimo 0,45 al normalizar
const W_KW = 3, W_FULL = 2;

const toks = (s) => s.split(/[^a-z0-9]+/).filter(Boolean);
export const stem = (w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w);
const isJunk = (w) => w.length > 40 || /^[0-9a-f]{8,}$/.test(w) || (/\d/.test(w) && /[a-z]/.test(w) && w.length >= 12) || /^\d{7,}$/.test(w);
const TRACKING = /^(utm_|fbclid|gclid|mc_|ref$|ref_|source$|si$|igsh|_ga|spm|feature$)/i;

function urlParts(url) {
  let u;
  try { u = new URL(url); } catch { return { host: '', path: '', params: '', clean: fold(url) }; }
  const host = u.hostname.replace(/^www\./, '').toLowerCase();
  let path = u.pathname;
  try { path = decodeURIComponent(path); } catch { /* deja la ruta tal cual */ }
  const camel = path.replace(/([a-z])([A-Z])/g, '$1 $2');
  const vals = [];
  for (const [k, v] of u.searchParams) {
    if (TRACKING.test(k) || !v || v.length > 80) continue;
    if (/[a-zA-ZÀ-ÿ]{3,}/.test(v) && !/^[A-Za-z0-9_-]{16,}$/.test(v)) vals.push(v);
  }
  return { host, path: fold(camel), params: fold(vals.join(' ')), clean: fold(host + path) };
}

// Clave de agrupación: mismo sitio + mismo título = una sola fila (formulario /viewform y /formResponse,
// la misma página con utm o idioma…). Sin título: misma ruta. Las búsquedas, separadas por lo que se buscó.
function groupKey(p, parts) {
  const q = searchQueryOf(p.url), title = fold(p.title || '').replace(/\s+/g, ' ').trim();
  if (q) return `${parts.host}|q|${fold(q)}`;
  if (title) return `${parts.host}|t|${title}`;
  return `${parts.host}${parts.path.replace(/\/+$/, '')}|u`;
}

// Lo que el índice guarda de una página (también lo usa search/cache.js al aplicar el diario).
// words: palabras de la página (sin basura) en el orden en que entran al vocabulario; inTitle: 1 si está en el título.
// Si cambia lo que se indexa (aquí, en urlParts/groupKey o en buildSearchIndex), sube SIDX_FORMAT en
// search/cache.js: si no, se seguiría usando la caché hecha con el código anterior.
export function pageEntry(p) {
  const parts = urlParts(p.url);
  const title = fold(p.title || '');
  const q = searchQueryOf(p.url);
  const qf = q ? fold(q) : '';
  let fullUrl = p.url; try { fullUrl = decodeURI(p.url); } catch { /* tal cual */ }
  const hay = `${title} ${qf} ${fold(fullUrl)}`;
  const tt = new Set(toks(title).concat(toks(qf)));
  const all = new Set(tt);
  for (const w of toks(parts.host.split('.').slice(0, -1).join(' ') + ' ' + parts.path + ' ' + parts.params)) all.add(w);
  const words = [], inTitle = [];
  for (const w of all) { if (isJunk(w)) continue; words.push(w); inTitle.push(tt.has(w) ? 1 : 0); }
  return { host: parts.host, gkey: groupKey(p, parts), untitled: title.trim() ? 0 : 1, isSearch: q ? 1 : 0,
    hay, hayN: ' ' + hay.replace(/[^a-z0-9]+/g, ' ').trim() + ' ', words, inTitle };
}

// Frecuencia + reciente (desempate). Depende de la hora: se recalcula al cargar.
export function frecOf(pages, now = Date.now()) {
  const N = pages.length, frec = new Float32Array(N); let fmax = 0;
  for (let i = 0; i < N; i++) {
    const p = pages[i]; const age = Math.max(0, (now - (p.last || 0)) / DAY);
    frec[i] = Math.log1p(p.n || 0) * Math.exp(-age / 180); if (frec[i] > fmax) fmax = frec[i];
  }
  if (fmax) for (let i = 0; i < N; i++) frec[i] /= fmax;
  return frec;
}

// pages: las del modelo (o, desde la caché, { url, title, last, n }); search() solo usa esas cuatro.
export function buildSearchIndex(model, now = Date.now()) {
  const t0 = Date.now();
  const pages = model.pages, N = pages.length;
  const post = new Map();                        // token -> [p*2 + enTitulo]
  const hay = new Array(N), hayN = new Array(N), host = new Array(N), gkey = new Array(N);
  const untitled = new Uint8Array(N), isSearch = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const e = pageEntry(pages[i]);
    host[i] = e.host; gkey[i] = e.gkey; untitled[i] = e.untitled; isSearch[i] = e.isSearch;
    hay[i] = e.hay; hayN[i] = e.hayN;
    for (let k = 0; k < e.words.length; k++) {
      const w = e.words[k];
      let a = post.get(w); if (!a) post.set(w, a = []);
      a.push(i * 2 + e.inTitle[k]);
    }
  }
  const vocab = Array.from(post.keys());
  const vstem = vocab.map(stem);
  const postings = vocab.map((w) => Int32Array.from(post.get(w)));
  // Visitas por página (CSR), para fechas y contexto.
  const V = model.visits.length, cnt = new Int32Array(N + 1);
  for (const v of model.visits) cnt[v[1] + 1]++;
  for (let i = 0; i < N; i++) cnt[i + 1] += cnt[i];
  const off = cnt.slice(), times = new Float64Array(V), fill = cnt.slice(0, N);
  for (const v of model.visits) times[fill[v[1]]++] = v[0];
  for (let i = 0; i < N; i++) times.subarray(off[i], off[i + 1]).sort();
  const frec = frecOf(pages, now);
  return { model, pages, N, vocab, vstem, postings, hay, hayN, host, gkey, untitled, isSearch, off, times, frec, buildMs: Date.now() - t0 };
}

// Distancia de edición (con transposición) acotada: devuelve max+1 si se pasa.
function editDist(a, b, max) {
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  let prev2 = null, prev = Array.from({ length: lb + 1 }, (_, j) => j);
  for (let i = 1; i <= la; i++) {
    const cur = [i]; let best = i;
    for (let j = 1; j <= lb; j++) {
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v); if (v < best) best = v;
    }
    if (best > max) return max + 1;
    prev2 = prev; prev = cur;
  }
  return prev[lb];
}

// Páginas que contienen la palabra w: Map página -> peso (3 exacta, 2 prefijo, 1 errata; ×1,5 si está en el título).
function matchWord(idx, w, minKind = 1) {
  const res = new Map(), ws = stem(w), L = w.length, numeric = /^\d+$/.test(w);
  const maxEd = numeric ? 0 : L >= 8 ? 2 : L >= 5 ? 1 : 0;
  const { vocab, vstem, postings } = idx;
  for (let k = 0; k < vocab.length; k++) {
    const t = vocab[k];
    let kind = 0;
    if (t === w || vstem[k] === ws) kind = 3;
    else if (L >= 3 && t.startsWith(w)) kind = 2;
    else if (maxEd && minKind <= 1 && Math.abs(t.length - L) <= maxEd && editDist(t, w, maxEd) <= maxEd) kind = 1;
    if (kind < minKind || !kind) continue;
    for (const code of postings[k]) {
      const p = code >> 1, wt = kind * (code & 1 ? 1.5 : 1);
      if (!(res.get(p) >= wt)) res.set(p, wt);
    }
  }
  return res;
}

export function parseQuery(raw, now = Date.now()) {
  raw = (raw || '').normalize('NFC');
  const dates = parseDates(raw, now);
  const groups = [[]], required = [], phrases = [], excludes = [], sites = [], sem = [];
  const re = /([+-]?)"([^"]*)(?:"|$)|(\S+)/g;
  let m;
  while ((m = re.exec(dates.rest))) {
    if (m[2] !== undefined) {
      const text = fold(m[2]).replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (m[1] === '-') excludes.push(text); else { phrases.push(text); sem.push(m[2].trim()); }
      continue;
    }
    const pieces = m[3].split(',');
    pieces.forEach((piece, k) => {
      if (k > 0) { groups.push([]); sem.push(','); }
      if (!piece) return;
      if (piece.startsWith('-') && piece.length > 1) { excludes.push(fold(piece.slice(1))); return; }
      if (/^site:/i.test(piece)) { const s = fold(piece.slice(5)).replace(/^www\./, ''); if (s) sites.push(s); return; }
      let word = piece;
      if (piece.startsWith('+') && piece.length > 1) { word = piece.slice(1); for (const w of toks(fold(word))) required.push(w); }
      for (const w of toks(fold(word))) if (!STOP.has(w)) groups[groups.length - 1].push(w);
      sem.push(word);
    });
  }
  const semanticText = sem.join(' ').replace(/\s+,/g, ',').replace(/(^[\s,]+|[\s,]+$)/g, '').replace(/,(\s*,)+/g, ',').trim();
  const g = groups.filter((x) => x.length);
  return { raw, groups: g, required, phrases, excludes, sites, dates, semanticText,
    hasText: g.length > 0 || phrases.length > 0 || required.length > 0 };
}

export function search(idx, q, { sem = null, limit = 60 } = {}) {
  const t0 = Date.now();
  const { N, hay, hayN, host, untitled, isSearch, off, times, frec, gkey, pages } = idx;
  // 1. Filtros duros.
  let ok = null;
  const restrict = (pred) => { if (!ok) ok = new Uint8Array(N).fill(1); for (let i = 0; i < N; i++) if (ok[i] && !pred(i)) ok[i] = 0; };
  if (q.sites.length) restrict((i) => q.sites.some((s) => host[i] === s || host[i].endsWith('.' + s) || (s.includes('/') && hay[i].includes(s))));
  for (const e of q.excludes) restrict((i) => !hay[i].includes(e));
  for (const ph of q.phrases) { const n = ' ' + ph.replace(/[^a-z0-9]+/g, ' ').trim() + ' '; restrict((i) => hay[i].includes(ph) || hayN[i].includes(n)); }
  for (const w of q.required) { const hit = matchWord(idx, w, 2); restrict((i) => hit.has(i)); }
  // 2. Fechas: última visita que cumple y cuántas cumplen.
  let lastIn = null, nIn = null;
  if (q.dates.active) {
    lastIn = new Float64Array(N); nIn = new Int32Array(N);
    for (let i = 0; i < N; i++) {
      if (ok && !ok[i]) continue;
      for (let j = off[i + 1] - 1; j >= off[i]; j--) {
        const t = times[j];
        if (q.dates.to !== null && t >= q.dates.to) continue;
        if (q.dates.from !== null && t < q.dates.from) break;
        if (dateOk(q.dates, t)) { nIn[i]++; if (!lastIn[i]) lastIn[i] = t; }
      }
    }
    restrict((i) => nIn[i] > 0);
  }
  const pass = (i) => !ok || ok[i];
  // 3. Palabras. Cada palabra pesa según lo rara que es en el historial (idf): «cohete» o «enlaces» mucho,
  //    «web» o «noticia» casi nada. c = parte del peso de la consulta que la página cubre (0–1), con la
  //    calidad de la coincidencia (exacta en el título = 1; en la URL o por prefijo, menos; errata, aún menos).
  const kw = new Map();                        // página -> { cov, c, full }
  if (q.groups.length) {
    for (const g of q.groups) {
      const hits = g.map((w) => matchWord(idx, w));
      const idf = hits.map((h) => Math.log(1 + N / (1 + h.size)));
      const tot = idf.reduce((a, b) => a + b, 0) || 1;
      const cand = new Set(); for (const h of hits) for (const p of h.keys()) if (pass(p)) cand.add(p);
      for (const p of cand) {
        let got = 0, c = 0;
        hits.forEach((h, k) => { const wt = h.get(p); if (wt) { got++; c += idf[k] * Math.min(1, wt / 4.5); } });
        const cov = got / g.length; c /= tot;
        const prev = kw.get(p);
        if (!prev || cov === 1 && !prev.full || c > prev.c && !(prev.full && cov < 1)) kw.set(p, { cov, c, full: cov === 1 });
      }
    }
  } else if (q.phrases.length || q.required.length) {
    for (let i = 0; i < N; i++) if (pass(i)) kw.set(i, { cov: 1, c: 1, full: true });
  }
  // 4. Significado: nota normalizada entre el mínimo útil (0,25) y la mejor de esta búsqueda (al menos 0,45,
  //    para no inflar búsquedas donde nada se parece). Se usa la NOTA y no el puesto: con descripciones, el
  //    mejor (0,56) y el décimo (0,39) están muy lejos aunque sus puestos estén cerca.
  const semN = new Map();
  if (sem && q.semanticText) {
    const n = Math.min(N, sem.length);
    let top = 0;
    const adj = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      if (!pass(i)) continue;
      adj[i] = sem[i] - (untitled[i] && !isSearch[i] ? SEM_UNTITLED : 0);
      if (adj[i] > top) top = adj[i];
    }
    const span = Math.max(top, SEM_TOP_FLOOR) - SEM_MIN;
    for (let i = 0; i < n; i++) if (pass(i) && adj[i] >= SEM_MIN) semN.set(i, Math.min(1, (adj[i] - SEM_MIN) / span));
  }
  // 5. Fusión por notas: significado (0–1) + W_KW × parte cubierta por palabras (0–1) + W_FULL si contiene
  //    todas las palabras + frecuencia solo para desempatar. Calibrado con las pruebas del 2026-11-21:
  //    W_KW entre 1,8 y 5 hace que salgan arriba tanto las páginas con una palabra rara y significado medio
  //    como las de significado muy alto sin palabras; se usa 3.
  const score = new Map();
  if (q.hasText || q.semanticText) {
    for (const [p, k] of kw) score.set(p, W_KW * k.c + (k.full ? W_FULL : 0));
    for (const [p, v] of semN) score.set(p, (score.get(p) || 0) + v);
    for (const [p, s] of score) score.set(p, s + 0.01 * frec[p]);   // solo desempata
  } else {
    // Sin texto (solo fechas/filtros o vacío): lo más reciente primero.
    for (let i = 0; i < N; i++) if (pass(i)) score.set(i, lastIn ? lastIn[i] : (pages[i].last || 0));
  }
  // 6. Agrupar variantes de la misma página.
  const groups = new Map();
  for (const [p, s] of score) {
    const k = gkey[p]; const pg = pages[p];
    const last = lastIn ? lastIn[p] : (pg.last || 0), n = nIn ? nIn[p] : (pg.n || 0);
    let g = groups.get(k);
    if (!g) groups.set(k, g = { i: p, score: s, members: [], n: 0, last: 0 });
    g.members.push(p); g.n += n;
    if (last > g.last) g.last = last;
    if (s > g.score || (s === g.score && last > (lastIn ? lastIn[g.i] : pages[g.i].last))) { g.score = s; g.i = p; }
  }
  const all = Array.from(groups.values()).sort((a, b) => b.score - a.score || b.last - a.last);
  for (const g of all) {
    g.kw = kw.get(g.i) || null;
    g.sem = sem && g.i < sem.length ? sem[g.i] : null;
    const sn = semN.get(g.i) || 0, inSem = sn >= 0.5;
    g.semN = sn;
    g.why = !q.hasText && !q.semanticText ? 'fecha' : g.kw && g.kw.full ? (inSem ? 'ambos' : 'palabras')
      : g.kw ? (inSem ? 'parte + significado' : 'parte') : 'significado';
  }
  const results = all.slice(0, limit);
  for (const g of results) {
    // Variantes reales: URLs distintas sin contar lo que va tras «#» (diapositivas, secciones, anclas).
    g.variants = new Set(g.members.map((m) => baseUrl(pages[m].url))).size;
    g.sessions = sessionsOf(idx, g.members, q.dates.active ? q.dates : null);
  }
  return { results, total: all.length, ms: Date.now() - t0, semantic: !!(sem && q.semanticText) };
}

export const SESSION_GAP = 45 * 60000;
export const baseUrl = (u) => { const k = u.indexOf('#'); return k < 0 ? u : u.slice(0, k); };

// Sesiones = visitas separadas por más de 45 min (las de una misma sesión cuentan como una).
export function sessionsOf(idx, members, dates = null) {
  const ts = [];
  for (const m of members) for (let j = idx.off[m]; j < idx.off[m + 1]; j++) { const t = idx.times[j]; if (!dates || dateOk(dates, t)) ts.push(t); }
  if (!ts.length) return 0;
  ts.sort((a, b) => a - b);
  let n = 1;
  for (let k = 1; k < ts.length; k++) if (ts[k] - ts[k - 1] > SESSION_GAP) n++;
  return n;
}

// Ayuda para el botón «?» de la interfaz.
export const HELP = [
  [$t('palabra otra'), $t('Páginas con todas las palabras (y, por significado, las que hablan de eso).')],
  [$t('reservas, aulas'), $t('Coma: cualquiera de las dos.')],
  [$t('+aulas'), $t('Obligatoria: solo páginas que la contengan, también en la búsqueda por significado.')],
  [$t('"reserva de aulas"'), $t('Frase exacta. Lo que va entre comillas nunca se toma como fecha.')],
  ['-netflix', $t('Excluir.')],
  ['site:wikipedia.org', $t('Solo ese dominio (y sus subdominios).')],
  [$t('ayer · la semana pasada · en marzo · hace 2 semanas'), $t('Fechas en lenguaje natural: salen como filtros que puedes quitar.')],
  [$t('el verano pasado · entre marzo y mayo de 2025 · desde 2025'), $t('Temporadas y rangos.')],
  [$t('los lunes · fines de semana · por la noche'), $t('Días de la semana y horas.')],
];
