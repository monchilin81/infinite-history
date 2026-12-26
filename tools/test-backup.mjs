// Prueba de las copias (v3/backup.js) fuera de Brave: solo la parte pura, sin IndexedDB.
// Uso: node tools/test-backup.mjs <exportacion-antigua-v1.json>
import { readFileSync } from 'node:fs';
import { buildFromLegacy, emptyModel, upsertVisit, serialize, deserialize } from '../v3/model.js';
import { makeBackup, backupToJSON, parseBackupText, normalizeBackup, mergeBackup, backupFileName, BackupError } from '../v3/backup.js';
import { sanitizeUrl } from '../v3/sanitize.js';
import { compareLegacy } from '../v3/legacy-check.js';

const file = process.argv[2];
if (!file) { console.error('Uso: node tools/test-backup.mjs <export.json>'); process.exit(2); }
const v1text = readFileSync(file, 'utf8');
const v1 = JSON.parse(v1text);
const NOW = Date.UTC(2026, 10, 21, 18, 0);
const OPT = { now: NOW };

let fails = 0;
const check = (name, ok, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'OK ' : 'MAL'} ${name}${extra ? ' — ' + extra : ''}`); };
const fmt = (n) => n.toLocaleString('es-ES');

// Huella completa del modelo (páginas en orden + visitas en orden + epochs).
const fp = (m) => JSON.stringify([m.pages.map(p => [p.url, p.title, Number.isFinite(p.first) ? p.first : 0, p.last, p.n]), m.visits, m.epochs || []]);
const pagesFp = (m) => JSON.stringify(m.pages.map(p => [p.url, p.title, Number.isFinite(p.first) ? p.first : 0, p.last, p.n]));
const visitsSorted = (m) => JSON.stringify(m.visits.map(v => [...v]).sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4]));
// Desde la v0.10.1 (M6) la importación sanea las direcciones y, si dos quedan iguales, conserva las dos páginas
// (como la migración): el índice url -> página apunta a la PRIMERA de cada dirección.
const indexOk = (m) => { const first = new Map(); m.pages.forEach((p, i) => { if (!first.has(p.url)) first.set(p.url, i); }); return m.index.size === first.size && [...first].every(([u, i]) => m.index.get(u) === i); };
const clone = (m) => deserialize(JSON.parse(JSON.stringify(serialize(m))));
// Lo que debe dar importar la v1 en vacío: buildFromLegacy con las direcciones saneadas (mismo orden y páginas).
const sanitizedLegacy = (entries) => { const m = buildFromLegacy(entries); for (const p of m.pages) p.url = sanitizeUrl(p.url); return clone(m); };

console.log(`Archivo v1: ${fmt(v1.entries.length)} entradas`);

// 1) v1 -> modelo vacío = buildFromLegacy
let t0 = performance.now();
const ref = sanitizedLegacy(v1.entries);
const m1 = emptyModel();
const r1 = mergeBackup(m1, v1, OPT);
console.log(`   importar v1: ${(performance.now() - t0).toFixed(0)} ms · ${fmt(r1.pagesAdded)} páginas, ${fmt(r1.visitsAdded)} visitas`);
check('v1 en vacío: mismas páginas (orden, título, first, last, n) que buildFromLegacy con las URL saneadas', pagesFp(m1) === pagesFp(ref), `${fmt(m1.pages.length)} vs ${fmt(ref.pages.length)}`);
check('v1 en vacío: mismas visitas (y en el mismo orden) que buildFromLegacy', JSON.stringify(m1.visits) === JSON.stringify(ref.visits), `${fmt(m1.visits.length)} vs ${fmt(ref.visits.length)}`);
const dupPages = ref.pages.length - new Set(ref.pages.map((p) => p.url)).size;
check('v1 en vacío: URLs saneadas y las que quedan iguales se conservan como páginas aparte', m1.pages.length === buildFromLegacy(v1.entries).pages.length && r1.pagesAdded === m1.pages.length && m1.pages.every((p) => sanitizeUrl(p.url) === p.url), `${fmt(dupPages)} repetidas tras sanear`);
check('v1 en vacío: se conservan las visitas repetidas (mismo instante)', m1.visits.length === v1.entries.reduce((s, e) => s + e.visits.length, 0));
check('v1 en vacío: índice url -> página coherente', indexOk(m1));

// 2) exportar v3 -> importar en vacío = idéntico (pasando por texto, como el archivo real)
const b = makeBackup(ref, { now: NOW, appVersion: '0.8.1' });
const text = backupToJSON(b);
check('exportar: JSON válido y con una fila por línea', (() => { try { JSON.parse(text); return true; } catch { return false; } })() && text.split('\n').length > b.pages.length + b.visits.length, `${(text.length / 1e6).toFixed(1)} MB`);
check('exportar: no modifica el modelo', fp(ref) === fp(sanitizedLegacy(v1.entries)));
check('exportar: cabecera', b.format === 'infinite-history' && b.version === 3 && b.counts.pages === ref.pages.length && b.counts.visits === ref.visits.length && b.exported_at === '2026-11-21T18:00:00.000Z');
t0 = performance.now();
const m2 = emptyModel();
const r2 = mergeBackup(m2, parseBackupText(text), OPT);
console.log(`   importar v3: ${(performance.now() - t0).toFixed(0)} ms`);
check('v3 exportada -> importada en vacío: idéntica', fp(m2) === fp(ref) && indexOk(m2), `${fmt(r2.pagesAdded)} páginas, ${fmt(r2.visitsAdded)} visitas`);
check('v3 -> serialize/deserialize (lo que hace saveSnapshot/loadModel): idéntica', fp(clone(m2)) === fp(ref));

// 2b) con tr/vid/ref reales: copia de un modelo «vivo»
const live = clone(ref);
const tail = live.pages.slice(-50);
let vid = 9_000_000_000;
tail.forEach((p, k) => upsertVisit(live, p.url, p.title, NOW - 3600000 + k * 1000, 1 + (k % 9), ++vid, k % 3 ? vid - 1 : 0));
upsertVisit(live, 'https://ejemplo.invalid/nueva', 'Nueva', NOW - 60000, 2, ++vid, 0);
live.epochs = [{ from: NOW - 86400000, note: 'prueba' }];
const m2b = emptyModel();
mergeBackup(m2b, parseBackupText(backupToJSON(makeBackup(live, OPT))), OPT);
const liveSorted = clone(live);    // serialize ordena las visitas
check('v3 con tr/vid/ref/epochs: ida y vuelta idéntica', fp(m2b) === fp(liveSorted));

// 3) idempotente
const before3 = fp(m2);
const r3 = mergeBackup(m2, parseBackupText(text), OPT);
const r3b = mergeBackup(m1, v1, OPT);
check('importar dos veces la v3: nada nuevo y modelo igual', r3.pagesAdded === 0 && r3.visitsAdded === 0 && r3.completed === 0 && fp(m2) === before3, JSON.stringify(r3));
check('importar dos veces la v1: nada nuevo y modelo igual', r3b.pagesAdded === 0 && r3b.visitsAdded === 0 && fp(m1) === fp(ref));
const r3c = mergeBackup(m2b, parseBackupText(backupToJSON(makeBackup(live, OPT))), OPT);
check('importar dos veces la v3 con vid: nada nuevo', r3c.visitsAdded === 0 && r3c.completed === 0 && fp(m2b) === fp(liveSorted));
const r3d = mergeBackup(m2b, v1, OPT);
check('importar la v1 sobre un modelo que ya la contiene (con vid): nada nuevo', r3d.visitsAdded === 0 && r3d.pagesAdded === 0 && fp(m2b) === fp(liveSorted), JSON.stringify(r3d));

// 4) modelo con páginas previas: no cambian sus índices ni se pierde nada
// (con direcciones ya saneadas, como las guarda la extensión desde la F4; y solo con entradas cuya dirección
// saneada no se repite, para poder contar exactamente las coincidencias)
const S = sanitizeUrl;
const sCount = new Map(); for (const e of v1.entries) sCount.set(S(e.url), (sCount.get(S(e.url)) || 0) + 1);
const uniq = (e) => sCount.get(S(e.url)) === 1;
const prev = emptyModel();
upsertVisit(prev, 'https://solo-local.invalid/a', 'Solo en la base A', NOW - 5000, 1, 111, 0);
upsertVisit(prev, 'https://solo-local.invalid/b', '', NOW - 4000, 2, 112, 111);
const half = v1.entries.slice(Math.floor(v1.entries.length / 2)).filter(uniq);   // la segunda mitad, para que se mezclen órdenes
const hm = buildFromLegacy(half);
let fromHalf = 0;   // visitas que de verdad entran (upsertVisit une las del mismo ms aunque traigan otro vid)
for (const v of hm.visits.slice(0, 2000)) { const p = hm.pages[v[1]]; if (upsertVisit(prev, S(p.url), 'Título local', v[0], 1, ++vid, 0)) fromHalf++; }
// una visita «legacy» de la base, sin vid, que la copia trae con vid -> debe completarse
const someV1 = v1.entries.slice(0, 50).filter(uniq)[3];
upsertVisit(prev, S(someV1.url), '', someV1.visits[0]);
const prevPages = prev.pages.map(p => ({ ...p }));
const prevVisits = prev.visits.map(v => v.join(','));
const r4 = mergeBackup(prev, v1, OPT);
check('páginas previas: mismos índices, URL y título (no se pisa)', prevPages.every((p, i) => prev.pages[i].url === p.url && (p.title ? prev.pages[i].title === p.title : true)));
const iV1 = prev.index.get(S(someV1.url));
check('páginas previas: título vacío rellenado desde la copia; el resto, igual', prevPages[iV1].title === '' && prev.pages[iV1].title === (someV1.title || '') && prev.pages[1].title === '');
check('páginas previas: las nuevas van al final', prev.pages.length === prevPages.length + r4.pagesAdded && indexOk(prev));
check('páginas previas: ninguna visita previa perdida y sus vid/tr intactos', (() => {
  const all = new Map(); for (const v of prev.visits) { const s = v.join(','); all.set(s, (all.get(s) || 0) + 1); }
  return prevVisits.every(s => { const n = all.get(s) || 0; all.set(s, n - 1); return n > 0; });
})());
const cmp4 = compareLegacy(v1.entries, prev, sanitizeUrl);
check('páginas previas: todas las visitas de la v1 están (multiconjunto, por dirección saneada)', cmp4.ok, `${fmt(r4.pagesAdded)} páginas y ${fmt(r4.visitsAdded)} visitas añadidas, ${fmt(r4.skipped)} ya estaban · ${JSON.stringify({ u: cmp4.missingUrls, t: cmp4.missingTs, n: cmp4.lowN })}`);
const want4 = prevVisits.length + buildFromLegacy(v1.entries).visits.length - fromHalf - 1;
check('páginas previas: total de visitas = previas + v1 − coincidentes', prev.visits.length === want4, `${fmt(prev.visits.length)} vs ${fmt(want4)}`);
const fp4 = fp(prev);
check('páginas previas: reimportar no cambia nada', mergeBackup(prev, v1, OPT).visitsAdded === 0 && fp(prev) === fp4);
// la copia trae vid para una visita que la base tenía sin vid -> se completa, no se duplica
const comp = emptyModel();
upsertVisit(comp, 'https://x.invalid/', 'X', NOW - 10000);
const r4b = mergeBackup(comp, { format: 'infinite-history', version: 3, pages: [['https://x.invalid/', 'X', 0, NOW - 10000, 1]], visits: [[NOW - 10000, 0, 2, 777, 0]], epochs: [] }, OPT);
check('completa tr/vid de una visita existente sin duplicarla', comp.visits.length === 1 && comp.visits[0][2] === 2 && comp.visits[0][3] === 777 && r4b.completed === 1 && r4b.visitsAdded === 0);
// mismo ms pero vid distinto -> son dos visitas
const r4c = mergeBackup(comp, { format: 'infinite-history', version: 3, pages: [['https://x.invalid/', 'X', 0, 0, 1]], visits: [[NOW - 10000, 0, 1, 778, 0]] }, OPT);
check('mismo instante con otro vid: visita nueva', comp.visits.length === 2 && r4c.visitsAdded === 1 && comp.pages[0].n === 2);

// 5) archivos corruptos: se rechazan sin tocar el modelo
const base5 = clone(ref);
const f5 = fp(base5);
const good = JSON.parse(text);
const mut = (fn) => { const d = JSON.parse(text); fn(d); return d; };
const bad = {
  'texto que no es JSON': () => parseBackupText(text.slice(0, text.length / 2)),
  'archivo vacío': () => parseBackupText('  '),
  'otro formato': { format: 'otra-cosa', version: 3, pages: [], visits: [] },
  'versión futura': mut(d => { d.version = 4; }),
  'versión 2': mut(d => { d.version = 2; }),
  'sin pages': mut(d => { delete d.pages; }),
  'counts no cuadra (cortado)': mut(d => { d.visits.pop(); }),
  'URL numérica': mut(d => { d.pages[5][0] = 12345; }),
  'título no texto': mut(d => { d.pages[7][1] = { x: 1 }; }),
  'fecha en texto': mut(d => { d.visits[10][0] = '2025-01-01'; }),
  'fecha NaN (null)': mut(d => { d.visits[11][0] = null; }),
  'fecha del futuro': mut(d => { d.visits[d.visits.length - 1][0] = NOW + 30 * 86400000; }),
  'fecha de 1970': mut(d => { d.visits[12][0] = 1000; }),
  'página fuera de rango': mut(d => { d.visits[13][1] = d.pages.length; }),
  'vid negativo': mut(d => { d.visits[14][3] = -5; }),
  'n negativo': mut(d => { d.pages[8][4] = -1; }),
  'objeto sin nada': {},
  'una lista': [],
  'v1 con URL nula': { ...v1, entries: [...v1.entries.slice(0, 100), { url: null, visits: [NOW] }] },
  'v1 con fecha imposible': { ...v1, entries: [...v1.entries.slice(0, 100), { url: 'https://x.invalid/', visits: [NOW - 1000, 'ayer'] }] },
  'v1 con visits no lista': { ...v1, entries: [{ url: 'https://x.invalid/', visits: 5 }] },
};
for (const [name, d] of Object.entries(bad)) {
  let err = null;
  try { if (typeof d === 'function') d(); else mergeBackup(base5, d, OPT); } catch (e) { err = e; }
  check(`rechaza ${name}`, err instanceof BackupError && fp(base5) === f5, err ? err.message : 'no lanzó');
}
{
  // URL repetida (desde la F4 puede pasar al sanear direcciones): se acepta y, como en la migración, se conserva
  // como página aparte (la segunda aparición va a una página nueva al final); reimportar no añade nada.
  const d = mut(d => { d.pages[6][0] = d.pages[5][0]; });
  const m = clone(ref); const before = m.pages.length, vBefore = m.visits.length;
  let e = null; try { mergeBackup(m, d, OPT); } catch (x) { e = x; }
  const again = e ? null : mergeBackup(m, d, OPT);
  check('acepta URL repetida (F4): se conserva aparte, sin perder visitas, y reimportar no añade nada', !e && m.pages.length === before + 1 && m.pages[before].url === d.pages[5][0] && m.visits.length >= vBefore && again.pagesAdded === 0 && again.visitsAdded === 0, e ? e.message : '');
}
{
  // M6: al importar se quitan los secretos de las URL (v1 y v3); el orden y las visitas no cambian.
  const T = 'q8ZfK2mN7xR4tB9wLp3VcY6hJd1sGa5E';
  const f1 = { version: 1, entries: [
    { url: `https://app.ejemplo.invalid/reset-password?token=${T}`, title: 'Reset', visits: [NOW - 3000] },
    { url: `https://app.ejemplo.invalid/reset-password?token=${T.split('').reverse().join('')}`, title: 'Reset 2', visits: [NOW - 2000, NOW - 2000] },
    { url: 'https://app.ejemplo.invalid/normal', title: 'Normal', visits: [NOW - 1000] }] };
  const m = emptyModel();
  const r = mergeBackup(m, f1, OPT);
  check('importar v1: URLs sin el token, las dos páginas que quedan iguales se conservan y no se pierde ninguna visita',
    m.pages.length === 3 && m.pages.every((p) => !p.url.includes(T) && !p.url.includes('token=')) && m.pages[0].url === m.pages[1].url && m.visits.length === 4 && r.visitsAdded === 4);
  const r2 = mergeBackup(m, f1, OPT);
  check('importar v1 saneada dos veces: nada nuevo', r2.pagesAdded === 0 && r2.visitsAdded === 0);
  const f3 = { format: 'infinite-history', version: 3, pages: [[`https://x.invalid/cb?code=${T}&state=${T}`, 'X', 0, NOW - 500, 1]], visits: [[NOW - 500, 0, 1, 5, 0]] };
  const m3 = emptyModel(); mergeBackup(m3, f3, OPT);
  check('importar v3: URL saneada', m3.pages.length === 1 && m3.pages[0].url === 'https://x.invalid/cb');
}
check('el archivo bueno sigue siendo aceptado tras los rechazos', normalizeBackup(good, OPT).pages.length === ref.pages.length);
check('nombre de archivo', /^infinite-history-\d{4}-\d{2}-\d{2}\.json$/.test(backupFileName(new Date(2026, 10, 21))) && backupFileName(new Date(2026, 0, 5)) === 'infinite-history-2026-01-05.json');

console.log(fails ? `\n${fails} prueba(s) MAL` : '\nTodo OK');
process.exit(fails ? 1 : 0);
