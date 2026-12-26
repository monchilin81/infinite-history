import { $t, LOC } from './i18n.js';
import { loadEmbedder, embed, MODEL, DIMS } from './semantic/embed.js';
import { docInput, queryInput } from './semantic/text.js';
import { loadIndex, saveIndex, setVector, scoreAll, PER_CHUNK } from './semantic/vectors.js';
import { loadModel } from './v3/store.js';
import { buildSearchIndex, parseQuery, search } from './search/engine.js';
import { ensureUnlocked } from './sec/lock-ui.js';

const logEl = document.getElementById('log');
const fmt = (n) => Number(n).toLocaleString(LOC);
function line(kind, msg) {
  const d = document.createElement('div');
  const dot = document.createElement('span'); dot.className = kind; d.appendChild(dot);
  d.appendChild(document.createTextNode(msg)); logEl.appendChild(d); return d;
}
function thinking(msg) {
  const d = document.createElement('div');
  d.innerHTML = '<span class="dots"><span></span><span></span><span></span></span>';
  const t = document.createElement('span'); t.textContent = msg; d.appendChild(t);
  logEl.appendChild(d);
  return { set: (m) => { t.textContent = m; }, done: () => d.remove() };
}
const ids = ['load', 'test', 'build', 'go'];
const busy = (b) => ids.forEach(id => { document.getElementById(id).disabled = b; });
async function run(fn) { busy(true); try { await fn(); } catch (e) { line('ko', 'ERROR: ' + (e && e.message ? e.message : e)); console.error(e); } busy(false); }

document.getElementById('load').onclick = () => run(async () => {
  logEl.textContent = '';
  const th = thinking($t('Cargando EmbeddingGemma (unos 200 MB)…'));
  const r = await loadEmbedder();
  th.done();
  line('ok', $t`Modelo cargado en ${(r.loadMs / 1000).toFixed(1)} s · motor: ${r.device === 'webgpu' ? 'GPU (WebGPU)' : 'CPU (WASM)'}`);
});

document.getElementById('test').onclick = () => run(async () => {
  logEl.textContent = '';
  const th = thinking($t('Calculando…'));
  const q = $t('reservar un aula en la universidad');
  const docs = [
    { title: $t('Booking - Reserva de espacios'), url: 'https://reservas.ejemplo.com/espacios/' },
    { title: $t('Receta de tortilla de patatas'), url: 'https://www.recetasderechupete.com/tortilla-de-patatas/' },
    { title: 'Netflix', url: 'https://www.netflix.com/browse' },
    { title: $t('Formulario de solicitud de salas'), url: 'https://forms.office.com/e/abc' },
    { title: $t('Precio del Bitcoin hoy'), url: 'https://coinmarketcap.com/currencies/bitcoin/' },
  ];
  const t0 = performance.now();
  const [qv, ...dv] = await embed([queryInput(q), ...docs.map(docInput)]);
  th.done();
  const sc = dv.map((v, i) => { let s = 0; for (let k = 0; k < DIMS; k++) s += v[k] * qv[k]; return { d: docs[i], s: s / 16129 }; })
    .sort((a, b) => b.s - a.s);
  line('info', $t`Consulta: «${q}» (${Math.round(performance.now() - t0)} ms)`);
  sc.forEach((x, i) => line(i < 2 ? 'ok' : 'info', `${x.s.toFixed(3)}  ${x.d.title}`));
  line('info', $t('Si arriba salen las dos de reservar espacios/salas, el modelo entiende el significado.'));
});

let cache = null;
async function getData() {
  if (cache) return cache;
  await ensureUnlocked();            // con el cifrado activado, nada se lee hasta desbloquear
  const { model } = await loadModel();
  if (!model) throw new Error($t('No hay datos v3. Abre verify.html y pulsa «Construir v3».'));
  const idx = await loadIndex(model.pages);
  const sidx = buildSearchIndex(model);
  cache = { model, idx, sidx };
  return cache;
}

document.getElementById('build').onclick = () => run(async () => {
  logEl.textContent = '';
  const th = thinking($t('Preparando…'));
  await loadEmbedder();
  const { model, idx } = await getData();
  const total = model.pages.length;
  let from = idx.count, lastSaved = idx.count;
  if (from >= total) { th.done(); line('ok', $t`El índice ya está completo: ${fmt(total)} páginas.`); return; }
  const BATCH = 32, t0 = performance.now();
  for (let i = from; i < total; i += BATCH) {
    const pages = model.pages.slice(i, Math.min(total, i + BATCH));
    const vecs = await embed(pages.map(docInput));
    vecs.forEach((v, k) => setVector(idx, i + k, v));
    const done = i + pages.length - from;
    const rate = done / ((performance.now() - t0) / 1000);
    const eta = Math.round((total - i - pages.length) / rate);
    th.set($t`Indexando ${fmt(i + pages.length)} / ${fmt(total)} páginas · ${rate.toFixed(0)}/s · quedan ~${Math.floor(eta / 60)} min ${eta % 60} s`);
    if (idx.count - lastSaved >= PER_CHUNK) { await saveIndex(idx, lastSaved, model.pages); lastSaved = idx.count; }
  }
  await saveIndex(idx, lastSaved, model.pages);
  th.done();
  line('ok', $t`Índice completo: ${fmt(idx.count)} páginas en ${((performance.now() - t0) / 60000).toFixed(1)} min. Se guarda en la base v3 (bloques emb:*).`);
});

// Paso 4: motor híbrido (palabras + fechas al instante; luego se refina con el significado).
const decoder = document.createElement('textarea');
function display(p) {
  if (p.title && p.title.trim()) { decoder.innerHTML = p.title; return decoder.value; }
  try { const u = new URL(p.url); let path = u.pathname; try { path = decodeURIComponent(path); } catch {} return (u.hostname.replace(/^www\./, '') + path).replace(/\/$/, '').slice(0, 90); }
  catch { return p.url.slice(0, 90); }
}
const fmtD = (t) => (t ? new Date(t).toLocaleDateString(LOC, { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const TAG = { 'palabras': $t('PALABRAS   '), 'ambos': $t('AMBOS      '), 'parte + significado': $t('PARTE + SIG'), 'significado': $t('SIGNIFICADO'), 'parte': $t('PARTE      '), 'fecha': $t('FECHA      ') };

function render(model, q, r, header) {
  logEl.textContent = '';
  if (q.dates.chips.length) line('info', $t('Filtros: ') + q.dates.chips.map((c) => `[${c.text} → ${c.label}]`).join('  '));
  line('info', header);
  if (!r.results.length) { line('ko', $t('Sin resultados.')); return; }
  for (const g of r.results) {
    const p = model.pages[g.i];
    const extra = [g.members.length > 1 ? '×' + g.members.length : '', g.why !== 'fecha' ? $t('punt ') + g.score.toFixed(2) : '', g.sem !== null && g.sem !== undefined ? $t('sig ') + g.sem.toFixed(2) : '', g.kw ? $t('pal ') + Math.round(g.kw.cov * 100) + $t('% · peso ') + g.kw.c.toFixed(2) : ''].filter(Boolean).join(' · ');
    const d = line(g.why === 'significado' ? 'info' : 'ok', `${TAG[g.why] || g.why}  ${fmtD(g.last).padEnd(12)} ${display(p)}${extra ? '   (' + extra + ')' : ''}`);
    d.title = p.url;
  }
}

async function runSearch() {
  const raw = document.getElementById('q').value.trim();
  if (!raw) return;
  const { model, idx, sidx } = await getData();
  const q = parseQuery(raw);
  const r1 = search(sidx, q, { limit: 20 });
  render(model, q, r1, $t`${r1.total} resultados por palabras/fechas en ${r1.ms} ms` + (q.semanticText && idx.count ? $t(' · pensando por significado…') : ''));
  if (!q.semanticText || !idx.count) return;
  const th = thinking($t`Pensando «${q.semanticText}»…`);
  const t0 = performance.now();
  const [qv] = await embed([queryInput(q.semanticText)]);
  const sem = scoreAll(idx, qv);
  const r2 = search(sidx, q, { sem, limit: 20 });
  th.done();
  render(model, q, r2, $t`${r2.total} resultados (palabras + significado) en ${Math.round(performance.now() - t0)} ms · texto para el modelo: «${q.semanticText}»`);
}

document.getElementById('go').onclick = () => run(runSearch);
document.getElementById('q').addEventListener('keydown', (e) => { if (e.key === 'Enter') run(runSearch); });
