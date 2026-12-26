// sec/setup-core.js — lógica de la activación del cifrado, la comprobación, el borrado de lo antiguo y la rotación
// de la clave (sin interfaz, probada con node en tools/test-crypto.mjs y tools/test-hardening.mjs).
// La interfaz está en sec/setup.js (seguridad.html).
//
// META 'crypto' v2 (store 'meta' de ih3, en claro; binarios como Uint8Array/ArrayBuffer):
//   { key: 'crypto', v: 2,
//     credId:   Uint8Array | null   id de la passkey (Touch ID)
//     prfSalt:  Uint8Array(32)      entrada de PRF y salt de HKDF
//     wrapPrf:  { iv, d } | null    AES-GCM(KEK_prf, DEK), AAD 'ih/wrap-prf/v1';
//                                   KEK_prf = HKDF-SHA256(salida PRF, salt = prfSalt, info 'ih/kek-prf/v1')
//     kdf:      { name: 'PBKDF2-SHA256', iter (600.000 … 20.000.000), salt: Uint8Array(16) }
//     wrapRec:  { iv, d }           AES-GCM(KEK_rec, DEK), AAD 'ih/wrap-rec/v1'; KEK_rec = PBKDF2(contraseña)
//     jpub:     Uint8Array(65)      clave pública ECDH P-256 del diario (raw)
//     jpubHash: hex(SHA-256(jpub))  (v0.10.2) en claro, solo como candidata al desbloquear
//     jbind:    { iv, d }           (v0.10.2) AES-GCM(DEK, jpubHash), AAD 'ih/jbind/v1': la huella buena, autenticada;
//                                   si alguien cambia jpub (y la huella fijada), al desbloquear se repara
//     jprivEnc: { iv, d }           AES-GCM(DEK, privada pkcs8), AAD 'ih/jpriv/v2|' + hex(SHA-256(jpub))
//     check:    { iv, d }           AES-GCM(DEK, JSON { t: 'infinite-history/check/v1', migratedAt, jUpTo }),
//                                   AAD 'ih/check/v2|' + hex(SHA-256(jpub))  → estado «migrado» autenticado
//     jprivPrev: [{ jpub, enc }]    (tras rotar) privadas anteriores del diario, AES-GCM(DEK nueva, pkcs8),
//                                   AAD 'ih/jpriv-prev/v1|' + hex(SHA-256(jpub anterior)); se retiran cuando ya
//                                   no queda en el diario ningún registro sellado con ellas (y ≥ 24 h después)
//     createdAt, keyGen (sube en cada rotación), rotatedAt, migratedAt (null hasta cifrar),
//     migration: { at, jUpTo, legacy: { exists, entries, pagesAdded, visitsAdded } },
//     verifiedAt, verify: { ok, problems, notes, legacy, pages, visits, vectors, at },
//     passkeyAt, recoveryChangedAt, legacyDeletedAt, localCleanedAt }
// La meta v1 (v0.10.0, sin el vínculo de la pública) se trata como «hay que reactivar» (sec/keys.js).
import { $t } from '../i18n.js';
import { scrubLeftovers } from './scrub.js';
import {
  openV3, loadModel, saveSnapshot, readJournal, getMeta, compactIfNeeded, quarantineJournal, listQuarantine,
  putCryptoMetaIf, appendJournal,
} from '../v3/store.js';
import { serialize, emptyModel, applyJournal, trCode } from '../v3/model.js';
import { isSealedChunk, isSealedRecord, openRecord } from '../v3/codec.js';
import { loadIndex, indexRecs } from '../semantic/vectors.js';
import { readSearchCacheParts, searchCacheRecs } from '../search/cache.js';
import { DIMS } from '../semantic/params.js';
import { sanitizeUrl as defaultSanitize } from '../v3/sanitize.js';
import { compareLegacy, mergeLegacyInto } from '../v3/legacy-check.js';
import {
  AAD, CHECK_TEXT, randomBytes, importAes, seal, open, utf8, fromUtf8, sameBytes, kekFromPrf, kekFromPassword,
  newJournalKeys, PBKDF2_MIN, PBKDF2_MAX, jpubHash, journalPairMatches, importJournalPriv, eciesOpen,
} from './crypto.js';
import {
  getCryptoMeta, isConfigured, isMigrated, isUnlocked, passkeyPrf, cryptoState, cryptoStateError, getKeys, authState,
  openCheck, openJournalKeys, adoptKeys, setPin, lock, ENCRYPTED_AT_KEY, MIGRATED_KEY, PIN_KEY, META_V,
  REPAIR_KEY, HOLD_KEY, sealJpubBinding, journalPublicKey,
} from './keys.js';

import { LEGACY_DB, LEGACY_RETIRED_KEY, legacyDbExists, readLegacyEntries } from '../v3/legacy.js';

export const MIN_PASSWORD = 20;
export { LEGACY_DB, legacyDbExists };
const DAY = 86400000;

const localArea = () => (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) || null;
const withSnapshotLock = (fn) => {
  const locks = typeof navigator !== 'undefined' && navigator.locks;
  return (locks && typeof locks.request === 'function') ? locks.request('ih3-snapshot', fn) : fn();
};
const lockedError = () => Object.assign(new Error($t('El historial está bloqueado: desbloquéalo primero.')), { code: 'IH_LOCKED' });

// ---------- contraseña de recuperación ----------
// Al menos MIN_PASSWORD caracteres, al menos tres tipos (minúsculas, mayúsculas, números, símbolos), al menos 10
// caracteres distintos y ninguno repetido en más de una cuarta parte. Las de un gestor de contraseñas pasan sin problema.
// v0.10.2: también las frases de palabras (5 palabras distintas o más y 30 caracteres o más), aunque
// sean todo minúsculas.
const passphraseWords = (a) => a.trim().split(/[\s\-_.,;:+/]+/u).filter((w) => w.length >= 2);
export function isPassphrase(a) {
  const w = passphraseWords(a);
  return a.length >= 30 && w.length >= 5 && new Set(w.map((x) => x.toLowerCase())).size >= 5;
}
export function passwordProblem(a, b) {
  if (typeof a !== 'string' || a.length < MIN_PASSWORD) return $t`La contraseña debe tener al menos ${MIN_PASSWORD} caracteres.`;
  const classes = [/\p{Ll}/u, /\p{Lu}/u, /\p{Nd}/u, /[^\p{L}\p{Nd}]/u].filter((r) => r.test(a)).length;
  if (classes < 3 && !isPassphrase(a)) return $t('La contraseña tiene poca variedad: usa al menos tres tipos de caracteres (minúsculas, mayúsculas, números y símbolos), como las que genera un gestor de contraseñas.');
  const chars = [...a], freq = new Map();
  for (const c of chars) freq.set(c, (freq.get(c) || 0) + 1);
  if (freq.size < 10 || Math.max(...freq.values()) > chars.length / 4) return $t('La contraseña repite demasiado los mismos caracteres: genera una aleatoria con un gestor de contraseñas.');
  if (a !== b) return $t('Las dos contraseñas no coinciden.');
  return null;
}
// Aviso (no bloquea) de partes fáciles de adivinar.
export function passwordWarning(a) {
  if (typeof a !== 'string' || !a) return null;
  const why = [];
  if (/(0123|1234|2345|3456|4567|5678|6789|abcd|bcde|cdef|qwert|asdf|zxcv)/i.test(a)) why.push($t('secuencias como «1234» o «qwerty»'));
  if (/(password|passw|contrase(ñ|n)a|clave|infinite|historial|brave|admin|secret)/i.test(a)) why.push($t('palabras como «contraseña» o el nombre de la extensión'));
  if (/(.)\1{3,}/u.test(a)) why.push($t('un carácter repetido cuatro veces seguidas'));
  if (/(19|20)\d{2}/.test(a) && !isPassphrase(a) && a.length < 24) why.push($t('un año'));
  const w = passphraseWords(a).map((x) => x.toLowerCase());
  if (w.length >= 3 && new Set(w).size < w.length) why.push($t('palabras repetidas'));
  return why.length ? $t`Ojo: tiene partes fáciles de adivinar (${why.join(', ')}). Mejor genera una al azar con un gestor de contraseñas.` : null;
}

// ---------- passkey ----------
export async function createPasskey() {
  if (!globalThis.navigator || !navigator.credentials || !navigator.credentials.create) throw new Error($t('Este navegador no permite crear passkeys aquí.'));
  const cred = await navigator.credentials.create({ publicKey: {
    rp: { name: 'Infinite History' },                                // rp.id por defecto: el origen de la extensión
    user: { id: randomBytes(16), name: 'infinite-history', displayName: $t('Infinite History (historial cifrado)') },
    challenge: randomBytes(32),
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
    timeout: 120000,
    extensions: { prf: {} },
  } });
  const ext = cred.getClientExtensionResults ? cred.getClientExtensionResults() : {};
  return { credId: new Uint8Array(cred.rawId), prfEnabled: ext && ext.prf ? ext.prf.enabled : undefined };
}

// Pide PRF dos veces (dos Touch ID) y comprueba que da la misma clave. Devuelve la salida PRF.
export async function confirmPrf(credId, prfSalt) {
  const a = await passkeyPrf(credId, prfSalt);
  const b = await passkeyPrf(credId, prfSalt);
  const same = sameBytes(a, b);
  b.fill(0);
  if (!same) { a.fill(0); throw new Error($t('La passkey no ha dado la misma clave las dos veces: no se puede usar para cifrar.')); }
  if (a.length < 32) throw new Error($t('La passkey da una clave demasiado corta.'));
  return a;
}

// ---------- claves ----------
async function wrapPrfFor(dekRaw, prfOutput, prfSalt) {
  return seal(await kekFromPrf(prfOutput, prfSalt), dekRaw, AAD.wrapPrf);
}
async function wrapRecFor(dekRaw, password, iter) {
  if (!Number.isSafeInteger(iter) || iter < PBKDF2_MIN || iter > PBKDF2_MAX) throw new Error($t('Iteraciones de PBKDF2 fuera de rango'));
  const kdf = { name: 'PBKDF2-SHA256', iter, salt: randomBytes(16) };
  return { kdf, wrapRec: await seal(await kekFromPassword(password, kdf), dekRaw, AAD.wrapRec) };
}
// Valor de comprobación (lleva el estado «migrado») y privada del diario, ambos ligados a la pública.
async function sealCheck(dek, hash, state) {
  return seal(dek, utf8(JSON.stringify({ t: CHECK_TEXT, migratedAt: state.migratedAt || null, jUpTo: Number.isFinite(state.jUpTo) ? state.jUpTo : null })), AAD.checkBound + hash);
}

// Genera DEK y claves del diario y la meta 'crypto' (sin guardarla). Comprueba al momento que las dos
// envolturas devuelven la DEK y que todo abre. Devuelve { meta, dekRaw, pkcs8 } (quien llama debe borrarlos).
export async function createCryptoMeta({ password, credId, prfOutput, prfSalt, iter }) {
  if (passwordProblem(password, password)) throw new Error(passwordProblem(password, password));
  const dekRaw = randomBytes(32);
  const dek = await importAes(dekRaw, false);
  const wrapPrf = await wrapPrfFor(dekRaw, prfOutput, prfSalt);
  const { kdf, wrapRec } = await wrapRecFor(dekRaw, password, iter);
  const { pub, pkcs8 } = await newJournalKeys();
  const hash = await jpubHash(pub);
  const meta = {
    key: 'crypto', v: META_V, credId: new Uint8Array(credId), prfSalt: new Uint8Array(prfSalt), wrapPrf, kdf, wrapRec,
    jpub: pub, jpubHash: hash, jbind: await sealJpubBinding(dek, hash),
    jprivEnc: await seal(dek, pkcs8, AAD.jprivBound + hash), check: await sealCheck(dek, hash, {}),
    createdAt: Date.now(), keyGen: 0, migratedAt: null, passkeyAt: Date.now(),
  };
  const a = await open(await kekFromPrf(prfOutput, prfSalt), meta.wrapPrf, AAD.wrapPrf);
  const b = await open(await kekFromPassword(password, kdf), meta.wrapRec, AAD.wrapRec);
  if (!sameBytes(a, dekRaw) || !sameBytes(b, dekRaw)) throw new Error($t('Comprobación de las claves fallida: no se ha guardado nada.'));
  a.fill(0); b.fill(0);
  const back = await openJournalKeys(new Uint8Array(dekRaw), meta);
  if (!sameBytes(back.pkcs8, pkcs8) || back.reasons.length || Object.keys(back.fix).length) throw new Error($t('Comprobación de las claves del diario fallida: no se ha guardado nada.'));
  back.pkcs8.fill(0);
  return { meta, dekRaw, pkcs8 };
}

// Guarda la meta 'crypto' solo si no existe ya (nunca se sobrescribe una configuración: perdería el acceso) y
// deja las marcas duraderas (ih.encryptedAt, ih.jpubPin) en chrome.storage.local.
export async function storeNewCryptoMeta(meta) {
  const st = await cryptoState({ fresh: true });
  if (st.state === 'missing' || st.state === 'stale' || st.state === 'tampered') throw cryptoStateError(st);
  const db = await openV3();
  const tx = db.transaction('meta', 'readwrite');
  const ms = tx.objectStore('meta');
  let exists = false;
  const g = ms.get('crypto');
  g.onsuccess = () => { if (g.result) { exists = true; tx.abort(); return; } ms.put(meta); };
  await new Promise((res, rej) => {
    tx.oncomplete = () => res();
    tx.onabort = () => rej(exists ? new Error($t('El cifrado ya estaba configurado (¿en otra pestaña?). No se ha tocado nada.')) : (tx.error || new Error($t('Transacción abortada'))));
    tx.onerror = () => {};
  });
  const local = localArea();
  if (local) await local.set({ [ENCRYPTED_AT_KEY]: meta.createdAt || Date.now() });
  await setPin({ h: await jpubHash(meta.jpub) });
  await getCryptoMeta({ fresh: true });
}

// Identidad de una configuración: createdAt (no cambia nunca) + keyGen (sube en cada rotación).
const ident = (m) => ({ createdAt: m.createdAt, keyGen: m.keyGen || 0 });

// Cambia la meta 'crypto' en una transacción, solo si sigue siendo la misma configuración.
async function updateCryptoMeta(id, fn) {
  await putCryptoMetaIf(id, fn);
  return getCryptoMeta({ fresh: true });
}

async function assertDek(dekRaw, meta) {
  const dek = await importAes(dekRaw, false);
  if (!(await openCheck(dek, meta))) throw new Error($t('La clave no corresponde a este historial.'));
  return dek;
}

// Nueva contraseña de recuperación (re-envuelve la misma DEK). dekRaw: obtenida con Touch ID o con la contraseña actual.
export async function changeRecoveryPassword(dekRaw, newPassword, iter) {
  const meta = await getCryptoMeta({ fresh: true });
  if (!isConfigured(meta)) throw new Error($t('El cifrado no está activado.'));
  const prob = passwordProblem(newPassword, newPassword);
  if (prob) throw new Error(prob);
  await assertDek(dekRaw, meta);
  const { kdf, wrapRec } = await wrapRecFor(dekRaw, newPassword, iter);
  const back = await open(await kekFromPassword(newPassword, kdf), wrapRec, AAD.wrapRec);
  if (!sameBytes(back, dekRaw)) throw new Error($t('Comprobación fallida: no se ha cambiado nada.'));
  back.fill(0);
  return updateCryptoMeta(ident(meta), (cur) => ({ ...cur, kdf, wrapRec, recoveryChangedAt: Date.now() }));
}

// Sustituye la passkey (p. ej. tras recuperar con la contraseña). prfOutput: de confirmPrf con la passkey nueva.
export async function replacePasskey(dekRaw, credId, prfOutput, prfSalt) {
  const meta = await getCryptoMeta({ fresh: true });
  if (!isConfigured(meta)) throw new Error($t('El cifrado no está activado.'));
  await assertDek(dekRaw, meta);
  const wrapPrf = await wrapPrfFor(dekRaw, prfOutput, prfSalt);
  const back = await open(await kekFromPrf(prfOutput, prfSalt), wrapPrf, AAD.wrapPrf);
  if (!sameBytes(back, dekRaw)) throw new Error($t('Comprobación fallida: no se ha cambiado nada.'));
  back.fill(0);
  return updateCryptoMeta(ident(meta), (cur) => ({ ...cur, credId: new Uint8Array(credId), prfSalt: new Uint8Array(prfSalt), wrapPrf, passkeyAt: Date.now() }));
}

export async function markCryptoMeta(fields) {
  const meta = await getCryptoMeta({ fresh: true });
  if (!meta) throw new Error($t('El cifrado no está activado.'));
  return updateCryptoMeta(ident(meta), (cur) => ({ ...cur, ...fields }));
}

// ---------- huellas para comparar antes / después ----------
async function sha256hex(text) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', typeof text === 'string' ? utf8(text) : text));
  return Array.from(h, (x) => x.toString(16).padStart(2, '0')).join('');
}
// Páginas (en orden, con url/título/first/last/n) y visitas (ordenadas como en la instantánea).
async function modelPrint(model) {
  const s = serialize(model);
  return { pages: s.pages.length, visits: model.visits.length, hash: await sha256hex(JSON.stringify([s.pages, s.visitChunks, s.epochs])) };
}
const vecPrint = async (idx) => ({ count: idx.count, hash: await sha256hex(new Uint8Array(idx.vecs.buffer, 0, idx.count * DIMS)) });

// ---------- e) migración ----------
// Dentro del candado 'ih3-snapshot' y en UNA transacción (saveSnapshot con extra): instantánea cifrada con las
// URL saneadas (mismo orden de páginas; las de la base antigua v2 que faltaran, fusionadas al final), manifiesto
// cifrado, vectores recifrados con huellas 'prints' de las URL nuevas y su manifiesto, caché de búsqueda borrada,
// cualquier otro bloque borrado, migratedAt marcado en la meta y DENTRO del valor de comprobación (cifrado), con
// la última clave del diario integrada (jUpTo). Si algo falla, no cambia nada.
// Si no hay instantánea v3 pero sí base v2, se construye aquí desde la v2 y el diario (sin el relleno de Brave).
export async function migrateToEncrypted({ sanitizeUrl = defaultSanitize, onProgress = () => {} } = {}) {
  if (typeof sanitizeUrl !== 'function') throw new Error($t('Falta sanitizeUrl'));
  return withSnapshotLock(async () => {
    const cm = await getCryptoMeta({ fresh: true });
    if (!isConfigured(cm)) throw cm ? cryptoStateError({ state: 'stale' }) : new Error($t('Primero hay que crear las claves.'));
    if (isMigrated(cm)) throw new Error($t('El historial ya está cifrado.'));
    const keys = await getKeys();
    if (!keys) throw lockedError();
    const auth = await openCheck(keys.dek, cm);
    if (!auth) throw new Error($t('La clave de la sesión no abre esta configuración.'));
    if (auth.migratedAt) throw new Error($t('El historial ya está cifrado (según el valor de comprobación).'));

    onProgress($t('Leyendo el historial…'));
    const L = await loadModel();
    onProgress($t('Leyendo la base antigua (v2), si existe…'));
    const legacy = await readLegacyEntries();
    let model, meta = L.meta, upTo;
    if (L.model) {
      if (L.skipped) throw new Error($t`Hay ${L.skipped} registro(s) del diario que no se pueden leer: no se cifra nada.`);
      model = L.model; upTo = L.upTo;
    } else {
      if (!legacy) throw new Error($t('No hay base v3 ni base antigua v2 que cifrar. Espera a que la extensión cree la v3 (o reinicia Brave) y vuelve a intentarlo.'));
      const j = await readJournal(0);
      if (j.skipped) throw new Error($t`Hay ${j.skipped} registro(s) del diario que no se pueden leer: no se cifra nada.`);
      model = emptyModel();
      upTo = j.length ? j.upTo : 0;
      model._journal = j;
    }
    const original = await modelPrint(model);

    onProgress($t('Leyendo el índice de significado…'));
    const idx = await loadIndex(model.pages);              // con el orden ANTIGUO: descarta lo desalineado
    const vecs = await vecPrint(idx);

    // Base v2: se fusiona lo que le falte a la v3 (por la dirección ORIGINAL; las páginas nuevas al final).
    let merged = { exists: !!legacy, entries: legacy ? legacy.length : 0, pagesAdded: 0, visitsAdded: 0 };
    if (legacy && legacy.length) {
      onProgress($t('Fusionando la base antigua (v2)…'));
      const r = mergeLegacyInto(model, legacy);
      merged = { ...merged, pagesAdded: r.pagesAdded, visitsAdded: r.visitsAdded };
    }
    if (model._journal) { applyJournal(model, model._journal.map((r) => r.rec)); delete model._journal; }

    onProgress($t('Quitando de las direcciones los datos de inicio de sesión…'));
    let changed = 0;
    for (const p of model.pages) {
      const u = sanitizeUrl(p.url);
      if (typeof u !== 'string' || !u) throw new Error($t('sanitizeUrl ha devuelto una dirección vacía: no se cifra nada.'));
      if (u !== p.url) { p.url = u; changed++; }
    }
    // Ninguna página se quita ni se reordena (los vectores van por índice); si dos quedan iguales, se quedan las dos.
    model.index = new Map();
    model.pages.forEach((p, i) => { if (!model.index.has(p.url)) model.index.set(p.url, i); });
    model._keys = null;
    const duplicates = model.pages.length - model.index.size;
    const expected = await modelPrint(model);

    // Comprobación previa: con la v2 fusionada no puede faltar nada de ella.
    if (legacy) {
      const cmp = compareLegacy(legacy, model, sanitizeUrl);
      if (!cmp.ok) throw new Error($t`Tras fusionar la base antigua siguen faltando ${cmp.missingUrls} direcciones y ${cmp.missingTs} visitas: no se cifra nada.`);
    }

    onProgress($t('Cifrando…'));
    const now = Date.now();
    const hash = await jpubHash(cm.jpub);
    const emb = idx.count ? await indexRecs(idx, 0, model.pages) : null;    // prints con las URL nuevas
    const newCm = { ...cm, migratedAt: now, check: await sealCheck(keys.dek, hash, { migratedAt: now, jUpTo: upTo }),
      migration: { at: now, jUpTo: upTo, legacy: merged } };
    const metas = [newCm];
    const deleteMeta = ['sidx'];
    if (emb) metas.push(emb.meta); else deleteMeta.push('emb');
    const saved = await saveSnapshot(model, upTo, { expectGen: meta ? meta.gen : null,
      extra: { chunks: emb ? emb.recs : [], metas, deleteMeta, prune: true, expectCrypto: ident(cm) } });
    const local = localArea();
    if (local) await local.set({ [MIGRATED_KEY]: now });
    await getCryptoMeta({ fresh: true });
    return { gen: saved.gen, journalUpTo: upTo, original, expected, vectors: vecs, sanitized: changed, duplicates,
      realigned: idx.realigned || 0, legacy: merged, sanitizeUrl };
  });
}

// ---------- recorrido de todo lo guardado ----------
// Cuenta bloques y registros cifrados / en claro. Devuelve también los ids de lo que esté en claro.
export async function scanStored() {
  const db = await openV3();
  const out = { chunks: 0, sealedChunks: 0, plainChunks: [], journal: 0, sealedJournal: 0, plainJournal: [], metas: [] };
  const tx = db.transaction(['chunks', 'journal', 'meta'], 'readonly');
  const walk = (name, fn) => { const r = tx.objectStore(name).openCursor(); r.onsuccess = () => { const c = r.result; if (!c) return; fn(c.key, c.value); c.continue(); }; };
  walk('chunks', (k, v) => { out.chunks++; if (isSealedChunk(v && v.data)) out.sealedChunks++; else out.plainChunks.push(k); });
  walk('journal', (k, v) => { out.journal++; if (isSealedRecord(v)) out.sealedJournal++; else out.plainJournal.push(k); });
  walk('meta', (k) => { out.metas.push(k); });
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
  return out;
}

// ---------- f) comprobación (repetible) ----------
// Vuelve a leer y descifrar TODO (con los manifiestos), mira que no quede nada en claro y, si la base antigua v2
// sigue existiendo, que todo lo suyo (tras sanear las direcciones) esté en la v3. El resultado se guarda en la
// meta (verifiedAt, verify): sirve tras recargar la página y el borrado de la v2 lo exige.
// res (opcional): lo que devolvió migrateToEncrypted en esta pestaña; si se pasa, además se compara con lo de
// antes (huellas de páginas, visitas y vectores).
export async function runFullCheck({ res = null, sanitize = null, onProgress = () => {} } = {}) {
  sanitize = sanitize || (res && res.sanitizeUrl) || defaultSanitize;
  const problems = [], notes = [];
  const cm = await getCryptoMeta({ fresh: true });
  if (!isConfigured(cm)) throw cm ? cryptoStateError({ state: 'stale' }) : new Error($t('El cifrado no está activado.'));
  if (!(await isUnlocked())) throw lockedError();
  const auth = await authState();
  if (!isMigrated(cm) || !auth || !auth.migratedAt) problems.push($t('La configuración no marca el historial como cifrado.'));
  const snap = await getMeta('snapshot');
  if (res && (!snap || snap.gen !== res.gen)) problems.push($t('La instantánea no es la que se acaba de guardar.'));
  onProgress($t('Apartando a la cuarentena lo que no se debe integrar…'));
  const q = await quarantineJournal();
  if (q.moved) notes.push($t`${q.moved} registro(s) del diario apartados a la cuarentena.`);

  onProgress($t('Leyendo y descifrando todo…'));
  let full = null, pages = 0, visits = 0, vectors = 0;
  try { full = await loadModel(); } catch (e) { problems.push($t('No se puede cargar el historial: ') + (e && e.message ? e.message : e)); }
  if (full && full.model) {
    pages = full.model.pages.length; visits = full.model.visits.length;
    if (res) {
      const r = await loadModel({ maxKey: res.journalUpTo });   // solo la instantánea (el diario anterior ya está dentro)
      const got = await modelPrint(r.model);
      if (got.pages !== res.expected.pages) problems.push($t`Páginas: ${got.pages} en vez de ${res.expected.pages}.`);
      if (got.visits !== res.expected.visits) problems.push($t`Visitas: ${got.visits} en vez de ${res.expected.visits}.`);
      if (got.hash !== res.expected.hash) problems.push($t('Las páginas o las visitas descifradas no coinciden con las de antes.'));
    }
    try {
      const idx = await loadIndex(full.model.pages);
      vectors = idx.count;
      if (idx.realigned) problems.push($t`Índice de significado: ${idx.realigned} vectores no cuadran con el orden de páginas.`);
      if (res) {
        const v = await vecPrint(idx);
        if (v.count !== res.vectors.count || v.hash !== res.vectors.hash) problems.push($t('El índice de significado descifrado no coincide con el de antes.'));
      }
    } catch (e) { problems.push($t('Índice de significado: ') + (e && e.message ? e.message : e)); }
  } else if (full) problems.push($t('No hay instantánea v3.'));
  const j = await readJournal(0);
  if (j.skipped) (res ? problems : notes).push($t`${j.skipped} registro(s) del diario no se pueden abrir (esperan; con la extensión desbloqueada pasan a la cuarentena a los 7 días).`);
  const scan = await scanStored();
  if (scan.plainChunks.length) problems.push($t`Quedan ${scan.plainChunks.length} bloque(s) sin cifrar.`);
  if (scan.plainJournal.length) problems.push($t`Quedan ${scan.plainJournal.length} registro(s) del diario sin cifrar.`);
  if (res && scan.metas.includes('sidx')) problems.push($t('La caché de búsqueda antigua no se ha borrado.'));

  onProgress($t('Comparando con la base antigua (v2), si existe…'));
  let legacy = { exists: false };
  const entries = await readLegacyEntries();
  if (entries) {
    if (full && full.model) {
      const c = compareLegacy(entries, full.model, sanitize);
      legacy = { exists: true, ...c };
      if (!c.ok) problems.push($t`Faltan en la v3 cosas de la base antigua: ${c.missingUrls} direcciones, ${c.missingTs} visitas, ${c.lowN} páginas con menos visitas.`);
    } else legacy = { exists: true, ok: false };
  }
  const at = Date.now();
  const verify = { ok: !problems.length, problems, notes, legacy, pages, visits, vectors, at };
  if (isConfigured(cm)) await markCryptoMeta({ verifiedAt: at, verify });
  return { ...verify, scan, compacted: null, quarantine: q };
}
// Compatibilidad: la comprobación justo después de cifrar.
export const verifyEncrypted = (res, opts = {}) => runFullCheck({ ...opts, res });

// ---------- g) borrar lo antiguo en claro ----------
// Borra la base v2. Solo si la comprobación (verifiedAt posterior a migratedAt) salió bien y, comparando otra vez
// ahora mismo, no falta en la v3 nada de la v2. onBlocked se llama si otra pestaña la tiene abierta (el borrado
// espera a que se cierre). Antes deja la marca 'ih.v2Deleted' en chrome.storage.local: db.js ya no la vuelve a
// abrir (ni a crear) y resumePendingCleanup() termina el trabajo aunque se cierre la pestaña.
export async function deleteLegacyDb(onBlocked = () => {}, { sanitize = defaultSanitize } = {}) {
  const cm = await getCryptoMeta({ fresh: true });
  if (!isConfigured(cm) || !isMigrated(cm)) throw new Error($t('Primero hay que cifrar el historial.'));
  if (!(cm.verifiedAt > cm.migratedAt) || !cm.verify || !cm.verify.ok)
    throw Object.assign(new Error($t('Antes de borrar la base antigua tiene que salir bien la comprobación («Repetir comprobación»).')), { code: 'IH_NOT_VERIFIED' });
  const entries = await readLegacyEntries();
  if (entries) {
    const { model } = await loadModel();
    if (!model) throw new Error($t('No hay instantánea v3: no se borra nada.'));
    const c = compareLegacy(entries, model, sanitize);
    if (!c.ok) throw Object.assign(new Error($t`No se borra: faltan en la v3 ${c.missingUrls} direcciones y ${c.missingTs} visitas de la base antigua.`), { code: 'IH_LEGACY_MISSING' });
  }
  const local = localArea();
  if (local) await local.set({ [LEGACY_RETIRED_KEY]: Date.now() });
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(LEGACY_DB);
    req.onblocked = () => onBlocked();
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error || new Error($t('No se pudo borrar la base antigua')));
  });
}

// Claves de chrome.storage.local que son configuración o estado de la extensión (se conservan si no llevan
// direcciones dentro).
const KEEP_LOCAL = new Set(['initial_import_done', 'initial_import_progress', 'capture_errors', 'prf_test_cred',
  ENCRYPTED_AT_KEY, MIGRATED_KEY, PIN_KEY, LEGACY_RETIRED_KEY]);
const URLISH = /\b(?:https?|file|ftp):\/\/|\bwww\.[a-z0-9-]+\.[a-z]/i;
const HISTORYISH = /hist|visit|entr|url|export|backup|copia|cache|index/i;

// Busca en chrome.storage.local cualquier dato del historial y lo borra (deja la configuración).
// Devuelve { removed: [claves], kept: [claves] }.
export async function cleanLocalStorage(area = localArea()) {
  if (!area) return { removed: [], kept: [] };
  const all = await area.get(null);
  const removed = [], kept = [];
  for (const [k, v] of Object.entries(all)) {
    let text;
    try { text = JSON.stringify(v) || ''; } catch { text = ''; }
    const hasUrl = URLISH.test(text);
    if (hasUrl || (!KEEP_LOCAL.has(k) && HISTORYISH.test(k) && text.length > 200)) removed.push(k); else kept.push(k);
  }
  if (removed.length) await area.remove(removed);
  return { removed, kept };
}

// M9: termina (idempotente) lo que el paso g dejara a medias si se cerró la pestaña: si la v2 está marcada como
// borrada pero sigue existiendo, se vuelve a pedir el borrado; con la v2 ya borrada, legacyDeletedAt en la meta;
// después, la limpieza de chrome.storage.local y localCleanedAt, y los restos en los archivos internos (scrub.js). Se llama al abrir seguridad.html y al desbloquear.
export async function resumePendingCleanup() {
  const local = localArea();
  const out = {};
  if (!local || typeof indexedDB === 'undefined') return out;
  const cm = await getCryptoMeta({ fresh: true });
  if (!isConfigured(cm) || !isMigrated(cm)) return out;
  const retired = !!(await local.get(LEGACY_RETIRED_KEY))[LEGACY_RETIRED_KEY];
  if (!retired) return out;
  let exists = await legacyDbExists();
  if (exists === true) {
    out.deleting = await new Promise((resolve) => {
      const r = indexedDB.deleteDatabase(LEGACY_DB);
      r.onsuccess = () => resolve('borrada');
      r.onerror = () => resolve('error');
      r.onblocked = () => resolve('bloqueada');           // queda pedida: se completa al cerrarse la otra pestaña
    });
    exists = await legacyDbExists();
  }
  if (exists === false && !cm.legacyDeletedAt) { await markCryptoMeta({ legacyDeletedAt: Date.now() }); out.legacyDeletedAt = true; }
  const cm2 = await getCryptoMeta({ fresh: true });
  if (cm2.legacyDeletedAt && !cm2.localCleanedAt) {
    out.cleaned = await cleanLocalStorage(local);
    await markCryptoMeta({ localCleanedAt: Date.now() });
  }
  // Con todo ya cifrado y lo antiguo borrado: fuera también los restos en los archivos internos de la base.
  // Si falla, no estropea lo demás: se avisa y se reintenta en el próximo desbloqueo.
  if (cm2.legacyDeletedAt) {
    try { if (await scrubLeftovers(local)) out.scrubbed = true; }
    catch (e) { out.scrubError = String(e && e.message ? e.message : e); console.warn('[Infinite History] restos sin cifrar, limpieza pendiente:', e); }
  }
  return out;
}

// ---------- cuarentena (para la interfaz) ----------
export async function quarantineSummary() {
  const q = await listQuarantine();
  const by = {};
  for (const e of q) by[e.reason] = (by[e.reason] || 0) + 1;
  return { total: q.length, byReason: by };
}

// ---------- rotación de la clave ----------
// Genera una DEK y un par de claves del diario NUEVOS y recifra todo en UNA transacción (instantánea y su
// manifiesto, vectores y su manifiesto, caché de búsqueda si sigue valiendo —si no, se borra y se rehace—,
// cuarentena y meta 'crypto'), integrando antes el diario con las claves viejas. Re-envuelve la DEK nueva con la
// passkey (si se pasa prfOutput de un Touch ID hecho ahora; si no, la passkey deja de servir y hay que
// registrarla de nuevo) y con la contraseña de recuperación `password` (la actual o una nueva).
// La privada vieja del diario se guarda cifrada con la DEK nueva (jprivPrev) para abrir los registros que el
// service worker selle con la pública vieja mientras tanto; se integran justo después y se retira más tarde.
// Si algo falla antes de confirmar la transacción, no cambia nada y la clave vieja sigue valiendo.
export async function rotateKeys({ oldDekRaw, prfOutput = null, password, iter, onProgress = async () => {} }) {
  const prob = passwordProblem(password, password);
  if (prob) throw new Error(prob);
  return withSnapshotLock(async () => {
    const cm = await getCryptoMeta({ fresh: true });
    if (!isConfigured(cm)) throw cm ? cryptoStateError({ state: 'stale' }) : new Error($t('El cifrado no está activado.'));
    if (!isMigrated(cm)) throw new Error($t('Primero hay que cifrar el historial.'));
    const oldDek = await assertDek(oldDekRaw, cm);
    const keys = await getKeys();
    if (!keys) throw lockedError();
    const auth = await openCheck(keys.dek, cm);
    if (!auth) throw new Error($t('La clave de la sesión no es la de esta configuración: bloquea y vuelve a desbloquear.'));
    const oldHash = await jpubHash(cm.jpub);

    await onProgress($t('Integrando el diario y leyendo todo con la clave actual…'));
    const L = await loadModel();
    if (!L.model) throw new Error($t('No hay instantánea v3.'));
    // v0.10.2 (N5): no se rota si hay registros del diario que no se pueden abrir (o que solo abriría una clave
    // anterior que esta rotación descartaría): tras rotar podrían quedarse ilegibles para siempre.
    if (L.skipped) throw Object.assign(new Error($t`Hay ${L.skipped} visita(s) del diario que no se pueden abrir: no se rota la clave, porque después podrían no abrirse nunca. Espera a que pasen a la cuarentena (7 días con el historial desbloqueado) o a que se puedan integrar, y vuelve a intentarlo.`), { code: 'IH_ROTATE_BLOCKED' });
    const discard = (cm.jprivPrev || []).slice(2);
    if (discard.length) {
      const dropKeys = [];
      for (const e of discard) dropKeys.push(await importJournalPriv(await open(oldDek, e.enc, AAD.jprivPrev + await jpubHash(e.jpub))));
      const keep = [keys.jpriv, ...(keys.prev || []).slice(0, 2)];
      const opensWith = async (ks, raw) => { for (const k of ks) { try { await eciesOpen(k, raw); return true; } catch { /* la siguiente */ } } return false; };
      const sealed = [...(await rawJournal()).filter(isSealedRecord), ...(await listQuarantine()).filter((e) => e.raw).map((e) => e.raw)];
      for (const raw of sealed) {
        if (!(await opensWith(keep, raw)) && await opensWith(dropKeys, raw))
          throw Object.assign(new Error($t('Quedan visitas (en el diario o en la cuarentena) que solo se abren con una clave de hace tres rotaciones, que esta rotación descartaría: no se rota. Abre la página completa para integrarlas y vuelve a intentarlo.')), { code: 'IH_ROTATE_BLOCKED' });
      }
    }
    const idx = await loadIndex(L.model.pages);
    const quarantine = await listQuarantine();
    let sidxParts = null;
    try { sidxParts = await readSearchCacheParts(L.meta.gen, L.upTo); } catch { sidxParts = null; }
    const before = await modelPrint(L.model);
    const vecBefore = await vecPrint(idx);

    await onProgress($t('Generando las claves nuevas…'));
    const newDekRaw = randomBytes(32);
    const newDek = await importAes(newDekRaw, false);
    const { pub, pkcs8 } = await newJournalKeys();
    const hash = await jpubHash(pub);
    const oldPkcs8 = await open(oldDek, cm.jprivEnc, AAD.jprivBound + oldHash);
    if (!(await journalPairMatches(oldPkcs8, cm.jpub))) throw new Error($t('La clave del diario actual no cuadra: no se rota nada.'));
    const prevPkcs8 = [oldPkcs8];
    const jprivPrev = [{ jpub: new Uint8Array(cm.jpub), enc: await seal(newDek, oldPkcs8, AAD.jprivPrev + oldHash) }];
    for (const e of (cm.jprivPrev || []).slice(0, 2)) {          // como mucho tres privadas anteriores
      const p = await open(oldDek, e.enc, AAD.jprivPrev + await jpubHash(e.jpub));
      prevPkcs8.push(p);
      jprivPrev.push({ jpub: new Uint8Array(e.jpub), enc: await seal(newDek, p, AAD.jprivPrev + await jpubHash(e.jpub)) });
    }
    const { kdf, wrapRec } = await wrapRecFor(newDekRaw, password, iter);
    const now = Date.now();
    const newCm = { ...cm, v: META_V, jpub: pub, jpubHash: hash, jbind: await sealJpubBinding(newDek, hash), jprivEnc: await seal(newDek, pkcs8, AAD.jprivBound + hash),
      check: await sealCheck(newDek, hash, auth), jprivPrev, kdf, wrapRec, keyGen: (cm.keyGen || 0) + 1, rotatedAt: now };
    if (prfOutput && cm.prfSalt) newCm.wrapPrf = await wrapPrfFor(newDekRaw, prfOutput, cm.prfSalt);
    else { newCm.wrapPrf = null; newCm.credId = null; newCm.passkeyAt = null; }
    // Comprobación de las envolturas y de las claves nuevas antes de guardar nada.
    const b = await open(await kekFromPassword(password, kdf), wrapRec, AAD.wrapRec);
    if (!sameBytes(b, newDekRaw)) throw new Error($t('Comprobación de la contraseña fallida: no se rota nada.'));
    b.fill(0);
    if (newCm.wrapPrf) {
      const a = await open(await kekFromPrf(prfOutput, cm.prfSalt), newCm.wrapPrf, AAD.wrapPrf);
      if (!sameBytes(a, newDekRaw)) throw new Error($t('Comprobación de la passkey fallida: no se rota nada.'));
      a.fill(0);
    }
    const chk = await openJournalKeys(new Uint8Array(newDekRaw), newCm);
    if (!sameBytes(chk.pkcs8, pkcs8) || chk.prev.length !== prevPkcs8.length || chk.reasons.length || Object.keys(chk.fix).length) throw new Error($t('Comprobación de las claves nuevas fallida: no se rota nada.'));
    chk.pkcs8.fill(0); for (const p of chk.prev) p.fill(0);

    await onProgress($t('Recifrando todo con la clave nueva…'));
    const nk = { dek: newDek };
    const emb = idx.count ? await indexRecs(idx, 0, L.model.pages, { keys: nk }) : null;
    const qMetas = [];
    for (const e of quarantine) {
      if (e.box) {
        const plain = await open(oldDek, e.box, AAD.quarantine + e.key);
        qMetas.push({ ...e, box: await seal(newDek, plain, AAD.quarantine + e.key), rotatedAt: now });
      }
    }
    const extra = async (gen) => {
      const chunks = emb ? [...emb.recs] : [];
      const metas = [newCm, ...qMetas];
      const deleteMeta = [];
      if (emb) metas.push(emb.meta); else deleteMeta.push('emb');
      if (sidxParts) {
        const sc = await searchCacheRecs(null, gen, L.upTo, { keys: nk, parts: sidxParts });
        chunks.push(...sc.recs); metas.push(sc.meta);
      } else deleteMeta.push('sidx');
      return { chunks, metas, deleteMeta, prune: true, expectCrypto: ident(cm) };
    };
    // Huella fijada: durante la rotación valen la vieja y la nueva (el service worker puede seguir con la vieja).
    await setPin({ h: oldHash, next: hash });
    let saved;
    try {
      saved = await saveSnapshot(L.model, L.upTo, { expectGen: L.meta.gen, keys: nk, extra });
    } catch (e) {
      await setPin({ h: oldHash });
      newDekRaw.fill(0); pkcs8.fill(0); for (const p of prevPkcs8) p.fill(0);
      throw e;
    }
    // La transacción ya está confirmada: a partir de aquí la rotación ESTÁ HECHA (la contraseña válida es la nueva
    // y, si no hubo Touch ID, la passkey ya no sirve). Si algo de lo que sigue falla, no se dice «no ha cambiado
    // nada»: se lanza IH_ROTATED_PARTIAL. Lo pendiente es idempotente y se completa al desbloquear de nuevo
    // (finishUnlock adopta las claves y fija la huella; la compactación integra lo sellado con la clave vieja).
    const result = { gen: saved.gen, pages: before.pages, visits: before.visits, vectors: vecBefore.count, before, vecBefore,
      quarantine: quarantine.length, cacheKept: !!sidxParts, passkeyKept: !!newCm.wrapPrf, pending: [] };
    try { await getCryptoMeta({ fresh: true }); } catch { /* se vuelve a leer después */ }
    try { await adoptKeys(newDekRaw, pkcs8, null, { prev: prevPkcs8, keyGen: newCm.keyGen }); }
    catch (e) {
      result.pending.push($t('dejar desbloqueadas las claves nuevas (') + (e && e.message ? e.message : e) + ')');
      try { await lock(); } catch { /* sin sesión: igualmente bloqueado en memoria */ }
      newDekRaw.fill(0); pkcs8.fill(0); for (const p of prevPkcs8) p.fill(0);
    }
    try { await setPin({ h: hash }); } catch (e) { result.pending.push($t('fijar la huella de la clave pública nueva')); }
    if (!result.pending.length) {
      await onProgress($t('Integrando las visitas guardadas durante la rotación…'));
      try { result.compacted = await compactIfNeeded({ force: true, locked: true }); }
      catch (e) { result.pending.push($t('integrar las visitas selladas durante la rotación (se hará al abrir el buscador)')); }
    }
    if (result.pending.length) {
      throw Object.assign(new Error($t('La rotación SÍ se ha hecho: la contraseña de recuperación válida es la que acabas de escribir') +
        (result.passkeyKept ? '' : $t(' y Touch ID ya no sirve hasta que lo registres de nuevo')) +
        $t('. Falta: ') + result.pending.join('; ') + $t('. Bloquea y desbloquea con la contraseña nueva para terminar.')), { code: 'IH_ROTATED_PARTIAL', result });
    }
    return result;
  });
}

async function rawJournal() {
  const db = await openV3();
  const rows = [];
  const tx = db.transaction('journal', 'readonly');
  const c = tx.objectStore('journal').openCursor();
  c.onsuccess = () => { const r = c.result; if (!r) return; rows.push(r.value); r.continue(); };
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  return rows;
}

// Retira las privadas anteriores del diario (jprivPrev) si la rotación fue hace más de minAgeMs y ya no queda
// en el diario ningún registro que solo se abra con ellas.
export async function retirePrevKeys({ now = Date.now(), minAgeMs = DAY } = {}) {
  const cm = await getCryptoMeta({ fresh: true });
  if (!isConfigured(cm) || !(cm.jprivPrev || []).length) return { retired: false, reason: $t('no hay claves anteriores') };
  if (now - (cm.rotatedAt || 0) < minAgeMs) return { retired: false, reason: $t('rotación reciente') };
  const keys = await getKeys();
  if (!keys) return { retired: false, reason: $t('bloqueado') };
  const rows = await rawJournal();
  for (const raw of rows) {
    if (!isSealedRecord(raw)) continue;
    try { await openRecord(raw, { keys: { jpriv: keys.jpriv, prev: [] } }); continue; } catch { /* ¿con una anterior? */ }
    try { await openRecord(raw, { keys: { jpriv: keys.prev[0] || keys.jpriv, prev: keys.prev.slice(1) } }); return { retired: false, reason: $t('quedan registros sellados con la clave anterior') }; }
    catch { /* ilegible con todas: no la necesita */ }
  }
  await updateCryptoMeta(ident(cm), (cur) => { const o = { ...cur }; delete o.jprivPrev; return o; });
  return { retired: true };
}

// ---------- empezar de cero ----------
// Borra TODO lo de ih3 (instantánea, vectores, caché, diario, cuarentena y meta) y las marcas duraderas. Exige
// escribir exactamente RESET_PHRASE. Después la extensión vuelve a guardar sin cifrar hasta que se active otra vez
// (y una copia cifrada exportada se puede importar con su contraseña de recuperación).
// Solo se permite si falta la configuración ('missing') o es de la versión antigua ('stale'). Con una
// configuración v2 ('ok') solo si la contraseña de recuperación (dekRaw) prueba que la configuración no se puede
// abrir ni reparar (IH_TAMPERED). Con 'tampered' (v = 1 con campos v2) NUNCA: se repara al desbloquear (N6).
export const RESET_PHRASE = $t('BORRAR MI HISTORIAL CIFRADO');
export async function startFromScratch(phrase, { dekRaw = null } = {}) {
  if (phrase !== RESET_PHRASE) throw new Error($t`Para empezar de cero escribe exactamente: ${RESET_PHRASE}`);
  const st = await cryptoState({ fresh: true });
  if (st.state === 'none') throw new Error($t('No hay nada cifrado que borrar.'));
  if (st.state === 'tampered') throw Object.assign(new Error($t('La configuración del cifrado ha sido modificada, pero se puede comprobar y reparar: desbloquea con Touch ID o con la contraseña de recuperación. No se borra nada.')), { code: 'IH_REPAIRABLE' });
  if (st.state === 'ok') {
    if (!dekRaw) throw new Error($t('El cifrado está bien configurado: no hace falta empezar de cero.'));
    let repairable = false;
    try { const k = await openJournalKeys(new Uint8Array(dekRaw), st.meta); k.pkcs8.fill(0); repairable = true; }
    catch (e) { if (e.code !== 'IH_TAMPERED') throw e; }
    if (repairable) throw Object.assign(new Error($t('Con esta contraseña la configuración se abre (y se repara si hace falta): desbloquea en vez de borrar. No se borra nada.')), { code: 'IH_REPAIRABLE' });
  }
  await withSnapshotLock(async () => {
    const db = await openV3();
    const tx = db.transaction(['chunks', 'journal', 'meta'], 'readwrite');
    for (const n of ['chunks', 'journal', 'meta']) { const s = tx.objectStore(n); if (typeof s.clear === 'function') s.clear(); else s.delete(null); }
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error($t('Transacción abortada'))); });
  });
  const local = localArea();
  if (local) await local.remove([ENCRYPTED_AT_KEY, MIGRATED_KEY, PIN_KEY, REPAIR_KEY, 'v3_bootstrap']);
  await lock();
  await getCryptoMeta({ fresh: true });
  return true;
}

// ---------- «Rehacer el índice de significado» (N4) ----------
// Descarta los vectores (meta 'emb' y bloques 'emb:*') en una transacción; la página completa y modelo.html los
// vuelven a calcular solos. Para cuando 'emb' no se puede abrir (p. ej. guardado con una clave vieja).
export async function discardVectorIndex() {
  const db = await openV3();
  const tx = db.transaction(['chunks', 'meta'], 'readwrite');
  tx.objectStore('chunks').delete(IDBKeyRange.bound('emb:', 'emb:￿'));
  tx.objectStore('meta').delete('emb');
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error($t('Transacción abortada'))); });
  return true;
}

// ---------- visitas retenidas por el service worker (N2) ----------
// Si el service worker no pudo sellar visitas (falta la huella fijada, la pública no cuadra o la configuración
// está alterada), no las guardó en ningún sitio y apuntó desde cuándo ('ih.hold'). Al desbloquear (con la huella
// ya reparada) se recuperan del historial de Brave (que guarda 90 días) y se añaden al diario, selladas.
const INTERNAL = /^(chrome-extension|brave|chrome|edge|about):/;
export async function recoverHeldVisits({ history = (typeof chrome !== 'undefined' && chrome.history) || null, sanitize = defaultSanitize } = {}) {
  const local = localArea();
  if (!local || !history) return { recovered: 0 };
  const hold = (await local.get(HOLD_KEY))[HOLD_KEY];
  if (!hold || !Number.isFinite(hold.since)) return { recovered: 0 };
  const st = await cryptoState({ fresh: true });
  if (st.state !== 'ok' || !(await getKeys())) return { recovered: 0, pending: true };
  await journalPublicKey();                       // lanza si la huella sigue sin cuadrar: no se toca nada
  const since = hold.since - 60000;
  const items = await history.search({ text: '', startTime: since, maxResults: 1000000 });
  let n = 0;
  for (const it of items) {
    if (!it.url || INTERNAL.test(it.url)) continue;
    let vs = [];
    try { vs = await history.getVisits({ url: it.url }); } catch { vs = []; }
    for (const v of vs) {
      if (!(v.visitTime >= since)) continue;
      await appendJournal({ t: v.visitTime, url: sanitize(it.url), title: it.title || '', tr: trCode(v.transition), vid: Number(v.visitId) || 0, ref: Number(v.referringVisitId) || 0 });
      n++;
    }
  }
  await local.remove(HOLD_KEY);
  return { recovered: n, since: hold.since };
}

// Para la prueba: descifra un bloque cualquiera con una DEK concreta (raw), sin pasar por la sesión.
export async function _openChunkWith(dekRaw, data, id) {
  const k = await importAes(dekRaw, false);
  return JSON.parse(fromUtf8(await open(k, data, AAD.chunk + id)));
}
