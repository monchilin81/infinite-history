// sec/lock-ui.js — capa «Historial bloqueado» para las páginas de la extensión.
// ensureUnlocked() resuelve cuando se puede leer el historial: enseguida si el cifrado no está activado o ya
// está desbloqueado; si no, tapa la página con la capa (Touch ID o contraseña de recuperación) y resuelve al
// desbloquear. Mientras tanto la página no debe leer ni mostrar nada del historial.
// Además: marca el uso ('ih.lastUse') con la actividad del usuario y, si se bloquea con la página abierta
// (bloqueo del Mac, 30 min sin uso, «Bloquear ahora» en otra pestaña), recarga la página para soltar de la
// memoria lo descifrado y volver a pedir el desbloqueo.
// v0.10.1: si falta la configuración del cifrado pero hay rastro de que estuvo activo (posible manipulación), o
// es de una versión anterior, la capa lo dice y lleva a Seguridad: NO ofrece activar de nuevo ni deja leer nada.
// Tras desbloquear, en segundo plano: cuarentena del diario, limpieza pendiente de lo antiguo y retirada de las
// claves anteriores a una rotación (sec/setup-core.js).
import { $t } from '../i18n.js';
import { ensureUnlocked as keyState, unlockWithPasskey, unlockWithRecovery, onLockChange, touch, REPAIR_KEY } from './keys.js';

const POPUP_WAIT_MS = 45000;
let ready = null;
let lockHandler = null;
let watching = false;

const isPopup = () => document.body && document.body.dataset.mode === 'popup';

// Hoja de estilos del buscador (la capa tiene sus estilos en ui/ui.css). En páginas que no la cargan
// (modelo.html, verify.html) se añade al principio del <head> para que sus estilos propios sigan mandando.
function ensureStyles() {
  if (document.querySelector('link[href$="ui/ui.css"]')) return;
  const l = document.createElement('link');
  l.rel = 'stylesheet';
  l.href = chrome.runtime.getURL('ui/ui.css');
  document.head.prepend(l);
}

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }

function watch() {
  if (watching) return;
  watching = true;
  const onUse = () => { touch().catch(() => {}); };
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'input']) addEventListener(ev, onUse, { passive: true, capture: true });
  onLockChange((unlocked) => {
    if (unlocked) return;
    if (lockHandler) lockHandler(); else location.reload();
  });
}

function errText(e) {
  if (!e) return $t('No se pudo desbloquear.');
  if (e.name === 'NotAllowedError') return $t('Touch ID cancelado o sin respuesta.');
  if (e.name === 'AbortError') return $t('Touch ID no ha respondido a tiempo.');
  if (e.name === 'InvalidStateError' || e.name === 'SecurityError') return $t('Brave no deja usar la passkey aquí: ') + e.message;
  return e.message || String(e);
}

function openSecurity() {
  chrome.tabs.create({ url: chrome.runtime.getURL('seguridad.html') });
  if (isPopup()) window.close();
}

// Tareas pendientes al desbloquear (no bloquean la página; los errores solo van a la consola).
function afterUnlock() {
  showRepairNotice();
  import('./setup-core.js').then(async (C) => {
    try { await C.resumePendingCleanup(); } catch (e) { console.warn('[Infinite History] limpieza pendiente:', e); }
    try { await C.retirePrevKeys(); } catch (e) { console.warn('[Infinite History] claves anteriores:', e); }
    try { await C.recoverHeldVisits(); } catch (e) { console.warn('[Infinite History] visitas retenidas:', e); }
  }).catch((e) => console.warn('[Infinite History]', e));
  import('../v3/store.js').then((S) => S.quarantineJournal()).catch((e) => console.warn('[Infinite History] cuarentena:', e));
}

// Aviso visible (v0.10.2): al desbloquear se detectó y se reparó una manipulación de la configuración del cifrado.
// Se queda hasta que se pulsa «Entendido» (también aparece en Seguridad).
async function showRepairNotice() {
  try {
    const n = (await chrome.storage.local.get(REPAIR_KEY))[REPAIR_KEY];
    if (!n || document.querySelector('.ih-repair')) return;
    ensureStyles();
    const box = el('div', 'ih-repair');
    box.setAttribute('role', 'alert');
    const msg = el('p', 'ih-msg');
    msg.dataset.kind = 'warn';
    msg.append(el('span', 'ih-dot'), document.createTextNode($t('Se detectó y se reparó una manipulación de la configuración del cifrado: ') + (n.reasons || []).join('; ') + $t('. Revisa Seguridad.')));
    const ok = el('button', 'ih-btn', $t('Entendido'));
    ok.type = 'button';
    ok.onclick = async () => { await chrome.storage.local.remove(REPAIR_KEY); box.remove(); };
    box.append(msg, ok);
    document.body.append(box);
  } catch (e) { console.warn('[Infinite History] aviso de reparación:', e); }
}

// Capa de aviso (configuración desaparecida o antigua). No se resuelve nunca: la página no debe leer nada.
function showAlert(st) {
  ensureStyles();
  document.documentElement.classList.add('ih-locked');
  const wrap = el('div', 'ih-lock');
  wrap.setAttribute('role', 'alertdialog');
  wrap.setAttribute('aria-modal', 'true');
  wrap.setAttribute('aria-labelledby', 'ih-lock-title');
  const card = el('div', 'ih-lock-card');
  const icon = el('div', 'ih-lock-icon ih-lock-icon-alert');
  icon.innerHTML = '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5 2.8 19.5h18.4L12 3.5z"/><path d="M12 10v4.5"/><circle cx="12" cy="17.2" r=".6" fill="currentColor"/></svg>';
  const missing = st.state === 'missing';
  const title = el('h2', '', missing ? $t('La configuración del cifrado ha desaparecido') : $t('Hay que reactivar el cifrado'));
  title.id = 'ih-lock-title';
  const text = el('p', 'ih-lock-text', missing
    ? $t('La configuración del cifrado ha desaparecido: posible manipulación. Hay datos cifrados o marcas de que el cifrado estaba activo, así que no se lee ni se guarda nada en claro. Mira los detalles en Seguridad.')
    : (st.problem || $t('La configuración del cifrado es de una versión anterior.')));
  const go = el('button', 'ih-btn ih-btn-primary', $t('Abrir Seguridad'));
  go.type = 'button';
  go.onclick = openSecurity;
  const actions = el('div', 'ih-lock-actions');
  actions.append(go);
  card.append(icon, title, text, actions);
  wrap.append(card);
  document.body.append(wrap);
  go.focus();
  return new Promise(() => {});
}

function openFullPage() {
  chrome.tabs.create({ url: chrome.runtime.getURL('search.html') });
  window.close();
}

// Construye la capa y resuelve cuando se desbloquea.
function showOverlay(st = null) {
  ensureStyles();
  document.documentElement.classList.add('ih-locked');
  return new Promise((resolve) => {
    const wrap = el('div', 'ih-lock');
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-labelledby', 'ih-lock-title');
    const card = el('div', 'ih-lock-card');
    const icon = el('div', 'ih-lock-icon');
    icon.innerHTML = '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/></svg>';
    const title = el('h2', '', $t('Historial bloqueado'));
    title.id = 'ih-lock-title';
    const text = el('p', 'ih-lock-text', st && st.state === 'tampered'
      ? $t('La configuración del cifrado ha sido modificada (posible manipulación). Al desbloquear se comprueba con tu clave y, si se puede, se repara; mientras tanto no se guarda nada.')
      : $t('Tu historial está cifrado en este Mac. Desbloquéalo para buscar en él.'));
    const touchBtn = el('button', 'ih-btn ih-btn-primary', $t('Desbloquear con Touch ID'));
    touchBtn.type = 'button';
    const recLink = el('button', 'ih-link', $t('Usar contraseña de recuperación'));
    recLink.type = 'button';
    const rec = el('div', 'ih-lock-rec');
    rec.hidden = true;
    const pw = el('input', 'ih-input');
    pw.type = 'password'; pw.autocomplete = 'current-password'; pw.spellcheck = false;
    pw.placeholder = $t('Contraseña de recuperación');
    pw.setAttribute('aria-label', $t('Contraseña de recuperación'));
    const recBtn = el('button', 'ih-btn', $t('Desbloquear'));
    recBtn.type = 'button';
    rec.append(pw, recBtn);
    const msg = el('p', 'ih-msg');
    msg.setAttribute('role', 'status');
    msg.hidden = true;
    const actions = el('div', 'ih-lock-actions');
    actions.append(touchBtn, recLink);
    card.append(icon, title, text, actions, rec);
    let full = null;
    if (isPopup()) {
      full = el('button', 'ih-link', $t('Desbloquear en la página completa ↗'));
      full.type = 'button';
      full.onclick = openFullPage;
      const note = el('p', 'ih-lock-note', $t('Si el diálogo de Touch ID cierra esta ventana, desbloquea en la página completa.'));
      card.append(full, note);
    }
    card.append(msg);
    wrap.append(card);
    document.body.append(wrap);

    let busy = false;
    const say = (kind, t) => { msg.hidden = !t; msg.dataset.kind = kind; msg.textContent = ''; if (t) { msg.append(el('span', 'ih-dot'), document.createTextNode(t)); } };
    const setBusy = (b) => { busy = b; touchBtn.disabled = b; recBtn.disabled = b; pw.disabled = b; };
    const done = () => {
      wrap.remove();
      document.documentElement.classList.remove('ih-locked');
      resolve();
    };

    touchBtn.onclick = async () => {
      if (busy) return;
      setBusy(true);
      say('work', $t('Esperando a Touch ID…'));
      const ctl = new AbortController();
      const timer = isPopup() ? setTimeout(() => ctl.abort(), POPUP_WAIT_MS) : 0;
      try {
        await unlockWithPasskey({ signal: ctl.signal });
        done();
        afterUnlock();
      } catch (e) {
        console.warn('[Infinite History] desbloqueo con Touch ID:', e);
        say('err', errText(e) + (isPopup() ? $t(' Prueba en la página completa.') : ''));
        if (full) full.classList.add('ih-link-strong');
      } finally { clearTimeout(timer); setBusy(false); }
    };
    recLink.onclick = () => { rec.hidden = !rec.hidden; if (!rec.hidden) pw.focus(); };
    const tryRec = async () => {
      if (busy || !pw.value) return;
      setBusy(true);
      say('work', $t('Comprobando la contraseña…'));
      try {
        await unlockWithRecovery(pw.value);
        pw.value = '';
        done();
        afterUnlock();
      } catch (e) {
        say('err', e && e.code === 'IH_BAD_PASSWORD' ? $t('Contraseña incorrecta.') : errText(e));
        pw.select();
      } finally { setBusy(false); }
    };
    recBtn.onclick = tryRec;
    pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); tryRec(); } });
    touchBtn.focus();
  });
}

// opts.onLock: qué hacer si se bloquea con la página abierta (por defecto, recargar).
export function ensureUnlocked(opts = {}) {
  if (opts.onLock) lockHandler = opts.onLock;
  if (!ready) {
    ready = (async () => {
      const st = await keyState();
      if (opts.allowAlert !== true && (st.state === 'missing' || st.state === 'stale')) await showAlert(st);
      watch();
      if (st.configured && !st.unlocked) await showOverlay(st);
      else if (st.configured) showRepairNotice();
      if (st.configured) touch(true).catch(() => {});
      return keyState();
    })();
    ready.catch(() => { ready = null; });
  }
  return ready;
}

// Solo vigilar (marca de uso y aviso al bloquearse), sin tapar la página. onLock: qué hacer al bloquearse.
export function watchSession(onLock) { if (onLock) lockHandler = onLock; watch(); }

// Para seguridad.html: vuelve a pedir el desbloqueo aunque ya se hubiera resuelto antes.
export function requestUnlock() { ready = null; return ensureUnlocked(); }
