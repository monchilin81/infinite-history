// sec/keys.js — estado del cifrado: meta 'crypto', desbloqueo (Touch ID o contraseña de recuperación) y sesión.
//
// Sesión (solo memoria del navegador, se borra al cerrarlo; acceso por defecto = solo páginas de la extensión):
//   chrome.storage.session['ih.key']     = { dek: base64(DEK raw 32 B), jpriv: base64(privada del diario, pkcs8),
//                                            prev: [base64(pkcs8)…] (privadas anteriores a una rotación) }
//   chrome.storage.session['ih.lastUse'] = Date.now() del último uso
// El service worker borra 'ih.key' al bloquear el Mac y tras 30 min sin uso: no cambiar estos nombres.
// En memoria se tienen las claves importadas con extractable = false.
//
// Marcas duraderas en chrome.storage.local (v0.10.1), para que quitar la meta 'crypto' no degrade a «sin cifrado»:
//   'ih.encryptedAt' = cuándo se creó la configuración de cifrado (se escribe al crear la meta 'crypto').
//   'ih.migratedAt'  = cuándo se cifró el historial (tras la migración).
//   'ih.jpubPin'     = { h: hex(SHA-256(jpub)), next?: hex } huella de la clave pública del diario fijada por el
//                      service worker la primera vez (o al crear la meta); se niega a sellar con otra. «next» solo
//                      existe durante una rotación (vale cualquiera de las dos).
//
// Estados (cryptoState):
//   'none'    sin meta 'crypto' y sin rastro de cifrado: todo en claro (como antes de la F4).
//   'ok'      meta 'crypto' v2.
//   'stale'   meta 'crypto' v1 (v0.10.0, sin el vínculo de la clave pública): hay que reactivar.
//   'missing' sin meta 'crypto' pero con marcas o datos cifrados: posible manipulación. No se escribe nada en
//             claro ni se lee nada; la interfaz lo avisa.
//
// Ninguna función de aquí usa document/window: este módulo también lo carga el service worker (vía codec.js),
// que solo necesita la clave pública del diario.
import { $t } from '../i18n.js';
import { getMeta, traceInfo, putCryptoMetaIf } from '../v3/store.js';
import {
  AAD, CHECK_TEXT, importAes, open, seal, fromB64, toB64, fromUtf8, sameBytes, kekFromPrf, kekFromPassword,
  importJournalPub, importJournalPriv, randomBytes, jpubHash, journalPairMatches, journalPubFromPriv,
} from './crypto.js';

export const SESSION_KEY = 'ih.key';
export const LAST_USE_KEY = 'ih.lastUse';
export const ENCRYPTED_AT_KEY = 'ih.encryptedAt';
export const REPAIR_KEY = 'ih.repairNotice';   // { at, reasons } aviso visible: se detectó y reparó una manipulación
export const HOLD_KEY = 'ih.hold';             // { since, count } visitas que el service worker no pudo sellar
export const MIGRATED_KEY = 'ih.migratedAt';
export const PIN_KEY = 'ih.jpubPin';
export const IDLE_MS = 30 * 60 * 1000;
export const META_V = 2;
const TOUCH_EVERY_MS = 15000;

const session = () => (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) || null;
const localArea = () => (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) || null;

const err = (code, msg) => Object.assign(new Error(msg), { code });
export const MSG_MISSING = $t('La configuración del cifrado ha desaparecido: posible manipulación.');
export function cryptoStateError(st) {
  if (st && st.state === 'missing') return err('IH_CRYPTO_MISSING', MSG_MISSING + $t(' No se guarda ni se lee nada en claro: abre Seguridad.'));
  if (st && st.state === 'stale') return err('IH_CRYPTO_STALE', $t('La configuración del cifrado es de una versión de prueba anterior (sin el vínculo de la clave pública del diario): hay que reactivar el cifrado en Seguridad.'));
  if (st && st.state === 'tampered') return err('IH_CRYPTO_TAMPERED', $t('La configuración del cifrado ha sido modificada (posible manipulación): desbloquea para comprobarla y repararla. Mientras tanto no se guarda nada.'));
  return err('IH_CRYPTO', $t('Estado del cifrado desconocido.'));
}
const tamperError = (what) => err('IH_TAMPERED', $t`${what}: posible manipulación de la configuración del cifrado. No se desbloquea.`);

// ---------- meta 'crypto' ----------
let metaCache = null;          // solo se guarda en caché si existe (una vez configurado no desaparece)
let pubCache = null;           // { raw, key, hash } clave pública del diario importada

// Meta 'crypto' (v1 o v2) o null si no existe. fresh = leer siempre de IndexedDB.
export async function getCryptoMeta({ fresh = false } = {}) {
  if (metaCache && !fresh) return metaCache;
  if (typeof indexedDB === 'undefined') return null;          // solo en pruebas de funciones puras en node
  const m = await getMeta('crypto');
  if (m && m.v !== 1 && m.v !== META_V) {
    metaCache = null;
    throw new Error($t('Configuración de cifrado de una versión desconocida; actualiza la extensión.'));
  }
  metaCache = m || null;
  return metaCache;
}
export const isConfigured = (m) => !!(m && m.v === META_V && m.jpub);
// Campos que solo tiene una meta v2 (v0.10.1 y posteriores): con ellos, v = 1 no es una meta antigua.
const hasV2Fields = (m) => !!(m && (m.keyGen !== undefined || m.jbind || m.jpubHash || m.migration || m.verify || m.jprivPrev));
export const isTampered = (m) => !!(m && m.v === 1 && hasV2Fields(m));
export const isStale = (m) => !!(m && m.v === 1 && !hasV2Fields(m));
const isV2Like = (m) => isConfigured(m) || isTampered(m);
export const isMigrated = (m) => !!(m && m.migratedAt);

async function localGet(keys) {
  const a = localArea();
  if (!a) return {};
  try { return await a.get(keys); } catch { return {}; }
}

// Rastros de que el cifrado estuvo activo (sin mirar la meta 'crypto'). Lista vacía = ninguno.
export async function findTraces() {
  const out = [];
  const l = await localGet([ENCRYPTED_AT_KEY, MIGRATED_KEY, PIN_KEY]);
  if (l[ENCRYPTED_AT_KEY]) out.push($t('marca ') + ENCRYPTED_AT_KEY);
  if (l[MIGRATED_KEY]) out.push($t('marca ') + MIGRATED_KEY);
  if (l[PIN_KEY]) out.push($t('marca ') + PIN_KEY);
  if (typeof indexedDB !== 'undefined') { try { out.push(...await traceInfo()); } catch (e) { console.warn('[Infinite History] rastros de cifrado:', e); } }
  return out;
}

// { state: 'none'|'ok'|'stale'|'missing', meta, traces? }
export async function cryptoState({ fresh = false } = {}) {
  const meta = await getCryptoMeta({ fresh });
  if (meta) return { state: meta.v === META_V ? 'ok' : isTampered(meta) ? 'tampered' : 'stale', meta };
  const traces = await findTraces();
  return { state: traces.length ? 'missing' : 'none', meta: null, traces };
}

async function pubFor(meta) {
  if (!pubCache || !sameBytes(pubCache.raw, meta.jpub)) {
    pubCache = { raw: new Uint8Array(meta.jpub), key: await importJournalPub(meta.jpub), hash: await jpubHash(meta.jpub) };
  }
  return pubCache;
}
export async function metaHash(meta) { return (await pubFor(meta)).hash; }

// ---------- huella fijada de la clave pública (service worker) ----------
export async function readPin() { return (await localGet(PIN_KEY))[PIN_KEY] || null; }
export async function setPin(pin) { const a = localArea(); if (a) await a.set({ [PIN_KEY]: { ...pin, at: Date.now() } }); }
const pinAccepts = (pin, h) => !!pin && (pin.h === h || pin.next === h);

// ¿Se puede sellar con esta huella? Sin chrome.storage (pruebas puras), sí. Sin huella fijada NO (v0.10.2, N2):
// la huella la fijan la activación y cada desbloqueo (con la meta autenticada por la DEK); si falta, alguien la ha
// borrado, y fiarse de la jpub de la meta en claro sellaría para quien la haya cambiado. El service worker no
// guarda la visita (ni en claro ni sellada) y la apunta para recuperarla de Brave al desbloquear (ver HOLD_KEY).
async function pinOk(h) {
  const a = localArea();
  if (!a) return true;
  const pin = await readPin();
  if (!pin) return null;
  return pinAccepts(pin, h);
}

// Clave pública del diario (para sellar registros sin desbloquear). null si el cifrado no está configurado
// (y no hay rastro de que lo estuviera). Lanza si falta la configuración, si es antigua o si la pública no es
// la fijada (en ese caso se vuelve a leer la meta una vez, por si se acaba de rotar la clave).
export async function journalPublicKey() {
  let st = await cryptoState();
  if (st.state === 'none') return null;
  if (st.state !== 'ok') throw cryptoStateError(st);
  let p = await pubFor(st.meta);
  if (await pinOk(p.hash)) return p.key;
  st = await cryptoState({ fresh: true });
  if (st.state !== 'ok') throw cryptoStateError(st);
  p = await pubFor(st.meta);
  const ok = await pinOk(p.hash);
  if (ok) return p.key;
  if (ok === null) throw err('IH_JPUB_UNPINNED', $t('Falta la huella fijada de la clave pública del diario (posible manipulación): no se sella nada hasta desbloquear.'));
  throw err('IH_JPUB_CHANGED', $t('La clave pública del diario no es la fijada: posible manipulación. No se guarda la visita.'));
}

// ---------- claves en memoria ----------
let mem = null;                // { dek: CryptoKey, jpriv: CryptoKey, prev: [CryptoKey], keyGen }
let loading = null;
const listeners = new Set();
export function onLockChange(cb) { listeners.add(cb); return () => listeners.delete(cb); }
const emit = (unlocked) => { for (const cb of listeners) { try { cb(unlocked); } catch (e) { console.error(e); } } };

// Si otra página o el service worker bloquea (borra 'ih.key'), se olvidan las claves aquí también. Si cambia
// (rotación en otra pestaña), se vuelven a cargar de la sesión la próxima vez.
if (session() && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[PIN_KEY]) { metaCache = null; return; }
    if (area !== 'session' || !changes[SESSION_KEY]) return;
    if (!changes[SESSION_KEY].newValue) { const was = !!mem; mem = null; if (was) emit(false); }
    else if (mem && changes[SESSION_KEY].newValue.dek !== memDekB64) { mem = null; }
  });
}
let memDekB64 = null;

// Contenido del valor de comprobación (v2): { t: CHECK_TEXT, migratedAt, jUpTo }. null si no abre.
export async function openCheck(dek, meta) {
  if (!isConfigured(meta)) return null;
  try {
    const o = JSON.parse(fromUtf8(await open(dek, meta.check, AAD.checkBound + await metaHash(meta))));
    return o && o.t === CHECK_TEXT ? o : null;
  } catch { return null; }
}

// Carga las claves de chrome.storage.session (si las hay y no han caducado). Devuelve true si quedan en memoria.
async function loadSession() {
  const s = session();
  if (!s) return false;
  const got = await s.get([SESSION_KEY, LAST_USE_KEY]);
  const k = got[SESSION_KEY];
  if (!k) return false;
  const last = Number(got[LAST_USE_KEY]) || 0;
  if (Date.now() - last > IDLE_MS) { await s.remove(SESSION_KEY); return false; }   // 30 min sin uso: bloqueado
  const meta = await getCryptoMeta({ fresh: true });
  if (!isConfigured(meta)) return false;
  try {
    const dek = await importAes(fromB64(k.dek), false);
    if (!(await openCheck(dek, meta))) throw new Error($t('la clave de la sesión no es la de este historial'));
    const jpriv = await importJournalPriv(fromB64(k.jpriv));
    const prev = [];
    for (const p of k.prev || []) prev.push(await importJournalPriv(fromB64(p)));
    mem = { dek, jpriv, prev, keyGen: Number.isSafeInteger(k.kg) ? k.kg : (meta.keyGen || 0) };
    memDekB64 = k.dek;
    return true;
  } catch (e) {
    console.warn('[Infinite History] sesión de cifrado no válida; se bloquea:', e && e.message);
    await s.remove(SESSION_KEY);
    return false;
  }
}

// Claves para el codec: { dek, jpriv, prev } o null si está bloqueado.
export async function getKeys() {
  if (mem) return mem;
  if (!loading) loading = loadSession().finally(() => { loading = null; });
  await loading;
  return mem;
}
export async function isUnlocked() { return !!(await getKeys()); }

// Claves para ESCRIBIR (cifrar bloques, sellar la cuarentena): además comprueba que son de la configuración actual
// (keyGen de la sesión = keyGen de la meta). Tras una rotación en otra pestaña (o una rotación a medias), una
// pestaña con las claves viejas en memoria las vuelve a cargar de la sesión; si siguen siendo viejas, lanza:
// nunca se escribe con la DEK vieja (v0.10.2, N4).
export async function getWriteKeys() {
  let k = await getKeys();
  if (!k) throw err('IH_LOCKED', $t('El historial está bloqueado: desbloquéalo para guardar.'));
  const m = await getCryptoMeta({ fresh: true });
  const kg = (m && m.keyGen) || 0;
  if (k.keyGen === kg) return k;
  mem = null; memDekB64 = null;
  k = await getKeys();
  if (k && k.keyGen === kg) return k;
  throw err('IH_STALE_KEYS', $t('La clave del historial ha cambiado (rotación): bloquea y desbloquea de nuevo. No se ha guardado nada.'));
}

// Estado «migrado» autenticado (dentro del valor de comprobación, cifrado con la DEK): { migratedAt, jUpTo }.
// null si está bloqueado. Poner migratedAt a null en la meta en claro no cambia esto.
export async function authState({ fresh = true } = {}) {
  const k = await getKeys();
  if (!k) return null;
  const meta = await getCryptoMeta({ fresh });
  return openCheck(k.dek, meta);
}

// Reglas del diario y de los bloques en claro: { migrated, threshold }. migrated = cualquiera de las tres
// señales (meta en claro, marca en chrome.storage.local, estado autenticado si está desbloqueado). threshold
// = última clave del diario integrada al migrar (solo del estado autenticado; si está bloqueado, null).
export async function journalPolicy() {
  const st = await cryptoState({ fresh: true });
  if (st.state === 'none') return { migrated: false, threshold: null, state: 'none' };
  if (st.state !== 'ok') return { migrated: true, threshold: null, state: st.state };
  const mark = (await localGet(MIGRATED_KEY))[MIGRATED_KEY];
  const auth = await authState();
  const migrated = isMigrated(st.meta) || !!mark || !!(auth && auth.migratedAt);
  return { migrated, threshold: auth && Number.isFinite(auth.jUpTo) ? auth.jUpTo : null, state: 'ok', unlocked: !!auth };
}

// Estado para la interfaz: { state, configured, migrated, unlocked, meta, problem }.
export async function ensureUnlocked() {
  const st = await cryptoState({ fresh: true });
  if (st.state === 'none') { mem = null; return { state: 'none', configured: false, migrated: false, unlocked: true, meta: null }; }
  if (st.state !== 'ok') { mem = null; return { state: st.state, configured: true, migrated: isMigrated(st.meta), unlocked: false, meta: st.meta, problem: cryptoStateError(st).message, traces: st.traces }; }
  const unlocked = !!(await getKeys());
  return { state: 'ok', configured: true, migrated: isMigrated(st.meta), unlocked, meta: st.meta };
}

// Deja las claves desbloqueadas en la sesión y en memoria. dekRaw/pkcs8 (y prev) se sobrescriben con ceros.
export async function adoptKeys(dekRaw, pkcs8, meta, { prev = [], keyGen } = {}) {
  const dek = await importAes(dekRaw, false);
  if (meta && !(await openCheck(dek, meta))) throw new Error($t('La clave no corresponde a este historial.'));
  if (!Number.isSafeInteger(keyGen)) keyGen = ((meta || await getCryptoMeta({ fresh: true }) || {}).keyGen) || 0;
  const jpriv = await importJournalPriv(pkcs8);
  const prevKeys = [];
  for (const p of prev) prevKeys.push(await importJournalPriv(p));
  const s = session();
  const b64 = toB64(dekRaw);
  try {
    if (s) await s.set({ [SESSION_KEY]: { dek: b64, jpriv: toB64(pkcs8), prev: prev.map((p) => toB64(p)), kg: keyGen }, [LAST_USE_KEY]: Date.now() });
  } finally { dekRaw.fill(0); pkcs8.fill(0); for (const p of prev) p.fill(0); }
  lastTouch = Date.now();
  const was = !!mem;
  mem = { dek, jpriv, prev: prevKeys, keyGen };
  memDekB64 = b64;
  if (!was) emit(true);
  return mem;
}

const HEX64 = /^[0-9a-f]{64}$/;
async function openCheckWith(dek, box, hash) {
  try {
    const o = JSON.parse(fromUtf8(await open(dek, box, AAD.checkBound + hash)));
    return o && o.t === CHECK_TEXT ? o : null;
  } catch { return null; }
}

// Abre con la DEK (raw) las privadas del diario de la meta y comprueba que cuadran con sus públicas.
// v0.10.2 (N2/N6): la huella buena de la pública sale de lo autenticado por la DEK: primero 'jbind' (la huella
// cifrada con la DEK); si falta o no abre, se prueban las candidatas (la de la jpub guardada, el campo jpubHash y
// la huella fijada) contra el valor de comprobación, que solo abre con la buena. La pública se DERIVA de la
// privada y debe tener esa huella. Si la meta en claro no cuadra (jpub cambiada, v = 1, jbind dañado…), se
// devuelve fix (lo que hay que restaurar) y reasons (para el aviso). Lanza IH_TAMPERED si no hay forma de abrir.
// Devuelve { pkcs8, prev: [pkcs8…], auth, hash, jpub, fix, reasons }.
export async function openJournalKeys(dekRaw, meta) {
  if (isStale(meta)) throw cryptoStateError({ state: 'stale' });
  if (!isV2Like(meta)) throw new Error($t('El cifrado no está activado.'));
  const dek = await importAes(dekRaw, false);
  const reasons = [], fix = {};
  if (meta.v !== META_V) { reasons.push($t('el número de versión de la configuración se había cambiado')); fix.v = META_V; }
  let bound = null;
  if (meta.jbind) {
    try { bound = fromUtf8(await open(dek, meta.jbind, AAD.jbind)); if (!HEX64.test(bound)) bound = null; } catch { bound = null; }
    if (!bound) reasons.push($t('la huella cifrada de la clave pública estaba dañada'));
  }
  const cands = [];
  if (bound) cands.push(bound);
  else {
    try { if (meta.jpub && meta.jpub.length === 65) cands.push(await jpubHash(meta.jpub)); } catch { /* jpub no válida */ }
    if (HEX64.test(meta.jpubHash || '')) cands.push(meta.jpubHash);
    const pin = await readPin();
    if (pin && HEX64.test(pin.h || '')) cands.push(pin.h);
    if (pin && HEX64.test(pin.next || '')) cands.push(pin.next);
  }
  let auth = null, hash = null;
  for (const h of [...new Set(cands)]) { auth = await openCheckWith(dek, meta.check, h); if (auth) { hash = h; break; } }
  if (!auth) throw tamperError($t('El valor de comprobación no se puede abrir con ninguna huella conocida de la clave pública'));
  let pkcs8;
  try { pkcs8 = await open(dek, meta.jprivEnc, AAD.jprivBound + hash); }
  catch { throw tamperError($t('La clave privada del diario no corresponde a la huella autenticada')); }
  const jpub = await journalPubFromPriv(pkcs8);
  if (!jpub || await jpubHash(jpub) !== hash) { pkcs8.fill(0); throw tamperError($t('La clave privada del diario no corresponde a la huella autenticada')); }
  if (!meta.jpub || !sameBytes(meta.jpub, jpub)) { reasons.push($t('la clave pública del diario se había cambiado')); fix.jpub = jpub; }
  if (meta.jpubHash !== undefined && meta.jpubHash !== hash) { if (!fix.jpub) reasons.push($t('la huella en claro de la clave pública se había cambiado')); }
  if (meta.jpubHash !== hash) fix.jpubHash = hash;
  if (!bound) fix.jbind = await sealHex(dek, hash);
  const prev = [];
  for (const e of meta.jprivPrev || []) {
    let p;
    try { p = await open(dek, e.enc, AAD.jprivPrev + await jpubHash(e.jpub)); }
    catch { throw tamperError($t('Una clave anterior del diario (rotación) no se puede abrir')); }
    if (!(await journalPairMatches(p, e.jpub))) throw tamperError($t('Una clave anterior del diario (rotación) no cuadra'));
    prev.push(p);
  }
  return { pkcs8, prev, auth, hash, jpub, fix, reasons };
}
// 'jbind': la huella (hex) de la pública del diario cifrada con la DEK, AAD 'ih/jbind/v1'.
async function sealHex(dek, hash) {
  return seal(dek, new TextEncoder().encode(hash), AAD.jbind);
}
export { sealHex as sealJpubBinding };

// Con la DEK en claro (recién desenvuelta): comprueba todo, repara la meta en claro si alguien la había cambiado
// (con un aviso visible), abre la sesión y vuelve a fijar la huella de la pública.
async function finishUnlock(dekRaw, meta) {
  let keys;
  try { keys = await openJournalKeys(dekRaw, meta); }
  catch (e) { dekRaw.fill(0); throw e; }
  if (Object.keys(keys.fix).length) {
    await putCryptoMetaIf({ createdAt: meta.createdAt, keyGen: meta.keyGen || 0 }, (cur) => ({ ...cur, ...keys.fix }));
    metaCache = null; pubCache = null;
    meta = await getCryptoMeta({ fresh: true });
  }
  const pin = await readPin();
  if (pin && !pinAccepts(pin, keys.hash)) keys.reasons.push($t('la huella fijada de la clave pública se había cambiado'));
  if (keys.reasons.length) {
    const a = localArea();
    if (a) await a.set({ [REPAIR_KEY]: { at: Date.now(), reasons: keys.reasons } });
    console.warn('[Infinite History] se detectó y reparó una manipulación de la configuración del cifrado:', keys.reasons.join('; '));
  }
  await adoptKeys(dekRaw, keys.pkcs8, null, { prev: keys.prev, keyGen: meta.keyGen || 0 });
  if (!pin || pin.h !== keys.hash || pin.next) await setPin({ h: keys.hash });
  return true;
}

// ---------- desbloqueo ----------
// Salida PRF de la passkey (Touch ID). signal: AbortSignal opcional (para no esperar indefinidamente).
export async function passkeyPrf(credId, prfSalt, { signal, timeout = 60000 } = {}) {
  if (!globalThis.navigator || !navigator.credentials) throw new Error($t('Este navegador no permite usar passkeys aquí.'));
  const as = await navigator.credentials.get({
    publicKey: {
      challenge: randomBytes(32),
      allowCredentials: [{ type: 'public-key', id: credId }],
      userVerification: 'required',
      timeout,
      extensions: { prf: { eval: { first: prfSalt } } },
    },
    signal,
  });
  const r = as && as.getClientExtensionResults ? as.getClientExtensionResults().prf : null;
  const first = r && r.results && r.results.first;
  if (!first) throw Object.assign(new Error($t('Brave no ha devuelto la clave de la passkey (PRF).')), { code: 'IH_NO_PRF' });
  return new Uint8Array(first);
}

// DEK en claro (raw) con Touch ID. Quien la pida debe sobrescribirla con ceros al acabar.
// opts.keepPrf: devuelve además la salida PRF ({ dekRaw, prf }) para volver a envolver (rotación).
export async function dekRawFromPasskey(opts = {}, meta = null) {
  meta = meta || await getCryptoMeta({ fresh: true });
  if (isStale(meta)) throw cryptoStateError({ state: 'stale' });
  if (!isV2Like(meta)) throw new Error($t('El cifrado no está activado.'));
  if (!meta.credId || !meta.wrapPrf) throw new Error($t('No hay passkey registrada: usa la contraseña de recuperación.'));
  const prf = await passkeyPrf(meta.credId, meta.prfSalt, opts);
  const kek = await kekFromPrf(prf, meta.prfSalt);
  let dekRaw;
  try { dekRaw = await open(kek, meta.wrapPrf, AAD.wrapPrf); }
  catch { prf.fill(0); throw new Error($t('Esta passkey no abre este historial.')); }
  if (opts.keepPrf) return { dekRaw, prf };
  prf.fill(0);
  return dekRaw;
}

export async function unlockWithPasskey(opts = {}) {
  const meta = await getCryptoMeta({ fresh: true });
  const dekRaw = await dekRawFromPasskey({ ...opts, keepPrf: false }, meta);
  return finishUnlock(dekRaw, meta);
}

// DEK desenvuelta con la contraseña de recuperación (raw). Lanza 'Contraseña incorrecta' si no abre.
export async function unwrapWithPassword(password, kdf, wrapRec) {
  const kek = await kekFromPassword(password, kdf);
  try { return await open(kek, wrapRec, AAD.wrapRec); }
  catch { throw Object.assign(new Error($t('Contraseña de recuperación incorrecta.')), { code: 'IH_BAD_PASSWORD' }); }
}

export async function unlockWithRecovery(password) {
  const meta = await getCryptoMeta({ fresh: true });
  if (isStale(meta)) throw cryptoStateError({ state: 'stale' });
  if (!isV2Like(meta)) throw new Error($t('El cifrado no está activado.'));
  const dekRaw = await unwrapWithPassword(password, meta.kdf, meta.wrapRec);
  return finishUnlock(dekRaw, meta);
}

export async function lock() {
  const was = !!mem;
  mem = null; memDekB64 = null;
  const s = session();
  if (s) await s.remove(SESSION_KEY);
  if (was) emit(false);
}

// Marca de uso (la usa el bloqueo automático de 30 min). Como mucho una escritura cada 15 s.
let lastTouch = 0;
export async function touch(force = false) {
  const now = Date.now();
  if (!force && now - lastTouch < TOUCH_EVERY_MS) return;
  lastTouch = now;
  const s = session();
  if (s && mem) await s.set({ [LAST_USE_KEY]: now });
}

// Solo para pruebas: olvida las cachés del módulo (como si se recargara la página o el service worker).
export function _resetForTests() { mem = null; memDekB64 = null; metaCache = null; pubCache = null; lastTouch = 0; }
