// ui/app.js — buscador (ventana flotante y página completa). Modo en <body data-mode="popup|page">.
import { $t, LOC, dayText } from '../i18n.js';
import { compactInBackground, loadData, loadFullModel, parseQuery, search, semanticScores, indexNewPages, loadVectors, pageDetails } from './core.js';
import { HELP } from '../search/engine.js';
import { ensureUnlocked } from '../sec/lock-ui.js';

const MODE = document.body.dataset.mode;
const PAGE = 30;
const $ = (s) => document.querySelector(s);
const input = $('#q'), list = $('#results'), chipsEl = $('#chips'), statusEl = $('#status'), helpEl = $('#help'), moreBtn = $('#more');

// Si nos abrió el atajo, el icono vuelve a abrir la página completa.
if (MODE === 'popup' && chrome.action && chrome.action.setPopup) chrome.action.setPopup({ popup: '' }).catch(() => {});

// ---------- utilidades de presentación ----------
const decoder = document.createElement('textarea');
const decode = (s) => { decoder.innerHTML = s; return decoder.value; };
function label(p) {
  if (p.title && p.title.trim()) return decode(p.title.trim());
  try {
    const u = new URL(p.url); let path = u.pathname;
    try { path = decodeURIComponent(path); } catch { /* tal cual */ }
    return (u.hostname.replace(/^www\./, '') + path).replace(/\/$/, '');
  } catch { return p.url; }
}
const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
const favicon = (url) => chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(url)}&size=32`);
function when(t, withTime = false) {
  if (!t) return '';
  const d = new Date(t), now = new Date();
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400000);
  if (diff === 0) return $t`hoy ${hm}`;
  if (diff === 1) return $t`ayer ${hm}`;
  const base = dayText(d, d.getFullYear() !== now.getFullYear());
  return withTime ? `${base}, ${hm}` : base;
}
const WHY = { palabras: $t('Contiene tus palabras'), ambos: $t('Tus palabras y su significado'), 'parte + significado': $t('Parte de tus palabras y su significado'),
  significado: $t('Por significado'), parte: $t('Parte de tus palabras'), fecha: $t('Por fecha') };
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }

// ---------- estado ----------
let data = null, current = { q: null, res: null, sem: null }, limit = PAGE, sel = 0, seq = 0, semTimer = 0;

function setStatus(text, thinking = false) {
  statusEl.textContent = '';
  if (thinking) { const d = el('span', 'dots'); d.append(el('span'), el('span'), el('span')); statusEl.append(d); }
  statusEl.append(document.createTextNode(text));
}

// ---------- búsqueda ----------
function runSearch() {
  if (!data) return;
  const raw = input.value;
  const q = parseQuery(raw);
  const my = ++seq;
  const sem = current.sem && current.sem.text === q.semanticText ? current.sem.scores : null;
  const res = search(data.sidx, q, { sem, limit });
  current = { q, res, sem: current.sem };
  render();
  const needSem = q.semanticText && q.semanticText.replace(/[^\p{L}\p{N}]/gu, '').length >= 3 && !sem;
  clearTimeout(semTimer);
  if (!needSem) { summary(); return; }
  setStatus($t`${res.total.toLocaleString(LOC)} por palabras · pensando…`, true);
  semTimer = setTimeout(async () => {
    try {
      const scores = await semanticScores(q.semanticText);
      if (my !== seq) return;
      if (!scores) { summary(); offerSemantic(); return; }
      current.sem = { text: q.semanticText, scores };
      current.res = search(data.sidx, q, { sem: scores, limit });
      render(); summary();
    } catch (e) {
      if (my === seq) summary($t('No pude usar el modelo: ') + (e && e.message ? e.message : e));
      console.error('[Infinite History]', e);
    }
  }, 250);
}

// Sin índice de significado (opcional): se busca por palabras y se ofrece activarlo.
function offerSemantic() {
  const b = el('button', 'fold', $t('Activar búsqueda por significado'));
  b.onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('modelo.html') });
  statusEl.append(document.createTextNode(' · '), b);
}

function summary(extra) {
  const r = current.res; if (!r) return;
  const n = r.total.toLocaleString(LOC);
  const what = current.q && (current.q.hasText || current.q.semanticText) ? (r.semantic ? $t('por palabras y significado') : $t('por palabras')) : $t('recientes');
  setStatus(extra || (r.total === 1 ? $t`${n} resultado ${what} · ${r.ms} ms` : $t`${n} resultados ${what} · ${r.ms} ms`));
}

// ---------- pintado ----------
function renderChips(q) {
  chipsEl.textContent = '';
  for (const c of q.dates.chips) {
    const chip = el('span', 'chip');
    chip.append(el('span', 'chip-text', c.label || c.text));
    chip.title = $t`Entendido como fecha: «${c.text}». Quítalo para buscarlo como texto.`;
    const x = el('button', 'chip-x', '×'); x.setAttribute('aria-label', $t('Quitar filtro'));
    x.onclick = () => {
      const v = input.value;
      input.value = v.slice(0, c.start) + `"${c.text}"` + v.slice(c.end);   // entre comillas = texto, no fecha
      limit = PAGE; runSearch(); input.focus();
    };
    chip.append(x); chipsEl.append(chip);
  }
  chipsEl.hidden = !q.dates.chips.length;
}

function render() {
  const { q, res } = current;
  renderChips(q);
  list.textContent = '';
  const { pages } = data;
  if (!res.results.length) {
    const empty = el('li', 'empty', q.hasText || q.semanticText || q.dates.active ? $t('Nada por aquí. Prueba a describirlo con otras palabras o quita algún filtro.') : $t('Tu historial está vacío.'));
    list.append(empty); moreBtn.hidden = true; return;
  }
  res.results.forEach((g, k) => {
    const p = pages[g.i];
    const li = el('li', 'result'); li.dataset.k = k;
    li.setAttribute('role', 'option');
    const row = el('div', 'row');
    const icon = el('img', 'fav'); icon.src = favicon(p.url); icon.alt = ''; icon.loading = 'lazy';
    const body = el('div', 'body');
    const title = el('div', 'title', label(p));
    const meta = el('div', 'meta');
    const why = el('span', `why why-${g.why.replace(/[^a-z]+/g, '-')}`); why.title = WHY[g.why] || g.why;
    meta.append(why, el('span', 'host', hostOf(p.url)), el('span', 'sep', '·'), el('span', 'date', when(g.last)));
    if (g.sessions > 1) meta.append(el('span', 'sep', '·'), el('span', 'count', $t`${g.sessions} sesiones`));
    body.append(title, meta);
    const exp = el('button', 'expand', '›'); exp.title = $t('Detalles (→)'); exp.setAttribute('aria-label', $t('Detalles'));
    exp.onclick = (e) => { e.stopPropagation(); toggleDetails(li, g); };
    row.append(icon, body, exp);
    li.append(row);
    li.title = p.url;
    li.onclick = (e) => openUrl(p.url, e.metaKey || e.ctrlKey);
    li.onmousemove = () => select(k, false);
    list.append(li);
  });
  moreBtn.hidden = res.total <= res.results.length;
  select(Math.min(sel, res.results.length - 1), false);
}

// Los detalles necesitan el modelo completo (visitas con su origen): se carga la primera vez que hace falta.
async function toggleDetails(li, g) {
  const open = li.querySelector('.details');
  if (open) { open.remove(); li.classList.remove('open'); return; }
  if (li.dataset.loading) return;
  li.dataset.loading = '1';
  let model;
  try { ({ model } = await loadFullModel()); } catch (e) {
    setStatus($t('No pude cargar los detalles: ') + (e && e.message ? e.message : e));
    console.error('[Infinite History]', e);
    return;
  } finally { delete li.dataset.loading; }
  if (!li.isConnected || li.querySelector('.details')) return;
  li.classList.add('open');
  const d = pageDetails(model, g.members);
  const box = el('dl', 'details');
  box.onclick = (e) => e.stopPropagation();
  const row = (name, ...items) => {
    if (!items.length) return;
    box.append(el('dt', '', name));
    const dd = el('dd'); items.forEach((x) => dd.append(x)); box.append(dd);
  };
  const line = (main, time) => { const w = el('div', 'dline'); w.append(main); if (time) w.append(el('span', 'time', time)); return w; };
  const p = model.pages[g.i];
  row($t('Dirección'), line(el('span', 'url', decodeURIsafe(d.variants[0] ? d.variants[0].url : p.url))));
  if (d.arrived) {
    let main;
    if (d.arrived.kind === 'search') main = el('span', '', $t`Buscaste «${d.arrived.text}» (${hostOf(d.arrived.url)})`);
    else if (d.arrived.kind === 'page') { main = el('span'); main.append($t('Desde '), link(decode(d.arrived.text), d.arrived.url)); }
    else main = el('span', '', d.arrived.text);
    row($t('Cómo llegaste'), line(main, when(d.arrived.t, true)));
  }
  const pages = (arr) => arr.map((x) => { const pg = model.pages[x.page]; return line(link(label(pg), pg.url), hm(x.t)); });
  row($t('Justo antes'), ...pages(d.before));
  row($t('Justo después'), ...pages(d.after));
  if (d.variants.length > 1) {
    const btn = el('button', 'fold', $t`${d.variants.length} variantes ▸`);
    const wrap = el('div', 'folded'); wrap.hidden = true;
    d.variants.slice(0, 12).forEach((v) => wrap.append(line(link(decodeURIsafe(v.url).replace(/^https?:\/\/(www\.)?/, ''), v.url))));
    btn.onclick = () => { wrap.hidden = !wrap.hidden; btn.textContent = $t`${d.variants.length} variantes ${wrap.hidden ? '▸' : '▾'}`; };
    row($t('Variantes'), btn, wrap);
  }
  const dayLine = (x) => line(el('span', '', `${when(x.day).replace(/ \d+:\d\d$/, '')}${x.n > 1 ? ' · ' + (hm(x.last) === hm(x.first) ? hm(x.first) : hm(x.first) + '–' + hm(x.last)) : ' · ' + hm(x.first)}`), x.n > 1 ? `${x.n}` : '');
  const shown = d.days.slice(0, 5).map(dayLine);
  if (d.days.length > 5) {
    const rest = el('div', 'folded'); rest.hidden = true; d.days.slice(5).forEach((x) => rest.append(dayLine(x)));
    const btn = el('button', 'fold', $t`ver los ${d.days.length} días ▸`);
    btn.onclick = () => { rest.hidden = !rest.hidden; btn.textContent = rest.hidden ? $t`ver los ${d.days.length} días ▸` : $t('ver menos ▾'); };
    shown.push(rest, btn);
  }
  row($t`Visitas (${d.total})`, ...shown);
  li.append(box);
  const sc = li.closest('.results');
  const tall = sc && sc.clientHeight && li.offsetHeight > sc.clientHeight;
  li.scrollIntoView({ block: tall ? 'start' : 'nearest', behavior: 'smooth' });
}
const hm = (t) => { const d = new Date(t); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
function decodeURIsafe(u) { try { return decodeURI(u); } catch { return u; } }
function link(text, url, hint) {
  if (!SAFE.test(url)) { const sp = el('span', 'lnk-off', text); sp.title = url; if (hint) sp.append(el('span', 'hint', hint)); return sp; }
  const a = el('a', 'lnk', text); a.href = url; a.title = url;
  a.onclick = (e) => { e.preventDefault(); openUrl(url, e.metaKey || e.ctrlKey); };
  if (hint) { const w = el('span', 'hint', hint); a.append(w); }
  return a;
}

function select(k, scroll = true) {
  const items = list.querySelectorAll('.result');
  if (!items.length) return;
  sel = Math.max(0, Math.min(items.length - 1, k));
  items.forEach((x, i) => x.classList.toggle('sel', i === sel));
  if (scroll) items[sel].scrollIntoView({ block: 'nearest' });
}

// Solo se abren direcciones web normales: un historial importado y manipulado podría traer data:, file:,
// javascript: o chrome: con un título creíble (p. ej. una página falsa de inicio de sesión).
const SAFE = /^https?:\/\//i;
async function openUrl(url, background = false) {
  if (!SAFE.test(url)) { setStatus($t('Por seguridad, solo se abren direcciones http/https. Esta es: ') + url.slice(0, 80)); return; }
  await chrome.tabs.create({ url, active: !background });
  if (MODE === 'popup' && !background) window.close();
}

// ---------- ayuda ----------
function buildHelp() {
  helpEl.textContent = '';
  helpEl.append(el('h3', '', $t('Cómo buscar')));
  const t = el('dl');
  for (const [ex, txt] of HELP) { t.append(el('dt', '', ex), el('dd', '', txt)); }
  helpEl.append(t);
  helpEl.append(el('p', 'tip', $t('Puedes describir lo que buscas con tus palabras («la web donde reservaba aulas»). Teclas: ↑ ↓ moverte · Enter abrir · ⌘Enter en segundo plano · → detalles · Esc cerrar.')));
}
$('#helpBtn').onclick = () => { if (!helpEl.childElementCount) buildHelp(); helpEl.hidden = !helpEl.hidden; };

// ---------- eventos ----------
let typing = 0;
input.addEventListener('input', () => { limit = PAGE; sel = 0; clearTimeout(typing); typing = setTimeout(runSearch, 90); });
input.addEventListener('keydown', (e) => {
  const items = list.querySelectorAll('.result');
  if (e.key === 'ArrowDown') { e.preventDefault(); select(sel + 1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); select(sel - 1); }
  else if (e.key === 'Enter' && items[sel]) { e.preventDefault(); const g = current.res.results[sel]; openUrl(data.pages[g.i].url, e.metaKey || e.ctrlKey); }
  else if (e.key === 'ArrowRight' && items[sel] && input.selectionStart === input.value.length) { e.preventDefault(); toggleDetails(items[sel], current.res.results[sel]); }
  else if (e.key === 'Escape') {
    if (!helpEl.hidden) helpEl.hidden = true;
    else if (input.value) { input.value = ''; runSearch(); }
    else if (MODE === 'popup') window.close();
  }
});
moreBtn.onclick = () => { limit += PAGE; runSearch(); };
const full = $('#openFull');
if (full) full.onclick = () => { chrome.tabs.create({ url: chrome.runtime.getURL('search.html') + (input.value ? '?q=' + encodeURIComponent(input.value) : '') }); window.close(); };

// ---------- comprobar y rescatar desde el historial de Brave (v0.11.1, F5; lógica en v3/rescue.js) ----------
// Solo LEE el historial de Brave y añade a tu historial cifrado las visitas que falten (nunca borra nada de Brave).
// Como mucho una vez cada 24 h, los últimos días. Progreso en su propia línea de estado (#rescueLine). Si esta apertura
// tuvo que cargar el modelo completo (sin caché), no se hace ahora: serían dos copias del historial en memoria (lo
// mismo que la compactación). Cerrar la página a mitad no deja nada a medias: lo añadido se queda.
async function rescueInBackground(d) {
  if (!d || d.from !== 'cache') { console.info('[Infinite History] comprobación del historial de Brave: en la próxima apertura (esta vez se cargó el modelo completo).'); return; }
  const line = $('#rescueLine');
  const show = (t) => { if (!line) return; line.textContent = t; line.hidden = false; };
  const { rescueFromBrave } = await import('../v3/rescue.js');
  const r = await rescueFromBrave({ onProgress: (t) => { if (t) show(t); } });
  console.info('[Infinite History] comprobación del historial de Brave:', r);
  if (!line) return;
  if (!r.ran) { line.hidden = true; return; }
  const fmt = (n) => Number(n || 0).toLocaleString(LOC);
  if (r.code) show($t`No se ha comprobado el historial de Brave: ${r.reason} Detalles en Seguridad.`);
  else show(r.added ? $t`Historial de Brave comprobado: ${fmt(r.added)} visitas que faltaban añadidas a tu historial.` : $t`Historial de Brave comprobado: no faltaba nada (${fmt(r.brave)} visitas).`);
  setTimeout(() => { line.hidden = true; }, r.code ? 15000 : 6000);
}

// ---------- arranque ----------
(async () => {
  const pre = new URLSearchParams(location.search).get('q');
  if (pre) input.value = pre;
  try {
    // Con el cifrado activado, nada del historial se lee (ni se cuenta) hasta desbloquear.
    await ensureUnlocked();
  } catch (e) {
    setStatus('Error: ' + (e && e.message ? e.message : e));
    console.error('[Infinite History]', e);
    return;
  }
  input.focus();
  setStatus($t('Preparando tu historial…'), true);
  try {
    data = await loadData({ quick: MODE === 'popup' });
    const n = data.pages.length.toLocaleString(LOC);
    const cnt = $('#count'); if (cnt) cnt.textContent = $t`${n} páginas · ${data.visits.toLocaleString(LOC)} visitas`;
    runSearch();
    if (MODE === 'page') {
      if (data.skipped) {
        const warn = $('#bg'); warn.hidden = false;
        warn.textContent = $t`Atención: ${data.skipped} registro(s) del diario de visitas no se pueden leer. No se borran; las visitas posteriores esperan a que se puedan leer.`;
      }
      const idx = await loadVectors();
      const pending = data.pages.length - idx.count;
      if (pending > 0 && (idx.count || idx.realigned)) {
        const bg = $('#bg');
        bg.hidden = false; bg.textContent = $t`Añadiendo ${pending} páginas nuevas al índice de significado…`;
        await indexNewPages(data, (d, t) => { bg.textContent = $t`Añadiendo páginas nuevas al índice de significado: ${d} / ${t}`; });
        bg.textContent = $t`Índice de significado al día (${data.pages.length.toLocaleString(LOC)} páginas).`;
        setTimeout(() => { bg.hidden = true; }, 4000);
      }
      // Integrar el diario de visitas en la base principal si se ha acumulado (no bloquea nada).
      // Después, comprobar el historial de Brave y rescatar lo que falte (v0.11.1, F5): como mucho una vez cada 24 h y
      // solo aquí (nunca en la ventana flotante).
      compactInBackground(data).then((r) => console.info('[Infinite History] compactación:', r))
        .catch((e) => console.warn('[Infinite History] compactación:', e))
        .then(() => rescueInBackground(data))
        .catch((e) => console.warn('[Infinite History] comprobación del historial de Brave:', e));
    }
  } catch (e) {
    setStatus('Error: ' + (e && e.message ? e.message : e));
    console.error('[Infinite History]', e);
  }
})();
