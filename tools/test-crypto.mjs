// Prueba del cifrado (F4) fuera de Brave: codec, claves, desbloqueo, diario sellado, migración completa con la
// exportación real, copias cifradas y coste. IndexedDB falso (tools/fake-idb.mjs), chrome.storage y
// navigator.credentials simulados (PRF = HMAC-SHA256 con un secreto fijo por passkey).
// Uso: node tools/test-crypto.mjs <exportacion.json>
// No imprime URLs ni títulos del historial: solo recuentos.
import { readFileSync } from 'node:fs';
import { serialize as v8ser } from 'node:v8';
import { FakeKeyRange, FakeFactory, FakeLocks } from './fake-idb.mjs';

const file = process.argv[2];
if (!file) { console.error('Uso: node tools/test-crypto.mjs <export.json>'); process.exit(2); }

// ───────────────────────── entorno simulado ─────────────────────────
globalThis.IDBKeyRange = FakeKeyRange;
let fake;
// Perfil nuevo: IndexedDB vacío y chrome.storage.local vacío (desde la v0.10.1 guarda marcas del cifrado).
const freshDB = () => { fake = new FakeFactory(); globalThis.indexedDB = fake; globalThis.chrome?.storage?.local?.data?.clear(); };
freshDB();

class Area {
  constructor(name, hub) { this.name = name; this.hub = hub; this.data = new Map(); }
  async get(keys) {
    const out = {};
    if (keys == null) { for (const [k, v] of this.data) out[k] = structuredClone(v); return out; }
    for (const k of [].concat(keys)) if (this.data.has(k)) out[k] = structuredClone(this.data.get(k));
    return out;
  }
  async set(obj) {
    const ch = {};
    for (const [k, v] of Object.entries(obj)) { ch[k] = { oldValue: this.data.get(k), newValue: structuredClone(v) }; this.data.set(k, structuredClone(v)); }
    this.hub.fire(ch, this.name);
  }
  async remove(keys) {
    const ch = {};
    for (const k of [].concat(keys)) if (this.data.has(k)) { ch[k] = { oldValue: this.data.get(k) }; this.data.delete(k); }
    if (Object.keys(ch).length) this.hub.fire(ch, this.name);
  }
}
const hub = { ls: [], fire(ch, area) { for (const l of this.ls) setImmediate(() => l(ch, area)); } };
const session = new Area('session', hub), local = new Area('local', hub);
globalThis.chrome = { storage: { session, local, onChanged: { addListener: (f) => hub.ls.push(f) } },
  runtime: { getManifest: () => ({ version: 'test' }), getURL: (p) => p } };

const hex = (b) => Buffer.from(b instanceof ArrayBuffer ? new Uint8Array(b) : b).toString('hex');
const auth = { creds: new Map(), prf: true, cancel: false, gets: 0 };
const credentials = {
  async create({ publicKey }) {
    if (auth.cancel) throw Object.assign(new Error('cancelado'), { name: 'NotAllowedError' });
    if (publicKey.authenticatorSelection.userVerification !== 'required') throw new Error('se esperaba userVerification required');
    const id = crypto.getRandomValues(new Uint8Array(16));
    auth.creds.set(hex(id), crypto.getRandomValues(new Uint8Array(32)));
    return { rawId: id.buffer, getClientExtensionResults: () => ({ prf: { enabled: auth.prf } }) };
  },
  async get({ publicKey }) {
    auth.gets++;
    if (auth.cancel) throw Object.assign(new Error('cancelado'), { name: 'NotAllowedError' });
    const secret = auth.creds.get(hex(publicKey.allowCredentials[0].id));
    if (!secret) throw Object.assign(new Error('passkey desconocida'), { name: 'NotAllowedError' });
    const ext = {};
    if (auth.prf) {
      const k = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const first = new Uint8Array(publicKey.extensions.prf.eval.first);
      const msg = new Uint8Array([...new TextEncoder().encode('WebAuthn PRF\0'), ...first]);
      ext.prf = { results: { first: await crypto.subtle.sign('HMAC', k, msg) } };
    }
    return { getClientExtensionResults: () => ext };
  },
};
Object.defineProperty(globalThis, 'navigator', { value: { locks: new FakeLocks(), credentials }, configurable: true, writable: true });

// Módulos (después de preparar chrome/navigator: keys.js registra su escucha al cargarse).
const C = await import('../sec/crypto.js');
const K = await import('../sec/keys.js');
const codec = await import('../v3/codec.js');
const S = await import('../v3/store.js');
const SC = await import('../sec/setup-core.js');
const V = await import('../semantic/vectors.js');
const B = await import('../v3/backup.js');
const BF = await import('../sec/backup-file.js');
const cache = await import('../search/cache.js');
const { buildFromLegacy, serialize, emptyModel, upsertVisit } = await import('../v3/model.js');
const { buildSearchIndex } = await import('../search/engine.js');
const { DIMS } = await import('../semantic/params.js');

// ───────────────────────── utilidades ─────────────────────────
let fails = 0;
const check = (name, ok, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'OK ' : 'MAL'} ${name}${extra ? ' — ' + extra : ''}`); };
const ms = (t) => `${(performance.now() - t).toFixed(0)} ms`;
const fmt = (n) => n.toLocaleString('es-ES');
async function throwsCode(fn, code) { try { await fn(); return 'no lanzó'; } catch (e) { return code === undefined || e.code === code ? true : `${e.code || e.name}: ${e.message}`; } }
// Volcado exacto de TODO el IndexedDB falso (binarios incluidos).
const dbBytes = () => { const o = []; for (const [db, r] of fake.dbs) for (const [n, s] of r.stores) o.push([db, n, s.next, [...s.data]]); return v8ser(o); };
const sameDB = (a, b) => Buffer.compare(a, b) === 0;
const raw = (store) => fake.store(store).data;
const PW = 'contraseña-de-recuperación-de-prueba-123';
const ITER = C.PBKDF2_MIN;                                   // lo mínimo, para que la prueba no tarde
const fpModel = (m) => { const s = serialize(m); return JSON.stringify([s.pages, s.visitChunks.flat(), s.epochs]); };

async function configure(password = PW) {
  const { credId } = await SC.createPasskey();
  const prfSalt = C.randomBytes(32);
  const prf = await SC.confirmPrf(credId, prfSalt);
  const { meta, dekRaw, pkcs8 } = await SC.createCryptoMeta({ password, credId, prfOutput: prf, prfSalt, iter: ITER });
  await SC.storeNewCryptoMeta(meta);
  await K.adoptKeys(dekRaw, pkcs8, meta);
  return { credId, meta };
}
const reload = () => K._resetForTests();                    // como recargar la página (olvida lo de memoria)
const settle = () => new Promise((r) => setImmediate(r));

// Datos reales
const exp = JSON.parse(readFileSync(file, 'utf8'));
const entries = exp.entries || exp;
console.log(`Exportación: ${fmt(entries.length)} URLs`);

// ═════════════════════ 1. Primitivas y codec ═════════════════════
console.log('\n— 1. Bloques: ida y vuelta, AAD, intercambio, IV —');
{
  freshDB(); reload(); await session.remove(K.SESSION_KEY);
  check('sin cifrado configurado: encodeChunk deja JSON', typeof (await codec.encodeChunk({ a: 1 }, 'x')) === 'string');
  check('sin cifrado configurado: sealRecord deja el registro igual', JSON.stringify(await codec.sealRecord({ t: 1, url: 'u' })) === JSON.stringify({ t: 1, url: 'u' }));
  await configure();
  const obj = { pages: [['https://ejemplo.test/a', 'á é ñ 中文', 1, 2, 3]] };
  const a = await codec.encodeChunk(obj, '7:p');
  check('formato aesgcm-v1 (iv Uint8Array 12 B, d ArrayBuffer)', a.c === 'aesgcm-v1' && a.iv instanceof Uint8Array && a.iv.length === 12 && a.d instanceof ArrayBuffer);
  check('ida y vuelta', JSON.stringify(await codec.decodeChunk(a, '7:p')) === JSON.stringify(obj));
  check('AAD equivocada (otro id) → falla', (await throwsCode(() => codec.decodeChunk(a, '7:v:0'), 'IH_BAD_CHUNK')) === true);
  const b = await codec.encodeChunk({ otro: true }, '7:v:0');
  check('bloque intercambiado (el de 7:v:0 leído como 7:p) → falla', (await throwsCode(() => codec.decodeChunk(b, '7:p'), 'IH_BAD_CHUNK')) === true);
  const t = structuredClone(a); new Uint8Array(t.d)[5] ^= 1;
  check('un byte cambiado → falla', (await throwsCode(() => codec.decodeChunk(t, '7:p'), 'IH_BAD_CHUNK')) === true);
  const t2 = structuredClone(a); t2.iv[0] ^= 1;
  check('IV cambiado → falla', (await throwsCode(() => codec.decodeChunk(t2, '7:p'), 'IH_BAD_CHUNK')) === true);
  check('sin id → se niega a cifrar', (await throwsCode(() => codec.encodeChunk(obj))) === true);
  const ivs = new Set(); let n = 0;
  for (let i = 0; i < 3000; i++) { const x = await codec.encodeChunk(obj, '7:p'); ivs.add(hex(x.iv)); n++; }
  for (let i = 0; i < 300; i++) { const x = await codec.sealRecord({ t: i, url: 'u' }); ivs.add(hex(x.iv)); n++; }
  check(`IV nunca repetido (${fmt(n)} cifrados del mismo contenido)`, ivs.size === n);
  const c1 = await codec.encodeChunk(obj, '7:p'), c2 = await codec.encodeChunk(obj, '7:p');
  check('mismo contenido → cifrado distinto', hex(c1.d) !== hex(c2.d));
  // Registros
  const rec = { t: 1700000000000, url: 'https://ejemplo.test/x?q=1', title: 'Título', tr: 1, vid: 5, ref: 0 };
  const s1 = await codec.sealRecord(rec);
  check('registro sellado ecies-v1 (e 65 B, iv 12 B)', s1.c === 'ecies-v1' && s1.e.length === 65 && s1.iv.length === 12 && !JSON.stringify(Object.keys(s1)).includes('url'));
  check('registro: ida y vuelta', JSON.stringify(await codec.openRecord(s1)) === JSON.stringify(rec));
  const s2 = structuredClone(s1); new Uint8Array(s2.d)[0] ^= 1;
  check('registro con un byte cambiado → falla', (await throwsCode(() => codec.openRecord(s2))) === true);
  const s3 = structuredClone(s1); s3.e = (await codec.sealRecord(rec)).e;
  check('registro con otra clave efímera → falla', (await throwsCode(() => codec.openRecord(s3))) === true);
  check('registro en claro (antiguo) se acepta', JSON.stringify(await codec.openRecord(rec)) === JSON.stringify(rec));
  // Usos distintos: un bloque no vale como envoltura ni al revés (AAD por uso).
  const { dek } = await K.getKeys();
  const box = await C.seal(dek, C.utf8('x'), C.AAD.chunk + '1:p');
  check('lo cifrado para un uso no se abre en otro (bloque como valor de comprobación)', (await throwsCode(() => C.open(dek, box, C.AAD.check))) === true);
}

// ═════════════════════ 2. Envolturas, desbloqueo y sesión ═════════════════════
console.log('\n— 2. Passkey (PRF), contraseña de recuperación y sesión —');
{
  freshDB(); reload(); await session.remove(K.SESSION_KEY); await S.openV3();
  auth.prf = false;
  const { credId } = await SC.createPasskey();
  check('sin PRF: confirmPrf se detiene', (await throwsCode(() => SC.confirmPrf(credId, C.randomBytes(32)), 'IH_NO_PRF')) === true && !raw('meta').has('crypto'));
  auth.prf = true;
  const okPw = 'Kq7#vT2m!Lp9xR4sZ8wN';
  check('contraseña corta rechazada', SC.passwordProblem('corta', 'corta') !== null && SC.passwordProblem(okPw, okPw + 'y') !== null && SC.passwordProblem(okPw, okPw) === null);
  check('contraseña de poca variedad rechazada (un carácter repetido, una sola clase)', SC.passwordProblem('x'.repeat(24), 'x'.repeat(24)) !== null && SC.passwordProblem('abcdefghijklmnopqrstuvwxyz', 'abcdefghijklmnopqrstuvwxyz') !== null && SC.passwordProblem('aaaaaaaaaaaaaaaaB1-cdefgh', 'aaaaaaaaaaaaaaaaB1-cdefgh') !== null);
  const { meta } = await configure();
  const m = raw('meta').get('crypto');
  check('meta crypto: campos y tamaños', m.v === 2 && m.prfSalt.length === 32 && m.kdf.salt.length === 16 && m.kdf.iter >= 600000 && m.jpub.length === 65 && m.wrapPrf.iv.length === 12 && m.wrapRec.iv.length === 12 && m.jprivEnc.iv.length === 12 && m.check.iv.length === 12 && m.migratedAt === null);
  const metaStr = JSON.stringify(Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v && v.byteLength !== undefined ? hex(v) : v])));
  const sess = (await session.get(K.SESSION_KEY))[K.SESSION_KEY];
  check('la DEK no está en claro en la meta', !metaStr.includes(hex(C.fromB64(sess.dek))));
  check('sesión: ih.key = { dek, jpriv } e ih.lastUse', typeof sess.dek === 'string' && typeof sess.jpriv === 'string' && Number.isFinite((await session.get(K.LAST_USE_KEY))[K.LAST_USE_KEY]));
  check('storeNewCryptoMeta no sobrescribe una configuración', (await throwsCode(() => SC.storeNewCryptoMeta({ ...meta, createdAt: 1 }))) === true && raw('meta').get('crypto').createdAt === meta.createdAt);

  await K.lock(); reload();
  check('bloqueado: sin claves', !(await K.isUnlocked()) && !(await session.get(K.SESSION_KEY))[K.SESSION_KEY]);
  const before = dbBytes();
  check('contraseña equivocada → falla', (await throwsCode(() => K.unlockWithRecovery(PW + 'x'), 'IH_BAD_PASSWORD')) === true);
  check('…sin daños (base idéntica) y sigue bloqueado', sameDB(before, dbBytes()) && !(await K.isUnlocked()));
  await K.unlockWithRecovery(PW);
  check('contraseña correcta → desbloqueado', await K.isUnlocked());
  await K.lock(); reload();
  const g0 = auth.gets;
  await K.unlockWithPasskey();
  check('Touch ID (PRF) → desbloqueado', (await K.isUnlocked()) && auth.gets === g0 + 1);

  // Otra passkey (de otra instalación) no abre
  await K.lock(); reload();
  const other = await SC.createPasskey();
  const realCred = raw('meta').get('crypto').credId;
  raw('meta').get('crypto').credId = other.credId; reload();
  check('passkey ajena → no abre', (await throwsCode(() => K.unlockWithPasskey())) === true && !(await K.isUnlocked()));
  raw('meta').get('crypto').credId = realCred; reload();

  // Caducidad por inactividad y sesión inválida
  await K.unlockWithPasskey();
  await session.set({ [K.LAST_USE_KEY]: Date.now() - 31 * 60000 }); reload();
  check('ih.lastUse de hace 31 min → bloqueado y se borra ih.key', !(await K.isUnlocked()) && !(await session.get(K.SESSION_KEY))[K.SESSION_KEY]);
  await K.unlockWithPasskey();
  await session.set({ [K.SESSION_KEY]: { dek: C.toB64(C.randomBytes(32)), jpriv: sess.jpriv } }); reload();
  check('ih.key con una DEK que no es la de este historial → bloqueado', !(await K.isUnlocked()));
  await K.unlockWithPasskey();
  await session.remove(K.SESSION_KEY); await settle(); await settle();
  check('el service worker borra ih.key → esta página se bloquea también', !(await K.isUnlocked()));

  // Cambiar la contraseña de recuperación
  const dekRaw = await K.dekRawFromPasskey();
  const NEW = 'otra-contraseña-larga-de-recuperación-456';
  await SC.changeRecoveryPassword(dekRaw, NEW, ITER);
  reload();
  check('cambiar contraseña: la anterior ya no abre', (await throwsCode(() => K.unlockWithRecovery(PW), 'IH_BAD_PASSWORD')) === true);
  await K.unlockWithRecovery(NEW); check('cambiar contraseña: la nueva abre', await K.isUnlocked());
  await K.lock(); reload(); await K.unlockWithPasskey(); check('cambiar contraseña: Touch ID sigue abriendo', await K.isUnlocked());
  check('cambiar contraseña con una DEK equivocada → no cambia nada', (await throwsCode(() => SC.changeRecoveryPassword(C.randomBytes(32), PW, ITER))) === true);
  // Registrar de nuevo Touch ID
  const dr = await K.unwrapWithPassword(NEW, raw('meta').get('crypto').kdf, raw('meta').get('crypto').wrapRec);
  const nc = await SC.createPasskey(); const ns = C.randomBytes(32);
  const nprf = await SC.confirmPrf(nc.credId, ns);
  await SC.replacePasskey(dr, nc.credId, nprf, ns);
  await K.lock(); reload();
  await K.unlockWithPasskey();
  check('passkey nueva abre', await K.isUnlocked());
  dekRaw.fill(0); dr.fill(0);
}

// ═════════════════════ 3. Diario sellado sin desbloquear ═════════════════════
console.log('\n— 3. Diario sellado: retenido mientras está bloqueado, integrado al desbloquear —');
{
  freshDB(); reload(); await session.remove(K.SESSION_KEY);
  const small = entries.slice(0, 3000);
  await S.saveSnapshot(buildFromLegacy(small), 0);                       // en claro (antes de activar)
  const recs = []; let vid = 1e9;
  for (const e of entries.slice(3000, 3030)) recs.push({ t: e.visits[0] || e.last_visit_time, url: e.url, title: e.title || '', tr: 1, vid: ++vid, ref: 0 });
  for (const r of recs.slice(0, 10)) await S.appendJournal(r);           // en claro
  await configure();                                                     // paso c: desde aquí se sella
  for (const r of recs.slice(10)) await S.appendJournal(r);              // el service worker, sin desbloquear
  await K.lock(); reload();
  const j = [...raw('journal').values()];
  check('10 registros en claro (antes) y 20 sellados (después)', j.filter(codec.isSealedRecord).length === 20 && j.filter((x) => !codec.isSealedRecord(x)).length === 10);
  check('los sellados no llevan la URL en claro', !v8ser(j.filter(codec.isSealedRecord)).includes(Buffer.from('http', 'latin1')));
  const warn = console.warn; console.warn = () => {};
  const L = await S.loadModel();
  const exp10 = buildFromLegacy(small); for (const r of recs.slice(0, 10)) upsertVisit(exp10, r.url, r.title, r.t, r.tr, r.vid, r.ref);
  check('bloqueado: se integra solo lo anterior al primer sellado', fpModel(L.model) === fpModel(exp10) && L.skipped === 20 && L.pending === 10);
  const rj = await S.readJournal(0);
  check('bloqueado: readJournal devuelve 10 y retiene 20', rj.length === 10 && rj.skipped === 20);
  const before = dbBytes();
  const rc = await S.compactIfNeeded({ force: true });
  check('bloqueado: la compactación no toca nada (no puede escribir cifrado)', rc.compacted === false && sameDB(before, dbBytes()), rc.reason);
  console.warn = warn;
  await K.unlockWithPasskey();
  const L2 = await S.loadModel();
  const exp30 = buildFromLegacy(small); for (const r of recs) upsertVisit(exp30, r.url, r.title, r.t, r.tr, r.vid, r.ref);
  check('desbloqueado: se integran los 30', fpModel(L2.model) === fpModel(exp30) && L2.skipped === 0 && L2.pending === 30);
  const rc2 = await S.compactIfNeeded({ force: true });
  check('desbloqueado: compacta y vacía el diario', rc2.compacted === true && raw('journal').size === 0, rc2.reason);
  check('la instantánea nueva va cifrada (configurado)', [...raw('chunks').values()].every((c) => codec.isSealedChunk(c.data)));
  check('tras compactar el modelo es el mismo', fpModel((await S.loadModel()).model) === fpModel(exp30));
}

// ═════════════════════ 4. Migración completa con la exportación real ═════════════════════
console.log('\n— 4. Migración completa (exportación real) —');
const san = (u) => {               // saneador de prueba (no es el real): quita parámetros de sesión
  try {
    const x = new URL(u); let ch = false;
    for (const k of [...x.searchParams.keys()]) if (/^(token|code|sid|session|auth|access_token|state|ticket)$/i.test(k)) { x.searchParams.delete(k); ch = true; }
    return ch ? x.toString() : u;
  } catch { return u; }
};
let migrated = null;
{
  freshDB(); reload(); await session.remove(K.SESSION_KEY); await local.remove(Object.keys(await local.get(null)));
  const SPLIT = entries.length - 400;
  const m0 = buildFromLegacy(entries.slice(0, SPLIT));
  // Dos páginas que quedan iguales al sanear (se conservan las dos, en su sitio).
  upsertVisit(m0, 'https://ejemplo.test/entrar?token=AAA', 'Entrar', 1.7e12);
  upsertVisit(m0, 'https://ejemplo.test/entrar?token=BBB', 'Entrar', 1.7e12 + 1);
  await S.saveSnapshot(m0, 0);
  let vid = 5e9;
  for (const e of entries.slice(SPLIT, SPLIT + 200)) for (const t of e.visits.slice(0, 3)) await S.appendJournal({ t, url: e.url, title: e.title || '', tr: 1, vid: ++vid, ref: 0 });
  // Vectores (inventados, deterministas) alineados con el orden de páginas actual.
  const L0 = await S.loadModel();
  const idx = V.emptyIndex(); let x = 7;
  for (let i = 0; i < L0.model.pages.length; i++) { const q = new Int8Array(DIMS); for (let k = 0; k < DIMS; k++) { x = (x * 1103515245 + 12345) >>> 0; q[k] = (x >>> 24) - 128; } V.setVector(idx, i, q); }
  await V.saveIndex(idx, 0, L0.model.pages);
  await cache.saveSearchCache(buildSearchIndex(L0.model), L0.meta.gen, L0.upTo);
  raw('chunks').set('resto:viejo', { id: 'resto:viejo', data: JSON.stringify({ url: entries[0].url }) });   // resto huérfano en claro
  await new Promise((res) => { const r = fake.open('infinite_history', 2); r.onupgradeneeded = (e) => e.target.result.createObjectStore('visits', { keyPath: 'url' }); r.onsuccess = res; });
  await local.set({ initial_import_done: true, capture_errors: { count: 1, last_error: 'x' }, viejo_historial: [{ url: entries[1].url, title: 'x' }] });
  const plainBuf = dbBytes();
  const httpPlain = plainBuf.indexOf(Buffer.from('http', 'latin1')) >= 0;
  check('antes: el detector encuentra direcciones en claro en la base', httpPlain);

  await configure();
  for (const e of entries.slice(SPLIT + 200, SPLIT + 260)) await S.appendJournal({ t: e.visits[0], url: e.url, title: e.title || '', tr: 2, vid: ++vid, ref: 0 });   // ya sellados
  const B0 = await S.loadModel();
  const before = { model: B0.model, fp: fpModel(B0.model) };
  const idxB = await V.loadIndex(B0.model.pages);
  const vecB = Buffer.from(idxB.vecs.buffer, 0, idxB.count * DIMS).toString('base64');
  console.log(`   antes: ${fmt(B0.model.pages.length)} páginas, ${fmt(B0.model.visits.length)} visitas, ${fmt(idxB.count)} vectores, diario ${raw('journal').size} registros (${B0.pending} pendientes)`);

  // 4a. Fallo simulado a mitad de la transacción: nada cambia.
  for (const [store, op, nth] of [['chunks', 'put', 1], ['chunks', 'put', 9], ['chunks', 'delete', 4], ['meta', 'put', 2], ['meta', 'delete', 1], ['journal', 'delete', 1]]) {
    const snap = dbBytes();
    let seen = 0;
    fake.failOn = (s, o, tx) => tx.mode === 'readwrite' && tx.names.includes('journal') && tx.names.includes('chunks') && s === store && o === op && ++seen === nth;
    const r = await throwsCode(() => SC.migrateToEncrypted({ sanitizeUrl: san }));
    fake.failOn = null;
    check(`fallo en ${store}.${op} nº${nth}: la migración falla y la base queda idéntica`, r === true && sameDB(snap, dbBytes()) && !raw('meta').get('crypto').migratedAt);
  }
  check('tras los fallos el modelo sigue igual', fpModel((await S.loadModel()).model) === before.fp);
  check('sanitizeUrl que devuelve basura → no migra nada', (await throwsCode(() => SC.migrateToEncrypted({ sanitizeUrl: () => '' }))) === true && !raw('meta').get('crypto').migratedAt);

  // 4b. Migración buena
  let t = performance.now();
  const res = await SC.migrateToEncrypted({ sanitizeUrl: san });
  console.log(`   migración: ${ms(t)} · ${fmt(res.sanitized)} direcciones saneadas, ${res.duplicates} repetidas, ${res.realigned} vectores descartados`);
  t = performance.now();
  const v = await SC.verifyEncrypted(res);
  console.log(`   verificación: ${ms(t)}`);
  check('verificación de la propia migración: cuadra', v.ok, v.problems.join(' '));
  check('sin registros pendientes en claro: no hizo falta compactar', v.compacted === null);
  const A = await S.loadModel();
  const am = A.model, bm = before.model;
  check('mismo número de páginas (las repetidas se quedan las dos)', am.pages.length === bm.pages.length && res.duplicates >= 1);
  check('mismo orden: página i = sanitizeUrl(página i de antes), con su título/first/last/n', bm.pages.every((p, i) => am.pages[i].url === san(p.url) && am.pages[i].title === p.title && am.pages[i].first === p.first && am.pages[i].last === p.last && am.pages[i].n === p.n));
  check('visitas idénticas', JSON.stringify(serialize(am).visitChunks) === JSON.stringify(serialize(bm).visitChunks));
  const idxA = await V.loadIndex(am.pages);
  check('vectores: mismos y con prints válidos para las URL nuevas', idxA.count === idxB.count && !idxA.realigned && Buffer.from(idxA.vecs.buffer, 0, idxA.count * DIMS).toString('base64') === vecB);
  const old = await V.loadIndex(bm.pages);
  check('(control) con las URL antiguas los prints ya no valen', old.realigned > 0);
  const scan = await SC.scanStored();
  check('ningún bloque ni registro en claro', scan.plainChunks.length === 0 && scan.plainJournal.length === 0 && scan.sealedChunks > 0, JSON.stringify({ c: scan.chunks, j: scan.journal }));
  check('caché de búsqueda y restos borrados (solo instantánea + vectores)', !raw('meta').has('sidx') && [...raw('chunks').keys()].every((k) => k.startsWith(res.gen + ':') || k.startsWith('emb:')));
  check('meta crypto con migratedAt', !!raw('meta').get('crypto').migratedAt);
  // Búsqueda de direcciones y títulos reales en TODO lo guardado (cadenas y binarios, latin1 y UTF-16).
  const ih3 = (() => { const o = []; for (const [n, s] of fake.dbs.get('ih3').stores) o.push([n, [...s.data]]); return v8ser(o); })();
  // Agujas de 7+ bytes: en 28 MB de datos cifrados (aleatorios) una de 4 bytes como «http» sale por azar ~1 de cada 70 veces.
  const needles = ['https://', 'http://', '://www.'];
  const sample = []; for (let i = 0; i < 40; i++) { const p = bm.pages[(i * 1031) % bm.pages.length]; sample.push(p.url.slice(0, 40)); if (p.title && p.title.length > 12) sample.push(p.title.slice(0, 24)); }
  let hits = 0; const where = [];
  [...needles, ...sample].forEach((s, ni) => { for (const encd of ['latin1', 'utf16le', 'utf8']) { const at = ih3.indexOf(Buffer.from(s, encd)); if (at >= 0) { hits++; where.push(`aguja ${ni} (${s.length} car., ${encd}) en ${at}`); } } });
  if (hits) console.log('   ' + where.join('; '));
  check(`ninguna dirección ni título real en lo guardado (${needles.length + sample.length} cadenas × 3 codificaciones, ${(ih3.length / 1048576).toFixed(1)} MB)`, hits === 0, `${hits} coincidencias`);
  migrated = { res, model: am };

  // 4c. Paso g: base v2 y chrome.storage.local
  check('la base v2 existe antes del paso g', (await SC.legacyDbExists()) === true);
  fake.blockDelete = true;
  let blocked = false;
  const del = SC.deleteLegacyDb(() => { blocked = true; });
  // (desde la v0.10.1 antes de borrar vuelve a comparar la v2 con la v3: se espera a que llegue al borrado)
  for (let i = 0; i < 2000 && !blocked; i++) await new Promise((r) => setTimeout(r, 5));
  check('borrado de la v2 con otra pestaña abierta: avisa (onblocked) y espera', blocked && (await SC.legacyDbExists()) === true);
  fake.unblock(); await del; fake.blockDelete = false;
  check('…y se completa al cerrarse; ya no existe', (await SC.legacyDbExists()) === false);
  const cl = await SC.cleanLocalStorage(local);
  check('chrome.storage.local: se borra el dato del historial y se deja la configuración', JSON.stringify(cl.removed) === '["viejo_historial"]' && (await local.get('initial_import_done')).initial_import_done === true);

  // 4d. Después de migrar
  await K.lock(); reload();
  check('bloqueado: loadModel no lee nada', (await throwsCode(() => S.loadModel(), 'IH_LOCKED')) === true);
  const snap = dbBytes();
  const warn = console.warn; console.warn = () => {};
  const rc = await S.compactIfNeeded({ force: true });
  console.warn = warn;
  check('bloqueado: la compactación no toca nada', rc.compacted === false && sameDB(snap, dbBytes()));
  await S.appendJournal({ t: Date.now(), url: 'https://ejemplo.test/despues', title: 'después', tr: 1, vid: 1, ref: 0 });
  check('bloqueado: el service worker sigue guardando visitas (selladas)', codec.isSealedRecord([...raw('journal').values()].pop()));
  await K.unlockWithPasskey();
  const L = await S.loadModel();
  check('al desbloquear se integra la visita nueva', L.pending === 1 && L.model.pages.length === am.pages.length + 1);
  const gen = raw('meta').get('snapshot').gen, pid = `${gen}:p`;
  const keep = raw('chunks').get(pid);
  raw('chunks').set(pid, { id: pid, data: JSON.stringify([]) });
  check('bloque en claro tras migrar → rechazado, no aceptado en silencio', (await throwsCode(() => S.loadModel(), 'IH_PLAIN_AFTER_MIGRATION')) === true);
  const v0 = raw('chunks').get(`${gen}:v:0`), v1 = raw('chunks').get(`${gen}:v:1`);
  raw('chunks').set(pid, keep);
  raw('chunks').set(`${gen}:v:0`, { id: `${gen}:v:0`, data: v1.data }); raw('chunks').set(`${gen}:v:1`, { id: `${gen}:v:1`, data: v0.data });
  check('bloques intercambiados en la base → rechazado', (await throwsCode(() => S.loadModel(), 'IH_BAD_CHUNK')) === true);
  raw('chunks').set(`${gen}:v:0`, v0); raw('chunks').set(`${gen}:v:1`, v1);
  check('restaurado: vuelve a cargar', (await S.loadModel()).model.pages.length === am.pages.length + 1);
  // Un registro sellado dañado: retenido y nunca borrado
  await S.appendJournal({ t: Date.now() + 5, url: 'https://ejemplo.test/danado', title: 'd', tr: 1, vid: 2, ref: 0 });
  await S.appendJournal({ t: Date.now() + 9, url: 'https://ejemplo.test/posterior', title: 'p', tr: 1, vid: 3, ref: 0 });
  const keys = [...raw('journal').keys()];
  const bad = raw('journal').get(keys[1]); new Uint8Array(bad.d)[3] ^= 1;
  console.warn = () => {};
  const rcb = await S.compactIfNeeded({ force: true });
  console.warn = warn;
  check('registro sellado dañado: se compacta solo lo anterior y él (y lo posterior) se quedan', rcb.compacted === true && JSON.stringify([...raw('journal').keys()]) === JSON.stringify(keys.slice(1)));
  raw('journal').delete(keys[1]); raw('journal').delete(keys[2]);
}

// ═════════════════════ 5. Caché de búsqueda cifrada ═════════════════════
console.log('\n— 5. Caché de búsqueda cifrada —');
{
  const L = await S.loadModel();
  const sidx = buildSearchIndex(L.model);
  check('se guarda cifrada', await cache.saveSearchCache(sidx, L.meta.gen, L.upTo));
  const ids = raw('meta').get('sidx').chunks;
  check('sus bloques van cifrados', ids.every((id) => codec.isSealedChunk(raw('chunks').get(id).data)));
  const o = await cache.openSearchCache();
  check('se abre y da el mismo número de páginas y visitas', o && o.idx.N === sidx.N && o.idx.times.length === sidx.times.length);
  await K.lock(); reload();
  check('bloqueado: no se abre', (await throwsCode(() => cache.openSearchCache(), 'IH_LOCKED')) === true);
  await K.unlockWithPasskey();
}

// ═════════════════════ 6. Copias cifradas ═════════════════════
console.log('\n— 6. Copias cifradas —');
{
  const { model } = await S.loadModel();
  const meta = raw('meta').get('crypto');
  const { dek } = await K.getKeys();
  const plain = B.backupToJSON(B.makeBackup(model));
  let t = performance.now();
  const text = await B.encryptBackupText(plain, dek, meta);
  console.log(`   copia: ${(plain.length / 1048576).toFixed(1)} MB en claro → ${(text.length / 1048576).toFixed(1)} MB cifrada (${ms(t)})`);
  const env = JSON.parse(text);
  check('formato: format/version/enc/kdf/wrapRec/iv/data y nada en claro', env.format === 'infinite-history' && env.version === 3 && env.enc === 'aesgcm-v1' && env.kdf.iter === meta.kdf.iter && Buffer.from(C.fromB64(env.data)).indexOf(Buffer.from('https://')) < 0 && Object.keys(env).join() === 'format,version,enc,kdf,wrapRec,iv,data');
  check('con la DEK de esta instalación se abre sin contraseña', (await B.decryptBackup(env, { dek })) === plain);
  const otherDek = await C.importAes(C.randomBytes(32));
  check('otra instalación sin contraseña → pide la contraseña', (await throwsCode(() => B.decryptBackup(env, { dek: otherDek }), 'IH_NEED_PASSWORD')) === true);
  const pwNow = PW;                                              // la de configure() en la sección 4
  check('contraseña equivocada → rechazada', (await throwsCode(() => B.decryptBackup(env, { dek: otherDek, password: pwNow + '?' }), 'IH_BAD_PASSWORD')) === true);
  check('se abre con la contraseña de recuperación', (await B.decryptBackup(env, { dek: otherDek, password: pwNow })) === plain);
  const flip = (field, i) => { const e = structuredClone(env); const b = C.fromB64(field === 'data' ? e.data : e.iv); b[i] ^= 1; if (field === 'data') e.data = C.toB64(b); else e.iv = C.toB64(b); return e; };
  check('un byte cambiado en los datos → rechazada', (await throwsCode(() => B.decryptBackup(flip('data', 1000), { password: pwNow }), 'IH_TAMPERED')) === true);
  check('un byte cambiado al final (etiqueta GCM) → rechazada', (await throwsCode(() => B.decryptBackup(flip('data', C.fromB64(env.data).length - 1), { dek }), 'IH_NEED_PASSWORD')) === true);
  check('IV cambiado → rechazada', (await throwsCode(() => B.decryptBackup(flip('iv', 0), { password: pwNow }), 'IH_TAMPERED')) === true);
  const e2 = structuredClone(env); e2.kdf.iter = 1e12;
  check('iteraciones absurdas → rechazada sin colgarse', (await throwsCode(() => B.decryptBackup(e2, { password: pwNow }))) === true);
  check('normalizeBackup no acepta la copia cifrada sin descifrar', (await throwsCode(() => B.normalizeBackup(env))) === true);
  const m2 = emptyModel();
  B.mergeBackup(m2, B.parseBackupText(await B.decryptBackup(env, { password: pwNow })));
  check('importada en una base vacía: mismas visitas', m2.visits.length === model.visits.length);
  // Archivo real con un «handle» falso
  let written = null;
  const handle = { name: 'copia.json', async createWritable() { return { async write(x) { written = x; }, async close() {}, async abort() {} }; } };
  const w = await BF.writeEncryptedBackup(handle, model);
  const strip = (t) => { const o = JSON.parse(t); delete o.exported_at; delete o.app_version; return JSON.stringify(o); };
  check('writeEncryptedBackup escribe la copia cifrada y comprobada', written && JSON.parse(written).enc === 'aesgcm-v1' && w.counts.pages === model.pages.length && strip(await B.decryptBackup(JSON.parse(written), { dek })) === strip(plain));
  // Sin showSaveFilePicker (Brave de fábrica): descarga normal, y solo vale el archivo exacto
  {
    const hadSelf = 'self' in globalThis, hadDoc = 'document' in globalThis, oldDoc = globalThis.document, oldCreate = URL.createObjectURL, oldTimeout = globalThis.setTimeout;
    let blob = null, link = null, clicks = 0;
    if (!hadSelf) globalThis.self = globalThis;
    globalThis.document = { createElement: () => (link = { click() { clicks++; }, remove() {} }), body: { append() {} } };
    URL.createObjectURL = (b) => { blob = b; return 'blob:prueba'; };
    globalThis.setTimeout = () => 0;
    let h, r;
    try { h = await BF.pickBackupFile('copia.json'); r = await BF.writeEncryptedBackup(h, model); }
    finally { URL.createObjectURL = oldCreate; globalThis.setTimeout = oldTimeout; if (hadDoc) globalThis.document = oldDoc; else delete globalThis.document; if (!hadSelf) delete globalThis.self; }
    const text = await blob.text();
    check('sin diálogo de guardar: se descarga la copia cifrada', h.download === true && r.downloaded === true && clicks === 1 && link.download === 'copia.json' && strip(await B.decryptBackup(JSON.parse(text), { dek })) === strip(plain));
    check('isSameBackup: acepta el archivo descargado y rechaza otro o uno cortado', (await BF.isSameBackup(new Blob([text]), r.sha)) && !(await BF.isSameBackup(new Blob([text.slice(0, -1)]), r.sha)) && !(await BF.isSameBackup(new Blob(['{}']), r.sha)));
  }
  // Tras cambiar otra vez la contraseña, la copia vieja se abre con la de entonces
  const dr = await K.dekRawFromPasskey();
  await SC.changeRecoveryPassword(dr, 'tercera-contraseña-de-recuperación-789', ITER); dr.fill(0);
  check('copia exportada antes de cambiar la contraseña: se abre con la de entonces', (await B.decryptBackup(env, { password: pwNow })) === plain);
}

// ═════════════════════ 7. Coste ═════════════════════
console.log('\n— 7. Coste (node; orientativo) —');
{
  const snapMeta = raw('meta').get('snapshot');
  const ids = [snapMeta.pagesChunk, ...snapMeta.visitChunks];
  const bytes = ids.reduce((s, id) => s + raw('chunks').get(id).data.d.byteLength, 0);
  let t = performance.now();
  for (const id of ids) await codec.decodeChunk(raw('chunks').get(id).data, id);
  const tDec = ms(t);
  console.log(`   instantánea: ${(bytes / 1048576).toFixed(1)} MB cifrados en ${ids.length} bloques → descifrar + JSON.parse ${tDec}`);
  const { model } = await S.loadModel();
  const parts = cache.serializeIndex(buildSearchIndex(model));
  const enc = []; t = performance.now();
  for (let k = 0; k < parts.length; k++) enc.push(await codec.encodeChunk(parts[k], `sidx:x:${k}`));
  const tEnc = ms(t);
  const cbytes = enc.reduce((s, x) => s + x.d.byteLength, 0);
  t = performance.now();
  for (let k = 0; k < enc.length; k++) await codec.decodeChunk(enc[k], `sidx:x:${k}`);
  const tCDec = ms(t);
  const pl = parts.map((p) => JSON.stringify(p)); t = performance.now();
  for (const s of pl) JSON.parse(s);
  console.log(`   caché de búsqueda: ${(cbytes / 1048576).toFixed(1)} MB → cifrar ${tEnc} · descifrar + JSON.parse ${tCDec} (solo JSON.parse en claro: ${ms(t)})`);
  t = performance.now();
  for (let i = 0; i < 200; i++) await codec.sealRecord({ t: Date.now(), url: 'https://ejemplo.test/' + i, title: 'x', tr: 1, vid: i, ref: 0 });
  console.log(`   sellar un registro del diario (ECIES): ${((performance.now() - t) / 200).toFixed(2)} ms`);
  t = performance.now(); const it = await C.calibratePbkdf2(750); console.log(`   PBKDF2 calibrado aquí: ${fmt(it)} iteraciones (${ms(t)} midiendo)`);
}

console.log(fails ? `\n${fails} comprobación(es) MAL` : '\nTodo OK');
process.exit(fails ? 1 : 0);
