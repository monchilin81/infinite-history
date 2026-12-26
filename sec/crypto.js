// sec/crypto.js — primitivas de cifrado de Infinite History. Solo WebCrypto nativo (crypto.subtle), nada
// hecho a mano: AES-256-GCM, HKDF-SHA256, PBKDF2-SHA256 y ECDH P-256. Sin estado ni IndexedDB: funciona
// igual en las páginas, en el service worker y en node (pruebas).
//
// Reglas que se cumplen en todo el archivo:
//  - IV aleatorio de 12 bytes en CADA cifrado AES-GCM (crypto.getRandomValues); nunca se reutiliza.
//  - Cada cifrado lleva AAD con el uso ('ih/…/v1' + identificador): lo cifrado para un uso no vale en otro
//    (un bloque no se puede hacer pasar por otro, ni una envoltura de clave por un bloque, etc.).
//  - Las claves que no hace falta exportar se importan con extractable = false.
import { $t } from '../i18n.js';

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder(), dec = new TextDecoder();

// Usos (AAD). Cambiar uno de estos textos deja ilegible lo cifrado con él: no tocarlos.
export const AAD = {
  wrapPrf: 'ih/wrap-prf/v1',      // DEK envuelta con la clave de la passkey (PRF)
  wrapRec: 'ih/wrap-rec/v1',      // DEK envuelta con la contraseña de recuperación
  jpriv: 'ih/jpriv/v1',           // (v0.10.0, meta v1) clave privada del diario cifrada con la DEK
  check: 'ih/check/v1',           // (v0.10.0, meta v1) valor conocido para comprobar la DEK
  // v0.10.1 (meta v2): la AAD lleva además SHA-256 de la clave pública del diario (hex), para que la pública
  // guardada en claro no se pueda cambiar sin que se note al desbloquear.
  jprivBound: 'ih/jpriv/v2|',     // + hex(SHA-256(jpub))
  checkBound: 'ih/check/v2|',     // + hex(SHA-256(jpub)); el contenido lleva además el estado «migrado»
  jprivPrev: 'ih/jpriv-prev/v1|', // + hex(SHA-256(jpub antigua)): privada anterior (rotación) cifrada con la DEK nueva
  quarantine: 'ih/quarantine/v1|',// + clave de la cuarentena: registro en claro apartado, cifrado con la DEK
  jbind: 'ih/jbind/v1',           // (v0.10.2) huella de la pública del diario cifrada con la DEK: permite saber, al
                                  // desbloquear, cuál es la buena aunque se cambien jpub y la huella fijada
  chunk: 'ih/chunk/v1|',          // + id del bloque (instantánea, vectores, caché)
  journal: 'ih/journal/v1',       // registros del diario (ECIES)
  backup: 'ih/backup/v1',         // copia exportada
};
export const HKDF_INFO = { kekPrf: 'ih/kek-prf/v1', journal: 'ih/journal/v1' };
export const CHECK_TEXT = 'infinite-history/check/v1';
export const PBKDF2_MIN = 600000;
// Tope de iteraciones al LEER una configuración o una copia (un valor absurdo colgaría la página).
export const PBKDF2_MAX = 20000000;

export const randomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
export const utf8 = (s) => enc.encode(s);
export const fromUtf8 = (b) => dec.decode(b);
const bytes = (x) => (x instanceof Uint8Array ? x : ArrayBuffer.isView(x) ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength) : new Uint8Array(x));

// ---------- base64 (para chrome.storage.session y los archivos de copia) ----------
export function toB64(x) {
  const u8 = bytes(x);
  if (typeof u8.toBase64 === 'function') return u8.toBase64();
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromB64(s) {
  if (typeof s !== 'string') throw new Error($t('base64 no válido'));
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(s);
  const b = atob(s), u8 = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u8[i] = b.charCodeAt(i);
  return u8;
}

// Compara en tiempo constante (para la comprobación de PRF y del valor conocido).
export function sameBytes(a, b) {
  a = bytes(a); b = bytes(b);
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

// ---------- AES-256-GCM ----------
export async function importAes(raw, extractable = false) {
  const r = bytes(raw);
  if (r.length !== 32) throw new Error($t('La clave AES debe tener 32 bytes'));
  return subtle.importKey('raw', r, { name: 'AES-GCM', length: 256 }, extractable, ['encrypt', 'decrypt']);
}

// Cifra bytes. Devuelve { iv: Uint8Array(12), d: ArrayBuffer } (IndexedDB guarda binarios tal cual).
export async function seal(key, plain, aad) {
  if (typeof aad !== 'string' || !aad) throw new Error($t('Falta la AAD'));
  const iv = randomBytes(12);
  const d = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(aad), tagLength: 128 }, key, bytes(plain));
  return { iv, d };
}
// Descifra { iv, d }. Si la clave, la AAD o un solo byte no cuadran, WebCrypto lanza OperationError.
export async function open(key, box, aad) {
  if (!box || !box.iv || !box.d) throw new Error($t('Dato cifrado incompleto'));
  const iv = bytes(box.iv);
  if (iv.length !== 12) throw new Error($t('IV no válido'));
  const out = await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: utf8(aad), tagLength: 128 }, key, bytes(box.d));
  return new Uint8Array(out);
}

// ---------- claves de envoltura (KEK) ----------
// KEK de la passkey: HKDF-SHA256(salida PRF, salt = prfSalt, info = 'ih/kek-prf/v1').
export async function kekFromPrf(prfOutput, prfSalt) {
  const ikm = bytes(prfOutput);
  if (ikm.length < 32) throw new Error($t('La salida PRF es demasiado corta'));
  const base = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: bytes(prfSalt), info: utf8(HKDF_INFO.kekPrf) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// La contraseña se normaliza a NFC (la misma contraseña escrita en otro teclado/sistema da los mismos bytes).
// No se recortan espacios: se usa exactamente lo pegado.
export const normalizePassword = (pw) => String(pw).normalize('NFC');

// KEK de la contraseña de recuperación: PBKDF2-SHA256(contraseña, salt 16 B, iter).
export async function kekFromPassword(password, kdf) {
  if (!kdf || kdf.name !== 'PBKDF2-SHA256') throw new Error($t('Derivación de clave desconocida'));
  if (!Number.isSafeInteger(kdf.iter) || kdf.iter < PBKDF2_MIN) throw new Error($t('Iteraciones de PBKDF2 insuficientes'));
  if (kdf.iter > PBKDF2_MAX) throw new Error($t('Iteraciones de PBKDF2 fuera de rango (configuración dañada o manipulada)'));
  const salt = bytes(kdf.salt);
  if (salt.length < 16) throw new Error($t('Salt de PBKDF2 demasiado corta'));
  const base = await subtle.importKey('raw', utf8(normalizePassword(password)), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: kdf.iter },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// Iteraciones para ~targetMs en este equipo (mínimo PBKDF2_MIN, máximo maxIter, redondeado a 100.000).
export async function calibratePbkdf2(targetMs = 750, { min = 1000000, max = 4000000 } = {}) {
  const probe = 200000;
  const base = await subtle.importKey('raw', randomBytes(24), 'PBKDF2', false, ['deriveBits']);
  const t0 = performance.now();
  await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: randomBytes(16), iterations: probe }, base, 256);
  const ms = Math.max(1, performance.now() - t0);
  const it = Math.round((probe * targetMs / ms) / 100000) * 100000;
  return Math.max(Math.max(min, PBKDF2_MIN), Math.min(max, it));
}

// ---------- par de claves del diario (ECDH P-256) ----------
export async function newJournalKeys() {
  const kp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await subtle.exportKey('raw', kp.publicKey));       // 65 bytes (sin comprimir)
  const pkcs8 = new Uint8Array(await subtle.exportKey('pkcs8', kp.privateKey));
  return { pub, pkcs8 };
}
export const importJournalPub = (raw) =>
  subtle.importKey('raw', bytes(raw), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
export const importJournalPriv = (pkcs8) =>
  subtle.importKey('pkcs8', bytes(pkcs8), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);

// Pública raw (65 B, sin comprimir) de una privada pkcs8. Se importa la privada como extraíble SOLO aquí, se
// exporta en JWK (lleva x e y de su pública) y se descarta. null si no es una privada P-256 válida.
export async function journalPubFromPriv(pkcs8) {
  let jwk;
  try {
    const k = await subtle.importKey('pkcs8', bytes(pkcs8), { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    jwk = await subtle.exportKey('jwk', k);
  } catch { return null; }
  const b64u = (s) => fromB64(String(s || '').replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s || '').length + 3) % 4));
  let out = null;
  try {
    const x = b64u(jwk.x), y = b64u(jwk.y);
    if (x.length === 32 && y.length === 32) { out = new Uint8Array(65); out[0] = 4; out.set(x, 1); out.set(y, 33); }
  } catch { out = null; }
  jwk.d = ''; jwk = null;
  return out;
}

// ¿La pública raw es la de esta privada pkcs8?
export async function journalPairMatches(pkcs8, pubRaw) {
  const pub = bytes(pubRaw);
  if (pub.length !== 65 || pub[0] !== 4) return false;
  const d = await journalPubFromPriv(pkcs8);
  return !!d && sameBytes(d, pub);
}

// ---------- huellas ----------
export async function sha256(data) {
  return new Uint8Array(await subtle.digest('SHA-256', typeof data === 'string' ? utf8(data) : bytes(data)));
}
export const toHex = (x) => Array.from(bytes(x), (b) => b.toString(16).padStart(2, '0')).join('');
// Huella de la clave pública del diario (hex de SHA-256 del formato raw). Va en la AAD de jprivEnc y check.
export async function jpubHash(pubRaw) { return toHex(await sha256(pubRaw)); }

// Clave AES de un registro: HKDF-SHA256(ECDH(…), salt = pública efímera raw, info = 'ih/journal/v1').
async function recordKey(privKey, pubKey, ephRaw) {
  const shared = await subtle.deriveBits({ name: 'ECDH', public: pubKey }, privKey, 256);
  const base = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: ephRaw, info: utf8(HKDF_INFO.journal) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// ECIES: sella bytes para la clave pública del diario (no hace falta la privada ni desbloquear).
// Devuelve { c: 'ecies-v1', e: pública efímera raw (65 B), iv, d }.
export async function eciesSeal(jpubKey, plain) {
  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const e = new Uint8Array(await subtle.exportKey('raw', eph.publicKey));
  const k = await recordKey(eph.privateKey, jpubKey, e);
  const box = await seal(k, plain, AAD.journal);
  return { c: 'ecies-v1', e, iv: box.iv, d: box.d };
}
export async function eciesOpen(jprivKey, rec) {
  const e = bytes(rec.e);
  if (e.length !== 65 || e[0] !== 4) throw new Error($t('Registro sellado no válido'));
  const ephPub = await subtle.importKey('raw', e, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const k = await recordKey(jprivKey, ephPub, e);
  return open(k, rec, AAD.journal);
}

// ---------- JSON cifrado ----------
export async function sealJSON(key, obj, aad) { return seal(key, utf8(JSON.stringify(obj)), aad); }
export async function openJSON(key, box, aad) { return JSON.parse(fromUtf8(await open(key, box, aad))); }
