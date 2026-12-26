// ui/backup-ui.js — «Exportar copia» e «Importar copia» en la página completa (search.html).
// Módulo aparte de ui/app.js: solo usa la cabecera (#backupExport, #backupImport) y su aviso (#backupNote).
// Desde la F4 las copias se exportan SIEMPRE cifradas (v3/backup.js, encryptBackupText): antes de activar el
// cifrado, «Exportar copia» no exporta y lleva a seguridad.html (la activación hace su propia copia cifrada).
import { $t, LOC } from '../i18n.js';
import { loadModel, saveSnapshot } from '../v3/store.js';
import { parseBackupText, normalizeBackup, mergeNormalized, isEncryptedBackup, decryptBackup } from '../v3/backup.js';
import { getCryptoMeta, isConfigured, getKeys } from '../sec/keys.js';
import { pickBackupFile, writeEncryptedBackup } from '../sec/backup-file.js';
import { ensureUnlocked } from '../sec/lock-ui.js';

const $ = (s) => document.querySelector(s);
const exportBtn = $('#backupExport'), importBtn = $('#backupImport'), note = $('#backupNote');
const fmt = (n) => n.toLocaleString(LOC);
let busy = false;

if (exportBtn && importBtn && note) {
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = '.json,application/json';
  picker.hidden = true;
  document.body.append(picker);

  exportBtn.addEventListener('click', () => { if (!busy) askExport(); });
  // Antes de activar el cifrado el botón aparece apagado (sigue siendo pulsable para explicar por qué).
  getCryptoMeta({ fresh: true }).then((m) => {
    if (isConfigured(m)) return;
    exportBtn.classList.add('navbtn-off');
    exportBtn.setAttribute('aria-disabled', 'true');
    exportBtn.title = $t('Las copias se exportan cifradas: activa antes el cifrado en Seguridad');
  }).catch(() => {});
  importBtn.addEventListener('click', () => { if (!busy) picker.click(); });
  picker.addEventListener('change', () => {
    const f = picker.files && picker.files[0];
    picker.value = '';
    if (f) run(() => prepareImport(f));
  });
}

// ---------- aviso bajo la cabecera: punto de color + texto + botones ----------
// kind: 'work' (en curso) | 'info' | 'ok' | 'warn' | 'err'. extraEl: elemento opcional (p. ej. un campo).
function show(kind, lines, actions = [], extraEl = null) {
  note.textContent = '';
  note.dataset.kind = kind;
  const dot = document.createElement('span');
  dot.className = 'bk-dot';
  dot.setAttribute('aria-hidden', 'true');
  const body = document.createElement('div');
  body.className = 'bk-body';
  for (const [i, l] of [].concat(lines).entries()) {
    const p = document.createElement('p');
    if (i > 0) p.className = 'bk-sub';
    p.textContent = l;
    body.append(p);
  }
  if (extraEl) body.append(extraEl);
  if (actions.length || kind !== 'work') {
    const row = document.createElement('div');
    row.className = 'bk-actions';
    for (const a of actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = a.primary ? 'bk-btn bk-primary' : 'bk-btn';
      b.textContent = a.label;
      b.addEventListener('click', a.onClick);
      row.append(b);
    }
    if (kind !== 'work' && !actions.some(a => a.closes)) {
      const x = document.createElement('button');
      x.type = 'button'; x.className = 'bk-btn'; x.textContent = $t('Cerrar');
      x.addEventListener('click', hide);
      row.append(x);
    }
    body.append(row);
  }
  note.append(dot, body);
  note.hidden = false;
}
function hide() { note.hidden = true; note.textContent = ''; }

async function run(fn) {
  if (busy) return;
  busy = true; exportBtn.disabled = true; importBtn.disabled = true;
  try { await ensureUnlocked(); await fn(); }
  catch (e) {
    console.error('[Infinite History] copia:', e);
    show('err', [$t('No se pudo completar: ') + (e && e.message ? e.message : e)]);
  } finally {
    busy = false; exportBtn.disabled = false; importBtn.disabled = false;
  }
}

// Exclusión con otras pestañas que también guarden la instantánea (si el navegador lo permite).
const withLock = (fn) => (navigator.locks && navigator.locks.request) ? navigator.locks.request('ih3-snapshot', fn) : fn();

// ---------- exportar ----------
// La copia va cifrada con la clave del historial (DEK) y lleva la DEK envuelta con la contraseña de recuperación:
// en este equipo se abre sin teclear nada; en otro, con la contraseña de recuperación.
async function askExport() {
  let meta = null;
  try { meta = await getCryptoMeta({ fresh: true }); } catch (e) { console.warn(e); }
  if (!isConfigured(meta)) {
    show('info', [
      $t('Las copias se exportan siempre cifradas, y el cifrado todavía no está activado.'),
      $t('Actívalo en Seguridad: la activación hace ella misma la primera copia cifrada.')
    ], [
      { label: $t('Ir a Seguridad'), primary: true, onClick: () => { location.href = chrome.runtime.getURL('seguridad.html'); } },
      { label: $t('Cancelar'), closes: true, onClick: hide },
    ]);
    return;
  }
  show('info', [
    $t('La copia contiene todo tu historial, cifrado.'),
    $t('En este equipo se abre sin más; en otro te pedirá la contraseña de recuperación (la de ahora: si la cambias, esta copia seguirá abriéndose con la de hoy).')
  ], [
    { label: self.showSaveFilePicker ? $t('Elegir dónde guardar') : $t('Descargar copia'), primary: true, onClick: () => run(doExport) },
    { label: $t('Cancelar'), closes: true, onClick: hide },
  ]);
}

async function doExport() {
  const handle = await pickBackupFile();           // primero (necesita el clic del usuario)
  if (!handle) { hide(); return; }
  show('work', [$t('Preparando la copia cifrada…')]);
  const { model } = await loadModel();
  if (!model) throw new Error($t('todavía no hay base v3 que copiar.'));
  const r = await writeEncryptedBackup(handle, model);
  if (r.downloaded) {
    show('ok', [
      $t`Copia cifrada descargada: ${handle.name} · ${fmt(r.counts.pages)} páginas y ${fmt(r.counts.visits)} visitas (${(r.bytes / 1048576).toFixed(1)} MB).`,
      $t('Comprueba que está en tu carpeta de descargas. Para abrirla en otro equipo hará falta la contraseña de recuperación.')
    ]);
    return;
  }
  show('ok', [
    $t`Copia cifrada guardada: ${handle.name} · ${fmt(r.counts.pages)} páginas y ${fmt(r.counts.visits)} visitas (${(r.bytes / 1048576).toFixed(1)} MB).`,
    $t('Para abrirla en otro equipo hará falta la contraseña de recuperación.')
  ]);
}

// ---------- importar ----------
async function prepareImport(file) {
  show('work', [$t`Leyendo ${file.name}…`]);
  // Se valida TODO antes de abrir la base: si algo no cuadra, no se escribe nada.
  let data;
  try { data = parseBackupText(await file.text()); }
  catch (e) { show('err', [$t('Archivo rechazado, no se ha importado nada.'), e && e.message ? e.message : String(e)]); return; }
  if (isEncryptedBackup(data)) return openEncrypted(file, data, null);
  return confirmImport(file, data, false);
}

// Copia cifrada: primero con la clave de esta instalación; si no la abre, se pide la contraseña de recuperación.
async function openEncrypted(file, data, password) {
  show('work', [password ? $t('Comprobando la contraseña…') : $t`Descifrando ${file.name}…`]);
  const keys = await getKeys();
  let text;
  try {
    text = await decryptBackup(data, { dek: keys ? keys.dek : null, password });
  } catch (e) {
    if (e && (e.code === 'IH_NEED_PASSWORD' || e.code === 'IH_BAD_PASSWORD')) { askPassword(file, data, e.message); return; }
    show('err', [$t('Archivo rechazado, no se ha importado nada.'), e && e.message ? e.message : String(e)]);
    return;
  }
  let inner;
  try { inner = parseBackupText(text); if (isEncryptedBackup(inner)) throw new Error($t('copia cifrada dentro de otra')); }
  catch (e) { show('err', [$t('Archivo rechazado, no se ha importado nada.'), e && e.message ? e.message : String(e)]); return; }
  return confirmImport(file, inner, true);
}

function askPassword(file, data, why) {
  const box = document.createElement('div');
  box.className = 'bk-field';
  const pw = document.createElement('input');
  pw.type = 'password'; pw.autocomplete = 'current-password'; pw.className = 'ih-input';
  pw.placeholder = $t('Contraseña de recuperación'); pw.setAttribute('aria-label', $t('Contraseña de recuperación'));
  box.append(pw);
  const go = () => { if (pw.value) { const v = pw.value; pw.value = ''; run(() => openEncrypted(file, data, v)); } };
  pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
  show('warn', [why], [
    { label: $t('Abrir copia'), primary: true, onClick: go },
    { label: $t('Cancelar'), closes: true, onClick: hide },
  ], box);
  pw.focus();
}

function confirmImport(file, data, encrypted) {
  let norm;
  try { norm = normalizeBackup(data); }
  catch (e) { show('err', [$t('Archivo rechazado, no se ha importado nada.'), e && e.message ? e.message : String(e)]); return; }
  const kind = norm.version === 1 ? $t('exportación antigua (versión 1)') : encrypted ? $t('copia cifrada') : $t('copia versión 3 (sin cifrar)');
  show('info', [
    $t`${file.name}: ${kind} con ${fmt(norm.pages.length)} páginas y ${fmt(norm.visits.length)} visitas.`,
    $t('Se fusiona con lo que ya tienes: no se borra ni se reordena nada, y lo repetido no se duplica.') +
      (norm.sanitized ? $t` A ${fmt(norm.sanitized)} direcciones se les quitan los datos de inicio de sesión antes de guardarlas.` : '')
  ], [
    { label: $t('Importar'), primary: true, onClick: () => run(() => doImport(norm)) },
    { label: $t('Cancelar'), closes: true, onClick: hide },
  ]);
}

async function doImport(norm) {
  show('work', [$t('Importando… no cierres esta pestaña.')]);
  const res = await withLock(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { model, meta, upTo } = await loadModel();
      if (!model) throw new Error($t('todavía no hay base v3. Abre verify.html, pulsa «Construir v3» y vuelve a importar.'));
      const r = mergeNormalized(model, norm);
      if (!r.pagesAdded && !r.visitsAdded && !r.completed) return r;            // nada que guardar
      // upTo = último registro del diario integrado en «model» (sin saltarse ninguno ilegible): solo se
      // borra hasta ahí; lo que el service worker añada después sigue en el diario. expectGen: si otra
      // pestaña guardó una instantánea mientras tanto, saveSnapshot aborta sin tocar nada y se repite.
      try { await saveSnapshot(model, upTo, { expectGen: meta.gen }); }
      catch (e) { if (e && e.code === 'IH3_CONFLICT') continue; throw e; }
      r.saved = true;
      return r;
    }
    throw new Error($t('la base cambió varias veces mientras se importaba; inténtalo de nuevo.'));
  });
  if (!res.saved) {
    show('ok', [$t`Nada nuevo: las ${fmt(res.visitsInFile)} visitas del archivo ya estaban.`]);
    return;
  }
  const extra = [];
  if (res.skipped) extra.push($t`${fmt(res.skipped)} ya estaban`);
  if (res.completed) extra.push($t`${fmt(res.completed)} completadas con su origen`);
  show('ok', [
    $t`Importado: ${fmt(res.pagesAdded)} páginas y ${fmt(res.visitsAdded)} visitas nuevas${extra.length ? ' (' + extra.join(', ') + ')' : ''}.`,
    $t('Recarga la página para buscar en lo importado.')
  ], [{ label: $t('Recargar'), primary: true, onClick: () => location.reload() }]);
}
