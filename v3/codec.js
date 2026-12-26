// v3/codec.js — punto único por el que pasa todo lo que la extensión guarda del historial.
//
// Bloques (instantánea, manifiestos, vectores, caché de búsqueda): encodeChunk(obj, id) / decodeChunk(data, id).
//   - Cifrado activo (meta 'crypto' v2): { c: 'aesgcm-v1', iv: Uint8Array(12), d: ArrayBuffer } =
//     AES-256-GCM(DEK, JSON) con AAD = 'ih/chunk/v1|' + id del bloque: un bloque no se puede poner en lugar
//     de otro (ni pasar por la envoltura de una clave, etc.).
//   - Sin cifrado y sin rastro de que lo hubo (estado 'none'): cadena JSON (formato antiguo 'json-v1').
//   - Si falta la meta 'crypto' pero hay marcas o datos cifrados (estado 'missing', posible manipulación) o la
//     meta es de una versión antigua ('stale'): no se escribe NADA en claro; se lanza un error.
//   - decodeChunk acepta la cadena JSON SOLO antes de la migración al cifrado. «Migrado» se mira en la meta en
//     claro, en la marca 'ih.migratedAt' de chrome.storage.local y, si está desbloqueado, en el estado
//     autenticado (dentro del valor de comprobación, cifrado): poner migratedAt a null no basta.
// Registros del diario: sealRecord(rec) / openRecord(raw).
//   - Con cifrado configurado: ECIES { c: 'ecies-v1', e, iv, d } con la clave PÚBLICA del diario: el service
//     worker sella sin desbloquear (y solo con la pública fijada, ver sec/keys.js). Abrirlo necesita la privada
//     (desbloqueado; también se prueban las privadas anteriores a una rotación); si no, lanza y el registro
//     queda «ilegible» (store.js lo retiene sin borrarlo).
//   - Registros en claro: se devuelven tal cual; store.js decide (tras migrar se apartan a la cuarentena).
// keys (opcional en encode/decode/open): { dek, jpriv, prev } explícitas en vez de las de la sesión (rotación).
import { $t } from '../i18n.js';
import { AAD, seal, open, utf8, fromUtf8, eciesSeal, eciesOpen } from '../sec/crypto.js';
import { cryptoState, cryptoStateError, getKeys, getWriteKeys, journalPublicKey, journalPolicy } from '../sec/keys.js';

// store.js solo depende de este módulo (y de model.js): lo que necesita de sec/ pasa por aquí.
export { journalPolicy, cryptoState, cryptoStateError, getKeys, getWriteKeys };

// Registro en claro apartado a la cuarentena: se cifra con la DEK (AAD 'ih/quarantine/v1|' + su clave).
export async function sealQuarantine(keys, obj, qid) {
  return seal(keys.dek, utf8(JSON.stringify(obj)), AAD.quarantine + qid);
}

// Versión del codec (la caché de búsqueda la guarda para invalidarse si cambia). Cada bloque lleva además su
// propio formato ('aesgcm-v1' o cadena JSON).
export const CODEC = 'ih-codec-3';
export const CHUNK_FORMAT = 'aesgcm-v1';
export const RECORD_FORMAT = 'ecies-v1';

const lockedError = () => Object.assign(new Error($t('El historial está bloqueado: desbloquéalo para leerlo.')), { code: 'IH_LOCKED' });

async function needKeys() {
  const k = await getKeys();
  if (k) return k;
  const st = await cryptoState();
  if (st.state === 'missing' || st.state === 'stale' || st.state === 'tampered') throw cryptoStateError(st);
  throw lockedError();
}

export const isSealedChunk = (data) => !!(data && typeof data === 'object' && data.c === CHUNK_FORMAT);
export const isSealedRecord = (raw) => !!(raw && typeof raw === 'object' && raw.c === RECORD_FORMAT);

async function sealChunk(dek, obj, id) {
  if (typeof id !== 'string' || !id) throw new Error($t('encodeChunk: falta el id del bloque (AAD)'));
  const box = await seal(dek, utf8(JSON.stringify(obj)), AAD.chunk + id);
  return { c: CHUNK_FORMAT, iv: box.iv, d: box.d };
}

export async function encodeChunk(obj, id, { keys = null } = {}) {
  if (keys) return sealChunk(keys.dek, obj, id);
  // cryptoState solo usa la caché si el cifrado ya estaba configurado; si no, lee IndexedDB (y las marcas) en
  // cada llamada (otra pestaña puede haberlo activado): nunca se escribe en claro con el cifrado configurado.
  const st = await cryptoState();
  if (st.state === 'none') return JSON.stringify(obj);
  if (st.state !== 'ok') throw cryptoStateError(st);
  await needKeys();                                // bloqueado / configuración desaparecida: error claro
  const { dek } = await getWriteKeys();            // v0.10.2: nunca con la DEK de antes de una rotación
  return sealChunk(dek, obj, id);
}

// ¿Se puede aceptar un bloque en claro? Solo antes de migrar (ver arriba). Lanza si no.
async function assertPlainChunkOk(id) {
  const p = await journalPolicy();
  if (p.state === 'none') return;
  if (p.state !== 'ok') throw cryptoStateError(p);
  if (p.migrated) throw Object.assign(new Error($t`Bloque en claro (${id || '?'}) con el cifrado ya activado: se rechaza.`), { code: 'IH_PLAIN_AFTER_MIGRATION' });
}

export async function decodeChunk(data, id, { keys = null } = {}) {
  if (typeof data === 'string') {
    await assertPlainChunkOk(id);
    return JSON.parse(data);
  }
  if (!isSealedChunk(data)) throw new Error($t`Formato de bloque desconocido (${id || '?'})`);
  if (typeof id !== 'string' || !id) throw new Error($t('decodeChunk: falta el id del bloque (AAD)'));
  const { dek } = keys || await needKeys();
  let plain;
  try { plain = await open(dek, data, AAD.chunk + id); }
  catch { throw Object.assign(new Error($t`El bloque ${id} no se puede descifrar (clave equivocada, bloque cambiado de sitio o dañado).`), { code: 'IH_BAD_CHUNK' }); }
  return JSON.parse(fromUtf8(plain));
}

export async function sealRecord(rec) {
  const pub = await journalPublicKey();          // null solo si no hay cifrado ni rastro de él; lanza si falta
  if (!pub) return rec;
  return eciesSeal(pub, utf8(JSON.stringify(rec)));
}

export async function openRecord(raw, { keys = null } = {}) {
  if (!isSealedRecord(raw)) return raw;                          // registro en claro (store.js decide)
  const k = keys || await needKeys();
  try { return JSON.parse(fromUtf8(await eciesOpen(k.jpriv, raw))); }
  catch (e) {
    for (const p of k.prev || []) {
      try { return JSON.parse(fromUtf8(await eciesOpen(p, raw))); } catch { /* la siguiente */ }
    }
    throw e;
  }
}
