// Pruebas de la v0.10.1 (endurecimiento del cifrado tras la segunda auditoría), fuera de Brave:
//  1  la migración fusiona la base v2 y su borrado se bloquea si falta algo
//  2  comprobación persistente (verifiedAt) que vale tras recargar
//  3  sin meta 'crypto' pero con rastros: nada en claro; empezar de cero solo con la frase
//  4  vínculo de la clave pública (AAD) y huella fijada en el service worker; meta v1 = «hay que reactivar»
//  5  base v2 sin v3: construirla con el cifrado configurado (o en la propia migración)
//  M1 registros en claro tras migrar → cuarentena; M2 estado «migrado» autenticado; M3 manifiestos cifrados
//  M4 tope de iteraciones; M6 importar saneando; M8 cuarentena de ilegibles; M9 limpieza reanudable
//  A  rotación de la clave con la exportación real
// IndexedDB falso (tools/fake-idb.mjs), chrome.storage y navigator.credentials simulados (PRF = HMAC-SHA256).
// Uso: node tools/test-hardening.mjs <exportacion.json>
// No imprime URLs ni títulos del historial: solo recuentos.
import { readFileSync } from 'node:fs';
import { serialize as v8ser } from 'node:v8';
import { FakeKeyRange, FakeFactory, FakeLocks } from './fake-idb.mjs';

const file = process.argv[2];
if (!file) { console.error('Uso: node tools/test-hardening.mjs <export.json>'); process.exit(2); }

// ───────────────────────── entorno simulado ─────────────────────────
globalThis.IDBKeyRange = FakeKeyRange;
let fake;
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
  runtime: { getManifest: () => ({ version: 'test' }), getURL: (p) => p },
  history: { search: async () => [], getVisits: async () => [] } };

const hex = (b) => Buffer.from(b instanceof ArrayBuffer ? new Uint8Array(b) : b).toString('hex');
const auth = { creds: new Map(), prf: true };
const credentials = {
  async create() {
    const id = crypto.getRandomValues(new Uint8Array(16));
    auth.creds.set(hex(id), crypto.getRandomValues(new Uint8Array(32)));
    return { rawId: id.buffer, getClientExtensionResults: () => ({ prf: { enabled: true } }) };
  },
  async get({ publicKey }) {
    const secret = auth.creds.get(hex(publicKey.allowCredentials[0].id));
    if (!secret) throw Object.assign(new Error('passkey desconocida'), { name: 'NotAllowedError' });
    const k = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const msg = new Uint8Array([...new TextEncoder().encode('WebAuthn PRF\0'), ...new Uint8Array(publicKey.extensions.prf.eval.first)]);
    const first = await crypto.subtle.sign('HMAC', k, msg);
    return { getClientExtensionResults: () => ({ prf: { results: { first } } }) };
  },
};
Object.defineProperty(globalThis, 'navigator', { value: { locks: new FakeLocks(), credentials }, configurable: true, writable: true });

const C = await import('../sec/crypto.js');
const K = await import('../sec/keys.js');
const codec = await import('../v3/codec.js');
const S = await import('../v3/store.js');
const SC = await import('../sec/setup-core.js');
const V = await import('../semantic/vectors.js');
const B = await import('../v3/backup.js');
const cache = await import('../search/cache.js');
const LG = await import('../v3/legacy.js');
const LC = await import('../v3/legacy-check.js');
const { buildV3 } = await import('../v3/migrate.js');
const { sanitizeUrl } = await import('../v3/sanitize.js');
const { buildFromLegacy, serialize, emptyModel, upsertVisit } = await import('../v3/model.js');
const { buildSearchIndex } = await import('../search/engine.js');
const { DIMS } = await import('../semantic/params.js');

// ───────────────────────── utilidades ─────────────────────────
let fails = 0;
const check = (name, ok, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'OK ' : 'MAL'} ${name}${extra ? ' — ' + extra : ''}`); };
const fmt = (n) => n.toLocaleString('es-ES');
async function codeOf(fn) { try { await fn(); return null; } catch (e) { return e.code || e.message; } }
const dbBytes = () => { const o = []; for (const [db, r] of fake.dbs) for (const [n, s] of r.stores) o.push([db, n, s.next, [...s.data]]); return v8ser(o); };
const sameDB = (a, b) => Buffer.compare(a, b) === 0;
const raw = (store, db = 'ih3') => fake.dbs.get(db).stores.get(store).data;
const PW = 'Contraseña-de-Recuperación-de-prueba-123';
const ITER = C.PBKDF2_MIN;
const fp = (m) => { const s = serialize(m); return JSON.stringify([s.pages, s.visitChunks.flat(), s.epochs]); };
const reload = () => K._resetForTests();
const quiet = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };

async function configure(password = PW) {
  const { credId } = await SC.createPasskey();
  const prfSalt = C.randomBytes(32);
  const prf = await SC.confirmPrf(credId, prfSalt);
  const { meta, dekRaw, pkcs8 } = await SC.createCryptoMeta({ password, credId, prfOutput: prf, prfSalt, iter: ITER });
  await SC.storeNewCryptoMeta(meta);
  await K.adoptKeys(dekRaw, pkcs8, meta);
  return meta;
}
async function newProfile() { freshDB(); reload(); await session.remove([K.SESSION_KEY, K.LAST_USE_KEY]); await S.openV3(); }
async function makeV2(entries) {
  await new Promise((res) => { const r = fake.open('infinite_history', 2); r.onupgradeneeded = (e) => e.target.result.createObjectStore('visits', { keyPath: 'url' }); r.onsuccess = res; });
  for (const e of entries) raw('visits', 'infinite_history').set(e.url, structuredClone(e));
}
function synthModel(n = 40) {
  const m = emptyModel();
  for (let i = 0; i < n; i++) upsertVisit(m, `https://ejemplo.test/p${i}`, `Página ${i}`, 1.79e12 + i * 1000, 1, 1000 + i, 0);
  return m;
}
async function migrated(n = 40) {
  await newProfile();
  await S.saveSnapshot(synthModel(n), 0);
  await configure();
  const r = await SC.migrateToEncrypted({ sanitizeUrl });
  return r;
}
async function addRaw(store, value) {
  const db = await S.openV3();
  await new Promise((res, rej) => { const tx = db.transaction(store, 'readwrite'); tx.objectStore(store).add(value); tx.oncomplete = res; tx.onerror = rej; });
}

const exp = JSON.parse(readFileSync(file, 'utf8'));
const entries = exp.entries || exp;
console.log(`Exportación: ${fmt(entries.length)} URLs`);
const TOK = 'q8ZfK2mN7xR4tB9wLp3VcY6hJd1sGa5E';

// ═════════════════════ 1. Migración con base v2: fusión y borrado bloqueado ═════════════════════
console.log('\n— 1. La migración fusiona la base v2 (exportación real) —');
{
  await newProfile();
  const cut = Math.floor(entries.length * 0.7);
  const m0 = buildFromLegacy(entries.slice(0, cut));
  await S.saveSnapshot(m0, 0);
  const v2 = [...entries.slice(0, cut), ...entries.slice(cut)];
  // repeticiones y una URL con token que solo está en la v2
  const extra = { url: `https://ejemplo.test/entrar?token=${TOK}`, title: 'Entrar', visits: [1.7e12, 1.7e12], visit_count: 2 };
  await makeV2([...v2, extra]);
  raw('visits', 'infinite_history').get(entries[5].url).visits.push(entries[5].visits[0]);   // instante repetido de más
  await configure();
  const before = (await S.loadModel()).model;
  const t0 = performance.now();
  const r = await SC.migrateToEncrypted({ sanitizeUrl });
  console.log(`   migración: ${(performance.now() - t0).toFixed(0)} ms · v2 ${fmt(r.legacy.entries)} entradas: +${fmt(r.legacy.pagesAdded)} páginas, +${fmt(r.legacy.visitsAdded)} visitas`);
  const L = await S.loadModel();
  check('1a. las páginas que ya había conservan su posición (URL saneada) y las nuevas van al final', before.pages.every((p, i) => L.model.pages[i].url === sanitizeUrl(p.url)) && L.model.pages.length === before.pages.length + r.legacy.pagesAdded);
  check('1b. se fusionan las que solo estaban en la v2 (y la repetida de más)', r.legacy.pagesAdded >= entries.length - cut && r.legacy.visitsAdded > 0);
  const v2now = [...raw('visits', 'infinite_history').values()];
  const cmp = LC.compareLegacy(v2now, L.model, sanitizeUrl);
  check('1c. tras sanear, toda URL y visita de la v2 está en la v3', cmp.ok, JSON.stringify({ u: cmp.missingUrls, t: cmp.missingTs, n: cmp.lowN }));
  check('1d. ninguna URL guardada lleva el token', !L.model.pages.some((p) => p.url.includes(TOK)));
  const v = await SC.verifyEncrypted(r);
  check('1e. la comprobación incluye la v2 y cuadra', v.ok && v.legacy.exists && v.legacy.ok, v.problems.join(' '));
  // La v2 gana algo después de comprobar: el borrado se niega.
  raw('visits', 'infinite_history').set('https://ejemplo.test/tardia', { url: 'https://ejemplo.test/tardia', title: 't', visits: [1.65e12] });
  check('1f. si falta algo de la v2, el borrado se bloquea', (await codeOf(() => SC.deleteLegacyDb())) === 'IH_LEGACY_MISSING' && fake.dbs.has('infinite_history'));
  raw('visits', 'infinite_history').delete('https://ejemplo.test/tardia');
  await SC.deleteLegacyDb();
  check('1g. con todo dentro, se borra', !fake.dbs.has('infinite_history') && !!(await local.get(LG.LEGACY_RETIRED_KEY))[LG.LEGACY_RETIRED_KEY]);
  // Con la marca 'ih.v2Deleted', la v2 no se vuelve a abrir (ni a crear)
  check('1h. con ih.v2Deleted no se abre la v2 (no se recrea)', (await LG.readLegacyEntries()) === null && !fake.dbs.has('infinite_history'));
}

// ═════════════════════ 2. Comprobación persistente ═════════════════════
console.log('\n— 2. Comprobación persistente (verifiedAt) —');
{
  await newProfile();
  await S.saveSnapshot(synthModel(), 0);
  await makeV2([{ url: 'https://ejemplo.test/p1', title: 'x', visits: [1.79e12 + 1000] }]);
  await configure();
  await SC.migrateToEncrypted({ sanitizeUrl });
  reload();                                              // se cierra la pestaña: no hay estado en memoria
  check('2a. sin comprobar tras migrar, borrar la v2 se niega', (await codeOf(() => SC.deleteLegacyDb())) === 'IH_NOT_VERIFIED' && fake.dbs.has('infinite_history'));
  const v = await SC.runFullCheck();
  const m = raw('meta').get('crypto');
  check('2b. «Repetir comprobación» tras recargar: cuadra y queda guardada (verifiedAt > migratedAt)', v.ok && m.verifiedAt > m.migratedAt && m.verify.ok && m.verify.legacy.exists);
  // Un resultado guardado que NO cuadra también bloquea el borrado
  m.verify = { ...m.verify, ok: false }; reload();
  check('2c. con la última comprobación fallida, no se borra', (await codeOf(() => SC.deleteLegacyDb())) === 'IH_NOT_VERIFIED');
  await SC.runFullCheck(); reload();
  await SC.deleteLegacyDb();
  check('2d. tras repetirla bien, se borra', !fake.dbs.has('infinite_history'));
}

// ═════════════════════ 3. Configuración desaparecida ═════════════════════
console.log('\n— 3. Sin meta crypto pero con rastros: nada en claro —');
{
  await migrated();
  raw('meta').delete('crypto'); reload();
  const n0 = raw('journal').size;
  check('3a. el service worker no guarda en claro', (await codeOf(() => S.appendJournal({ t: 1.8e12, url: 'https://x.test/', title: 'x', tr: 1 }))) === 'IH_CRYPTO_MISSING' && raw('journal').size === n0);
  check('3b. el codec no escribe bloques en claro', (await codeOf(() => codec.encodeChunk({ a: 1 }, '1:p'))) === 'IH_CRYPTO_MISSING');
  const st = await K.ensureUnlocked();
  check('3c. la interfaz ve «missing» (no «sin cifrado»)', st.state === 'missing' && st.configured && !st.unlocked);
  check('3d. aviso para el «!» del service worker', /posible manipulación/.test(await S.cryptoAlert() || ''));
  await local.remove([K.ENCRYPTED_AT_KEY, K.MIGRATED_KEY, K.PIN_KEY]); reload();
  check('3e. sin marcas locales: se detecta por los datos cifrados (manifiesto)', (await K.cryptoState()).state === 'missing');
  // N3: además se quitan manifest/enc de las metas en claro, el diario, la cuarentena y la caché: el formato real de
  // los bloques (página de la instantánea, primer 'emb:*') lo sigue delatando.
  for (const k of ['snapshot', 'emb']) { const mm = raw('meta').get(k); if (mm) { delete mm.manifest; delete mm.enc; } }
  raw('journal').clear(); for (const k of [...raw('meta').keys()]) if (k.startsWith('q:') || k === 'sidx') raw('meta').delete(k);
  reload();
  const st3 = await K.cryptoState({ fresh: true });
  check('N3a. borrando todo rastro editable: sigue «missing» por el formato de los bloques', st3.state === 'missing' && st3.traces.includes('bloques cifrados'), st3.traces.join(','));
  check('N3b. …y no se guarda nada en claro', (await codeOf(() => S.appendJournal({ t: 1.8e12, url: 'https://x.test/', title: 'x', tr: 1 }))) === 'IH_CRYPTO_MISSING' && raw('journal').size === 0);
  check('3f. empezar de cero exige la frase exacta', !!(await codeOf(() => SC.startFromScratch('borrar'))) && raw('chunks').size > 0);
  await SC.startFromScratch(SC.RESET_PHRASE);
  check('3g. con la frase: todo borrado y vuelve a «sin cifrar»', raw('chunks').size === 0 && raw('meta').size === 0 && (await K.cryptoState({ fresh: true })).state === 'none');
  await S.appendJournal({ t: 1.8e12, url: 'https://x.test/', title: 'x', tr: 1 });
  check('3h. después se puede guardar otra vez (sin cifrar, hasta reactivar)', raw('journal').size === 1);
}

// ═════════════════════ 4. Vínculo de la clave pública ═════════════════════
console.log('\n— 4 / N2 / N6. jpub ligada (AAD), huella fijada sin «primera vez», reparación al desbloquear —');
{
  await migrated();
  const m = raw('meta').get('crypto');
  check('4a. meta v2 con la AAD ligada a SHA-256(jpub) y la huella cifrada (jbind)', m.v === 2 && m.jbind && m.jpubHash === await C.jpubHash(m.jpub) && !!(await C.open(await C.importAes((await K.unwrapWithPassword(PW, m.kdf, m.wrapRec))), m.jprivEnc, C.AAD.jprivBound + await C.jpubHash(m.jpub)).catch(() => null)));
  const pin = await K.readPin();
  const goodHash = await C.jpubHash(m.jpub);
  check('4b. huella fijada al crear la meta', pin && pin.h === goodHash);
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const atk = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const realPub = new Uint8Array(m.jpub);
  m.jpub = atk; m.jpubHash = await C.jpubHash(atk); reload();
  check('4c. el service worker se niega a sellar con otra jpub', (await codeOf(() => S.appendJournal({ t: 1, url: 'https://x.test/', title: '', tr: 0 }))) === 'IH_JPUB_CHANGED');
  // N2: además se borra la huella fijada → el service worker NO se fía de la jpub (no hay «primera vez»)
  await local.remove(K.PIN_KEY); reload();
  const n0 = raw('journal').size;
  check('N2a. sin huella fijada no sella nada (ni para la jpub cambiada)', (await codeOf(() => S.appendJournal({ t: 2, url: 'https://x.test/2', title: '', tr: 0 }))) === 'IH_JPUB_UNPINNED' && raw('journal').size === n0);
  await K.lock(); reload();
  await K.unlockWithRecovery(PW);
  const m2 = raw('meta').get('crypto');
  check('N2b. al desbloquear se deriva la pública de la privada y se RESTAURA jpub (y la huella fijada)', (await K.isUnlocked()) && Buffer.compare(Buffer.from(m2.jpub), Buffer.from(realPub)) === 0 && m2.jpubHash === goodHash && (await K.readPin()).h === goodHash);
  const notice = (await local.get(K.REPAIR_KEY))[K.REPAIR_KEY];
  check('N2c. aviso visible «se detectó y reparó una manipulación»', notice && notice.reasons.some((r) => /pública/.test(r)));
  // Si además falta jbind (meta de la v0.10.1) y la huella fijada no está: sale de la jpub o del campo en claro
  await local.remove([K.REPAIR_KEY]);
  const m3 = raw('meta').get('crypto'); delete m3.jbind; m3.jpub = atk; await local.remove(K.PIN_KEY); reload();
  await K.lock(); reload();
  check('N2d. sin jbind, jpub cambiada y sin huella fijada: con el campo jpubHash se repara', (await codeOf(() => K.unlockWithRecovery(PW))) === null && Buffer.compare(Buffer.from(raw('meta').get('crypto').jpub), Buffer.from(realPub)) === 0 && !!raw('meta').get('crypto').jbind);
  // Todo lo editable destruido (jpub, jpubHash, jbind y huella): no se puede reparar → IH_TAMPERED (y salida con contraseña)
  const m4 = raw('meta').get('crypto'); m4.jpub = atk; m4.jpubHash = await C.jpubHash(atk); delete m4.jbind; await local.remove(K.PIN_KEY);
  await K.lock(); reload();
  check('N2e. sin ninguna huella buena: no desbloquea (IH_TAMPERED)', (await codeOf(() => K.unlockWithRecovery(PW))) === 'IH_TAMPERED');
  check('N2f. empezar de cero sin contraseña: no (estado «ok»)', !!(await codeOf(() => SC.startFromScratch(SC.RESET_PHRASE))) && raw('chunks').size > 0);
  m4.jpub = realPub; reload();
  const dGood = await K.unwrapWithPassword(PW, m4.kdf, m4.wrapRec);
  check('N2g. con la contraseña y una configuración reparable, empezar de cero se niega (IH_REPAIRABLE)', (await codeOf(() => SC.startFromScratch(SC.RESET_PHRASE, { dekRaw: dGood }))) === 'IH_REPAIRABLE' && raw('chunks').size > 0);
  await K.unlockWithPasskey();
  check('4f. huella local reparada al desbloquear', (await K.readPin()).h === goodHash);
  // N6: v = 1 en una meta v2 → «tampered» (no «stale»); no se ofrece borrar; al desbloquear se repara
  raw('meta').get('crypto').v = 1; await K.lock(); reload();
  const st6 = await K.ensureUnlocked();
  check('N6a. v = 1 con campos de la v2: estado «tampered», no «stale»', st6.state === 'tampered' && st6.configured && !st6.unlocked);
  check('N6b. empezar de cero se niega (se puede reparar)', (await codeOf(() => SC.startFromScratch(SC.RESET_PHRASE))) === 'IH_REPAIRABLE' && raw('chunks').size > 0);
  check('N6c. mientras tanto no se sella nada', (await codeOf(() => S.appendJournal({ t: 3, url: 'u', title: '', tr: 0 }))) === 'IH_CRYPTO_TAMPERED');
  await K.unlockWithRecovery(PW);
  check('N6d. al desbloquear se repara (v = 2) y carga', raw('meta').get('crypto').v === 2 && (await K.ensureUnlocked()).state === 'ok' && (await codeOf(() => S.loadModel())) === null);
  // Meta v1 de verdad (v0.10.0, sin campos de la v2): hay que reactivar
  const m5 = raw('meta').get('crypto'); m5.v = 1; for (const k of ['keyGen', 'jbind', 'jpubHash', 'migration', 'verify', 'verifiedAt']) delete m5[k]; reload();
  check('4g. meta v1 de verdad: «stale», sin desbloquear ni sellar', (await K.ensureUnlocked()).state === 'stale' && (await codeOf(() => K.unlockWithRecovery(PW))) === 'IH_CRYPTO_STALE' && (await codeOf(() => S.appendJournal({ t: 1, url: 'u', title: '', tr: 0 }))) === 'IH_CRYPTO_STALE');
}

// ═════════════════════ N2 (cont.): visitas retenidas, recuperadas de Brave al desbloquear ═════════════════════
console.log('\n— N2. visitas retenidas por el service worker, recuperadas de Brave —');
{
  await migrated();
  const T0 = Date.now();
  const brave = [{ url: `https://ejemplo.test/retenida?token=${TOK}`, title: 'Retenida', visits: [{ visitTime: T0 + 1000, transition: 'link', visitId: '7', referringVisitId: '0' }] },
    { url: 'https://ejemplo.test/vieja', title: 'Vieja', visits: [{ visitTime: T0 - 86400000, transition: 'typed', visitId: '3', referringVisitId: '0' }] }];
  const hist = { search: async ({ startTime }) => brave.filter((b) => b.visits.some((v) => v.visitTime >= startTime)).map((b) => ({ url: b.url, title: b.title })),
    getVisits: async ({ url }) => (brave.find((b) => b.url === url) || { visits: [] }).visits };
  await local.set({ [K.HOLD_KEY]: { since: T0 + 500, count: 1 } });            // lo que apunta background.js
  await K.lock(); reload();
  check('N2h. bloqueado: no se recupera nada todavía', (await SC.recoverHeldVisits({ history: hist })).recovered === 0 && !!(await local.get(K.HOLD_KEY))[K.HOLD_KEY]);
  await K.unlockWithPasskey();
  const r = await SC.recoverHeldVisits({ history: hist });
  const L = await S.loadModel();
  check('N2i. desbloqueado: se recuperan de Brave, saneadas y selladas; la marca se borra', r.recovered === 1 && L.model.pages.some((p) => p.url === 'https://ejemplo.test/retenida') && !L.model.pages.some((p) => p.url.includes('vieja')) && [...raw('journal').values()].every(codec.isSealedRecord) && !(await local.get(K.HOLD_KEY))[K.HOLD_KEY]);
}

// ═════════════════════ 5. Base v2 sin v3 ═════════════════════
console.log('\n— 5. v2 sin v3 con las claves ya creadas —');
{
  await newProfile();
  await makeV2(entries.slice(0, 500));
  await configure();
  const r = await buildV3();
  const L = await S.loadModel();
  check('5a. «Construir v3» con el cifrado configurado (sin migrar): se guarda cifrada', r.pages === 500 && raw('meta').get('snapshot').enc === 'aesgcm-v1' && L.model.pages.length === 500);
  await SC.migrateToEncrypted({ sanitizeUrl });
  check('5b. ya migrado: «Construir v3» se niega', /ya está cifrado|ya existe/.test(await codeOf(() => buildV3()) || ''));
  await newProfile();
  await makeV2(entries.slice(0, 300));
  await configure();
  const r2 = await SC.migrateToEncrypted({ sanitizeUrl });
  const L2 = await S.loadModel();
  const cmp = LC.compareLegacy(entries.slice(0, 300), L2.model, sanitizeUrl);
  check('5c. sin instantánea: la migración construye la v3 desde la v2 y cuadra', L2.model.pages.length === r2.expected.pages && cmp.ok);
}

// ═════════════════════ M1 / M2 ═════════════════════
console.log('\n— M1 y M2: registros en claro tras migrar; estado «migrado» autenticado —');
{
  const r = await migrated();
  const auth = await K.authState();
  check('M1a. el umbral (última clave integrada) va en el valor de comprobación', auth && auth.migratedAt && auth.jUpTo === r.journalUpTo && raw('meta').get('crypto').migration.jUpTo === r.journalUpTo);
  await addRaw('journal', { t: 1.81e12, url: 'https://inyectado.test/', title: 'x', tr: 1 });
  const L = await quiet(() => S.loadModel());
  check('M1b. registro en claro posterior: no se integra', L.plainAfter === 1 && !L.model.pages.some((p) => p.url.startsWith('https://inyectado.test')));
  const c = await quiet(() => S.compactIfNeeded({ force: true }));
  const q = await S.listQuarantine();
  check('M1c. va a la cuarentena (cifrado con la DEK) y no queda en claro', q.length === 1 && q[0].reason === 'plain-after-migration' && q[0].box && (await SC.scanStored()).plainJournal.length === 0, c.reason);
  const { dek } = await K.getKeys();
  const back = JSON.parse(C.fromUtf8(await C.open(dek, q[0].box, C.AAD.quarantine + q[0].key)));
  check('M1d. nada se pierde: se puede abrir con la clave', back.url === 'https://inyectado.test/');
  // M2
  const snap = raw('meta').get('snapshot');
  raw('chunks').set(snap.pagesChunk, { id: snap.pagesChunk, data: JSON.stringify([['https://falso.test/', 'f', 1, 1, 1]]) });
  raw('meta').get('crypto').migratedAt = null;
  delete snap.manifest; delete snap.enc; snap.chunks = snap.chunks.filter((x) => !x.endsWith(':m'));
  await local.remove(K.MIGRATED_KEY); reload();
  check('M2. migratedAt=null, sin marca local y sin manifiesto: el estado autenticado sigue rechazando bloques en claro', (await codeOf(() => codec.decodeChunk('[]', 'x'))) === 'IH_PLAIN_AFTER_MIGRATION');
}

// ═════════════════════ M3 ═════════════════════
console.log('\n— M3: manifiestos cifrados (instantánea, vectores, caché) —');
{
  await newProfile();
  const m = synthModel(30);
  for (let i = 0; i < 60000; i++) upsertVisit(m, `https://ejemplo.test/p${i % 30}`, '', 1.7e12 + i * 997);
  await S.saveSnapshot(m, 0);
  await configure();
  const L0 = await S.loadModel();
  // vectores: 5000 páginas falsas → 3 bloques
  const idx = V.emptyIndex();
  for (let i = 0; i < 30; i++) V.setVector(idx, i, new Int8Array(DIMS).fill(i));
  await V.saveIndex(idx, 0, L0.model.pages);
  await SC.migrateToEncrypted({ sanitizeUrl });
  const snap = raw('meta').get('snapshot');
  const keep = structuredClone(snap);
  check('M3a. manifiesto cifrado en la instantánea', !!snap.manifest && codec.isSealedChunk(raw('chunks').get(snap.manifest).data) && snap.visitChunks.length >= 2);
  const tamper = async (name, fn) => { raw('meta').set('snapshot', structuredClone(keep)); fn(raw('meta').get('snapshot')); const c = await codeOf(() => S.loadModel()); raw('meta').set('snapshot', structuredClone(keep)); return c; };
  check('M3b. bloque quitado de la lista', (await tamper('', (s) => { const d = s.visitChunks.pop(); s.chunks = s.chunks.filter((x) => x !== d); })) === 'IH_BAD_MANIFEST');
  check('M3c. recuentos tocados', (await tamper('', (s) => { s.counts.visits -= 1; })) === 'IH_BAD_MANIFEST');
  check('M3d. generación cambiada', (await tamper('', (s) => { s.gen -= 1; })) === 'IH_BAD_MANIFEST');
  check('M3e. journalUpTo cambiado', (await tamper('', (s) => { s.journalUpTo += 5; })) === 'IH_BAD_MANIFEST');
  check('M3f. sin manifiesto', (await tamper('', (s) => { delete s.manifest; })) === 'IH_BAD_MANIFEST');
  check('M3g. (control) intacta carga', (await codeOf(() => S.loadModel())) === null);
  // instantánea antigua entera (meta + bloques + manifiesto de una gen anterior) con la meta actual: la gen no cuadra
  // vectores: un 'emb:k' de un guardado anterior se detecta por su huella en el manifiesto
  const L = await S.loadModel();
  const old0 = structuredClone(raw('chunks').get('emb:0'));
  const idx2 = await V.loadIndex(L.model.pages);
  idx2.vecs[5] = 99; await V.saveIndex(idx2, 0, L.model.pages);
  check('M3h. vectores: manifiesto cifrado con contador', raw('meta').get('emb').manifest === 'emb:m' && raw('meta').get('emb').ver >= 2);
  raw('chunks').set('emb:0', old0);
  check('M3i. vectores: un emb:0 antiguo se detecta', (await codeOf(() => V.loadIndex(L.model.pages))) === 'IH_BAD_MANIFEST');
  await V.saveIndex(idx2, 0, L.model.pages);
  const em = raw('meta').get('emb'); em.ver -= 1;
  check('M3j. vectores: contador de la meta en claro tocado', (await codeOf(() => V.loadIndex(L.model.pages))) === 'IH_BAD_MANIFEST');
  em.ver += 1;
  check('M3k. vectores: (control) cargan', (await V.loadIndex(L.model.pages)).count === 30);
  // caché de búsqueda
  await cache.saveSearchCache(buildSearchIndex(L.model), L.meta.gen, L.upTo);
  check('M3l. caché: abre con su manifiesto', !!(await cache.openSearchCache()));
  const sm = raw('meta').get('sidx'); const keepUp = sm.upTo; sm.upTo += 1;
  check('M3m. caché: meta en claro tocada → no vale (se rehace)', (await quiet(() => cache.openSearchCache())) === null);
  sm.upTo = keepUp;
}

// ═════════════════════ M10 ═════════════════════
console.log('\n— M10: frases de palabras y aviso de patrones —');
{
  check('M10a. frase de contraseña (6 palabras en minúsculas) aceptada', SC.passwordProblem('cobre lunar viento pradera nube tostada', 'cobre lunar viento pradera nube tostada') === null);
  check('M10b. 4 palabras cortas en minúsculas: rechazada', SC.passwordProblem('casa casa casa casa casa', 'casa casa casa casa casa') !== null);
  check('M10c. aviso (sin bloquear) de patrones adivinables', SC.passwordProblem('Contraseña-1234-Brave!x', 'Contraseña-1234-Brave!x') === null && /fáciles de adivinar/.test(SC.passwordWarning('Contraseña-1234-Brave!x') || '') && SC.passwordWarning('Kq7#vT2m!Lp9xR4sZ8wN') === null);
}

// ═════════════════════ M4 ═════════════════════
console.log('\n— M4: tope de iteraciones también en la meta —');
{
  const t0 = performance.now();
  const c = await codeOf(() => C.kekFromPassword('x', { name: 'PBKDF2-SHA256', iter: C.PBKDF2_MAX + 1, salt: C.randomBytes(16) }));
  check('M4. kekFromPassword rechaza más de 20.000.000 iteraciones al momento', !!c && performance.now() - t0 < 1000, String(c));
}

// ═════════════════════ M6 ═════════════════════
console.log('\n— M6: importar sanea las direcciones —');
{
  const norm = B.normalizeBackup({ version: 1, entries: entries.slice(0, 3000) }, { now: Date.UTC(2026, 10, 21) });
  check('M6a. normalizeBackup sanea (idempotente)', norm.pages.every((p) => sanitizeUrl(p.url) === p.url) && norm.sanitized > 0, `${fmt(norm.sanitized)} saneadas`);
  const m = emptyModel(); B.mergeNormalized(m, norm);
  const cmp = LC.compareLegacy(entries.slice(0, 3000), m, sanitizeUrl);
  check('M6b. sin perder visitas ni reordenar (las que quedan iguales, páginas aparte)', cmp.ok && m.pages.length === buildFromLegacy(entries.slice(0, 3000)).pages.length);
}

// ═════════════════════ M8 ═════════════════════
console.log('\n— M8: cuarentena de ilegibles (solo desbloqueado, tras 7 días) —');
{
  await migrated();
  await S.appendJournal({ t: 1.8e12, url: 'https://ejemplo.test/ok1', title: 'a', tr: 1 });
  await S.appendJournal({ t: 1.8e12 + 1, url: 'https://ejemplo.test/danado', title: 'b', tr: 1 });
  await S.appendJournal({ t: 1.8e12 + 2, url: 'https://ejemplo.test/ok2', title: 'c', tr: 1 });
  const keys = [...raw('journal').keys()];
  const bad = raw('journal').get(keys[1]); new Uint8Array(bad.d)[2] ^= 1;
  const badCopy = v8ser(bad);
  await K.lock(); reload();
  const r0 = await S.quarantineJournal({ now: Date.now() + 30 * 86400000 });
  check('M8a. bloqueado: nunca se aparta nada', r0.moved === 0 && raw('journal').size === 3 && !raw('meta').has('jwatch'));
  await K.unlockWithPasskey();
  const t = Date.now();
  const r1 = await quiet(() => S.quarantineJournal({ now: t }));
  check('M8b. desbloqueado: se apunta la primera vez que se ve ilegible', r1.moved === 0 && r1.watching === 1 && raw('meta').get('jwatch').seen[String(keys[1])] === t);
  const r2 = await quiet(() => S.quarantineJournal({ now: t + 6 * 86400000 }));
  check('M8c. a los 6 días sigue esperando', r2.moved === 0 && raw('journal').has(keys[1]));
  const r3 = await quiet(() => S.quarantineJournal({ now: t + 7 * 86400000 + 1 }));
  const q = await S.listQuarantine();
  check('M8d. a los 7 días: a la cuarentena, cifrado tal cual (mismos bytes)', r3.moved === 1 && q.length === 1 && q[0].reason === 'unreadable' && Buffer.compare(v8ser(q[0].raw), badCopy) === 0 && !raw('journal').has(keys[1]));
  const c = await quiet(() => S.compactIfNeeded({ force: true }));
  const L = await S.loadModel();
  check('M8e. ya no bloquea: se integra lo posterior y se compacta', c.compacted && raw('journal').size === 0 && L.model.pages.some((p) => p.url === 'https://ejemplo.test/ok2'));
  const sum = await SC.quarantineSummary();
  check('M8f. resumen para seguridad.html', sum.total === 1 && sum.byReason.unreadable === 1);
}

// ═════════════════════ M9 ═════════════════════
console.log('\n— M9: limpieza reanudable —');
{
  await newProfile();
  await S.saveSnapshot(synthModel(), 0);
  await makeV2([{ url: 'https://ejemplo.test/p2', title: 'x', visits: [1.79e12 + 2000] }]);
  await local.set({ viejo_historial: [{ url: entries[1].url }] });
  await configure();
  const r = await SC.migrateToEncrypted({ sanitizeUrl });
  await SC.verifyEncrypted(r);
  fake.blockDelete = true;
  let blocked = false;
  SC.deleteLegacyDb(() => { blocked = true; });
  for (let i = 0; i < 2000 && !blocked; i++) await new Promise((res) => setTimeout(res, 5));
  // Se cierra la pestaña: la petición de borrado se pierde y no se marcó nada más.
  fake.blockDelete = false; fake.unblock = null; reload();
  check('M9a. (escenario) marca puesta, v2 todavía ahí, sin legacyDeletedAt', blocked && fake.dbs.has('infinite_history') && !raw('meta').get('crypto').legacyDeletedAt);
  const a = await SC.resumePendingCleanup();
  const m = raw('meta').get('crypto');
  check('M9b. al volver: se borra la v2, legacyDeletedAt y limpieza de chrome.storage.local', !fake.dbs.has('infinite_history') && m.legacyDeletedAt && m.localCleanedAt && !(await local.get('viejo_historial')).viejo_historial, JSON.stringify(a));
  check('M9b2. restos sin cifrar: limpieza hecha, marcada y sin dejar la base de relleno', a.scrubbed === true && !a.scrubError && !fake.dbs.has('ih3-relleno') && (await local.get('ih.scrubbedAt'))['ih.scrubbedAt'] > 0, JSON.stringify(a));
  const before = dbBytes();
  const b = await SC.resumePendingCleanup();
  check('M9c. idempotente: la segunda vez no hace nada', Object.keys(b).length === 0 && sameDB(before, dbBytes()));
}

// ═════════════════════ A. Rotación ═════════════════════
console.log('\n— A. Rotar la clave (exportación real) —');
{
  await newProfile();
  const m0 = buildFromLegacy(entries);
  await S.saveSnapshot(m0, 0);
  await configure();
  const L0 = await S.loadModel();
  const idx = V.emptyIndex(); let x = 7;
  for (let i = 0; i < L0.model.pages.length; i++) { const q = new Int8Array(DIMS); for (let k = 0; k < DIMS; k++) { x = (x * 1103515245 + 12345) >>> 0; q[k] = (x >>> 24) - 128; } V.setVector(idx, i, q); }
  await V.saveIndex(idx, 0, L0.model.pages);
  await SC.migrateToEncrypted({ sanitizeUrl });
  await addRaw('journal', { t: 1.81e12, url: 'https://inyectado.test/', title: 'x', tr: 1 });
  await quiet(() => S.quarantineJournal());                                   // una entrada de cuarentena cifrada con la DEK
  for (let i = 0; i < 30; i++) await S.appendJournal({ t: 1.8e12 + i, url: `https://ejemplo.test/antes${i}`, title: 'a', tr: 1 });
  const before = await S.loadModel();
  const vecBefore = await V.loadIndex(before.model.pages);
  const vb = Buffer.from(vecBefore.vecs.buffer, 0, vecBefore.count * DIMS).toString('base64');
  const meta0 = raw('meta').get('crypto');
  const oldDekRaw = await K.unwrapWithPassword(PW, meta0.kdf, meta0.wrapRec);
  const oldKeys = await K.openJournalKeys(new Uint8Array(oldDekRaw), meta0);
  const oldJpriv = await C.importJournalPriv(oldKeys.pkcs8);
  const oldPub = await K.journalPublicKey();
  const oldHash = await C.jpubHash(meta0.jpub);

  // A1. Fallo simulado a mitad de la transacción: nada cambia y la clave vieja sigue valiendo.
  for (const [store, op, nth] of [['chunks', 'put', 3], ['meta', 'put', 1], ['chunks', 'delete', 2], ['journal', 'delete', 1]]) {
    const snapBytes = dbBytes();
    let seen = 0;
    fake.failOn = (s, o, tx) => tx.mode === 'readwrite' && tx.names.includes('journal') && tx.names.includes('chunks') && s === store && o === op && ++seen === nth;
    const dr = await K.unwrapWithPassword(PW, meta0.kdf, meta0.wrapRec);
    const c = await codeOf(() => SC.rotateKeys({ oldDekRaw: dr, password: PW, iter: ITER }));
    fake.failOn = null;
    check(`A1. fallo en ${store}.${op} nº${nth}: la rotación falla y la base queda idéntica; huella vieja`, !!c && sameDB(snapBytes, dbBytes()) && (await K.readPin()).h === oldHash && !(await K.readPin()).next, String(c));
  }
  await K.lock(); reload();
  await K.unlockWithRecovery(PW);
  check('A1b. tras los fallos, la clave vieja sigue abriendo todo', fp((await S.loadModel()).model) === fp(before.model));

  // A2. Rotación buena, con visitas que el service worker sella con la pública VIEJA durante la rotación.
  const NEWPW = 'Otra-Contraseña-Nueva-de-Recuperación-456';
  const { dekRaw: drTouch, prf } = await K.dekRawFromPasskey({ keepPrf: true });
  const during = [];
  const t0 = performance.now();
  const res = await SC.rotateKeys({ oldDekRaw: drTouch, prfOutput: prf, password: NEWPW, iter: ITER, onProgress: async (t) => {
    if (/Recifrando/.test(t)) for (let i = 0; i < 5; i++) {
      const rec = { t: 1.85e12 + i, url: `https://ejemplo.test/durante${i}`, title: 'd', tr: 1, vid: 0, ref: 0 };
      during.push(rec);
      await addRaw('journal', await C.eciesSeal(oldPub, C.utf8(JSON.stringify(rec))));   // como un service worker con la meta vieja
    }
  } });
  prf.fill(0);
  console.log(`   rotación: ${(performance.now() - t0).toFixed(0)} ms · ${fmt(res.pages)} páginas, ${fmt(res.visits)} visitas, ${fmt(res.vectors)} vectores, cuarentena ${res.quarantine}`);
  const after = await S.loadModel();
  const exp2 = before.model; for (const r of during) upsertVisit(exp2, r.url, r.title, r.t, r.tr, 0, 0);
  check('A2a. antes/después idénticos (+ las visitas selladas durante la rotación, integradas)', fp(after.model) === fp(exp2) && during.every((r) => after.model.pages.some((p) => p.url === r.url)));
  check('A2b. lo sellado durante la rotación ya está dentro y el diario, vacío', raw('journal').size === 0, `${raw('journal').size} en el diario`);
  const vecAfter = await V.loadIndex(after.model.pages);
  check('A2c. vectores idénticos', vecAfter.count === vecBefore.count && Buffer.from(vecAfter.vecs.buffer, 0, vecAfter.count * DIMS).toString('base64') === vb);
  const q = await S.listQuarantine();
  const { dek } = await K.getKeys();
  check('A2d. cuarentena recifrada con la clave nueva', q.length === 1 && JSON.parse(C.fromUtf8(await C.open(dek, q[0].box, C.AAD.quarantine + q[0].key))).url === 'https://inyectado.test/');
  // La clave vieja no abre nada nuevo
  let opened = 0, total = 0;
  for (const [id, rec] of raw('chunks')) { total++; try { await SC._openChunkWith(oldDekRaw, rec.data, id); opened++; } catch { /* bien */ } }
  check(`A2e. la DEK vieja no abre ningún bloque nuevo (${total} bloques)`, opened === 0 && total > 0);
  const qOld = await C.open(await C.importAes(oldDekRaw), q[0].box, C.AAD.quarantine + q[0].key).then(() => true, () => false);
  check('A2f. la DEK vieja tampoco abre la cuarentena', !qOld);
  const newPin = await K.readPin();
  const m1 = raw('meta').get('crypto');
  check('A2g. huella fijada = pública nueva; keyGen +1; privada vieja guardada para lo pendiente', newPin.h === await C.jpubHash(m1.jpub) && !newPin.next && m1.keyGen === 1 && m1.jprivPrev.length === 1);
  await S.appendJournal({ t: 1.86e12, url: 'https://ejemplo.test/despues', title: 'x', tr: 1 });
  const last = [...raw('journal').values()].pop();
  const oldOpens = await C.eciesOpen(oldJpriv, last).then(() => true, () => false);
  check('A2h. una visita sellada después: la privada vieja no la abre, la nueva sí', !oldOpens && (await codec.openRecord(last)).url === 'https://ejemplo.test/despues');
  // Copias: la exportada con la clave vieja se sigue abriendo con la contraseña vieja (aviso de la interfaz)
  await K.lock(); reload();
  check('A2i. la contraseña vieja ya no abre; la nueva y Touch ID sí', (await codeOf(() => K.unlockWithRecovery(PW))) === 'IH_BAD_PASSWORD');
  await K.unlockWithRecovery(NEWPW); const okPw = await K.isUnlocked();
  await K.lock(); reload(); await K.unlockWithPasskey();
  check('A2j. …(nueva contraseña y Touch ID)', okPw && await K.isUnlocked());
  const v = await SC.runFullCheck();
  check('A2k. comprobación completa tras rotar', v.ok, v.problems.join(' '));
  // Retirada de la privada vieja
  const r0 = await SC.retirePrevKeys();
  check('A3a. recién rotada: la privada vieja se conserva', !r0.retired && raw('meta').get('crypto').jprivPrev.length === 1);
  await addRaw('journal', await C.eciesSeal(oldPub, C.utf8(JSON.stringify({ t: 1.87e12, url: 'https://ejemplo.test/tarde', title: 't', tr: 1 }))));
  const r1 = await SC.retirePrevKeys({ now: Date.now() + 2 * 86400000 });
  check('A3b. con un registro sellado con la vieja en el diario, no se retira', !r1.retired);
  await quiet(() => S.compactIfNeeded({ force: true }));
  const r2 = await SC.retirePrevKeys({ now: Date.now() + 2 * 86400000 });
  check('A3c. integrado ese registro y pasadas 24 h, se retira', r2.retired && !raw('meta').get('crypto').jprivPrev);
  await K.lock(); reload(); await K.unlockWithPasskey();
  check('A3d. sigue desbloqueando y cargando', (await S.loadModel()).model.pages.some((p) => p.url === 'https://ejemplo.test/tarde'));
  oldDekRaw.fill(0);
}

// ═════════════════════ N1 / N4. Rotación que falla DESPUÉS de confirmar ═════════════════════
console.log('\n— N1 y N4. Fallo tras confirmar la rotación; nunca se escribe con la clave vieja —');
{
  await migrated();
  const NEWPW = 'Otra-Contraseña-Nueva-de-Recuperación-789';
  const m0 = raw('meta').get('crypto');
  const dr = await K.unwrapWithPassword(PW, m0.kdf, m0.wrapRec);
  const staleKeys = await K.getKeys();                       // otra pestaña con las claves viejas en memoria
  const origSet = session.set.bind(session); let armed = true;
  session.set = async (obj) => { if (armed && obj[K.SESSION_KEY] && raw('meta').get('crypto').keyGen === 1) { armed = false; throw new Error('fallo simulado de storage.session'); } return origSet(obj); };
  let err = null; try { await SC.rotateKeys({ oldDekRaw: dr, password: NEWPW, iter: ITER }); } catch (e) { err = e; }
  session.set = origSet;
  check('N1a. el error tras confirmar dice que la rotación SÍ se hizo (IH_ROTATED_PARTIAL) y cuál es la contraseña válida', err && err.code === 'IH_ROTATED_PARTIAL' && /SÍ se ha hecho/.test(err.message) && /Touch ID ya no sirve/.test(err.message) && raw('meta').get('crypto').keyGen === 1, err && err.message);
  check('N1b. la pestaña queda bloqueada (no sigue con las claves viejas)', !(await K.isUnlocked()));
  // N4: una pestaña que tenía las claves viejas en memoria no puede escribir con ellas
  const c4 = await codeOf(() => codec.encodeChunk({ a: 1 }, 'emb:0', {}));
  check('N4a. sin claves válidas no se cifra nada', c4 === 'IH_LOCKED' || c4 === 'IH_STALE_KEYS', String(c4));
  await session.set({ [K.SESSION_KEY]: { dek: 'x' } });       // (sesión inválida: se descarta al cargar)
  reload();
  // Lo pendiente se completa al desbloquear con la contraseña nueva
  check('N1c. la contraseña vieja ya no abre', (await codeOf(() => K.unlockWithRecovery(PW))) === 'IH_BAD_PASSWORD');
  await K.unlockWithRecovery(NEWPW);
  check('N1d. con la nueva: desbloquea, huella fijada nueva y todo carga', (await K.isUnlocked()) && (await K.readPin()).h === await C.jpubHash(raw('meta').get('crypto').jpub) && !(await K.readPin()).next && (await codeOf(() => S.loadModel())) === null);
  // N4: keyGen de la sesión distinto del de la meta → se niega a escribir
  const sess = (await session.get(K.SESSION_KEY))[K.SESSION_KEY];
  raw('meta').get('crypto').keyGen = 7; reload();
  const c5 = await codeOf(() => codec.encodeChunk({ a: 1 }, 'x:p'));
  check('N4b. keyGen de la sesión ≠ keyGen de la meta: no se escribe (IH_STALE_KEYS)', c5 === 'IH_STALE_KEYS', String(c5));
  raw('meta').get('crypto').keyGen = 1; reload();
  check('N4c. (control) con el keyGen bueno sí', typeof (await codec.encodeChunk({ a: 1 }, 'x:p')) === 'object' && sess.kg === 1);
  void staleKeys;
  // N4: el índice de significado que no abre se puede descartar
  const L = await S.loadModel();
  const idx = V.emptyIndex(); V.setVector(idx, 0, new Int8Array(DIMS).fill(1)); await V.saveIndex(idx, 0, L.model.pages);
  raw('chunks').get('emb:0').data.iv[0] ^= 1;
  check('N4d. vectores dañados: loadIndex da error claro', !!(await codeOf(() => V.loadIndex(L.model.pages))));
  await SC.discardVectorIndex();
  check('N4e. «Rehacer el índice de significado»: se descarta (meta y bloques) y vuelve a vacío', !raw('meta').has('emb') && ![...raw('chunks').keys()].some((k) => k.startsWith('emb:')) && (await V.loadIndex(L.model.pages)).count === 0);
}

// ═════════════════════ N5. No rotar si algo quedaría ilegible ═════════════════════
console.log('\n— N5. No se rota con registros ilegibles ni descartando una clave que aún hace falta —');
{
  await migrated();
  const pub0 = await K.journalPublicKey();
  const junk = await C.eciesSeal(pub0, C.utf8('{}')); junk.d = C.randomBytes(40).buffer;
  await addRaw('journal', junk);
  await addRaw('journal', await C.eciesSeal(pub0, C.utf8(JSON.stringify({ t: 1.8e12, url: 'https://pendiente.test/k0', title: 'k0', tr: 1 }))));
  const m = raw('meta').get('crypto');
  const before = dbBytes();
  const c = await quiet(async () => codeOf(async () => SC.rotateKeys({ oldDekRaw: await K.unwrapWithPassword(PW, m.kdf, m.wrapRec), password: PW, iter: ITER })));
  check('N5a. con un registro ilegible en el diario no se rota (IH_ROTATE_BLOCKED) y no cambia nada', c === 'IH_ROTATE_BLOCKED' && sameDB(before, dbBytes()), String(c));
  // Tres rotaciones con el diario limpio; luego un registro que solo abre la clave 0 (en cuarentena) impide la cuarta
  raw('journal').clear();
  const q0 = await C.eciesSeal(pub0, C.utf8(JSON.stringify({ t: 1.8e12, url: 'https://pendiente.test/q0', title: 'q', tr: 1 })));
  for (let i = 0; i < 3; i++) { const mm = raw('meta').get('crypto'); await SC.rotateKeys({ oldDekRaw: await K.unwrapWithPassword(PW, mm.kdf, mm.wrapRec), password: PW, iter: ITER }); }
  const db = await S.openV3();
  await new Promise((res, rej) => { const tx = db.transaction('meta', 'readwrite'); tx.objectStore('meta').put({ key: 'q:999', v: 1, jkey: 999, reason: 'unreadable', at: Date.now(), firstBadAt: Date.now(), raw: q0 }); tx.oncomplete = res; tx.onerror = rej; });
  const mm = raw('meta').get('crypto');
  check('N5b. (escenario) tres claves anteriores guardadas', mm.jprivPrev.length === 3);
  const before2 = dbBytes();
  const c2 = await codeOf(async () => SC.rotateKeys({ oldDekRaw: await K.unwrapWithPassword(PW, mm.kdf, mm.wrapRec), password: PW, iter: ITER }));
  check('N5c. una cuarta rotación que descartaría la única clave que abre un registro: se niega y no cambia nada', c2 === 'IH_ROTATE_BLOCKED' && sameDB(before2, dbBytes()), String(c2));
}

console.log(fails ? `\n${fails} comprobación(es) MAL` : '\nTodo OK');
process.exit(fails ? 1 : 0);
