// Prueba de la compactación del diario v3 (v3/store.js) fuera de Brave, con un IndexedDB falso en memoria.
// Uso: node tools/test-compact.mjs <exportacion.json>
// No imprime URLs ni títulos del historial: solo recuentos.
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildFromLegacy, serialize, deserialize, applyJournal } from '../v3/model.js';

import { FakeKeyRange, FakeFactory, FakeLocks, cmp } from './fake-idb.mjs';

globalThis.IDBKeyRange = FakeKeyRange;
const setLocks = (locks) => Object.defineProperty(globalThis, 'navigator', { value: locks ? { locks } : {}, configurable: true, writable: true });
let fake;
const freshDB = () => { fake = new FakeFactory(); globalThis.indexedDB = fake; };

// Cada «pestaña» es una instancia nueva del módulo (su propia conexión), sobre el mismo IndexedDB falso.
let inst = 0;
const storeURL = new URL('../v3/store.js', import.meta.url);
const tab = (url = storeURL) => import(url.href + '?tab=' + (++inst));

// ───────────────────────── Utilidades de la prueba ─────────────────────────
let fails = 0;
const check = (name, ok, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'OK ' : 'MAL'} ${name}${extra ? ' — ' + extra : ''}`); };
const fp = (m) => { const s = serialize(m); return JSON.stringify([s.pages, s.visitChunks.flat()]); };
const pageUrls = (m) => m.pages.map((p) => p.url);
const clone = (m) => deserialize(structuredClone(serialize(m)));

function snapshotOnly() {      // modelo de la instantánea guardada, sin aplicar el diario (lectura directa)
  const meta = fake.store('meta').data.get('snapshot');
  const ch = fake.store('chunks').data;
  return { meta, model: deserialize({ pages: JSON.parse(ch.get(meta.pagesChunk).data), visitChunks: meta.visitChunks.map((id) => JSON.parse(ch.get(id).data)), epochs: meta.epochs }) };
}
const journalKeys = () => [...fake.store('journal').data.keys()].sort(cmp);
const orphanChunks = () => { const meta = fake.store('meta').data.get('snapshot'); const keep = new Set(meta.chunks); return [...fake.store('chunks').data.keys()].filter((k) => !keep.has(k) && !String(k).startsWith('emb:')); };
function rawAppend(rec) {      // una visita que el service worker confirma «entre medias» (directa, sin esperar)
  const s = fake.store('journal'); const k = s.next++; s.data.set(k, structuredClone(rec)); return k;
}

// ───────────────────────── Datos ─────────────────────────
const file = process.argv[2] || fileURLToPath(new URL('../../export.json', import.meta.url));
const exp = JSON.parse(readFileSync(file, 'utf8'));
const entries = exp.entries || exp;
const SPLIT = entries.length - 800;
const base = entries.slice(0, SPLIT), extra = entries.slice(SPLIT);
const baseModel = () => buildFromLegacy(base);
console.log(`Exportación: ${entries.length} URLs; instantánea inicial con ${base.length}, diario con ${extra.length} URLs nuevas + visitas a páginas existentes.`);

const NOW = Date.now();
function journalRecords() {
  const recs = []; let vid = 9e9;
  for (const e of extra) for (const t of (e.visits && e.visits.length ? e.visits : [e.last_visit_time])) recs.push({ t, url: e.url, title: e.title || '', tr: 1, vid: vid++, ref: 0 });
  for (let i = 0; i < 300; i++) { const e = base[(i * 97) % base.length]; recs.push({ t: NOW - i * 60000, url: e.url, title: e.title || '', tr: 2, vid: vid++, ref: 0 }); }
  for (let i = 0; i < 100; i++) { const e = base[(i * 131) % base.length]; if (e.visits && e.visits.length) recs.push({ t: e.visits[0], url: e.url, title: e.title || '', tr: 1, vid: vid++, ref: 0 }); }   // ya estaban
  return recs;
}

async function setup(S, { records = journalRecords() } = {}) {
  freshDB();
  await S.saveSnapshot(baseModel(), 0);
  for (const r of records) await S.appendJournal(r);
  return records.length;
}

// ───────────────────────── 1. Compactación con una visita entre la lectura y el guardado ─────────────────────────
console.log('\n— 1. Compactar con el diario lleno y una visita que llega a mitad —');
{
  setLocks(null);
  const S = await tab();
  const n = await setup(S);
  const snap0 = snapshotOnly();
  const before = await S.loadModel();
  const beforeFp = fp(clone(before.model));
  check('el diario tiene los registros añadidos', before.pending === n, `${before.pending} pendientes`);
  const late = { t: NOW + 5000, url: 'https://ejemplo.test/llega-tarde', title: 'tarde', tr: 1, vid: 1, ref: 0 };
  let lateKey = null;
  fake.onTxCreate = (names, mode) => {   // justo cuando saveSnapshot abre su transacción: el diario ya se leyó
    if (mode === 'readwrite' && names.includes('chunks') && names.includes('journal') && lateKey === null) lateKey = rawAppend(late);
  };
  const r = await S.compactIfNeeded({ minRecords: 500 });
  fake.onTxCreate = null;
  console.log('   resumen:', JSON.stringify({ ...r, error: undefined }));
  check('compacta', r.compacted === true, r.reason);
  check('records = registros integrados', r.records === n, `${r.records} de ${n}`);
  const snap1 = snapshotOnly();
  check('la instantánea nueva = modelo de antes (mismas páginas en el mismo orden, mismas visitas)', fp(snap1.model) === beforeFp);
  check('las páginas antiguas conservan su posición', pageUrls(snap0.model).every((u, i) => snap1.model.pages[i].url === u));
  check('las páginas nuevas van al final', snap1.model.pages.length === snap0.model.pages.length + extra.filter((e, i, a) => a.findIndex((x) => x.url === e.url) === i && !snap0.model.index.has(e.url)).length);
  check('el diario solo conserva la visita que llegó a mitad', JSON.stringify(journalKeys()) === JSON.stringify([lateKey]) && lateKey > snap1.meta.journalUpTo, `diario=${journalKeys().length}, journalUpTo=${snap1.meta.journalUpTo}, clave tardía=${lateKey}`);
  check('sin bloques huérfanos', orphanChunks().length === 0);
  const after = await S.loadModel();
  const expected = clone(before.model); applyJournal(expected, [late]);
  check('loadModel después = antes + la visita tardía', fp(after.model) === fp(expected) && after.pending === 1);

  // ── 2. Idempotencia ──
  console.log('\n— 2. Idempotencia —');
  const gen = snapshotOnly().meta.gen;
  const r2 = await S.compactIfNeeded({ minRecords: 500 });
  check('segunda llamada no hace nada y lo dice', r2.compacted === false && snapshotOnly().meta.gen === gen, r2.reason);
  const r3 = await S.compactIfNeeded({ force: true });
  check('forzada integra la visita tardía', r3.compacted === true && r3.records === 1 && journalKeys().length === 0, r3.reason);
  const r4 = await S.compactIfNeeded({ force: true });
  check('con el diario vacío no hace nada', r4.compacted === false, r4.reason);
  const again = await S.loadModel();
  check('el modelo sigue siendo el mismo', fp(again.model) === fp(expected) && again.pending === 0);
  check('sin bloques huérfanos', orphanChunks().length === 0);

  // ── 3. Umbral por antigüedad ──
  console.log('\n— 3. Umbrales —');
  await S.appendJournal({ t: NOW - 3 * 86400000, url: base[5].url, title: base[5].title, tr: 1, vid: 2, ref: 0 });
  const r5 = await S.compactIfNeeded();
  check('1 registro de hace 3 días: no hace falta', r5.compacted === false, r5.reason);
  await S.appendJournal({ t: NOW, url: base[6].url, title: base[6].title, tr: 1, vid: 3, ref: 0 });
  const r6 = await S.compactIfNeeded({ maxAgeMs: 2 * 86400000 });
  check('con maxAgeMs = 2 días: compacta por antigüedad', r6.compacted === true && r6.records === 2, r6.reason);
}

// ───────────────────────── 4. Fallo a mitad de la transacción ─────────────────────────
console.log('\n— 4. Fallo a mitad del guardado —');
for (const [store, op] of [['chunks', 'put'], ['journal', 'delete'], ['meta', 'put']]) {
  setLocks(null);
  const S = await tab();
  await setup(S, { records: journalRecords().slice(0, 600) });
  const before = fake.dump();
  let seen = 0;
  fake.failOn = (s, o, tx) => tx.mode === 'readwrite' && tx.names.includes('chunks') && s === store && o === op && ++seen === 1;
  const r = await S.compactIfNeeded();
  fake.failOn = null;
  check(`fallo en ${store}.${op}: no compacta y lo dice`, r.compacted === false && /fallo simulado/.test(r.reason), r.reason);
  check(`fallo en ${store}.${op}: la base queda exactamente como estaba`, fake.dump() === before);
  const r2 = await S.compactIfNeeded();
  check(`fallo en ${store}.${op}: al reintentar, compacta`, r2.compacted === true && journalKeys().length === 0 && orphanChunks().length === 0);
}

// ───────────────────────── 5. Dos pestañas a la vez ─────────────────────────
console.log('\n— 5. Dos pestañas compactando a la vez —');
for (const withLocks of [true, false]) {
  setLocks(withLocks ? new FakeLocks() : null);
  const A = await tab(), B = await tab();
  await setup(A);
  const ref = fp(clone((await A.loadModel()).model));
  const [ra, rb] = await Promise.all([A.compactIfNeeded(), B.compactIfNeeded()]);
  const ok = [ra, rb].filter((r) => r.compacted).length;
  const other = ra.compacted ? rb : ra;
  console.log(`   ${withLocks ? 'con' : 'sin'} Web Locks: A → ${ra.compacted ? 'compacta' : ra.reason}; B → ${rb.compacted ? 'compacta' : rb.reason}`);
  check(`${withLocks ? 'con' : 'sin'} Web Locks: solo una compacta`, ok === 1);
  if (withLocks) check('la otra dice que hay otra pestaña compactando', /Otra pestana esta compactando/.test(other.reason));
  else check('la otra no rompe nada (conflicto detectado o ya no hacía falta)', /a la vez|Diario vacio|No hace falta/.test(other.reason));
  const after = await B.loadModel();
  check(`${withLocks ? 'con' : 'sin'} Web Locks: modelo intacto, diario vacío, sin huérfanos`, fp(after.model) === ref && journalKeys().length === 0 && orphanChunks().length === 0);
}
{
  // Conflicto forzado sin bloqueo: B guarda con una gen que ya no es la actual.
  setLocks(null);
  const A = await tab(), B = await tab();
  await setup(A, { records: journalRecords().slice(0, 50) });
  const stale = await B.loadModel();
  await A.compactIfNeeded({ force: true });
  const before = fake.dump();
  let code = null;
  try { await B.saveSnapshot(stale.model, stale.lastKey, { expectGen: stale.meta.gen }); } catch (e) { code = e.code; }
  check('saveSnapshot con una gen caducada aborta con IH3_CONFLICT y no toca nada', code === 'IH3_CONFLICT' && fake.dump() === before);
}

// ───────────────────────── 6. Dos guardados en el mismo milisegundo ─────────────────────────
console.log('\n— 6. Dos instantáneas en el mismo ms —');
{
  setLocks(null);
  const S = await tab();
  freshDB();
  const realNow = Date.now; Date.now = () => 1700000000000;
  try {
    await S.saveSnapshot(baseModel(), 0);
    await S.saveSnapshot(baseModel(), 0);
  } finally { Date.now = realNow; }
  let okLoad = true; let m = null;
  try { m = await S.loadModel(); } catch (e) { okLoad = false; }
  check('la segunda no borra los bloques de la primera (gen distinta)', okLoad && m.model && m.model.pages.length === base.length && orphanChunks().length === 0);
}

// ───────────────────────── 7. Registros corruptos o ilegibles ─────────────────────────
console.log('\n— 7. Registros del diario corruptos o ilegibles —');
{
  // Copia de v3 con un codec cuyo openRecord falla con los registros «sellados» mientras no se desbloquee (como en la F4).
  const dir = mkdtempSync(join(tmpdir(), 'ih3-test-'));
  mkdirSync(join(dir, 'v3'));
  const v3 = new URL('../v3/', import.meta.url);
  copyFileSync(fileURLToPath(new URL('store.js', v3)), join(dir, 'v3', 'store.js'));
  copyFileSync(fileURLToPath(new URL('model.js', v3)), join(dir, 'v3', 'model.js'));
  for (const f of ['i18n.js', 'i18n-en.js']) copyFileSync(fileURLToPath(new URL('../' + f, v3)), join(dir, f));
  writeFileSync(join(dir, 'v3', 'codec.js'), `export const CODEC = 'json-v1';
export async function encodeChunk(o) { return JSON.stringify(o); }
export async function decodeChunk(d) { return JSON.parse(d); }
export async function sealRecord(r) { return r; }
export async function openRecord(r) { if (r && r.sealed && !globalThis.__ih3Unlocked) throw new Error('bloqueado'); return r && r.sealed ? r.rec : r; }
// v0.10.1: resto de la interfaz del codec que usa store.js (aquí, sin cifrado configurado).
export const CHUNK_FORMAT = 'aesgcm-v1';
export const isSealedChunk = () => false;
export const isSealedRecord = (r) => !!(r && r.sealed);
export async function journalPolicy() { return { migrated: false, threshold: null, state: 'none' }; }
export async function getKeys() { return null; }
export async function getWriteKeys() { throw new Error('sin cifrado'); }
export async function cryptoState() { return { state: 'none' }; }
export function cryptoStateError() { return new Error('sin cifrado'); }
export async function sealQuarantine() { throw new Error('sin cifrado'); }
`);
  const origWarn = console.warn; console.warn = () => {};
  try {
    setLocks(null);
    const S = await tab(pathToFileURL(join(dir, 'v3', 'store.js')));
    const good = journalRecords().slice(0, 45);
    freshDB();
    await S.saveSnapshot(baseModel(), 0);
    for (const r of good.slice(0, 20)) await S.appendJournal(r);
    await S.appendJournal(null);                                     // basura sin datos
    await S.appendJournal('texto suelto');                           // basura sin datos
    const sealedVisit = { t: NOW - 1000, url: 'https://ejemplo.test/sellada', title: 's', tr: 1, vid: 7, ref: 0 };
    await S.appendJournal({ sealed: true, rec: sealedVisit });       // ilegible hasta desbloquear
    for (const r of good.slice(20)) await S.appendJournal(r);
    const all = journalKeys();

    const ld = await S.loadModel();
    // Regla única (auditoría 2026-11-21): se integra en orden de clave y solo hasta antes del primer
    // ilegible; lo posterior espera (así los índices de página coinciden con la caché y los vectores).
    const exp1 = baseModel(); applyJournal(exp1, good.slice(0, 20));
    check('loadModel no se rompe y aplica lo anterior al ilegible', fp(ld.model) === fp(exp1) && ld.heldBack === 25, `skipped=${ld.skipped}, invalid=${ld.invalid}, heldBack=${ld.heldBack}`);
    check('cuenta 1 ilegible y 2 sin datos', ld.skipped === 1 && ld.invalid === 2);
    const rj = await S.readJournal(0);
    check('readJournal devuelve solo lo anterior al ilegible', rj.length === 20 && rj.skipped === 1 && rj.heldBack === 25 && rj.upTo === all[21]);

    const r = await S.compactIfNeeded({ force: true });
    check('compacta solo hasta antes del ilegible', r.compacted === true && r.records === 22 && r.skipped === 1, r.reason);
    check('el ilegible y lo posterior siguen en el diario', JSON.stringify(journalKeys()) === JSON.stringify(all.slice(22)));
    const ld2 = await S.loadModel();
    check('el modelo no cambia tras compactar', fp(ld2.model) === fp(exp1));
    const r2 = await S.compactIfNeeded({ force: true });
    check('con el ilegible al principio no compacta (no lo borraría)', r2.compacted === false, r2.reason);

    globalThis.__ih3Unlocked = true;
    const r3 = await S.compactIfNeeded({ force: true });
    const exp2 = clone(exp1); applyJournal(exp2, [sealedVisit, ...good.slice(20)]);   // en orden de clave
    const ld3 = await S.loadModel();
    check('desbloqueado: lo integra todo y vacía el diario', r3.compacted === true && journalKeys().length === 0 && fp(ld3.model) === fp(exp2), r3.reason);
  } finally {
    console.warn = origWarn; delete globalThis.__ih3Unlocked;
    rmSync(dir, { recursive: true, force: true });
  }
}

// ───────────────────────── 8. Coste ─────────────────────────
console.log('\n— 8. Coste —');
{
  setLocks(null);
  const S = await tab();
  const n = await setup(S);
  let t = performance.now(); await S.loadModel(); const msBefore = performance.now() - t;
  const r = await S.compactIfNeeded();
  t = performance.now(); await S.loadModel(); const msAfter = performance.now() - t;
  console.log(`   ${n} registros pendientes: loadModel ${msBefore.toFixed(0)} ms → compactar ${r.ms} ms → loadModel ${msAfter.toFixed(0)} ms (IndexedDB falso; solo orientativo)`);
}

console.log(fails ? `\n${fails} comprobación(es) MAL` : '\nTodo OK');
process.exit(fails ? 1 : 0);
