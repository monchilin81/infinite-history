// Prueba del motor de búsqueda fuera de Brave (solo palabras y fechas; el significado necesita la GPU de Brave).
// Uso: TZ=Europe/Madrid node tools/test-search.mjs <exportacion.json>
import { readFileSync } from 'node:fs';
import { buildFromLegacy } from '../v3/model.js';
import { buildSearchIndex, parseQuery, search } from '../search/engine.js';
import { parseDates, formatRange } from '../search/dates.js';

const NOW = new Date(2026, 10, 21, 16, 0).getTime();   // sábado 21 nov 2026, 16:00
let fails = 0;
const check = (name, got, want) => { const ok = got === want; if (!ok) fails++; console.log(`${ok ? 'OK ' : 'MAL'} ${name}: ${got}${ok ? '' : `  (esperaba ${want})`}`); };

console.log('— Fechas (hoy = sábado 21 nov 2026) —');
const D = (s) => { const d = parseDates(s, NOW); return d.chips.map((c) => `[${c.text} → ${c.label}]`).join(' ') + (d.weekdays ? ` wd=${[...d.weekdays]}` : '') + (d.hours ? ` h=${d.hours}` : '') + ` | resto «${d.rest}»`; };
check('ayer', D('ayer'), '[ayer → 20 nov 2026] | resto «»');
check('hoy reservas', D('reservas de hoy'), '[hoy → 21 nov 2026] | resto «reservas de»');
check('en marzo', D('becas en marzo'), '[en marzo → marzo 2026] | resto «becas»');
check('en diciembre (aún no) → 2025', D('en diciembre'), '[en diciembre → diciembre 2025] | resto «»');
check('mayo clinic (no es fecha)', D('mayo clinic'), ' | resto «mayo clinic»');
check('marzo 2025', D('marzo 2025'), '[marzo 2025 → marzo 2025] | resto «»');
check('15 de marzo', D('el 15 de marzo'), '[el 15 de marzo → 15 mar 2026] | resto «»');
check('20/10/2026', D('20/10/2026'), '[20/10/2026 → 20 oct 2026] | resto «»');
check('hace 2 semanas', D('hace 2 semanas'), '[hace 2 semanas → 4 nov – 10 nov 2026] | resto «»');
check('hace tres meses', D('hace tres meses'), '[hace tres meses → 6 ago – 5 sep 2026] | resto «»');
check('últimos 10 días', D('los últimos 10 días'), '[los últimos 10 días → 12 nov – 21 nov 2026] | resto «»');
check('la semana pasada', D('la semana pasada'), '[la semana pasada → 9 nov – 15 nov 2026] | resto «»');
check('el mes pasado', D('el mes pasado'), '[el mes pasado → octubre 2026] | resto «»');
check('el año pasado', D('el año pasado'), '[el año pasado → 2025] | resto «»');
check('en 2025', D('apuntes en 2025'), '[en 2025 → 2025] | resto «apuntes»');
check('becas 2026-27 (no es fecha)', D('becas 2026-27'), ' | resto «becas 2026-27»');
check('el verano pasado', D('el verano pasado'), '[el verano pasado → 1 jun – 31 ago 2026] | resto «»');
check('cursos de verano (no es fecha)', D('cursos de verano'), ' | resto «cursos de verano»');
check('en invierno', D('en invierno'), '[en invierno → 1 dic 2025 – 28 feb 2026] | resto «»');
check('entre marzo y mayo de 2025', D('entre marzo y mayo de 2025'), '[entre marzo y mayo de 2025 → 1 mar – 31 may 2025] | resto «»');
check('desde 2025', D('desde 2025'), '[desde 2025 → desde el 1 ene 2025] | resto «»');
check('antes de junio', D('antes de junio'), '[antes de junio → hasta el 31 may 2026] | resto «»');
check('el lunes', D('el lunes'), '[el lunes → 16 nov 2026] | resto «»');
check('los lunes por la noche', D('los lunes por la noche'), '[los lunes → lunes] [por la noche → 21:00 – 3:00] wd=1 h=21,3 | resto «»');
check('fines de semana', D('fin de semana'), '[fin de semana → fines de semana] wd=0,6 | resto «»');
check('entre semana', D('entre semana'), '[entre semana → de lunes a viernes] wd=1,2,3,4,5 | resto «»');
check('"en marzo" entre comillas', D('"en marzo"'), ' | resto «"en marzo"»');

console.log('\n— Consultas —');
const q = (s) => parseQuery(s, NOW);
const pq = q('+aula reservas, salas "reserva de" -netflix site:ejemplo.es ayer');
check('grupos', JSON.stringify(pq.groups), '[["aula","reservas"],["salas"]]');
check('obligatorias', JSON.stringify(pq.required), '["aula"]');
check('frase/excluir/site', JSON.stringify([pq.phrases, pq.excludes, pq.sites]), '[["reserva de"],["netflix"],["ejemplo.es"]]');
check('texto para el modelo', pq.semanticText, 'aula reservas, salas reserva de');

const file = process.argv[2];
if (!file) { console.log(`\n${fails} fallos. (Sin exportación: no pruebo con datos reales.)`); process.exit(fails ? 1 : 0); }
const t0 = Date.now();
const model = buildFromLegacy(JSON.parse(readFileSync(file, 'utf8')).entries);
const idx = buildSearchIndex(model, NOW);
console.log(`\nModelo: ${model.pages.length} páginas, ${model.visits.length} visitas (${Date.now() - t0} ms). Índice de búsqueda: ${idx.vocab.length} palabras distintas, ${idx.buildMs} ms.`);
const fmtT = (t) => t ? new Date(t).toLocaleDateString('es-ES') : '';
for (const s of ['reservas aulas', 'reserva aulas biblioteca', 'reservs aulas', 'booking', '"reserva de aulas"', 'receta', 'netflix -browse', 'site:wikipedia.org historia', 'volcan, terremoto', 'ayer', 'en marzo recetas', 'los domingos por la noche', 'el verano pasado vuelos']) {
  const r = search(idx, q(s), { limit: 6 });
  const chips = q(s).dates.chips.map((c) => `[${c.label}]`).join(' ');
  console.log(`\n«${s}» ${chips} → ${r.total} resultados en ${r.ms} ms`);
  for (const g of r.results) {
    const p = model.pages[g.i];
    console.log(`  ${g.why.padEnd(16)} ${String(g.members.length > 1 ? '×' + g.members.length : '').padEnd(4)} ${fmtT(g.last).padEnd(10)} ${(p.title || p.url).slice(0, 90)}`);
  }
}
console.log(`\n${fails} fallos en las comprobaciones.`);
