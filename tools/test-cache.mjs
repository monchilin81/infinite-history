// Prueba de la caché del índice de búsqueda (search/cache.js) fuera de Brave.
// Construye el índice, lo guarda y lo vuelve a leer (pasando por el codec) y comprueba que search() da
// exactamente lo mismo. Luego aplica un diario inventado (visitas nuevas, repetidas, páginas nuevas,
// títulos cambiados) encima de la caché y lo compara con reconstruir el índice desde el modelo al día.
// Uso: TZ=Europe/Madrid node tools/test-cache.mjs <exportacion.json>
import { readFileSync } from 'node:fs';
import { buildFromLegacy, serialize, deserialize, applyJournal } from '../v3/model.js';
import { buildSearchIndex, parseQuery, search } from '../search/engine.js';
import { serializeIndex, deserializeIndex, applyJournalToIndex } from '../search/cache.js';
import { encodeChunk, decodeChunk } from '../v3/codec.js';

const NOW = new Date(2026, 10, 21, 16, 0).getTime();
const DAY = 86400000;
const file = process.argv[2];
if (!file) { console.log('Uso: node tools/test-cache.mjs <exportacion.json>'); process.exit(2); }
let fails = 0;
const check = (name, ok, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'OK ' : 'MAL'} ${name}${extra ? ' — ' + extra : ''}`); };
const ms = (t) => `${(performance.now() - t).toFixed(0)} ms`;

// Guarda y lee como en IndexedDB: cada parte por el codec.
async function roundTrip(idx) {
  let t = performance.now();
  const parts = serializeIndex(idx);
  const enc = [];
  for (const p of parts) enc.push(await encodeChunk(p));
  const tSave = ms(t), size = enc.reduce((a, s) => a + s.length, 0);
  t = performance.now();
  const dec = [];
  for (const s of enc) dec.push(await decodeChunk(s));
  const out = deserializeIndex(dec, NOW);
  return { idx: out, tSave, tLoad: ms(t), size };
}

// Diferencias entre dos índices (todo lo que usa search()).
function sameIndex(a, b) {
  const errs = [];
  const arr = (name, x, y) => {
    if (x.length !== y.length) { errs.push(`${name}: longitud ${x.length} ≠ ${y.length}`); return; }
    for (let i = 0; i < x.length; i++) if (!Object.is(x[i], y[i])) { errs.push(`${name}[${i}]: ${String(x[i]).slice(0, 60)} ≠ ${String(y[i]).slice(0, 60)}`); return; }
  };
  if (a.N !== b.N) errs.push(`N ${a.N} ≠ ${b.N}`);
  for (const k of ['vocab', 'vstem', 'hay', 'hayN', 'host', 'gkey', 'untitled', 'isSearch', 'off', 'times', 'frec']) arr(k, a[k], b[k]);
  if (a.postings.length !== b.postings.length) errs.push('postings: longitud');
  else for (let k = 0; k < a.postings.length; k++) { const n = errs.length; arr(`postings[${a.vocab[k]}]`, a.postings[k], b.postings[k]); if (errs.length > n) break; }
  for (const f of ['url', 'title', 'last', 'n']) arr(`pages.${f}`, a.pages.map((p) => p[f]), b.pages.map((p) => p[f]));
  return errs;
}

const QUERIES = ['reservas aulas', 'reserva aulas biblioteca', 'reservs aulas', 'booking', '"reserva de aulas"', 'receta',
  'netflix -browse', 'site:wikipedia.org historia', 'volcan, terremoto', 'ayer', 'en marzo recetas', 'los domingos por la noche',
  'el verano pasado vuelos', '+aula reservas, salas', 'google, youtube -music', 'site:github.com', '', 'hace 2 semanas',
  'python "lista"', 'zarzaparrilla cohete', 'ejemplo 2026', 'quasarzeta'];
// Notas de significado inventadas (deterministas), para probar también la mezcla con significado.
const fakeSem = (N, seed) => { const s = new Float32Array(N); let x = seed; for (let i = 0; i < N; i++) { x = (x * 1103515245 + 12345) >>> 0; s[i] = (x % 1000) / 1600; } return s; };

function sameSearch(a, b, label) {
  let bad = 0;
  for (const s of QUERIES) {
    for (const withSem of [false, true]) {
      const q = parseQuery(s, NOW);
      const opt = { limit: 60, sem: withSem && q.semanticText ? fakeSem(Math.max(a.N, b.N), s.length + 7) : null };
      const strip = (r) => JSON.stringify({ total: r.total, semantic: r.semantic, results: r.results });
      const ra = search(a, q, opt), rb = search(b, q, opt);
      if (strip(ra) !== strip(rb)) { bad++; console.log(`   distinto: «${s}»${withSem ? ' (con significado)' : ''}`); }
    }
  }
  check(`${label}: search() igual en ${QUERIES.length} consultas × (palabras, palabras + significado)`, bad === 0);
}

// ---------- 1. Ida y vuelta ----------
let t = performance.now();
const m0 = buildFromLegacy(JSON.parse(readFileSync(file, 'utf8')).entries);
console.log(`Modelo: ${m0.pages.length} páginas, ${m0.visits.length} visitas (${ms(t)}).`);
t = performance.now();
const idx0 = buildSearchIndex(m0, NOW);
console.log(`buildSearchIndex: ${ms(t)}`);
const rt = await roundTrip(idx0);
console.log(`Caché: ${(rt.size / 1e6).toFixed(1)} M caracteres · guardar (serializar + codec) ${rt.tSave} · leer (codec + deserializar) ${rt.tLoad}`);
let errs = sameIndex(idx0, rt.idx);
check('ida y vuelta: índice idéntico', !errs.length, errs.slice(0, 3).join('; '));
sameSearch(idx0, rt.idx, 'ida y vuelta');

// ---------- 2. Diario encima de la caché ----------
let seed = 42;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const N0 = m0.pages.length;
const anyPage = () => Math.floor(rnd() * N0);
const recs = [];
let t1 = NOW - 3 * DAY;
const next = () => (t1 += Math.floor(rnd() * 600000) + 0.25 * Math.floor(rnd() * 4));
// Visitas nuevas a páginas que ya estaban (con el mismo título, sin título o con hora repetida).
for (let k = 0; k < 300; k++) { const p = m0.pages[anyPage()]; recs.push({ t: next(), url: p.url, title: rnd() < 0.5 ? p.title : '', tr: 1 }); }
for (let k = 0; k < 40; k++) { const v = pick(m0.visits); const p = m0.pages[v[1]]; recs.push({ t: v[0] + (rnd() < 0.5 ? 0 : 0.3), url: p.url, title: p.title, tr: 2 }); }
// Títulos cambiados: también en las primeras páginas (fijan el orden de muchas palabras), con palabras
// nuevas, quitando palabras (que pueden desaparecer del vocabulario) y cambiando la clave de grupo.
const retitled = [0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 1000, 5000, N0 - 1];
for (let k = 0; k < 15; k++) retitled.push(anyPage());
retitled.forEach((i, k) => {
  const p = m0.pages[i];
  const title = k % 4 === 0 ? `(${k}) ${p.title}` : k % 4 === 1 ? 'Quasarzeta panel ' + k : k % 4 === 2 ? (p.title || '').split(' ').slice(0, 1).join(' ') + ' x' : m0.pages[anyPage()].title || 'Zarzaparrilla';
  recs.push({ t: next(), url: p.url, title, tr: 1 });
});
// Una página cambia de título dos veces y vuelve al original (no cuenta como cambio).
recs.push({ t: next(), url: m0.pages[7].url, title: 'Temporal zarzaparrilla', tr: 1 });
recs.push({ t: next(), url: m0.pages[7].url, title: m0.pages[7].title, tr: 1 });
// Páginas nuevas (con y sin título, búsquedas, repetidas, una que luego cambia de título).
const NEW = ['https://www.google.com/search?q=cohete+zarzaparrilla+ejemplo', 'https://example.org/quasarzeta/informe-2026',
  'https://nuevo.ejemplo.com/reservas/aulas?sala=Laboratorio%20Uno', 'https://www.youtube.com/results?search_query=guitarra+acustica',
  'https://docs.quasarzeta.dev/', 'https://github.com/quasarzeta/motor'];
NEW.forEach((url, k) => {
  recs.push({ t: next(), url, title: k % 3 === 0 ? '' : `Página nueva ${k} quasarzeta`, tr: 1 });
  if (k % 2) recs.push({ t: next(), url, title: '', tr: 1 });
});
recs.push({ t: next(), url: NEW[1], title: 'Informe cohete definitivo', tr: 1 });
// Basura que el modelo ignora.
recs.push({ t: NaN, url: 'https://x.org/', title: 'x' }, { t: next(), url: '', title: 'vacía' });

const mFull = deserialize(serialize(m0));
const addedModel = applyJournal(mFull, recs);
t = performance.now();
const idxFull = buildSearchIndex(mFull, NOW);
console.log(`\nDiario de prueba: ${recs.length} registros (${addedModel} visitas nuevas en el modelo). Índice desde cero: ${ms(t)}`);

const c1 = (await roundTrip(idx0)).idx;
t = performance.now();
const st = applyJournalToIndex(c1, recs, NOW);
console.log(`Aplicado sobre la caché en ${ms(t)}: ${st.added} visitas nuevas, ${st.newPages} páginas nuevas, ${st.retitled} títulos cambiados.`);
check('visitas nuevas = las del modelo', st.added === addedModel, `${st.added} vs ${addedModel}`);
errs = sameIndex(idxFull, c1);
check('diario de una vez: índice idéntico a reconstruirlo', !errs.length, errs.slice(0, 3).join('; '));
sameSearch(idxFull, c1, 'diario de una vez');

// En dos aperturas (con guardado en medio), como pasa de verdad.
const c2 = (await roundTrip(idx0)).idx;
const half = Math.floor(recs.length / 2);
applyJournalToIndex(c2, recs.slice(0, half), NOW);
const c3 = (await roundTrip(c2)).idx;
applyJournalToIndex(c3, recs.slice(half), NOW);
errs = sameIndex(idxFull, c3);
check('diario en dos veces con guardado en medio: índice idéntico', !errs.length, errs.slice(0, 3).join('; '));
sameSearch(idxFull, c3, 'diario en dos veces');

// Pocas visitas (lo normal al abrir la ventana): cuánto tarda.
const c4 = (await roundTrip(idx0)).idx;
t = performance.now();
applyJournalToIndex(c4, recs.slice(0, 20), NOW);
console.log(`\n20 registros sobre la caché: ${ms(t)}`);

console.log(`\n${fails} fallos.`);
process.exit(fails ? 1 : 0);
