// background.js — service worker
// v0.10 (F4): solo escribe en la v3 ('ih3'). No importa db.js: abrir la base antigua v2 la volvería a
// crear vacía, y la migración la borra.
import { $t } from './i18n.js';
import { appendJournal, getMeta, readJournal, saveSnapshot, cryptoAlert } from './v3/store.js';
import { trCode, emptyModel, mergeChromeVisits, applyJournal } from './v3/model.js';
import { sanitizeUrl } from './v3/sanitize.js';

const ERR_KEY = 'capture_errors';
const NOTIFY_EVERY_MS = 6 * 60 * 60 * 1000; // como mucho un aviso cada 6 h
const DAY = 86400000;
const BOOT_KEY = 'v3_bootstrap';            // estado de la creación inicial de la v3 (para depurar)
const LEGACY_DB = 'infinite_history';       // base v2: solo se mira si existe, nunca se abre

// Bloqueo automático: la clave descifrada vive en chrome.storage.session (la guarda sec/lock-ui.js).
const KEY_SLOT = 'ih.key';
const LAST_USE = 'ih.lastUse';
const AUTOLOCK_ALARM = 'ih-autolock';
const AUTOLOCK_EVERY_MIN = 5;
const AUTOLOCK_IDLE_MS = 30 * 60 * 1000;

// v0.5: si una visita no se puede guardar, se marca el icono con "!",
// se avisa (con limite) y se deja constancia para la ventana del historial.
// No se guarda la URL que fallo, para no dejar historial fuera de la base.
async function setErrorBadge(on) {
  try {
    if (on) {
      await chrome.action.setBadgeBackgroundColor({ color: '#B3261E' });
      await chrome.action.setBadgeText({ text: '!' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (e) { console.error('[Infinite History] badge:', e); }
}

async function reportCaptureError(err) {
  try {
    const now = Date.now();
    const { [ERR_KEY]: prev } = await chrome.storage.local.get(ERR_KEY);
    const state = {
      count: (prev?.count || 0) + 1,
      first_at: prev?.first_at || now,
      last_at: now,
      last_error: String(err && err.message ? err.message : err),
      last_notified: prev?.last_notified || 0
    };
    await setErrorBadge(true);
    if (now - state.last_notified > NOTIFY_EVERY_MS) {
      state.last_notified = now;
      chrome.notifications.create({
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: $t('Infinite History — no se esta guardando'),
        message: $t`${state.count} visita(s) sin guardar. Abre la extension para ver el error.`
      }).catch(() => {});
    }
    await chrome.storage.local.set({ [ERR_KEY]: state });
  } catch (e) {
    console.error('[Infinite History] no se pudo registrar el error:', e);
  }
}

async function restoreErrorBadge() {
  const { [ERR_KEY]: e } = await chrome.storage.local.get(ERR_KEY);
  await setErrorBadge(!!(e && e.count));
}

// v0.10.1: errores del cifrado al guardar una visita. Con la configuración desaparecida (posible manipulación),
// antigua o con la clave pública cambiada, NO se guarda nada en claro: la visita se pierde y se avisa («!»).
// v0.10.2 (N2): tampoco se sella con una clave pública que no se puede comprobar (huella fijada borrada o
// distinta). La visita no se guarda en ningún sitio, pero se apunta desde cuándo ('ih.hold'): al desbloquear, con
// la configuración comprobada y reparada, se recuperan del historial de Brave (que guarda 90 días). Así no se
// pierde nada y nada queda en claro ni sellado para una clave que podría ser de otro.
const CRYPTO_CODES = new Set(['IH_CRYPTO_MISSING', 'IH_CRYPTO_STALE', 'IH_CRYPTO_TAMPERED', 'IH_JPUB_CHANGED', 'IH_JPUB_UNPINNED']);
const HOLD_KEY = 'ih.hold';
const RECOVER = $t(' Las visitas de mientras se recuperarán de Brave al desbloquear (si es antes de 90 días).');
function captureMessage(err) {
  if (err && err.code === 'IH_CRYPTO_MISSING') return $t('La configuración del cifrado ha desaparecido: posible manipulación. No se guarda nada en claro; abre Seguridad.');
  if (err && err.code === 'IH_JPUB_CHANGED') return $t('La clave pública del diario ha cambiado sin rotar la clave: posible manipulación. No se guarda la visita; abre Seguridad y desbloquea para repararlo.') + RECOVER;
  if (err && err.code === 'IH_JPUB_UNPINNED') return $t('Falta la huella fijada de la clave pública del diario: posible manipulación. No se sella nada hasta desbloquear (se comprueba y se repara).') + RECOVER;
  if (err && err.code === 'IH_CRYPTO_TAMPERED') return $t('La configuración del cifrado ha sido modificada: posible manipulación. Desbloquea para comprobarla y repararla.') + RECOVER;
  if (err && err.code === 'IH_CRYPTO_STALE') return $t('Hay que reactivar el cifrado (configuración de una versión anterior). No se guarda nada en claro; abre Seguridad.');
  return $t('diario v3: ') + (err && err.message ? err.message : err);
}
async function markHold(t) {
  try {
    const { [HOLD_KEY]: h } = await chrome.storage.local.get(HOLD_KEY);
    const since = Math.min(Number.isFinite(h?.since) ? h.since : Infinity, Number.isFinite(t) ? t : Date.now());
    await chrome.storage.local.set({ [HOLD_KEY]: { since, count: (h?.count || 0) + 1 } });
  } catch (e) { console.error('[Infinite History] no se pudo apuntar la visita retenida:', e); }
}

// Al arrancar: si el cifrado está en un estado en el que no se puede guardar nada, el «!» desde ya.
async function checkCryptoHealth() {
  try {
    const alert = await cryptoAlert();
    if (alert) { await setErrorBadge(true); console.error('[Infinite History]', alert); }
    return alert;
  } catch (e) { console.error('[Infinite History] estado del cifrado:', e); return null; }
}

function isInternalUrl(url) {
  return !url || /^(chrome-extension|brave|chrome|edge|about):/.test(url);
}

// Cada visita va al DIARIO v3 con su tipo de transición y la visita de origen.
// v0.10: la URL se guarda sin secretos (tokens, firmas, enlaces de un solo uso: v3/sanitize.js).
// A Brave se le pregunta con la URL original, que es la que conoce.
async function journalVisit(result) {
  if (isInternalUrl(result.url)) return;
  try {
    const t = result.lastVisitTime || Date.now();
    let tr = 0, vid = 0, ref = 0;
    try {
      const vs = await chrome.history.getVisits({ url: result.url });
      let best = null;
      for (const v of vs) if (!best || v.visitTime > best.visitTime) best = v;
      if (best) {
        tr = trCode(best.transition);
        vid = Number(best.visitId) || 0;
        ref = Number(best.referringVisitId) || 0;
      }
    } catch (e) { /* sin detalle de transicion: se guarda igual */ }
    await appendJournal({ t, url: sanitizeUrl(result.url), title: result.title || '', tr, vid, ref });
  } catch (err) {
    console.error('[Infinite History] diario v3 fallo:', err);
    if (err && CRYPTO_CODES.has(err.code)) await markHold(result.lastVisitTime || Date.now());
    reportCaptureError(Object.assign(new Error(captureMessage(err)), { code: err && err.code, crypto: !!(err && CRYPTO_CODES.has(err.code)) }));
  }
}

// ---------- primera instalación: crear la v3 desde Brave ----------

// ¿Hay datos de una versión anterior (base v2)? Se pregunta con indexedDB.databases(), que NO abre
// ni crea la base. Si existe, la v3 la construye la migración (que la lee y luego la borra), no esto.
async function hasLegacyData() {
  try {
    if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
      const dbs = await indexedDB.databases();
      return dbs.some(d => d && d.name === LEGACY_DB);
    }
  } catch (e) { /* sin lista de bases: se mira la marca de la importación antigua */ }
  const { initial_import_done } = await chrome.storage.local.get('initial_import_done');
  return !!initial_import_done;
}

// Últimos 90 días de Brave (lo que guarda Brave) + el diario que ya haya, en una instantanea nueva.
async function buildFromBrave() {
  const m = emptyModel();
  const items = await chrome.history.search({ text: '', startTime: Date.now() - 90 * DAY, maxResults: 1_000_000 });
  let visits = 0;
  for (const it of items) {
    if (isInternalUrl(it.url)) continue;
    let vs = [];
    try { vs = await chrome.history.getVisits({ url: it.url }); } catch (e) { /* se queda sin visitas */ }
    if (!vs.length && it.lastVisitTime) vs = [{ visitTime: it.lastVisitTime }];
    visits += mergeChromeVisits(m, sanitizeUrl(it.url), it.title || '', vs);
  }
  // Visitas que el diario ya recogió mientras tanto (mismo criterio que v3/migrate.js).
  const j = await readJournal(0);
  const fromJournal = applyJournal(m, j.map(r => r.rec));
  const upTo = j.length ? j[j.length - 1].key : 0;
  const meta = await saveSnapshot(m, upTo, { expectGen: null });   // falla si otra parte la creó entretanto
  return { braveUrls: items.length, visits, fromJournal, pages: meta.counts.pages, total: meta.counts.visits };
}

let bootstrapping = null;
function ensureV3() {
  if (!bootstrapping) bootstrapping = runEnsureV3().finally(() => { bootstrapping = null; });
  return bootstrapping;
}

async function runEnsureV3() {
  try {
    if (await checkCryptoHealth()) return;                // sin configuración de cifrado válida no se crea nada
    if (await getMeta('snapshot')) return;                // ya existe: no se toca
    if (await hasLegacyData()) {
      console.info('[Infinite History] hay datos de la v2: la v3 la crea la migración.');
      return;
    }
    const build = async () => (await getMeta('snapshot')) ? null : buildFromBrave();   // se mira otra vez dentro del candado
    const locks = typeof navigator !== 'undefined' && navigator.locks;
    const res = (locks && typeof locks.request === 'function')
      ? await locks.request('ih3-snapshot', build)
      : await build();
    if (res) {
      await chrome.storage.local.set({ [BOOT_KEY]: { done: true, at: Date.now(), ...res } });
      console.info('[Infinite History] v3 creada desde Brave:', res);
    }
  } catch (err) {
    if (err && err.code === 'IH3_CONFLICT') return;       // otra pestaña la creó a la vez: vale
    console.error('[Infinite History] no se pudo crear la v3:', err);
    // Se vuelve a intentar en el próximo arranque o actualización.
    await chrome.storage.local.set({ [BOOT_KEY]: { done: false, at: Date.now(), error: String(err && err.message ? err.message : err) } }).catch(() => {});
  }
}

// ---------- bloqueo automático ----------

async function lockNow(why) {
  try {
    await chrome.storage.session.remove(KEY_SLOT);
    console.info('[Infinite History] bloqueado:', why);
  } catch (e) { console.error('[Infinite History] no se pudo bloquear:', e); }
}

async function checkIdleLock() {
  const s = await chrome.storage.session.get([KEY_SLOT, LAST_USE]);
  if (s[KEY_SLOT] === undefined) return;                  // ya está bloqueado
  const last = Number(s[LAST_USE]) || 0;                  // sin marca de uso: se bloquea
  if (Date.now() - last > AUTOLOCK_IDLE_MS) await lockNow($t('30 min sin usar'));
}

async function ensureAutolockAlarm() {
  try {
    const a = await chrome.alarms.get(AUTOLOCK_ALARM);
    if (!a) await chrome.alarms.create(AUTOLOCK_ALARM, { periodInMinutes: AUTOLOCK_EVERY_MIN });
  } catch (e) { console.error('[Infinite History] alarma de bloqueo:', e); }
}

// ---------- listeners (en el nivel superior: MV3 despierta el service worker por ellos) ----------

chrome.history.onVisited.addListener((result) => { journalVisit(result); });

// Pantalla bloqueada (o sesión del sistema bloqueada): fuera la clave.
chrome.idle.onStateChanged.addListener((state) => {
  if (state === 'locked') lockNow($t('pantalla bloqueada'));
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AUTOLOCK_ALARM) checkIdleLock().catch(e => console.error('[Infinite History] bloqueo automatico:', e));
});

// Atajo -> ventana flotante (burbuja bajo el icono). El icono no tiene ventana propia: al pulsarlo se
// abre la página completa. popup.html vuelve a quitar la ventana al abrirse.
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'open-history') return;
  try {
    await chrome.action.setPopup({ popup: 'popup.html' });
    await chrome.action.openPopup();
  } catch (err) {
    console.warn('[Infinite History] No se pudo abrir la ventana flotante; abro la página completa.', err);
    await chrome.action.setPopup({ popup: '' }).catch(() => {});
    await openSearchPage();
  }
});

async function openSearchPage() {
  const url = chrome.runtime.getURL('search.html');
  const tabs = await chrome.tabs.query({ url: url + '*' });
  if (tabs.length) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    await chrome.windows.update(tabs[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

chrome.action.onClicked.addListener(() => { openSearchPage(); });

chrome.runtime.onInstalled.addListener(() => { ensureV3(); restoreErrorBadge(); ensureAutolockAlarm(); });
chrome.runtime.onStartup.addListener(() => { ensureV3(); restoreErrorBadge(); ensureAutolockAlarm(); });
restoreErrorBadge();
ensureAutolockAlarm();
