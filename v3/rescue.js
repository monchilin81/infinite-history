// v3/rescue.js — F5 (v0.11.1): «Comprobar y rescatar». La extensión NUNCA borra el historial de Brave (eso lo hace
// Brave con su ajuste «Retención del historial local»). Aquí solo se lee: se recorre lo que Brave tiene, se compara
// cada visita con el historial cifrado de la extensión y se AÑADEN las que falten. Sirve para rescatar lo que la
// extensión no llegó a capturar (huecos, otros dispositivos) antes de que Brave lo borre, y para saber si la captura
// funciona («0 añadidas» varias veces seguidas = la extensión lo está capturando todo).
// Este módulo no llama a ninguna función de borrado de chrome.history (tools/test-rescue.mjs lo comprueba).
//
// Límite de la API: Brave guarda también visitas internas que su API no enseña (redirecciones intermedias, partes de
// páginas) y páginas internas (brave://, chrome-extension://) que la extensión no guarda: esas no se pueden rescatar.
//
// Cuándo: desde la página completa (search.html), tras la compactación, como mucho una vez cada 24 h, solo los
// últimos DAILY_DAYS días (con Brave en «1 semana» no tiene más); y con «Comprobar ahora» en Seguridad, todo lo que
// Brave tenga. Nunca desde la ventana flotante ni desde el service worker.
//
// Condiciones (si falla una, no se añade nada y se apunta el motivo): cifrado 'ok' y migrado (estado autenticado);
// desbloqueado; huella de la clave pública del diario correcta; sin visitas retenidas ('ih.hold'); sin errores de
// captura sin revisar ('capture_errors'); diario sin registros ilegibles.
//
// Cómo (dentro del candado 'ih3-snapshot', para que la compactación de otra pestaña no mueva el diario mientras se
// relee):
//  1. Se carga el modelo y se hace un índice «URL → instantes» de lo que tiene la extensión; se suelta el modelo.
//     Visitas con id de Brave (vid): coincidencia exacta (URL saneada + ms redondeado). Visitas SIN vid (importadas de
//     la v2 o de una copia, a veces con precisión de segundos): tolerancia de ±1 s, y cada una solo puede emparejarse
//     con UNA visita de Brave.
//  2. Se recorre [desde, hasta) por ventanas de 30 días, de la más reciente a la más antigua (si una llega al tope de
//     URLs, se parte en dos). «hasta» = 10 min antes de empezar (lo más reciente lo está guardando el service worker).
//     Por ventana: chrome.history.search; getVisits de cada URL listada (lotes de 16) y se comprueban TODAS sus
//     visitas (no solo las de la ventana). Una URL ya comprobada no se vuelve a pedir si Brave no la ha cambiado. Las
//     que faltan se añaden al diario, selladas, en tandas de 500 (una transacción por tanda) y se vuelven a LEER y
//     descifrar del diario antes de contarlas.
//  3. Si una URL listada no da ninguna visita dentro de la ventana (getVisits vacío o incoherente con search), cuenta
//     como «no comprobable» (por mes) y se sigue con lo demás.
//  4. Si se añadió algo, se compacta el diario.
// Si se cierra la página a mitad: lo añadido se queda (tandas atómicas) y la siguiente apertura vuelve a comprobar.
//
// Registro en chrome.storage.local 'ih.rescue': SOLO números, fechas, meses ('AAAA-MM') y códigos de motivo de una
// lista cerrada (nunca texto de errores ni nada del historial):
//   { lastCheckAt, lastFullAt, full, since, until, brave, present, added, addedRemote, unverifiable, months: [...],
//     lastRunAt, skippedReason, skippedAt, runningSince }
//   months[i] = { month: 'AAAA-MM', brave, present, added, addedRemote (null si Brave no lo dice), unverifiable }
import { $t, LOC, monthShort } from '../i18n.js';
import { loadModel, readJournal, appendJournalMany, compactIfNeeded } from './store.js';
import { trCode } from './model.js';
import { sanitizeUrl as defaultSanitize } from './sanitize.js';
import { cryptoState, authState, getKeys, journalPublicKey, HOLD_KEY } from '../sec/keys.js';

export const LOG_KEY = 'ih.rescue';
export const OLD_KEYS = ['ih.purge', 'ih.purgeOn', 'ih.purgeEnabled'];   // de la v0.11.0 (limpieza, retirada)
export const CAPTURE_ERRORS_KEY = 'capture_errors';
export const LOCK = 'ih3-snapshot';

const DAY = 86400000;
export const EVERY_MS = DAY;
export const DAILY_DAYS = 9;                 // pasada diaria: últimos 9 días (Brave en «1 semana» + margen)
export const RECENT_SKIP_MS = 10 * 60000;    // lo de los últimos 10 min lo está guardando el service worker
export const WINDOW_MS = 30 * DAY;
export const MARGIN_MS = 1000;
export const TOLERANCE_MS = 1000;
export const SEARCH_CAP = 50000;
const MIN_WINDOW_MS = 60 * 60 * 1000;
export const BATCH = 16;
export const FLUSH = 500;

const INTERNAL = /^(chrome-extension|brave|chrome|edge|about):/;
const pause = () => new Promise((r) => setTimeout(r, 0));

// ---------- motivos (lista cerrada; es lo único que se guarda) ----------
export const REASONS = {
  'sin-acceso': $t('sin acceso al historial de Brave.'),
  'sin-cifrado': $t('el cifrado no está activado.'),
  'cifrado-no-ok': $t('el cifrado no está en buen estado: revisa Seguridad.'),
  'bloqueado': $t('el historial está bloqueado: hace falta desbloquearlo para comprobar.'),
  'sin-migrar': $t('el historial todavía no está cifrado del todo (falta terminar la activación).'),
  'clave-publica': $t('la clave pública del diario no cuadra (posible manipulación): revisa Seguridad.'),
  'visitas-retenidas': $t('hay visitas retenidas que todavía no se han recuperado (se recuperan al desbloquear; abre Seguridad).'),
  'errores-captura': $t('hay visitas que no se pudieron guardar sin revisar (márcalas como revisadas en Seguridad).'),
  'diario-ilegible': $t('hay registros del diario que no se pueden leer: no se añade nada hasta que se resuelva.'),
  'sin-historial': $t('no hay historial v3 en la extensión.'),
  'brave-demasiado': $t('demasiadas direcciones en una hora del historial de Brave.'),
  'brave-error': $t('Brave no contestó al pedirle el historial; se reintentará.'),
  'anadir-error': $t('no se pudieron añadir a tu historial las visitas que faltaban.'),
  'releer-error': $t('las visitas añadidas no se pudieron volver a leer del diario.'),
  'otra-pestana': $t('otra pestaña está guardando o comprobando el historial; se hará después.'),
  'error': $t('error inesperado al comprobar (detalles en la consola).'),
};
export const reasonText = (code) => REASONS[code] || REASONS.error;
const stop = (code) => Object.assign(new Error(code), { code: 'IH_RESCUE_STOP', reason: REASONS[code] ? code : 'error' });

// ---------- funciones puras ----------
export function dueToRun(log, now, force = false) {
  if (force || !log) return true;
  if (log.runningSince && !(log.lastRunAt >= log.runningSince)) return true;   // se quedó a medias
  if (!Number.isFinite(log.lastRunAt)) return true;
  return now - log.lastRunAt >= EVERY_MS || log.lastRunAt > now + DAY;
}

const lowerBound = (arr, x) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < x) lo = m + 1; else hi = m; } return lo; };

// Índice de lo que tiene la extensión (ver arriba). exact: con vid; loose: sin vid (±1 s, una vez cada una); extra: lo
// añadido después; matched: visitas de Brave (URL + id) ya emparejadas por tolerancia.
export class VisitIndex {
  constructor() { this.exact = new Map(); this.loose = new Map(); this.extra = new Set(); this.matched = new Set(); this.size = 0; }
  static fromModel(model) {
    const ex = new Map(), lo = new Map();
    const { pages, visits } = model;
    for (const v of visits) {
      const t = v[0];
      if (!Number.isFinite(t)) continue;
      const u = pages[v[1]] && pages[v[1]].url;
      if (!u) continue;
      const m = v[3] ? ex : lo;
      let a = m.get(u);
      if (!a) m.set(u, (a = []));
      a.push(Math.round(t));
    }
    const idx = new VisitIndex();
    for (const [u, a] of ex) { const f = Float64Array.from(a); f.sort(); idx.exact.set(u, f); idx.size += f.length; }
    for (const [u, a] of lo) { const f = Float64Array.from(a); f.sort(); idx.loose.set(u, { t: f, used: new Uint8Array(f.length) }); idx.size += f.length; }
    return idx;
  }
  has(url, t, vid = 0) {
    const r = Math.round(t);
    const f = this.exact.get(url);
    if (f) { const i = lowerBound(f, r); if (i < f.length && f[i] === r) return true; }
    if (this.extra.has(url + '\n' + r)) return true;
    if (vid && this.matched.has(url + '\n' + vid)) return true;
    const l = this.loose.get(url);
    if (!l) return false;
    let best = -1, bd = Infinity;
    for (let i = lowerBound(l.t, r - TOLERANCE_MS); i < l.t.length && l.t[i] <= r + TOLERANCE_MS; i++) {
      if (l.used[i]) continue;
      const d = Math.abs(l.t[i] - r);
      if (d < bd) { bd = d; best = i; }
    }
    if (best < 0) return false;
    l.used[best] = 1;
    if (vid) this.matched.add(url + '\n' + vid);
    return true;
  }
  add(url, t) { const k = url + '\n' + Math.round(t); if (!this.extra.has(k)) { this.extra.add(k); this.size++; } }
}

const sigOf = (it) => `${it.visitCount || 0}|${it.typedCount || 0}|${it.lastVisitTime || 0}`;
export const monthKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };

// ---------- registro (solo números, fechas, meses y códigos) ----------
const defaultLocal = () => (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) || null;
const defaultHistory = () => (typeof chrome !== 'undefined' && chrome.history) || null;
const defaultLocks = () => { const l = typeof navigator !== 'undefined' && navigator.locks; return l && typeof l.request === 'function' ? l : null; };

const NUM_FIELDS = ['lastCheckAt', 'lastFullAt', 'since', 'until', 'brave', 'present', 'added', 'addedRemote', 'unverifiable', 'lastRunAt', 'skippedAt', 'runningSince'];
const num = (x) => (Number.isFinite(x) ? x : null);
const code = (x) => (x == null ? null : Object.prototype.hasOwnProperty.call(REASONS, x) ? x : 'error');
const MONTH_RE = /^\d{4}-\d{2}$/;
// Deja solo los campos conocidos con números, meses 'AAAA-MM' y códigos de la lista.
export function cleanLog(log) {
  if (!log || typeof log !== 'object') return null;
  const out = {};
  for (const k of NUM_FIELDS) out[k] = num(log[k]);
  out.full = log.full === true;
  out.skippedReason = code(log.skippedReason);
  out.months = Array.isArray(log.months) ? log.months.filter((m) => m && MONTH_RE.test(m.month)).slice(0, 600).map((m) => ({
    month: m.month, brave: num(m.brave) || 0, present: num(m.present) || 0, added: num(m.added) || 0,
    addedRemote: num(m.addedRemote), unverifiable: num(m.unverifiable) || 0,
  })) : [];
  return out;
}
export async function readRescueLog(local = defaultLocal()) { return local ? cleanLog((await local.get(LOG_KEY))[LOG_KEY]) : null; }
async function patchLog(local, patch) {
  const next = cleanLog({ ...((await readRescueLog(local)) || {}), ...patch });
  await local.set({ [LOG_KEY]: next });
  return next;
}
// Restos de la v0.11.0 (limpieza retirada): su registro podía llevar texto de errores. Se borran.
export async function removeOldKeys(local = defaultLocal()) { if (local) await local.remove(OLD_KEYS); }

// Texto para Seguridad a partir del registro.
export function rescueSummary(log, fdate = (t) => new Date(t).toLocaleString(LOC)) {
  const fmt = (n) => Number(n || 0).toLocaleString(LOC);
  log = cleanLog(log);
  const out = [];
  if (log && log.lastCheckAt) {
    const remote = log.addedRemote !== null && log.added ? $t` (${fmt(log.addedRemote)} de otros dispositivos)` : '';
    const unv = log.unverifiable ? $t` ${fmt(log.unverifiable)} ${log.unverifiable === 1 ? $t('dirección no se pudo comprobar') : $t('direcciones no se pudieron comprobar')} (Brave la lista pero no da sus visitas).` : '';
    out.push({ kind: log.added || log.unverifiable ? 'warn' : 'ok', text: $t`Última comprobación: ${fdate(log.lastCheckAt)} (${log.full ? $t('todo lo que tiene Brave') : $t`últimos ${DAILY_DAYS} días`}). ${fmt(log.brave)} visitas en Brave: ${fmt(log.present)} ya estaban en tu historial y se han añadido ${fmt(log.added)}${remote}.${unv}` });
    if (log.lastFullAt && !log.full) out.push({ kind: 'ok', text: $t`Última comprobación completa: ${fdate(log.lastFullAt)}.` });
  } else out.push({ kind: 'warn', text: $t('Todavía no se ha comprobado el historial de Brave.') });
  if (log && log.runningSince && !(log.lastRunAt >= log.runningSince)) out.push({ kind: 'work', text: $t`Comprobación empezada el ${fdate(log.runningSince)} y sin terminar (en curso en otra pestaña o interrumpida); lo añadido se queda y se vuelve a comprobar al abrir la página completa.` });
  if (log && log.skippedReason && !(log.lastCheckAt >= log.skippedAt)) out.push({ kind: 'warn', text: $t`No se comprobó (${fdate(log.skippedAt)}): ${reasonText(log.skippedReason)}` });
  return out;
}

// ---------- condiciones ----------
export async function rescueBlocker(local = defaultLocal()) {
  const st = await cryptoState({ fresh: true });
  if (st.state === 'none') return 'sin-cifrado';
  if (st.state !== 'ok') return 'cifrado-no-ok';
  if (!(await getKeys())) return 'bloqueado';
  const auth = await authState();
  if (!auth || !auth.migratedAt) return 'sin-migrar';
  try { await journalPublicKey(); } catch { return 'clave-publica'; }
  const l = await local.get([HOLD_KEY, CAPTURE_ERRORS_KEY]);
  if (l[HOLD_KEY]) return 'visitas-retenidas';
  const ce = l[CAPTURE_ERRORS_KEY];
  if (ce && ce.count) return 'errores-captura';
  return null;
}

async function brave(fn) {
  try { return await fn(); }
  catch (e) { console.warn('[Infinite History] comprobación: Brave no contestó:', e); throw stop('brave-error'); }
}
const result = (o) => ({ ran: false, ...o, reason: o.code ? reasonText(o.code) : undefined });

// ---------- comprobar y rescatar ----------
// opts: full (todo lo que tiene Brave; si no, los últimos DAILY_DAYS días), force (sin la espera de 24 h),
// onProgress(texto); y para las pruebas history, local, now, locks, append, sanitize, compact, searchCap.
// Devuelve { ran, code?, reason?, brave, present, added, addedRemote, unverifiable, months, ... }.
export async function rescueFromBrave(opts = {}) {
  const { force = false, history = defaultHistory(), local = defaultLocal(), now = () => Date.now(), locks = defaultLocks() } = opts;
  if (!history || !local || typeof history.search !== 'function' || typeof history.getVisits !== 'function') return result({ code: 'sin-acceso' });
  await removeOldKeys(local).catch(() => {});
  if (!dueToRun(await readRescueLog(local), now(), force)) return result({ recent: true });
  const why = await rescueBlocker(local);
  if (why) { await patchLog(local, { skippedReason: why, skippedAt: now() }); return result({ code: why }); }
  const run = () => runChecked({ ...opts, history, local, now, force });
  if (!locks) return run();
  return locks.request(LOCK, { ifAvailable: true }, (l) => (l ? run() : result({ code: 'otra-pestana', busy: true })));
}

async function runChecked(o) {
  const { history, local, now, force, full = false } = o;
  const onProgress = o.onProgress || (() => {});
  const start = now();
  if (!dueToRun(await readRescueLog(local), start, force)) return result({ recent: true });
  const why = await rescueBlocker(local);
  if (why) { await patchLog(local, { skippedReason: why, skippedAt: start }); return result({ code: why }); }
  const until = start - RECENT_SKIP_MS;
  const since = full ? 0 : Math.max(0, start - DAILY_DAYS * DAY);
  await patchLog(local, { runningSince: start });
  const ctx = {
    history, local, onProgress, since, until,
    append: o.append || appendJournalMany, sanitize: o.sanitize || defaultSanitize, cap: o.searchCap || SEARCH_CAP,
    index: null, checkedKey: 0, pending: [], pendingKeys: new Set(),
    done: new Map(),            // URL → firma con la que se comprobaron todas sus visitas
    counted: new Set(),         // visitas de Brave (URL + id) ya contadas
    unverifiable: new Set(),    // direcciones «no comprobables» ya contadas
    months: new Map(),          // mes → { brave, present, added, addedRemote, unverifiable }
    remoteKnown: false, added: 0, windows: 0,
  };
  try {
    onProgress($t('Comprobando el historial de Brave: cargando tu historial…'));
    let L = await loadModel();
    if (!L.model) throw stop('sin-historial');
    if (L.skipped || L.heldBack || L.plainAfter) throw stop('diario-ilegible');
    ctx.index = VisitIndex.fromModel(L.model);
    ctx.checkedKey = L.upTo;
    L = null;

    let b = until;
    while (b > since) {
      const probe = await brave(() => history.search({ text: '', startTime: since, endTime: b, maxResults: 1 }));
      if (!probe.length) break;
      const a = Math.max(since, b - WINDOW_MS);
      await processWindow(ctx, a, b);
      ctx.windows++;
      b = a;
    }
    await flush(ctx);
    let compacted = null;
    if (ctx.added > 0 && o.compact !== false) {
      onProgress($t('Comprobando el historial de Brave: integrando en tu historial las visitas añadidas…'));
      compacted = await compactIfNeeded({ locked: true });
      if (compacted && compacted.error) console.warn('[Infinite History] compactación tras la comprobación:', compacted.reason);
    }
    const end = now();
    const months = monthsOut(ctx);
    const tot = months.reduce((s, m) => ({ brave: s.brave + m.brave, present: s.present + m.present, added: s.added + m.added, remote: s.remote + (m.addedRemote || 0), unverifiable: s.unverifiable + m.unverifiable }), { brave: 0, present: 0, added: 0, remote: 0, unverifiable: 0 });
    const report = {
      lastCheckAt: end, full, since, until, brave: tot.brave, present: tot.present, added: ctx.added,
      addedRemote: ctx.remoteKnown ? tot.remote : null, unverifiable: tot.unverifiable, months,
      lastRunAt: end, skippedReason: null, skippedAt: null, runningSince: null,
    };
    if (full) report.lastFullAt = end;
    await patchLog(local, report);
    onProgress(null);
    return { ran: true, ...report, windows: ctx.windows, compacted: compacted ? compacted.compacted : false, ms: end - start };
  } catch (e) {
    const end = now();
    const c = e && e.code === 'IH_RESCUE_STOP' ? e.reason : 'error';
    if (c === 'error') console.warn('[Infinite History] comprobación del historial de Brave:', e);
    await patchLog(local, { lastRunAt: end, skippedReason: c, skippedAt: end, runningSince: null });
    onProgress(null);
    return { ...result({ code: c }), ran: true, added: ctx.added, detail: c === 'error' ? String(e && e.message || e) : undefined };
  }
}

function month(ctx, k) { let x = ctx.months.get(k); if (!x) ctx.months.set(k, (x = { brave: 0, present: 0, added: 0, addedRemote: 0, unverifiable: 0 })); return x; }
function monthsOut(ctx) {
  return [...ctx.months.entries()].sort((p, q) => (p[0] < q[0] ? 1 : -1)).map(([m, x]) => ({ month: m, ...x, addedRemote: ctx.remoteKnown ? x.addedRemote : null }));
}

const monthLabel = (t) => { const d = new Date(t); return `${monthShort(d.getMonth())} ${d.getFullYear()}`; };

async function processWindow(ctx, a, b) {
  if (!(await getKeys())) throw stop('bloqueado');           // se ha bloqueado a mitad (Mac bloqueado, 30 min…)
  const lo = Math.max(0, a - MARGIN_MS), hi = b + MARGIN_MS;
  const q = { text: '', startTime: lo, endTime: hi, maxResults: ctx.cap };
  const items = await brave(() => ctx.history.search(q));
  if (items.length >= ctx.cap) {
    if (b - a <= MIN_WINDOW_MS) throw stop('brave-demasiado');
    const mid = a + Math.floor((b - a) / 2);
    await processWindow(ctx, mid, b);
    await processWindow(ctx, a, mid);
    return;
  }
  const label = monthLabel(Math.max(a, b - 1));
  const todo = items.filter((it) => ctx.done.get(it.url) !== sigOf(it));
  for (let i = 0; i < todo.length; i += BATCH) {
    const part = todo.slice(i, i + BATCH);
    const res = await brave(() => Promise.all(part.map((it) => ctx.history.getVisits({ url: it.url }))));
    for (let k = 0; k < part.length; k++) checkUrl(ctx, part[k], res[k] || [], lo, hi, a, b);
    if (ctx.pending.length >= FLUSH) await flush(ctx);
    if (i % (BATCH * 25) === 0 || i + BATCH >= todo.length) {
      ctx.onProgress($t`Comprobando el historial de Brave: ${label} · ${Math.min(i + BATCH, todo.length).toLocaleString(LOC)} / ${todo.length.toLocaleString(LOC)} direcciones · ${(ctx.added + ctx.pending.length).toLocaleString(LOC)} visitas añadidas…`);
    }
    await pause();
  }
}

// Comprueba TODAS las visitas de una URL listada (hasta «until»). Si getVisits no da ninguna visita dentro de la
// ventana en la que search la lista, la URL cuenta como «no comprobable» en el mes de la ventana (se añade igualmente
// lo que se pueda: las visitas que sí dé, o su última visita si no da ninguna).
function checkUrl(ctx, it, vs, lo, hi, a, b) {
  const url = it.url, sig = sigOf(it);
  if (!url || INTERNAL.test(url)) { ctx.done.set(url, sig); return; }      // páginas internas: no se guardan
  const coherent = vs.some((v) => v.visitTime >= lo && v.visitTime < hi);
  if (!coherent && !ctx.unverifiable.has(url)) {             // cada dirección cuenta una vez
    ctx.unverifiable.add(url);
    const t = Number.isFinite(it.lastVisitTime) && it.lastVisitTime >= a && it.lastVisitTime < b ? it.lastVisitTime : Math.max(a, b - 1);
    month(ctx, monthKey(t)).unverifiable++;
  }
  let list = vs;
  if (!vs.length && Number.isFinite(it.lastVisitTime)) list = [{ visitTime: it.lastVisitTime }];
  const su = ctx.sanitize(url);
  for (const v of list) {
    const t = v.visitTime;
    if (!Number.isFinite(t) || !(t < ctx.until)) continue;               // lo más reciente lo guarda el service worker
    const vid = Number(v.visitId) || 0;
    const present = ctx.index.has(su, t, vid) || (su !== url && ctx.index.has(url, t, vid));
    const key = vid ? url + '\n' + vid : null;
    const fresh = key ? !ctx.counted.has(key) : true;
    if (key) ctx.counted.add(key);
    if (present) { if (fresh) { const m = month(ctx, monthKey(t)); m.brave++; m.present++; } continue; }
    const pk = su + '\n' + Math.round(t);
    if (ctx.pendingKeys.has(pk)) continue;
    ctx.pendingKeys.add(pk);
    ctx.pending.push({ rec: { t, url: su, title: it.title || '', tr: trCode(v.transition), vid, ref: Number(v.referringVisitId) || 0 }, month: monthKey(t), remote: typeof v.isLocal === 'boolean' ? !v.isLocal : null, fresh });
  }
  // Solo se da por comprobada (y no se vuelve a pedir) si Brave contestó de forma coherente.
  if (coherent) ctx.done.set(url, sig);
}

// Añade al diario (selladas) las visitas que faltan y las vuelve a leer; solo entonces cuentan como añadidas.
async function flush(ctx) {
  if (!ctx.pending.length) return;
  if (!(await getKeys())) throw stop('bloqueado');
  const items = ctx.pending;
  ctx.pending = []; ctx.pendingKeys = new Set();
  const recs = items.map((x) => x.rec);
  try { await ctx.append(recs); } catch (e) { console.warn('[Infinite History] comprobación: no se pudieron añadir visitas:', e); throw stop('anadir-error'); }
  const back = await readJournal(ctx.checkedKey);
  if (back.skipped || back.heldBack || back.plainAfter) throw stop('releer-error');
  const got = new Set();
  for (const r of back) if (r.rec && r.rec.url && Number.isFinite(r.rec.t)) got.add(r.rec.url + '\n' + Math.round(r.rec.t));
  for (const r of recs) if (!got.has(r.url + '\n' + Math.round(r.t))) throw stop('releer-error');
  for (const r of back) if (r.rec && r.rec.url && Number.isFinite(r.rec.t)) ctx.index.add(r.rec.url, r.rec.t);
  if (back.length) ctx.checkedKey = back.upTo;
  ctx.added += recs.length;
  for (const x of items) {
    const m = month(ctx, x.month);
    if (x.fresh) m.brave++;
    m.added++;
    if (x.remote !== null) { ctx.remoteKnown = true; if (x.remote) m.addedRemote++; }
  }
}
