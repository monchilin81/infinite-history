// Comprueba que las estadísticas calculadas desde la v3 (modelo -> v3/legacy-view.js) dan lo mismo que
// con las entradas de la base antigua. Uso: TZ=Europe/Madrid node tools/test-stats.mjs <export.json>
import { readFileSync } from 'node:fs';
import { buildFromLegacy, serialize, deserialize, emptyModel, upsertVisit } from '../v3/model.js';
import { modelToLegacyEntries } from '../v3/legacy-view.js';
import { computeStats, compareWindows, recentDiscoveries, visitTimes, yearOf } from '../stats-core.js';

const file = process.argv[2];
if (!file) { console.error('Uso: node tools/test-stats.mjs <export.json>'); process.exit(2); }
const data = JSON.parse(readFileSync(file, 'utf8'));
const entries = Array.isArray(data) ? data : data.entries;

let fails = 0;
const check = (name, ok, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'OK ' : 'MAL'} ${name}${extra ? ' — ' + extra : ''}`); };

// «Ahora» fijo: compareWindows y recentDiscoveries miran Date.now().
const NOW = Math.max(...entries.map(e => e.last_visit_time || 0)) + 3600e3;
Date.now = () => NOW;

// Huella de cada resultado (sin URLs en pantalla: solo se comparan).
const fpStats = (s) => JSON.stringify({
  totalUrls: s.totalUrls, totalVisits: s.totalVisits, minTs: s.minTs, maxTs: s.maxTs,
  topDomains: s.topDomains,
  topUrls: s.topUrls.map(u => [u.url, u.title, u.visit_count]),
  hour: s.hourBuckets, dow: s.dowBuckets,
  days: [...s.dayBuckets].sort((a, b) => a[0] - b[0]),
  domainUrlsTop: [...s.domainUrlsTop].map(([h, arr]) => [h, arr.map(u => [u.url, u.title, u.visit_count])]),
  win: s.win
});
const years = (list) => { const y = new Set(); for (const e of list) for (const t of visitTimes(e)) y.add(yearOf(t)); return [...y].sort(); };

function compareAll(label, a, b) {
  const ya = years(a), yb = years(b);
  check(`${label}: mismos años en el selector`, JSON.stringify(ya) === JSON.stringify(yb), ya.join(', '));
  for (const y of ['all', ...ya.map(String)]) {
    const sa = computeStats(a, y), sb = computeStats(b, y);
    const ok = fpStats(sa) === fpStats(sb)
      && JSON.stringify(compareWindows(a, y)) === JSON.stringify(compareWindows(b, y))
      && JSON.stringify(recentDiscoveries(a, y)) === JSON.stringify(recentDiscoveries(b, y));
    check(`${label}: periodo ${y} idéntico (cifras, top, mapa de calor, horas, comparación, descubrimientos)`, ok,
      `${sa.totalUrls.toLocaleString('es-ES')} URLs, ${sa.totalVisits.toLocaleString('es-ES')} visitas`);
  }
}

let t0 = performance.now();
const model = buildFromLegacy(entries);
const view = modelToLegacyEntries(model);
console.log(`   ${entries.length.toLocaleString('es-ES')} entradas -> modelo -> vista en ${(performance.now() - t0).toFixed(0)} ms`);
check('vista: una entrada por página, en el mismo orden', view.length === entries.length && view.every((v, i) => v.url === entries[i].url));
compareAll('buildFromLegacy', entries, view);

// Lo mismo tras serialize/deserialize (lo que hacen saveSnapshot/loadModel).
const loaded = deserialize(JSON.parse(JSON.stringify(serialize(buildFromLegacy(entries)))));
compareAll('tras guardar y cargar', entries, modelToLegacyEntries(loaded));

// La vista no modifica el modelo.
const before = JSON.stringify(serialize(buildFromLegacy(entries)));
const m2 = buildFromLegacy(entries); modelToLegacyEntries(m2);
check('la vista no modifica el modelo', JSON.stringify(serialize(m2)) === before);

// Casos sueltos: modelo vacío, nulo y páginas nuevas del diario (con tr/vid/ref).
check('modelo vacío / nulo -> sin entradas', modelToLegacyEntries(emptyModel()).length === 0 && modelToLegacyEntries(null).length === 0);
const m3 = emptyModel();
upsertVisit(m3, 'https://ejemplo.com/a', 'A', 2000, 1, 11, 0);
upsertVisit(m3, 'https://ejemplo.com/a', 'A', 1000, 2, 10, 0);
upsertVisit(m3, 'https://ejemplo.com/b', 'B', 1500, 1, 12, 11);
const v3 = modelToLegacyEntries(m3);
check('diario: visitas ordenadas, first/last/visit_count', JSON.stringify(v3) === JSON.stringify([
  { url: 'https://ejemplo.com/a', title: 'A', first_seen: 1000, last_visit_time: 2000, visit_count: 2, visits: [1000, 2000] },
  { url: 'https://ejemplo.com/b', title: 'B', first_seen: 1500, last_visit_time: 1500, visit_count: 1, visits: [1500] }]));

console.log(fails ? `\n${fails} FALLO(S)` : '\nTodo bien');
process.exit(fails ? 1 : 0);
