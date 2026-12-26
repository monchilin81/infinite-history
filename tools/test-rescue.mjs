// Pruebas de la v0.11.1 (F5): «Comprobar y rescatar» (v3/rescue.js), fuera de Brave. La extensión NUNCA borra el
// historial de Brave: solo lo lee y añade lo que falte.
// IndexedDB falso (tools/fake-idb.mjs), chrome.storage y navigator.credentials simulados (PRF = HMAC-SHA256),
// cifrado REAL activado y migrado como en tools/test-hardening.mjs, y chrome.history simulado con la semántica de
// Chromium: search solo lista URLs con alguna visita VISIBLE en el rango (sin redirecciones intermedias ni subtramas),
// de la más reciente a la más antigua; getVisits devuelve TODAS las visitas de la URL (con isLocal). deleteRange,
// deleteUrl y deleteAll son trampas: si se llaman, la prueba falla.
// Casos: añade lo que falta y nada de lo que ya está (también al repetir); URL con token (saneada); visitas no visibles
// de URLs listadas; getVisits vacío o incoherente → «no comprobable» sin parar; ±1 s solo sin vid; bloqueado → no
// hace nada; condiciones (cifrado, retenidas, errores de captura, huella, diario ilegible) → no añade y lo dice; fallo
// al añadir a mitad; dos pestañas a la vez; una vez al día (últimos 9 días) y «Comprobar ahora» (todo); registro sin
// nada del historial; años de historial y ventanas partidas; NUNCA se llama a deleteRange; rendimiento.
// Uso: TZ=Europe/Madrid node tools/test-rescue.mjs [N para la prueba de rendimiento, por defecto 20000]
// Todo es sintético: no hace falta ninguna exportación.
import { FakeKeyRange, FakeFactory, FakeLocks } from './fake-idb.mjs';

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

// Historial de Brave simulado.
const TRS = ['link', 'typed', 'reload', 'form_submit', 'auto_bookmark'];
class FakeHistory {
  constructor() { this.byUrl = new Map(); this.titles = new Map(); this.sorted = null; this.nextId = 1; this.deletes = []; this.searches = 0; this.getVisitsCalls = 0; this.hooks = {}; }
  add(url, t, title = '', { visible = true, isLocal = true } = {}) {
    let a = this.byUrl.get(url);
    if (!a) { a = []; this.byUrl.set(url, a); }
    a.push({ visitId: String(this.nextId++), visitTime: t, referringVisitId: '0', transition: visible ? TRS[this.nextId % TRS.length] : 'auto_subframe', isLocal, _vis: visible });
    if (title) this.titles.set(url, title);
    this.sorted = null;
  }
  all() { const o = []; for (const [url, vs] of this.byUrl) for (const v of vs) o.push({ url, t: v.visitTime, title: this.titles.get(url) || '' }); return o; }
  count() { let n = 0; for (const vs of this.byUrl.values()) n += vs.length; return n; }
  _sorted() {
    if (!this.sorted) { this.sorted = []; for (const [url, vs] of this.byUrl) for (const v of vs) if (v._vis !== false) this.sorted.push([v.visitTime, url]); this.sorted.sort((a, b) => b[0] - a[0]); }
    return this.sorted;
  }
  async search({ startTime = 0, endTime = Infinity, maxResults = 100 }) {
    this.searches++;
    if (this.hooks.search) await this.hooks.search(this, { startTime, endTime });
    const seen = new Set(), out = [];
    for (const [t, url] of this._sorted()) {
      if (t >= endTime || t < startTime || seen.has(url)) continue;
      seen.add(url);
      const vs = this.byUrl.get(url);
      out.push({ id: url, url, title: this.titles.get(url) || '', lastVisitTime: Math.max(...vs.map((v) => v.visitTime)), visitCount: vs.filter((v) => v._vis !== false).length, typedCount: 0 });
      if (out.length >= (maxResults || Infinity)) break;
    }
    return out;
  }
  async getVisits({ url }) {
    this.getVisitsCalls++;
    if (this.hooks.getVisits) await this.hooks.getVisits(url);
    return (this.byUrl.get(url) || []).map(({ _vis, ...v }) => ({ ...v }));
  }
  // Trampas: la extensión no debe borrar NUNCA nada del historial de Brave.
  async deleteRange(q) { this.deletes.push(['deleteRange', q]); }
  async deleteUrl(q) { this.deletes.push(['deleteUrl', q]); }
  async deleteAll() { this.deletes.push(['deleteAll']); }
}
let H = new FakeHistory();

globalThis.chrome = {
  storage: { session, local, onChanged: { addListener: (f) => hub.ls.push(f) } },
  runtime: { getManifest: () => ({ version: 'test' }), getURL: (p) => p },
  get history() { return H; },
};

const hex = (b) => Buffer.from(b instanceof ArrayBuffer ? new Uint8Array(b) : b).toString('hex');
const auth = { creds: new Map() };
const credentials = {
  async create() {
    const id = crypto.getRandomValues(new Uint8Array(16));
    auth.creds.set(hex(id), crypto.getRandomValues(new Uint8Array(32)));
    return { rawId: id.buffer, getClientExtensionResults: () => ({ prf: { enabled: true } }) };
  },
  async get({ publicKey }) {
    const secret = auth.creds.get(hex(publicKey.allowCredentials[0].id));
    const k = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const msg = new Uint8Array([...new TextEncoder().encode('WebAuthn PRF\0'), ...new Uint8Array(publicKey.extensions.prf.eval.first)]);
    const first = await crypto.subtle.sign('HMAC', k, msg);
    return { getClientExtensionResults: () => ({ prf: { results: { first } } }) };
  },
};
const locks = new FakeLocks();
Object.defineProperty(globalThis, 'navigator', { value: { locks, credentials }, configurable: true, writable: true });

const C = await import('../sec/crypto.js');
const K = await import('../sec/keys.js');
const codec = await import('../v3/codec.js');
const S = await import('../v3/store.js');
const SC = await import('../sec/setup-core.js');
const R = await import('../v3/rescue.js');
const { sanitizeUrl } = await import('../v3/sanitize.js');
const { emptyModel, upsertVisit } = await import('../v3/model.js');

// ───────────────────────── utilidades ─────────────────────────
let fails = 0;
const check = (name, ok, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'OK ' : 'MAL'} ${name}${extra ? ' — ' + extra : ''}`); };
const fmt = (n) => Number(n).toLocaleString('es-ES');
const PW = 'Contraseña-de-Recuperación-de-prueba-123';
const raw = (store, db = 'ih3') => fake.dbs.get(db).stores.get(store).data;
const quiet = async (fn) => { const w = console.warn, i = console.info; console.warn = () => {}; console.info = () => {}; try { return await fn(); } finally { console.warn = w; console.info = i; } };
const DAY = 86400000;

const T0 = new Date(2026, 10, 21, 16, 0).getTime();      // sábado 21 nov 2026, 16:00 (Madrid)
const TOK = 'q8ZfK2mN7xR4tB9wLp3VcY6hJd1sGa5E';

async function configure() {
  const { credId } = await SC.createPasskey();
  const prfSalt = C.randomBytes(32);
  const prf = await SC.confirmPrf(credId, prfSalt);
  const { meta, dekRaw, pkcs8 } = await SC.createCryptoMeta({ password: PW, credId, prfOutput: prf, prfSalt, iter: C.PBKDF2_MIN });
  await SC.storeNewCryptoMeta(meta);
  await K.adoptKeys(dekRaw, pkcs8, meta);
}
async function newProfile() {
  freshDB(); K._resetForTests(); local.data.clear();
  await session.remove([K.SESSION_KEY, K.LAST_USE_KEY]);
  await S.openV3();
  H = new FakeHistory();
}
// Perfil cifrado y migrado cuya extensión contiene `ext` ([{url, t, title}], URLs tal cual: se sanean como en la
// migración) y cuyo Brave contiene `brave`.
async function setup({ ext = [], brave = [], encrypt = true, migrate = true } = {}) {
  await newProfile();
  const m = emptyModel();
  for (const v of ext) upsertVisit(m, v.url, v.title || '', v.t, 1, v.vid || 0, 0);
  await S.saveSnapshot(m, 0);
  if (encrypt) {
    await configure();
    if (migrate) await quiet(() => SC.migrateToEncrypted({ sanitizeUrl }));
  }
  for (const v of brave) H.add(v.url, v.t, v.title || '', v);
}
const run = (o = {}) => quiet(() => R.rescueFromBrave({ now: () => T0, locks, history: H, local, full: true, ...o }));
const log = async () => (await local.get(R.LOG_KEY))[R.LOG_KEY];
async function extKeys() {
  const L = await S.loadModel();
  const set = new Set();
  for (const v of L.model.visits) set.add(L.model.pages[v[1]].url + '\n' + Math.round(v[0]));
  return set;
}
// Visitas de Brave (anteriores a «hasta») que no están en la extensión (URL saneada, mismo ms).
async function missing(list = H.all(), until = T0 - R.RECENT_SKIP_MS) {
  const ext = await extKeys();
  return list.filter((v) => v.t < until && !ext.has(sanitizeUrl(v.url) + '\n' + Math.round(v.t)));
}
const allSealed = () => [...raw('journal').values()].every(codec.isSealedRecord);

// Todas las instancias del historial simulado apuntan aquí sus llamadas de borrado.
const allDeletes = [];
const _setup = setup;
async function setupR(o) { await _setup(o); H.deletes = allDeletes; }
const ago = (d) => T0 - d * DAY;
const UNTIL = T0 - R.RECENT_SKIP_MS;
const months = (r) => Object.fromEntries((r.months || []).map((m) => [m.month, m]));

// ═════════════════════ puras ═════════════════════
console.log('— Funciones puras —');
check('24 h: sin registro → toca; hace 1 h → no; hace 25 h → sí; force → sí', R.dueToRun(null, T0) && !R.dueToRun({ lastRunAt: T0 - 3600e3 }, T0) && R.dueToRun({ lastRunAt: T0 - 25 * 3600e3 }, T0) && R.dueToRun({ lastRunAt: T0 - 3600e3 }, T0, true));
check('24 h: la anterior se quedó a medias → se repite', R.dueToRun({ lastRunAt: T0 - 3 * 3600e3, runningSince: T0 - 3600e3 }, T0));
{
  const m = emptyModel();
  upsertVisit(m, 'https://x.test/', 'x', 1000.4, 1, 5, 0); upsertVisit(m, 'https://y.test/', 'y', 50000, 1, 0, 0);
  const idx = R.VisitIndex.fromModel(m);
  check('índice: con vid, exacta (ms redondeado)', idx.has('https://x.test/', 999.6, 9) && !idx.has('https://x.test/', 1300, 9));
  check('índice: sin vid, ±1 s y una sola vez (idempotente por id de Brave)', idx.has('https://y.test/', 50800, 1) && idx.has('https://y.test/', 50800, 1) && !idx.has('https://y.test/', 50300, 2) && !idx.has('https://y.test/', 51200, 3));
}
check('registro: cleanLog quita texto y campos desconocidos', (() => { const c = R.cleanLog({ lastCheckAt: 1, skippedReason: 'No se pudo leer https://x.test/', url: 'https://x.test/', months: [{ month: '2026-11', brave: 2, added: 'x' }, { month: 'https://x', brave: 1 }] }); return c.skippedReason === 'error' && !('url' in c) && c.months.length === 1 && c.months[0].added === 0 && !/x\.test/.test(JSON.stringify(c)); })());

// ═════════════════════ a. todo presente ═════════════════════
console.log('\n— a. Todo presente: no añade nada —');
const base = () => [
  { url: 'https://ejemplo.test/a', t: ago(40), title: 'A' },
  { url: 'https://ejemplo.test/a', t: ago(3) + 0.4, title: 'A' },
  { url: 'https://ejemplo.test/b', t: ago(1), title: 'B' },
  { url: 'https://ejemplo.test/c', t: ago(200), title: 'C' },
  { url: 'https://ejemplo.test/d', t: T0 - 2 * 3600e3, title: 'D' },
];
{
  const vs = base();
  await setupR({ ext: vs, brave: vs });
  const n0 = H.count(), j0 = raw('journal').size;
  const r = await run();
  check('a. ninguna añadida, todo contado como presente', r.ran && !r.code && r.added === 0 && r.brave === 5 && r.present === 5 && raw('journal').size === j0, JSON.stringify({ code: r.code, added: r.added, brave: r.brave }));
  check('a. Brave queda intacto', H.count() === n0 && allDeletes.length === 0);
  check('a. cada URL se pide a Brave una sola vez aunque salga en varias ventanas', H.getVisitsCalls === 4, `${H.getVisitsCalls} getVisits`);
  const L = await log();
  check('a. registro: fecha, recuentos y meses, sin nada del historial', L.lastCheckAt === T0 && L.lastFullAt === T0 && L.full === true && L.brave === 5 && L.added === 0 && L.months.length === 3 && !/https?:|ejemplo/.test(JSON.stringify(L)));
  check('a. texto de Seguridad', /Última comprobación: .*5 visitas en Brave: 5 ya estaban en tu historial y se han añadido 0/.test(R.rescueSummary(L)[0].text), R.rescueSummary(L)[0].text);
}

// ═════════════════════ b. faltan visitas ═════════════════════
console.log('\n— b. Faltan visitas: se añaden selladas y releídas; al repetir, ninguna —');
{
  const vs = base();
  const miss = [
    { url: 'https://hueco.test/sept-2025', t: new Date(2025, 8, 15, 10).getTime(), title: 'Sep', isLocal: false },
    { url: 'https://hueco.test/dic-2025', t: new Date(2025, 11, 2, 18).getTime(), title: 'Dic' },
    { url: 'https://ejemplo.test/a', t: ago(10) + 0.7, title: 'A', isLocal: false },
  ];
  await setupR({ ext: vs, brave: [...vs, ...miss] });
  const r = await run();
  const ext = await extKeys();
  check('b. se añaden exactamente las 3 que faltaban', r.added === 3 && miss.every((v) => ext.has(v.url + '\n' + Math.round(v.t))), `añadidas ${r.added}`);
  check('b. diario sellado y compactado', allSealed() && (await S.loadModel()).pending === 0);
  const M = months(r);
  check('b. por mes: añadidas y de otros dispositivos (isLocal)', M['2025-09'].added === 1 && M['2025-09'].addedRemote === 1 && M['2025-12'].added === 1 && M['2025-12'].addedRemote === 0 && r.addedRemote === 2 && M['2025-09'].brave === 1);
  const r2 = await run({ force: true });
  check('b. al repetir no añade nada (nada que ya esté)', r2.added === 0 && r2.brave === 8 && r2.present === 8, `añadidas ${r2.added}`);
  check('b. Brave intacto', H.count() === vs.length + miss.length && allDeletes.length === 0);
}
{
  // Sin isLocal en la API: la columna «de otros dispositivos» se omite.
  await setupR({ ext: [] });
  H.add('https://sin-islocal.test/', ago(5), 's');
  const orig = H.getVisits.bind(H);
  H.getVisits = async (q) => (await orig(q)).map(({ isLocal, ...v }) => v);
  const r = await run();
  check('b. sin isLocal: «de otros dispositivos» = desconocido (null)', r.added === 1 && r.addedRemote === null && r.months[0].addedRemote === null && (await log()).addedRemote === null);
}

// ═════════════════════ c. token ═════════════════════
console.log('\n— c. URL con token: se compara saneada —');
{
  const tokUrl = `https://login.test/callback?code=${TOK}&state=${TOK}x`, tokUrl2 = `https://login.test/reset/${TOK}`;
  await setupR({ ext: [{ url: tokUrl, t: ago(5) }], brave: [{ url: tokUrl, t: ago(5) }, { url: tokUrl2, t: ago(6) }] });
  const r = await run();
  let leaks = 0;
  for (const v of raw('journal').values()) if (JSON.stringify(await codec.openRecord(v)).includes(TOK)) leaks++;
  const L = await S.loadModel();
  check('c. la saneada cuenta como presente; solo se añade la otra, saneada', r.added === 1 && leaks === 0 && !L.model.pages.some((p) => p.url.includes(TOK)));
}

// ═════════════════════ visitas no visibles ═════════════════════
console.log('\n— I2b. Visitas no visibles: todas las de cada URL listada —');
{
  await setupR({ ext: [{ url: 'https://ejemplo.test/a', t: ago(40) }] });
  H.add('https://ejemplo.test/a', ago(40), 'A');
  H.add('https://x.test/p', ago(10), 'P');
  H.add('https://x.test/p', ago(50), '', { visible: false });
  H.add('https://x.test/p', ago(400), '', { visible: false });
  H.add('https://solo-redir.test/', ago(41), '', { visible: false });
  const r = await run();
  const miss = (await missing()).map((v) => v.url);
  check('I2b. se añaden las no visibles de una URL listada (en otras ventanas y años atrás)', r.added === 3 && miss.length === 1, `añadidas ${r.added}`);
  check('I2a. (documentado) solo queda fuera lo que la API no deja ver: una URL sin ninguna visita visible', miss[0] === 'https://solo-redir.test/');
}

// ═════════════════════ getVisits vacío / incoherente ═════════════════════
console.log('\n— I3. getVisits vacío o incoherente: «no comprobable», sin parar —');
{
  const u = 'https://rara.test/%E2%82%AC?a=1';
  await setupR({ ext: [] });
  for (const d of [10, 12, 14]) H.add(u, ago(d), 'R');
  H.add('https://nuevo.test/', ago(70), 'n');
  H.add('https://otro.test/', ago(11), 'o');
  const orig = H.getVisits.bind(H);
  H.getVisits = async (q) => { H.getVisitsCalls++; return q.url === u ? [] : orig(q); };
  const r = await run();
  const M = months(r);
  const ext = await extKeys();
  check('I3. sigue con lo demás y lo añade', !r.code && ext.has('https://nuevo.test/\n' + ago(70)) && ext.has('https://otro.test/\n' + ago(11)));
  check('I3. la URL cuenta como «no comprobable» (una vez) en su mes; se guarda al menos su última visita', r.unverifiable === 1 && M[R.monthKey(ago(10))].unverifiable === 1 && ext.has(u + '\n' + ago(10)));
  check('I3. registro y texto', (await log()).unverifiable === 1 && /no se pudo comprobar/.test(R.rescueSummary(await log())[0].text));
}
{
  const u = 'https://incoherente.test/';
  await setupR({ ext: [] });
  H.add(u, ago(5), 'I');
  const orig = H.getVisits.bind(H);
  H.getVisits = async (q) => (q.url === u ? [{ visitId: '999999', visitTime: ago(300), transition: 'link', referringVisitId: '0' }] : orig(q));
  const r = await run();
  check('I3b. visitas fuera de la ventana en la que search la lista: «no comprobable»', r.unverifiable === 1 && !r.code);
}

// ═════════════════════ ±1 s sin vid ═════════════════════
console.log('\n— M2. Tolerancia de ±1 s solo con visitas sin vid —');
{
  const tSec = Math.floor(ago(100) / 1000) * 1000;
  await setupR({ ext: [{ url: 'https://csv.test/a', t: tSec }, { url: 'https://csv.test/b', t: tSec }, { url: 'https://vid.test/c', t: tSec, vid: 77 }] });
  H.add('https://csv.test/a', tSec + 437, 'A');
  H.add('https://csv.test/b', tSec + 300, 'B'); H.add('https://csv.test/b', tSec + 800, 'B');
  H.add('https://vid.test/c', tSec + 400, 'C');
  const r = await run();
  const L = await S.loadModel();
  const n = (u) => L.model.visits.filter((v) => L.model.pages[v[1]].url === u).length;
  check('M2. importada en segundos + la misma en Brave en ms → no se duplica', n('https://csv.test/a') === 1);
  check('M2. dos de Brave en el mismo segundo y una importada → se añade la otra', n('https://csv.test/b') === 2);
  check('M2. con vid: exacta → se añade', n('https://vid.test/c') === 2 && r.added === 2, `añadidas ${r.added}`);
}

// ═════════════════════ condiciones ═════════════════════
console.log('\n— Condiciones: no añade nada y lo dice —');
async function blocked(name, prep, want) {
  const vs = base();
  await setupR({ ext: vs, brave: [...vs, { url: 'https://falta.test/', t: ago(5) }], ...(prep.setup || {}) });
  if (prep.after) await prep.after();
  const j0 = raw('journal').size, s0 = H.searches;
  const r = await run({ force: true });
  const L = await log();
  check(`${name}: no añade ni pregunta a Brave y apunta el código «${want}»`, r.code === want && raw('journal').size === j0 && H.searches === s0 && L?.skippedReason === want && /No se comprobó/.test(R.rescueSummary(L).map((x) => x.text).join(' ')), r.code);
}
await blocked('sin cifrado (none)', { setup: { encrypt: false } }, 'sin-cifrado');
await blocked('cifrado sin migrar', { setup: { migrate: false } }, 'sin-migrar');
await blocked('meta antigua (stale)', { after: async () => { const db = await S.openV3(); const m = await S.getMeta('crypto'); const v1 = { key: 'crypto', v: 1, credId: m.credId, prfSalt: m.prfSalt, wrapPrf: m.wrapPrf, kdf: m.kdf, wrapRec: m.wrapRec, jpub: m.jpub, jprivEnc: m.jprivEnc, check: m.check, createdAt: m.createdAt, migratedAt: m.migratedAt }; await new Promise((res) => { const tx = db.transaction('meta', 'readwrite'); tx.objectStore('meta').put(v1); tx.oncomplete = res; }); K._resetForTests(); } }, 'cifrado-no-ok');
await blocked('manipulada (tampered)', { after: async () => { const db = await S.openV3(); const m = await S.getMeta('crypto'); await new Promise((res) => { const tx = db.transaction('meta', 'readwrite'); tx.objectStore('meta').put({ ...m, v: 1 }); tx.oncomplete = res; }); K._resetForTests(); } }, 'cifrado-no-ok');
await blocked('configuración desaparecida (missing)', { after: async () => { const db = await S.openV3(); await new Promise((res) => { const tx = db.transaction('meta', 'readwrite'); tx.objectStore('meta').delete('crypto'); tx.oncomplete = res; }); K._resetForTests(); } }, 'cifrado-no-ok');
await blocked('bloqueado', { after: () => K.lock() }, 'bloqueado');
await blocked('visitas retenidas (ih.hold)', { after: () => local.set({ [K.HOLD_KEY]: { since: T0 - 3600e3, count: 2 } }) }, 'visitas-retenidas');
await blocked('errores de captura sin revisar', { after: () => local.set({ capture_errors: { count: 3, first_at: T0, last_at: T0, last_error: 'x' } }) }, 'errores-captura');
await blocked('huella de la clave pública borrada', { after: () => local.remove(K.PIN_KEY) }, 'clave-publica');
{
  const vs = base();
  await setupR({ ext: vs, brave: [...vs, { url: 'https://falta.test/', t: ago(5) }] });
  const junk = await C.eciesSeal(await K.journalPublicKey(), C.utf8('{}')); junk.d = C.randomBytes(40).buffer;
  const db = await S.openV3();
  await new Promise((res) => { const tx = db.transaction('journal', 'readwrite'); tx.objectStore('journal').add(junk); tx.oncomplete = res; });
  const j0 = raw('journal').size;
  const r = await run({ force: true });
  check('diario ilegible: no añade nada («diario-ilegible»)', r.code === 'diario-ilegible' && raw('journal').size === j0 && (await log()).skippedReason === 'diario-ilegible');
}

// ═════════════════════ fallos y concurrencia ═════════════════════
console.log('\n— Fallo al añadir a mitad, Brave que no contesta, dos pestañas —');
{
  const many = [];
  for (let i = 0; i < 1200; i++) many.push({ url: `https://muchas.test/p${i}`, t: ago(5) - i * 1000 });
  await setupR({ ext: [], brave: many });
  let calls = 0;
  const append = async (recs) => { if (++calls === 2) throw new Error('disco lleno (simulado) https://muchas.test/p1'); return S.appendJournalMany(recs); };
  const r = await run({ append });
  const first = raw('journal').size;
  const L = await log();
  check('fallo a mitad: se para con «anadir-error» (sin el texto del error); la primera tanda se queda, sellada', r.code === 'anadir-error' && L.skippedReason === 'anadir-error' && !/disco|muchas/.test(JSON.stringify(L)) && first >= R.FLUSH && first < 1200 && allSealed(), `${first} registros`);
  const r2 = await run({ force: true });
  check('al repetir: añade solo lo que faltaba', r2.added === 1200 - first && (await missing()).length === 0, `añadidas ${r2.added}`);
}
{
  await setupR({ ext: [] });
  H.add('https://secreto.test/ruta-privada?id=7', ago(3), 'Título privado');
  H.getVisits = async ({ url }) => { throw new Error('No se pudo leer ' + url); };
  const r = await run();
  check('Brave no contesta: «brave-error» y nada del historial en chrome.storage.local', r.code === 'brave-error' && !/secreto|privado/.test(JSON.stringify(await local.get(null))));
}
{
  await setupR({ ext: [], brave: [{ url: 'https://falta.test/', t: ago(5) }] });
  const [r1, r2] = await Promise.all([run({ force: true }), run({ force: true })]);
  check('dos a la vez: una comprueba y la otra dice que hay otra pestaña', [r1, r2].filter((r) => r.ran && !r.code).length === 1 && [r1, r2].some((r) => r.busy));
  check('dos a la vez: la que faltaba se añade una sola vez', (await S.loadModel()).model.visits.length === 1);
}

// ═════════════════════ cuándo ═════════════════════
console.log('\n— Una vez al día (últimos 9 días) y «Comprobar ahora» (todo) —');
{
  await setupR({ ext: [{ url: 'https://diaria.test/', t: ago(20) }] });
  H.add('https://vieja.test/', ago(100), 'vieja');                 // falta, antigua, sin visitas recientes
  H.add('https://reciente.test/', ago(3), 'reciente');             // falta, reciente
  H.add('https://diaria.test/', ago(20), 'd');                     // está
  H.add('https://diaria.test/', ago(2), 'd');                      // falta, reciente
  H.add('https://diaria.test/', ago(60), 'd');                     // falta, antigua, pero de una URL listada
  H.add('https://ahora.test/', T0 - 2 * 60e3, 'ahora');            // últimos 10 min: la guarda el service worker
  const r1 = await run({ full: false });
  const ext = await extKeys();
  check('diaria: últimos 9 días (y todas las visitas de esas URLs), no lo antiguo de otras', r1.added === 3 && ext.has('https://diaria.test/\n' + ago(60)) && !ext.has('https://vieja.test/\n' + ago(100)) && (await log()).full === false);
  check('diaria: no toca lo de los últimos 10 minutos', !ext.has('https://ahora.test/\n' + (T0 - 2 * 60e3)));
  const s1 = H.searches;
  const r2 = await run({ full: false, now: () => T0 + 3600e3 });
  check('una hora después, sola: no hace nada (ni pregunta a Brave)', !r2.ran && r2.recent && H.searches === s1);
  const r3 = await run({ full: true, force: true, now: () => T0 + 3600e3 });
  check('«Comprobar ahora»: todo lo que tiene Brave (y lo de hace 10 min ya entra)', r3.added === 2 && (await extKeys()).has('https://vieja.test/\n' + ago(100)) && (await log()).lastFullAt === T0 + 3600e3);
  const r4 = await run({ full: false, now: () => T0 + 26 * 3600e3 });
  check('25 h después, sola: sí, y ya no falta nada («0 añadidas»)', r4.ran && !r4.code && r4.added === 0);
  check('resumen: menciona la última completa', R.rescueSummary(await log()).some((x) => /Última comprobación completa/.test(x.text)));
}
{
  await setupR({ ext: [] });
  await local.set({ 'ih.purge': { skippedReason: 'error: No se pudo leer https://x.test/' }, 'ih.purgeOn': { on: true }, 'ih.purgeEnabled': true });
  await run();
  const all = await local.get(null);
  check('registro de la v0.11.0 (limpieza retirada): se borra', !('ih.purge' in all) && !('ih.purgeOn' in all) && !('ih.purgeEnabled' in all));
}

// ═════════════════════ años de historial ═════════════════════
console.log('\n— Retención «para siempre»: años de historial, hueco sin capturar, ventanas partidas —');
{
  const ext = [], brave = [];
  let k = 0;
  for (let t = new Date(2022, 0, 1).getTime(); t < T0 - DAY; t += 0.37 * DAY) {
    const v = { url: `https://anos.test/p${k % 400}`, t: t + (k % 7) * 0.25, title: 'p' + (k % 400) };
    brave.push(v);
    const gap = t >= new Date(2025, 8, 1).getTime() && t < new Date(2026, 0, 1).getTime();
    if (!gap && t >= new Date(2024, 0, 1).getTime()) ext.push(v);
    k++;
  }
  for (let i = 0; i < 300; i++) { const v = { url: `https://denso.test/${i}`, t: new Date(2026, 9, 10).getTime() + i * 60e3 }; brave.push(v); ext.push(v); }
  await setupR({ ext, brave });
  const inExt = new Set(ext);
  const expect = brave.filter((v) => !inExt.has(v)).length;
  const r = await run({ searchCap: 120 });
  check('años: añade exactamente las que faltaban (2022–2023 y el hueco sep–dic 2025)', r.added === expect && (await missing()).length === 0, `${fmt(r.added)} de ${fmt(expect)}`);
  check('años: recuento total = visitas de Brave', r.brave === brave.length && r.present + r.added === r.brave, `${fmt(r.brave)}`);
  check('años: muchas ventanas (la densa partida)', r.windows > 50);
}

// ═════════════════════ nunca se borra ═════════════════════
console.log('\n— Nunca se borra nada de Brave —');
check('ninguna prueba ha llamado a deleteRange, deleteUrl ni deleteAll', allDeletes.length === 0, JSON.stringify(allDeletes).slice(0, 200));
{
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = new URL('..', import.meta.url).pathname;
  const hits = [];
  const walk = (d) => { for (const n of readdirSync(d)) { if (['.git', 'tools', 'vendor', 'models', 'node_modules'].includes(n)) continue; const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.(m?js|html)$/.test(n) && /history\.(deleteRange|deleteUrl|deleteAll)|\.deleteRange\(|\.deleteUrl\(|\.deleteAll\(/.test(readFileSync(p, 'utf8'))) hits.push(p.slice(root.length)); } };
  walk(root);
  check('el código de la extensión no contiene ninguna llamada de borrado del historial de Brave', hits.length === 0, hits.join(', '));
}

// ═════════════════════ rendimiento ═════════════════════
{
  const N = Number(process.argv[2]) || 20000;
  console.log(`\n— Rendimiento: ${fmt(N)} direcciones en 4 años, 3 visitas cada una, 10 % que faltan —`);
  const ext = [], brave = [];
  const start = new Date(2022, 10, 1).getTime(), span = ago(1) - start;
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < 3; j++) {
      const v = { url: `https://rend.test/${i}/${j % 2}`, t: start + ((i * 7919 + j * 104729) % 1e6) / 1e6 * span + j, title: 'Página ' + i };
      brave.push(v);
      if ((i * 3 + j) % 10) ext.push(v);
    }
  }
  await setupR({ ext, brave });
  const mem0 = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  let peak = 0;
  const r = await run({ onProgress: () => { peak = Math.max(peak, process.memoryUsage().heapUsed); } });
  const ms = performance.now() - t0;
  check(`rendimiento: no falta nada (${fmt(brave.length)} visitas de Brave)`, !r.code && (await missing()).length === 0 && r.added === brave.length - ext.length, r.code || '');
  console.log(`   ${(ms / 1000).toFixed(1)} s en node · ${fmt(H.getVisitsCalls)} getVisits · ${fmt(H.searches)} search · ${r.windows} ventanas · ${fmt(r.added)} añadidas · memoria +${((peak - mem0) / 1048576).toFixed(0)} MB`);
}
check('(final) sigue sin ninguna llamada de borrado', allDeletes.length === 0);

console.log(`\n${fails ? fails + ' FALLOS' : 'Todo bien'}`);
process.exit(fails ? 1 : 0);
