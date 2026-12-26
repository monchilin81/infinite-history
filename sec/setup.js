// sec/setup.js — seguridad.html: activar el cifrado (asistente por pasos) y, ya activado, su estado y ajustes.
// La lógica está en sec/setup-core.js; aquí solo la interfaz. Nada de esta página muestra el historial.
import { $t, LOC } from '../i18n.js';
import { ensureUnlocked as keyState, adoptKeys, lock, getCryptoMeta, unwrapWithPassword, dekRawFromPasskey } from './keys.js';
import { requestUnlock, watchSession } from './lock-ui.js';
import { calibratePbkdf2, randomBytes, sameBytes } from './crypto.js';
import {
  passwordProblem, MIN_PASSWORD, createPasskey, confirmPrf, createCryptoMeta, storeNewCryptoMeta, migrateToEncrypted,
  verifyEncrypted, runFullCheck, legacyDbExists, deleteLegacyDb, resumePendingCleanup, changeRecoveryPassword, replacePasskey,
  rotateKeys, retirePrevKeys, quarantineSummary, startFromScratch, RESET_PHRASE, passwordWarning, recoverHeldVisits,
  discardVectorIndex,
} from './setup-core.js';
import { REPAIR_KEY } from './keys.js';
import { loadIndex } from '../semantic/vectors.js';
import { pickBackupFile, writeEncryptedBackup, isSameBackup } from './backup-file.js';
import { loadModel, getMeta, quarantineJournal } from '../v3/store.js';
import { buildV3 } from '../v3/migrate.js';
import { legacyRetired } from '../v3/legacy.js';
import { sanitizeUrl } from '../v3/sanitize.js';
import { rescueFromBrave, readRescueLog, rescueSummary, removeOldKeys, CAPTURE_ERRORS_KEY } from '../v3/rescue.js';

const app = document.getElementById('app');
const fmt = (n) => Number(n).toLocaleString(LOC);
const fdate = (t) => (t ? new Date(t).toLocaleString(LOC, { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
function btn(label, onClick, primary = false) { const b = el('button', primary ? 'ih-btn ih-btn-primary' : 'ih-btn', label); b.type = 'button'; b.onclick = onClick; return b; }
function msgEl(kind, text) {
  const p = el('p', 'ih-msg'); p.dataset.kind = kind;
  p.append(el('span', 'ih-dot'), document.createTextNode(text));
  return p;
}
function pwField(label, auto = 'new-password') {
  const l = el('label', '', label);
  const i = el('input', 'ih-input'); i.type = 'password'; i.autocomplete = auto; i.spellcheck = false;
  l.append(i);
  return { label: l, input: i };
}
const errText = (e) => {
  if (!e) return $t('Error desconocido.');
  if (e.name === 'NotAllowedError') return $t('Touch ID cancelado o sin respuesta.');
  if (e.name === 'InvalidStateError') return $t('Ya existe una passkey igual en este Mac: ') + e.message;
  return e.message || String(e);
};
const backupName = () => { const d = new Date(), z = (x) => String(x).padStart(2, '0'); return $t`infinite-history-antes-de-cifrar-${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}.json`; };

// Si se bloquea con la página abierta, se vuelve a pintar el estado (sin recargar en mitad de un paso).
let running = false;
watchSession(() => { if (!running) start(); });

// ======================================================= asistente de activación
const STEPS = [
  { id: 'a', title: $t('Contraseña de recuperación'),
    text: $t`Genérala con un gestor de contraseñas (${MIN_PASSWORD} caracteres o más), guárdala allí y pégala aquí dos veces. Sirve para entrar si Touch ID falla, si cambias de Mac y para abrir las copias en otro equipo.` },
  { id: 'b', title: 'Touch ID',
    text: $t('Se crea una passkey en este Mac y se comprueba que Brave saca de ella siempre la misma clave. Touch ID te lo pedirá tres veces (crearla y dos comprobaciones). Si Brave no lo permite, se para aquí sin tocar nada.') },
  { id: 'c', title: $t('Claves'),
    text: $t('Se genera la clave del historial y se guarda envuelta con Touch ID y con la contraseña de recuperación. Nunca se guarda en claro.') },
  { id: 'd', title: $t('Copia de seguridad cifrada'),
    text: $t('Antes de cambiar nada, guarda una copia completa y cifrada del historial. Se abre con la contraseña de recuperación.') },
  { id: 'e', title: $t('Cifrar el historial'),
    text: $t('Se cifra todo lo guardado y se quitan de las direcciones los datos de inicio de sesión. Es una sola operación: si algo falla, queda todo como estaba. No cierres la pestaña.') },
  { id: 'f', title: $t('Comprobación'),
    text: $t('Se vuelve a leer y descifrar todo (páginas, visitas, diario e índice de significado) y se compara con lo de antes.') },
  { id: 'g', title: $t('Borrar lo antiguo en claro'),
    text: $t('Solo si la comprobación cuadra: se borran la base antigua sin cifrar y los restos sin cifrar que queden en los archivos de la extensión.') },
];

let W = null;
function newWizard(resume) {
  W = { st: {}, out: {}, password: null, prf: null, credId: null, prfSalt: null, resume };
  for (const s of STEPS) W.st[s.id] = 'todo';
  if (resume) { W.st.a = W.st.b = W.st.c = 'ok'; W.st.d = 'active'; } else W.st.a = 'active';
}
const setSt = (id, st, out) => { W.st[id] = st; if (out !== undefined) W.out[id] = out; renderWizard(); };

// ¿Hay ya historial v3 (instantánea) y base antigua v2? Hace falta la v3 antes de empezar (paso a).
async function v3Status() {
  let legacy = null;
  try { legacy = (await legacyRetired()) ? false : await legacyDbExists(); } catch { legacy = null; }
  return { snapshot: !!(await getMeta('snapshot')), legacy };
}

// Sin instantánea v3: se construye desde la base antigua (si existe) antes de empezar; si no hay ninguna de las
// dos, la crea la extensión sola al arrancar.
function v3Gate() {
  const s = el('div', 'sec-section');
  s.append(el('h3', '', $t('Antes de empezar: falta el historial en el formato nuevo (v3)')));
  const out = el('div');
  if (W.v3.legacy !== false) {
    s.append(el('p', '', $t('Tu historial sigue en la base antigua (v2). Primero se construye la v3 a partir de ella y de lo que Brave guarda de los últimos 90 días; después ya se puede cifrar. La base antigua no se toca.')));
    const r = el('div', 'sec-row');
    r.append(btn($t('Construir la v3 ahora'), () => guardedGate(out), true));
    s.append(r);
  } else {
    s.append(el('p', '', $t('Todavía no hay historial que cifrar: la extensión lo crea sola al instalarse o al arrancar Brave. Reinicia Brave, espera un minuto y vuelve a esta página.')));
  }
  s.append(out);
  return s;
}
async function guardedGate(out) {
  if (running) return;
  running = true;
  out.textContent = ''; out.append(msgEl('work', $t('Construyendo la v3… no cierres esta pestaña.')));
  try {
    if (W.resume) await ensureReady();
    const r = await buildV3((t) => { out.textContent = ''; out.append(msgEl('work', t)); });
    W.v3 = await v3Status();
    W.out.gate = { kind: 'ok', text: $t`v3 construida: ${fmt(r.pages)} páginas y ${fmt(r.visits)} visitas.` };
  } catch (e) {
    out.textContent = ''; out.append(msgEl('err', errText(e)));
    running = false;
    return;
  }
  running = false;
  renderWizard();
}

function renderWizard() {
  app.textContent = '';
  if (W.v3 && !W.v3.snapshot && W.st.e !== 'ok') {
    app.append(el('p', 'sec-intro', W.resume
      ? $t('La activación del cifrado quedó a medias y todavía no hay historial v3 que cifrar.')
      : $t('Cifra todo lo que guarda la extensión, para que un programa que copie tu perfil de Brave no pueda leer tu historial. Se desbloquea con Touch ID.')));
    app.append(v3Gate());
    return;
  }
  if (W.out.gate) app.append(msgEl(W.out.gate.kind, W.out.gate.text));
  if (W.resume) {
    app.append(el('p', 'sec-intro', $t('La activación del cifrado quedó a medias: las claves ya están creadas y las visitas nuevas ya se guardan cifradas, pero falta cifrar el resto. Sigue desde la copia de seguridad.')));
  } else {
    app.append(el('p', 'sec-intro', $t('Cifra todo lo que guarda la extensión, para que un programa que copie tu perfil de Brave no pueda leer tu historial. Se desbloquea con Touch ID.')));
  }
  const list = el('ol', 'sec-steps');
  for (const s of STEPS) {
    const li = el('li', 'sec-step'); li.dataset.st = W.st[s.id];
    li.append(el('span', 'sec-dot'));
    const h = el('h3', '', `${s.id}) ${s.title}`);
    const body = el('div', 'sec-body');
    body.append(el('p', 'sec-text', s.text));
    const extra = stepBody(s.id);
    if (extra) body.append(extra);
    li.append(h, body);
    list.append(li);
  }
  app.append(list);
  if (W.st.g === 'ok') {
    const done = el('div', 'sec-section');
    done.append(el('h3', '', $t('Listo: tu historial está cifrado')));
    done.append(el('p', '', $t('Desde ahora, al abrir el buscador te pedirá Touch ID si está bloqueado. Las copias antiguas sin cifrar que tengas guardadas, bórralas.')));
    const row = el('div', 'sec-row');
    row.append(btn($t('Ir al buscador'), () => { location.href = 'search.html'; }, true), btn($t('Ver el estado'), () => { W = null; start(); }));
    done.append(row);
    app.append(done);
  }
}

function outMsg(id) { const o = W.out[id]; return o ? msgEl(o.kind, o.text) : null; }

function stepBody(id) {
  const st = W.st[id];
  const wrap = el('div');
  const o = outMsg(id);
  if (st === 'active' || (st === 'err' && !running)) {
    if (id === 'a') wrap.append(formA());
    if (id === 'b') { const row = el('div', 'sec-row'); row.append(btn($t('Crear passkey con Touch ID'), stepB, true)); wrap.append(row); }
    if (id === 'd') {
      const row = el('div', 'sec-row');
      if (W.downloaded) row.append(btn($t('Elegir el archivo descargado'), checkDownload, true), btn($t('Descargar otra vez'), stepD));
      else row.append(btn($t('Guardar copia cifrada…'), stepD, true));
      wrap.append(row);
    }
    if (id === 'e') {
      const row = el('div', 'sec-row');
      row.append(btn($t('Cifrar ahora'), stepE, true));
      wrap.append(row);
    }
    if (id === 'g' && st === 'err') { const row = el('div', 'sec-row'); row.append(btn($t('Reintentar'), stepG, true)); wrap.append(row); }
  }
  if (o) wrap.append(o);
  return wrap.childNodes.length ? wrap : null;
}

function formA() {
  const f = el('div', 'sec-form');
  const p1 = pwField($t('Contraseña de recuperación')), p2 = pwField($t('Repítela'));
  const ck = el('label', 'sec-check');
  const c = el('input'); c.type = 'checkbox';
  ck.append(c, document.createTextNode($t('Entiendo que si pierdo la passkey Y esta contraseña, mi historial se pierde para siempre: nadie puede recuperarlo. La he guardado en mi gestor de contraseñas.')));
  const warn = el('p', 'sec-warn', $t('Sin Touch ID y sin esta contraseña no hay forma de descifrar el historial (ni las copias). Guárdala antes de seguir.'));
  const row = el('div', 'sec-row');
  const msg = el('div');
  row.append(btn($t('Continuar'), () => {
    msg.textContent = '';
    const prob = passwordProblem(p1.input.value, p2.input.value);
    if (prob) { msg.append(msgEl('err', prob)); return; }
    if (!c.checked) { msg.append(msgEl('err', $t('Marca la casilla para confirmar que la has guardado.'))); return; }
    const warn = passwordWarning(p1.input.value);
    W.password = p1.input.value;
    p1.input.value = p2.input.value = '';
    c.checked = false;
    W.st.a = 'ok'; W.out.a = { kind: warn ? 'warn' : 'ok', text: $t('Contraseña lista (no se guarda en ningún sitio; solo se usa para envolver la clave).') + (warn ? ' ' + warn : '') };
    W.st.b = 'active';
    renderWizard();
  }, true));
  f.append(p1.label, p2.label, ck, warn, row, msg);
  return f;
}

async function guarded(id, fn) {
  if (running) return;
  running = true;
  try { await fn(); }
  catch (e) {
    console.error('[Infinite History] activación:', e);
    setSt(id, 'err', { kind: 'err', text: errText(e) });
  } finally { running = false; renderWizard(); }
}

// Si el paso b falla, la contraseña se borra de la memoria y hay que volver a escribirla (paso a).
function forgetPassword() {
  W.password = null;
  W.st.a = 'active';
  W.st.b = 'todo';
  W.out.a = { kind: 'info', text: $t('Por seguridad, la contraseña se ha borrado de la memoria: vuelve a escribirla para intentarlo otra vez.') };
}

function stepB() {
  return guarded('b', async () => {
    try { await stepBInner(); }
    catch (e) { W.out.b = { kind: 'err', text: errText(e) + $t(' No se ha tocado nada.') }; forgetPassword(); return; }
    if (W.st.b === 'err') forgetPassword();
  });
}
async function stepBInner() {
  {
    setSt('b', 'work', { kind: 'work', text: $t('Crea la passkey con Touch ID…') });
    const { credId, prfEnabled } = await createPasskey();
    if (prfEnabled === false) {
      setSt('b', 'err', { kind: 'err', text: $t('Brave no ofrece PRF con esta passkey: no se puede cifrar con Touch ID. No se ha tocado nada del historial (borra la passkey «Infinite History» de Contraseñas si quieres).') });
      return;
    }
    const prfSalt = randomBytes(32);
    setSt('b', 'work', { kind: 'work', text: $t('Comprobación: pon el dedo dos veces más…') });
    let prf;
    try { prf = await confirmPrf(credId, prfSalt); }
    catch (e) {
      const t = e && e.code === 'IH_NO_PRF' ? $t('Brave no devuelve la clave de la passkey (PRF): no se puede cifrar con Touch ID. No se ha tocado nada.') : errText(e) + $t(' No se ha tocado nada.');
      setSt('b', 'err', { kind: 'err', text: t });
      return;
    }
    Object.assign(W, { credId, prfSalt, prf });
    W.st.b = 'ok'; W.out.b = { kind: 'ok', text: $t('Passkey creada: Touch ID da siempre la misma clave.') };
    await stepC();
  }
}

async function stepC() {
  setSt('c', 'work', { kind: 'work', text: $t('Midiendo este Mac para la contraseña de recuperación y generando claves…') });
  try {
    const iter = await calibratePbkdf2(750);
    const { meta, dekRaw, pkcs8 } = await createCryptoMeta({ password: W.password, credId: W.credId, prfOutput: W.prf, prfSalt: W.prfSalt, iter });
    await storeNewCryptoMeta(meta);
    await adoptKeys(dekRaw, pkcs8, meta);
    W.st.c = 'ok'; W.out.c = { kind: 'ok', text: $t`Claves creadas (contraseña de recuperación: PBKDF2 con ${fmt(iter)} iteraciones). Desde ahora las visitas nuevas se guardan cifradas.` };
    W.st.d = 'active';
  } catch (e) {
    W.st.c = 'err'; W.out.c = { kind: 'err', text: errText(e) + $t(' Vuelve a cargar esta página para empezar de nuevo.') };
  } finally {
    if (W.prf) W.prf.fill(0);
    W.password = null; W.prf = null;
  }
  renderWizard();
}

function stepD() {
  return guarded('d', async () => {
    const handle = await pickBackupFile(backupName());         // lo primero: necesita el clic
    if (!handle) { setSt('d', 'active', { kind: 'info', text: $t('Cancelado: no se ha guardado nada.') }); return; }
    if (!(await ensureReady())) return;
    setSt('d', 'work', { kind: 'work', text: $t('Preparando y comprobando la copia cifrada…') });
    const { model } = await loadModel();
    if (!model) throw new Error($t('No hay base v3 que copiar. Abre verify.html y pulsa «Construir v3».'));
    const r = await writeEncryptedBackup(handle, model);
    if (r.downloaded) {
      // Una descarga se puede cancelar o bloquear sin que la página se entere: no se sigue hasta ver el archivo.
      W.downloaded = { name: handle.name, r };
      setSt('d', 'active', { kind: 'info', text: $t`Copia descargada como «${handle.name}». Para seguir, elige ese archivo en tu carpeta de descargas: así se comprueba que se ha guardado bien.` });
      return;
    }
    backupDone(handle.name, r);
  });
}
function backupDone(name, r) {
  W.downloaded = null;
  W.st.d = 'ok';
  W.out.d = { kind: 'ok', text: $t`Copia cifrada guardada en «${name}»: ${fmt(r.counts.pages)} páginas y ${fmt(r.counts.visits)} visitas (${(r.bytes / 1048576).toFixed(1)} MB).` };
  W.st.e = 'active';
}
function checkDownload() {
  const i = el('input'); i.type = 'file'; i.accept = '.json,application/json'; i.hidden = true;
  i.onchange = () => {
    const f = i.files && i.files[0];
    i.remove();
    if (f) guarded('d', async () => {
      if (!W.downloaded) return;
      const { r } = W.downloaded;
      if (await isSameBackup(f, r.sha)) backupDone(f.name, r);
      else setSt('d', 'active', { kind: 'err', text: $t`«${f.name}» no es la copia que se acaba de descargar. Elige el archivo correcto o descárgala otra vez.` });
    });
  };
  document.body.append(i);
  i.click();
}

// Antes de un paso que lee o escribe cifrado: tiene que estar desbloqueado.
async function ensureReady() {
  const st = await keyState();
  if (st.configured && !st.unlocked) { await requestUnlock(); }
  return true;
}

function stepE() {
  return guarded('e', async () => {
    if (!(await ensureReady())) return;
    setSt('e', 'work', { kind: 'work', text: $t('Cifrando… no cierres esta pestaña.') });
    const res = await migrateToEncrypted({ sanitizeUrl, onProgress: (t) => setSt('e', 'work', { kind: 'work', text: t }) });
    const extra = [];
    if (res.sanitized) extra.push($t`${fmt(res.sanitized)} direcciones limpiadas`);
    if (res.duplicates) extra.push($t`${fmt(res.duplicates)} quedan repetidas (se conservan)`);
    if (res.realigned) extra.push($t`${fmt(res.realigned)} vectores desalineados descartados (se recalcularán)`);
    if (res.legacy && (res.legacy.pagesAdded || res.legacy.visitsAdded)) extra.push($t`de la base antigua se han añadido ${fmt(res.legacy.pagesAdded)} páginas y ${fmt(res.legacy.visitsAdded)} visitas que faltaban`);
    W.st.e = 'ok';
    W.out.e = { kind: 'ok', text: $t`Historial cifrado: ${fmt(res.expected.pages)} páginas y ${fmt(res.expected.visits)} visitas${extra.length ? ' · ' + extra.join(', ') : ''}.` };
    W.migration = res;
    await stepF();
  });
}

async function stepF() {
  setSt('f', 'work', { kind: 'work', text: $t('Leyendo y descifrando todo otra vez…') });
  const v = await verifyEncrypted(W.migration, { onProgress: (t) => setSt('f', 'work', { kind: 'work', text: t }) });
  if (!v.ok) {
    W.st.f = 'err';
    W.out.f = { kind: 'err', text: $t('La comprobación NO cuadra: ') + v.problems.join(' ') + $t(' No se ha borrado nada antiguo. Tienes la copia cifrada del paso d; puedes repetir la comprobación desde «Ver el estado».') };
    return;
  }
  W.st.f = 'ok';
  const lg = v.legacy && v.legacy.exists ? $t` La base antigua está entera en la v3 (${fmt(v.legacy.legacyUrls)} direcciones, ${fmt(v.legacy.legacyTs)} visitas).` : '';
  W.out.f = { kind: 'ok', text: $t`Todo cuadra: ${fmt(v.pages)} páginas, ${fmt(v.visits)} visitas, ${fmt(v.vectors)} vectores; ${fmt(v.scan.sealedChunks)} bloques y ${fmt(v.scan.sealedJournal)} registros del diario cifrados, ninguno en claro.${lg}` };
  await stepG();
}

function stepG() {
  const run = async () => {
    W.st.g = 'work'; W.out.g = { kind: 'work', text: $t('Borrando la base antigua sin cifrar…') }; renderWizard();
    await deleteLegacyDb(() => {
      W.out.g = { kind: 'warn', text: $t('Hay otra pestaña con la base antigua abierta (la página de historial antigua o las estadísticas). Ciérrala: se borrará en cuanto se cierre.') };
      renderWizard();
    });
    // Lo que sigue es idempotente: si se cierra la pestaña aquí, se termina al abrir Seguridad o al desbloquear.
    const r = await resumePendingCleanup();
    const n = r.cleaned ? r.cleaned.removed.length : 0;
    W.st.g = 'ok';
    W.out.g = { kind: 'ok', text: $t`Base antigua borrada.${n ? $t` Restos del historial borrados del almacenamiento de la extensión: ${n}.` : $t(' No había restos del historial en el almacenamiento de la extensión.')}` };
    if (r.scrubError) W.out.g = { kind: 'warn', text: $t`Base antigua borrada, pero pueden quedar restos sin cifrar en los archivos internos (${r.scrubError}). Se volverá a intentar solo la próxima vez que desbloquees.` };
    renderWizard();
  };
  if (running) return run();
  return guarded('g', run);
}

// ======================================================= ya activado: estado y ajustes
const verifiedOk = (m) => !!(m && m.verifiedAt && m.migratedAt && m.verifiedAt > m.migratedAt && m.verify && m.verify.ok);

async function renderStatus(st) {
  app.textContent = '';
  const m = st.meta;
  const dl = el('dl', 'sec-status');
  const row = (k, v, dot) => { dl.append(el('dt', '', k)); const dd = el('dd'); if (dot) dd.append(el('span', 'ih-dot ' + dot)); dd.append(document.createTextNode(v)); dl.append(dd); };
  row($t('Estado'), st.unlocked ? $t('Desbloqueado') : $t('Bloqueado'), st.unlocked ? 'ok' : '');
  row($t('Cifrado desde'), fdate(m.migratedAt));
  row($t('Touch ID registrado'), m.wrapPrf ? fdate(m.passkeyAt || m.createdAt) : $t('no: regístralo de nuevo (abajo)'), m.wrapPrf ? '' : 'warn');
  row($t('Contraseña de recuperación'), m.recoveryChangedAt ? $t('cambiada el ') + fdate(m.recoveryChangedAt) : $t('la de la activación'));
  row($t('Clave del historial'), m.rotatedAt ? $t('Clave rotada el ') + fdate(m.rotatedAt) : $t('la de la activación'));
  row($t('Última comprobación'), m.verifiedAt ? `${fdate(m.verifiedAt)} · ${m.verify && m.verify.ok ? $t('todo cuadra') : $t('NO cuadra')}` : $t('ninguna'), m.verifiedAt ? (m.verify && m.verify.ok ? 'ok' : 'err') : 'warn');
  let legacy = null;
  try { legacy = await legacyDbExists(); } catch { legacy = null; }
  row($t('Base antigua sin cifrar'), legacy === true ? $t('sigue existiendo') : legacy === false ? $t('borrada') : (m.legacyDeletedAt ? $t('borrada') : $t('desconocido')), legacy === true ? 'warn' : '');
  let q = { total: 0 };
  try { q = await quarantineSummary(); } catch (e) { console.warn(e); }
  row($t('Cuarentena'), q.total ? $t`${fmt(q.total)} ${q.total === 1 ? $t('visita dañada') : $t('visitas dañadas')} en cuarentena` : $t('ninguna visita dañada'), q.total ? 'warn' : '');
  app.append(dl);
  try {
    const n = (await chrome.storage.local.get(REPAIR_KEY))[REPAIR_KEY];
    if (n) {
      const box = el('div');
      box.append(msgEl('warn', $t`Se detectó y se reparó una manipulación de la configuración del cifrado (${fdate(n.at)}): ${(n.reasons || []).join('; ')}. Si no has sido tú, alguien ha tenido acceso a tu perfil de Brave: considera rotar la clave.`));
      const r = el('div', 'sec-row');
      r.append(btn($t('Entendido'), async () => { await chrome.storage.local.remove(REPAIR_KEY); box.remove(); }));
      box.append(r);
      app.append(box);
    }
  } catch (e) { console.warn(e); }
  if (q.total) app.append(el('p', 'sec-intro', $t('Las visitas en cuarentena no se pudieron abrir con la clave correcta durante más de 7 días (o se escribieron sin cifrar después de activar el cifrado). No se borran nunca; solo se apartan para que no frenen el resto del historial.')));

  const actions = el('div', 'sec-row');
  if (st.unlocked) actions.append(btn($t('Bloquear ahora'), async () => { await lock(); start(); }, true));
  else actions.append(btn($t('Desbloquear'), async () => { await requestUnlock(); start(); }, true));
  app.append(actions);

  if (!st.unlocked) app.append(resetBox(true));
  app.append(checkSection(m));
  app.append(await rescueSection(st));
  if (st.unlocked) { const v = await vectorSection(); if (v) app.append(v); }
  if (legacy === true) app.append(legacySection(m));
  app.append(changePasswordSection(), reRegisterSection(), rotateSection());
}

// v0.11.1 (F5): «Comprobar y rescatar» (lógica en v3/rescue.js). La extensión NUNCA borra el historial de Brave:
// solo lo lee y añade a tu historial cifrado lo que falte. Informe (solo recuentos, fechas y motivos), recomendación
// sobre la retención de Brave y «Comprobar ahora» (todo lo que tenga Brave; pide desbloquear si hace falta).
const API_NOTE = $t('Lo que la API de Brave no deja ver no se puede comprobar ni rescatar: visitas internas (redirecciones intermedias, partes de páginas) y páginas internas (brave://, chrome-extension://). La extensión no las tiene y Brave las borrará con su ajuste de retención.');
const monthName = (k) => { const [y, m] = k.split('-').map(Number); return `${new Date(y, m - 1, 1).toLocaleDateString(LOC, { month: 'long' })} ${y}`; };

function rescueTable(log) {
  const months = (log && log.months) || [];
  if (!months.length) return null;
  const remote = log.addedRemote !== null && months.some((m) => m.addedRemote !== null);
  const t = el('table', 'sec-table');
  const head = el('tr');
  const cols = [$t('Mes'), $t('En Brave'), $t('Ya en la extensión'), $t('Añadidas')];
  if (remote) cols.push($t('De otros dispositivos'));
  cols.push($t('No comprobables'));
  for (const h of cols) head.append(el('th', '', h));
  const thead = el('thead'); thead.append(head);
  const tb = el('tbody');
  for (const m of months) {
    const tr = el('tr');
    tr.append(el('td', '', monthName(m.month)), el('td', '', fmt(m.brave)), el('td', '', fmt(m.present)), el('td', '', fmt(m.added)));
    if (remote) tr.append(el('td', '', m.addedRemote === null ? '—' : fmt(m.addedRemote)));
    tr.append(el('td', '', fmt(m.unverifiable)));
    tb.append(tr);
  }
  t.append(thead, tb);
  const box = el('div', 'sec-table-wrap'); box.append(t);
  return box;
}

async function rescueSection(st) {
  const s = el('div', 'sec-section sec-rescue');
  s.append(el('h3', '', $t('Historial de Brave: comprobar y rescatar')));
  s.append(el('p', '', $t('Brave guarda su propio historial, sin cifrar, en tu perfil. La extensión nunca lo borra: lo lee, compara cada visita con tu historial cifrado y añade las que falten. Lo hace sola una vez al día al abrir la página completa del buscador (los últimos días); «Comprobar ahora» repasa todo lo que tenga Brave.')));
  s.append(el('p', 'sec-note', $t('Si sale «0 añadidas» varias veces seguidas, la extensión está capturándolo todo.')));
  s.append(el('p', 'sec-note', $t('Recomendación: cuando una comprobación completa («Comprobar ahora») haya salido bien, pon en Brave «Ajustes → Privacidad → Retención del historial local: 1 semana». No lo cambies antes: lo que Brave borre sin haberse comprobado ya no se podrá rescatar.')));
  s.append(el('p', '', API_NOTE));
  const state = el('div');
  let log = null;
  try { await removeOldKeys(); log = await readRescueLog(); } catch (e) { console.warn(e); }
  for (const m of rescueSummary(log, fdate)) state.append(msgEl(m.kind, m.text));
  const table = rescueTable(log);
  if (table) state.append(table);
  s.append(state);

  // Errores de captura sin revisar: bloquean la comprobación hasta marcarlos como revisados (como en las estadísticas).
  let ce = null;
  try { ce = (await chrome.storage.local.get(CAPTURE_ERRORS_KEY))[CAPTURE_ERRORS_KEY]; } catch (e) { console.warn(e); }
  if (ce && ce.count) {
    const box = el('div');
    box.append(msgEl('err', $t`${fmt(ce.count)} ${ce.count === 1 ? $t('visita no se ha podido guardar') : $t('visitas no se han podido guardar')} (desde ${fdate(ce.first_at)}; último error ${fdate(ce.last_at)}: ${ce.last_error || $t('desconocido')}). Mientras no lo revises, no se comprueba el historial de Brave. Al comprobar después, las que sigan en Brave se rescatan.`));
    const r = el('div', 'sec-row');
    r.append(btn($t('Marcar como revisado'), async () => {
      await chrome.storage.local.remove(CAPTURE_ERRORS_KEY);
      try { await chrome.action.setBadgeText({ text: '' }); } catch { /* sin icono */ }
      if (!running) start();
    }));
    box.append(r);
    s.append(box);
  }

  const out = el('div', 'sec-rescue-out');
  const say = (kind, t) => { out.textContent = ''; out.append(msgEl(kind, t)); };
  const r = el('div', 'sec-row');
  r.append(btn($t('Comprobar ahora'), async () => {
    if (running) return;
    running = true;
    let res;
    try {
      if (!(await keyState()).unlocked) await requestUnlock();
      try { await recoverHeldVisits(); } catch (e) { console.warn('[Infinite History] visitas retenidas:', e); }
      say('work', $t('Comprobando todo lo que tiene Brave… puedes seguir usando Brave; si cierras esta pestaña, lo ya añadido se queda.'));
      res = await rescueFromBrave({ force: true, full: true, onProgress: (t) => { if (t) say('work', t); } });
    } catch (e) { say('err', errText(e)); running = false; return; }
    running = false;
    await start();
    const dest = app.querySelector('.sec-rescue-out') || app;
    if (!res.ran || res.code) dest.append(msgEl('warn', $t('No se ha comprobado: ') + res.reason));
    else dest.append(msgEl(res.added ? 'warn' : 'ok', res.added ? $t`Hecho: se han añadido ${fmt(res.added)} visitas que faltaban (de ${fmt(res.brave)} en Brave).` : $t`Hecho: no faltaba nada (${fmt(res.brave)} visitas en Brave).`));
  }, true));
  if (!st.unlocked) r.append(el('span', 'sec-hint', $t('Pide desbloquear antes de comprobar.')));
  s.append(r, out);
  return s;
}

// «Repetir comprobación»: lee y descifra todo otra vez (y compara con la base antigua si existe). El resultado
// queda en la meta, así que vale aunque se recargue la página.
function checkSection(m) {
  const s = el('div', 'sec-section');
  s.append(el('h3', '', $t('Comprobación')));
  s.append(el('p', '', $t('Vuelve a leer y descifrar todo (páginas, visitas, diario, índice de significado y sus manifiestos), mira que no quede nada en claro y, si la base antigua sigue existiendo, que todo lo suyo esté en el historial cifrado.')));
  const out = el('div');
  if (m.verify && !m.verify.ok && m.verify.problems && m.verify.problems.length) out.append(msgEl('err', $t('Última comprobación: ') + m.verify.problems.join(' ')));
  const r = el('div', 'sec-row');
  r.append(btn($t('Repetir comprobación'), async () => {
    if (running) return;
    running = true;
    out.textContent = ''; out.append(msgEl('work', $t('Comprobando…')));
    try {
      await ensureReady();
      const v = await runFullCheck({ onProgress: (t) => { out.textContent = ''; out.append(msgEl('work', t)); } });
      running = false;
      await start();
      const extra = v.notes && v.notes.length ? ' ' + v.notes.join(' ') : '';
      app.querySelector('.sec-section').append(msgEl(v.ok ? 'ok' : 'err', v.ok ? $t`Todo cuadra: ${fmt(v.pages)} páginas, ${fmt(v.visits)} visitas, ${fmt(v.vectors)} vectores.${extra}` : $t('NO cuadra: ') + v.problems.join(' ') + extra));
    } catch (e) { out.textContent = ''; out.append(msgEl('err', errText(e))); }
    finally { running = false; }
  }, true));
  s.append(r, out);
  return s;
}

function legacySection(m) {
  const s = el('div', 'sec-section');
  s.append(el('h3', '', $t('Borrar la base antigua sin cifrar')));
  const out = el('div');
  if (!verifiedOk(m)) {
    s.append(el('p', '', $t('Sigue existiendo, pero antes de borrarla tiene que salir bien una comprobación hecha después de cifrar: pulsa «Repetir comprobación».')));
    s.append(out);
    return s;
  }
  s.append(el('p', '', $t('La comprobación salió bien. Antes de borrarla se vuelve a comparar con el historial cifrado: si faltara algo, no se borra. Cierra la página de historial antigua y las estadísticas si las tienes abiertas.')));
  const r = el('div', 'sec-row');
  r.append(btn($t('Borrar la base antigua'), async () => {
    if (running) return;
    running = true;
    out.textContent = ''; out.append(msgEl('work', $t('Comparando y borrando…')));
    try {
      await ensureReady();
      await deleteLegacyDb(() => { out.textContent = ''; out.append(msgEl('warn', $t('Sigue abierta en otra pestaña: ciérrala y se borrará sola.'))); });
      await resumePendingCleanup();
      running = false;
      start();
    } catch (e) { out.textContent = ''; out.append(msgEl('err', errText(e))); }
    finally { running = false; }
  }));
  s.append(r, out);
  return s;
}

// «Rotar la clave del historial»: Touch ID (o la contraseña) en ese momento, clave nueva y todo recifrado.
function rotateSection() {
  const s = el('div', 'sec-section');
  s.append(el('h3', '', $t('Rotar la clave del historial')));
  s.append(el('p', '', $t('Genera una clave nueva para el historial y vuelve a cifrarlo todo con ella, en una sola operación (si algo falla antes de terminar, todo queda como estaba). Sirve si se ha filtrado tu contraseña de recuperación, o una copia exportada o una copia del perfil de Brave antiguas junto con ella: después, esas copias ya no abren nada nuevo.')));
  s.append(el('p', '', $t('Por eso hace falta una contraseña de recuperación NUEVA (genérala y guárdala en tu gestor de contraseñas). Las copias exportadas y las copias del perfil de antes siguen abriéndose con la clave y la contraseña viejas: bórralas y exporta una copia nueva.')));
  const f = el('div', 'sec-form');
  const cur = pwField($t('Contraseña de recuperación actual'), 'current-password');
  const n1 = pwField($t('Contraseña nueva')), n2 = pwField($t('Repite la nueva'));
  const keep = el('label', 'sec-check');
  const keepC = el('input'); keepC.type = 'checkbox';
  keep.append(keepC, document.createTextNode($t('Mantener la contraseña actual (no protege si lo que se ha filtrado es la contraseña)')));
  const saved = el('label', 'sec-check');
  const savedC = el('input'); savedC.type = 'checkbox';
  saved.append(savedC, document.createTextNode($t('He guardado la contraseña nueva en mi gestor de contraseñas')));
  keepC.addEventListener('change', () => { n1.label.hidden = n2.label.hidden = saved.hidden = keepC.checked; });
  const out = el('div');
  const go = async (how) => {
    out.textContent = '';
    if (!cur.input.value) { out.append(msgEl('err', $t('Escribe la contraseña de recuperación actual.'))); return; }
    if (!keepC.checked) {
      const prob = passwordProblem(n1.input.value, n2.input.value);
      if (prob) { out.append(msgEl('err', prob)); return; }
      if (n1.input.value === cur.input.value) { out.append(msgEl('err', $t('La contraseña nueva es igual que la actual. Si quieres mantenerla, marca la casilla.'))); return; }
      if (!savedC.checked) { out.append(msgEl('err', $t('Marca la casilla para confirmar que has guardado la contraseña nueva en tu gestor de contraseñas: después de rotar, la actual ya no abrirá el historial.'))); return; }
    }
    if (running) return;
    running = true;
    let dekRaw = null, prf = null, check = null;
    const password = keepC.checked ? cur.input.value : n1.input.value;
    try {
      await ensureReady();
      const meta = await getCryptoMeta({ fresh: true });
      if (how === 'touch') {
        out.append(msgEl('work', $t('Confirma con Touch ID…')));
        ({ dekRaw, prf } = await dekRawFromPasskey({ keepPrf: true }, meta));
      }
      out.textContent = ''; out.append(msgEl('work', $t('Comprobando la contraseña actual…')));
      check = await unwrapWithPassword(cur.input.value, meta.kdf, meta.wrapRec);
      if (dekRaw && !sameBytes(dekRaw, check)) throw new Error($t('La contraseña y Touch ID no abren la misma clave: no se rota nada.'));
      if (!dekRaw) { dekRaw = check; check = null; }
      cur.input.value = n1.input.value = n2.input.value = '';
      out.textContent = ''; out.append(msgEl('work', $t('Midiendo este Mac para la contraseña…')));
      const iter = await calibratePbkdf2(750);
      const r = await rotateKeys({ oldDekRaw: dekRaw, prfOutput: prf, password, iter, onProgress: async (t) => { out.textContent = ''; out.append(msgEl('work', t + $t(' No cierres esta pestaña.'))); } });
      running = false;
      await start();
      const done = app.querySelector('.sec-rotate-out') || app;
      done.append(msgEl('ok', $t`Clave rotada: ${fmt(r.pages)} páginas, ${fmt(r.visits)} visitas y ${fmt(r.vectors)} vectores recifrados${r.quarantine ? $t`, ${fmt(r.quarantine)} en cuarentena` : ''}. ${keepC.checked ? $t('La contraseña de recuperación sigue siendo la misma.') : $t('La contraseña de recuperación válida es la nueva.')} Las copias exportadas y las copias del perfil anteriores siguen abriéndose con la clave vieja: bórralas y exporta una copia nueva.${prf ? '' : $t(' Touch ID ya no sirve: regístralo de nuevo (arriba).')}`));
    } catch (e) {
      out.textContent = '';
      if (e && e.code === 'IH_ROTATED_PARTIAL') out.append(msgEl('warn', e.message));
      else out.append(msgEl('err', errText(e) + $t(' No se ha cambiado nada: la clave y la contraseña actuales siguen valiendo.')));
    } finally {
      if (dekRaw) dekRaw.fill(0); if (prf) prf.fill(0); if (check) check.fill(0);
      running = false;
    }
  };
  n1.input.addEventListener('change', () => { const w = passwordWarning(n1.input.value); out.textContent = ''; if (w) out.append(msgEl('warn', w)); });
  const r = el('div', 'sec-row');
  r.append(btn($t('Rotar (confirmar con Touch ID)'), () => go('touch'), true), btn($t('Rotar solo con la contraseña'), () => go('pw')));
  f.append(cur.label, n1.label, n2.label, saved, keep, r, out);
  s.append(f);
  s.append(el('p', '', $t('«Solo con la contraseña» sirve si Touch ID no funciona; después habrá que registrar Touch ID de nuevo.')));
  s.classList.add('sec-rotate-out');
  return s;
}

// Falta la configuración (posible manipulación) o es de una versión anterior: se dice claramente y no se ofrece
// activar de nuevo. La única salida para empezar de cero exige escribir una frase.
function renderTamper(st) {
  app.textContent = '';
  const s = el('div');
  if (st.state === 'missing') {
    s.append(msgEl('err', $t('La configuración del cifrado ha desaparecido: posible manipulación.')));
    s.append(el('p', 'sec-intro', $t`Hay datos cifrados o marcas de que el cifrado estaba activo (${(st.traces || []).join(', ') || $t('rastros')}), pero falta la configuración con la que se abren. Mientras tanto la extensión no guarda ni muestra nada en claro (el icono muestra «!»).`));
    s.append(el('p', 'sec-intro', $t('Si tienes una copia de seguridad del perfil de Brave de antes, no toques nada y restáurala.')));
  } else {
    s.append(msgEl('warn', $t('Hay que reactivar el cifrado.')));
    s.append(el('p', 'sec-intro', $t('La configuración del cifrado es de una versión de prueba anterior (sin el vínculo de la clave pública del diario) y esta versión ya no la usa. Para seguir hay que empezar de cero y activarlo otra vez.')));
  }
  s.append(resetBox(null));
  app.append(s);
}

// La configuración tiene v = 1 pero es de la versión 2 (alguien ha cambiado el número): se puede comprobar y
// reparar al desbloquear. No se ofrece borrar nada.
function renderTampered(st) {
  app.textContent = '';
  app.append(msgEl('err', $t('La configuración del cifrado ha sido modificada: posible manipulación.')));
  app.append(el('p', 'sec-intro', $t('No es una configuración antigua: alguien ha cambiado su número de versión. Al desbloquear con Touch ID o con la contraseña de recuperación se comprueba con tu clave y se repara. Mientras tanto no se guarda nada (las visitas se recuperarán de Brave al desbloquear).')));
  const r = el('div', 'sec-row');
  r.append(btn($t('Desbloquear y reparar'), async () => { await requestUnlock(); start(); }, true));
  app.append(r);
}

// «Empezar de cero»: primero se explica qué se borra y cómo recuperar el historial después (copia cifrada +
// contraseña); la frase se pide al final. withPassword: con una configuración v2 que no se puede abrir ni reparar,
// la contraseña de recuperación prueba que es así.
function resetBox(withPassword) {
  const d = el('details', 'sec-danger');
  d.append(el('summary', '', withPassword ? $t('Si al desbloquear sale «posible manipulación» y no se puede reparar…') : $t('Empezar de cero (borra todo lo que la extensión guarda en este perfil)…')));
  const box = el('div', 'sec-form');
  box.append(el('p', 'sec-intro', $t('Antes de nada: si tienes una copia cifrada exportada y su contraseña de recuperación, podrás importarla después de empezar de cero (Exportar/Importar copia en el buscador) y recuperar el historial que contenga. Si tienes una copia del perfil de Brave de antes, restáurala en vez de borrar.')));
  const p = el('p', 'sec-intro');
  p.append(document.createTextNode($t('Se borran la instantánea, el diario, el índice de significado, la caché y la cuarentena de este perfil, y las marcas del cifrado. No se puede deshacer. Para confirmarlo, escribe exactamente: ')));
  p.append(el('span', 'sec-phrase', RESET_PHRASE));
  const pw = withPassword ? pwField($t('Contraseña de recuperación (prueba que la configuración no se puede reparar)'), 'current-password') : null;
  const l = el('label', '', $t('Frase de confirmación'));
  const i = el('input', 'ih-input'); i.type = 'text'; i.autocomplete = 'off'; i.spellcheck = false;
  l.append(i);
  const out = el('div');
  const b = btn($t('Borrar todo y empezar de cero'), async () => {
    if (i.value !== RESET_PHRASE || running) return;
    running = true;
    out.textContent = ''; out.append(msgEl('work', $t('Comprobando…')));
    let dekRaw = null;
    try {
      if (pw) {
        const meta = await getCryptoMeta({ fresh: true });
        dekRaw = await unwrapWithPassword(pw.input.value, meta.kdf, meta.wrapRec);
        pw.input.value = '';
      }
      await startFromScratch(i.value, { dekRaw });
      W = null; running = false; await start();
    } catch (e) { out.textContent = ''; out.append(msgEl('err', errText(e))); }
    finally { if (dekRaw) dekRaw.fill(0); running = false; }
  });
  b.disabled = true;
  i.addEventListener('input', () => { b.disabled = i.value !== RESET_PHRASE; });
  const r = el('div', 'sec-row'); r.append(b);
  if (pw) box.append(pw.label);
  box.append(p, l, r, out);
  d.append(box);
  return d;
}

// Índice de significado que no se puede abrir (p. ej. guardado con una clave vieja): se puede descartar y se
// recalcula solo en la página completa o en modelo.html.
async function vectorSection() {
  const s = el('div', 'sec-section');
  let problem = null;
  try { await loadIndex(null); } catch (e) { problem = errText(e); }
  if (!problem) return null;
  s.append(el('h3', '', $t('Índice de significado')));
  s.append(el('p', '', $t('No se puede abrir: ') + problem + $t(' Las búsquedas por palabras siguen funcionando.')));
  const out = el('div'), r = el('div', 'sec-row');
  r.append(btn($t('Rehacer el índice de significado'), async () => {
    if (running) return;
    running = true;
    try { await discardVectorIndex(); out.textContent = ''; out.append(msgEl('ok', $t('Índice descartado: se recalculará solo al abrir la página completa del buscador (o en modelo.html).'))); }
    catch (e) { out.textContent = ''; out.append(msgEl('err', errText(e))); }
    finally { running = false; }
  }, true));
  s.append(r, out);
  return s;
}

function changePasswordSection() {
  const s = el('div', 'sec-section');
  s.append(el('h3', '', $t('Cambiar la contraseña de recuperación')));
  s.append(el('p', '', $t('Confírmalo con Touch ID o con la contraseña actual. La clave del historial no cambia: las copias exportadas antes seguirán abriéndose con la contraseña anterior.')));
  const f = el('div', 'sec-form');
  const n1 = pwField($t('Contraseña nueva')), n2 = pwField($t('Repítela'));
  const cur = pwField($t('Contraseña actual (si no usas Touch ID)'), 'current-password');
  const out = el('div');
  const go = async (how) => {
    out.textContent = '';
    const prob = passwordProblem(n1.input.value, n2.input.value);
    if (prob) { out.append(msgEl('err', prob)); return; }
    if (how === 'pw' && !cur.input.value) { out.append(msgEl('err', $t('Escribe la contraseña actual.'))); return; }
    if (running) return;
    running = true;
    let dekRaw = null;
    try {
      out.append(msgEl('work', how === 'pw' ? $t('Comprobando la contraseña actual…') : $t('Confirma con Touch ID…')));
      const meta = await getCryptoMeta({ fresh: true });
      dekRaw = how === 'pw' ? await unwrapWithPassword(cur.input.value, meta.kdf, meta.wrapRec) : await dekRawFromPasskey();
      out.textContent = ''; out.append(msgEl('work', $t('Envolviendo la clave con la contraseña nueva…')));
      const iter = await calibratePbkdf2(750);
      const warn = passwordWarning(n1.input.value);
      await changeRecoveryPassword(dekRaw, n1.input.value, iter);
      n1.input.value = n2.input.value = cur.input.value = '';
      out.textContent = ''; out.append(msgEl('ok', $t('Contraseña de recuperación cambiada. Guarda la nueva en tu gestor de contraseñas (y conserva la anterior mientras tengas copias exportadas con ella).')));
      if (warn) out.append(msgEl('warn', warn));
    } catch (e) {
      out.textContent = ''; out.append(msgEl('err', errText(e) + $t(' No se ha cambiado nada.')));
    } finally { if (dekRaw) dekRaw.fill(0); running = false; }
  };
  const r = el('div', 'sec-row');
  r.append(btn($t('Cambiar (confirmar con Touch ID)'), () => go('touch'), true), btn($t('Cambiar (con la contraseña actual)'), () => go('pw')));
  f.append(n1.label, n2.label, cur.label, r, out);
  s.append(f);
  return s;
}

function reRegisterSection() {
  const s = el('div', 'sec-section');
  s.append(el('h3', '', $t('Registrar de nuevo Touch ID')));
  s.append(el('p', '', $t('Si la passkey ya no funciona (Mac nuevo, passkey borrada…): con la contraseña de recuperación se crea una passkey nueva. La anterior deja de servir; bórrala después en Contraseñas de macOS (o en el gestor de Brave).')));
  const f = el('div', 'sec-form');
  const cur = pwField($t('Contraseña de recuperación'), 'current-password');
  const out = el('div');
  const r = el('div', 'sec-row');
  r.append(btn($t('Crear passkey nueva'), async () => {
    out.textContent = '';
    if (!cur.input.value) { out.append(msgEl('err', $t('Escribe la contraseña de recuperación.'))); return; }
    if (running) return;
    running = true;
    let dekRaw = null, prf = null;
    try {
      out.append(msgEl('work', $t('Comprobando la contraseña…')));
      const meta = await getCryptoMeta({ fresh: true });
      dekRaw = await unwrapWithPassword(cur.input.value, meta.kdf, meta.wrapRec);
      cur.input.value = '';
      out.textContent = ''; out.append(msgEl('work', $t('Crea la passkey con Touch ID…')));
      const { credId, prfEnabled } = await createPasskey();
      if (prfEnabled === false) throw new Error($t('Brave no ofrece PRF con esta passkey.'));
      const prfSalt = randomBytes(32);
      out.textContent = ''; out.append(msgEl('work', $t('Comprobación: pon el dedo dos veces más…')));
      prf = await confirmPrf(credId, prfSalt);
      await replacePasskey(dekRaw, credId, prf, prfSalt);
      out.textContent = ''; out.append(msgEl('ok', $t('Touch ID registrado de nuevo. Pruébalo: «Bloquear ahora» y desbloquea.')));
    } catch (e) {
      out.textContent = ''; out.append(msgEl('err', errText(e) + $t(' La passkey registrada sigue siendo la de antes.')));
    } finally { if (dekRaw) dekRaw.fill(0); if (prf) prf.fill(0); running = false; }
  }, true));
  f.append(cur.label, r, out);
  s.append(f);
  return s;
}

// ======================================================= arranque
// Tareas pendientes (idempotentes) con el historial desbloqueado: terminar el borrado de lo antiguo si se cerró la
// pestaña a medias, apartar a la cuarentena lo que toque y retirar las claves de antes de una rotación.
async function pendingTasks() {
  try { await resumePendingCleanup(); } catch (e) { console.warn('[Infinite History] limpieza pendiente:', e); }
  try { await quarantineJournal(); } catch (e) { console.warn('[Infinite History] cuarentena:', e); }
  try { await retirePrevKeys(); } catch (e) { console.warn('[Infinite History] claves anteriores:', e); }
  try { await recoverHeldVisits(); } catch (e) { console.warn('[Infinite History] visitas retenidas:', e); }
}

async function start() {
  try {
    const st = await keyState();
    if (st.state === 'missing' || st.state === 'stale') { W = null; renderTamper(st); return; }
    if (st.state === 'tampered') { W = null; renderTampered(st); return; }
    if (!st.configured) { if (!W || W.resume) newWizard(false); W.v3 = await v3Status(); renderWizard(); return; }
    if (!st.migrated) { if (!W) newWizard(true); W.v3 = await v3Status(); renderWizard(); return; }
    if (W && W.st.e === 'ok') { renderWizard(); return; }   // acaba de cifrar en esta pestaña: se queda el resumen
    W = null;
    if (!running) await pendingTasks();                    // cada tarea mira por sí misma si hace falta desbloquear
    await renderStatus(await keyState());
  } catch (e) {
    app.textContent = '';
    app.append(msgEl('err', 'Error: ' + errText(e)));
    console.error('[Infinite History]', e);
  }
}
start();
