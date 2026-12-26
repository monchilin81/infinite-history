// history.js — página de las estadísticas (history.html#stats).
// v0.10: la búsqueda vieja ya no existe (el buscador es search.html) y esta página ya no abre la base
// antigua v2: las estadísticas leen de la v3 (stats.js). Sin «#stats» se va al buscador.
import { $t, LOC } from './i18n.js';
import { renderStatsInto } from './stats.js';

const $ = id => document.getElementById(id);
const els = { banner: $('banner-slot'), hotkey: $('hotkey'), stats: $('view-stats'), sub: $('sub') };

function toSearch(q) { location.href = 'search.html' + (q ? '?q=' + encodeURIComponent(q) : ''); }

if (location.hash !== '#stats') {
  location.replace('search.html');
} else {
  init();
}

function showBanner(kind, msg, opts = {}) {
  const div = document.createElement('div');
  div.className = 'banner ' + kind;
  const span = document.createElement('span');
  span.textContent = msg;
  div.appendChild(span);
  if (opts.action) {
    const btn = document.createElement('button');
    btn.textContent = opts.action.label;
    btn.onclick = () => { opts.action.onClick(); div.remove(); };
    div.appendChild(btn);
  }
  const close = document.createElement('button');
  close.className = 'close'; close.textContent = '×';
  close.onclick = () => div.remove();
  div.appendChild(close);
  els.banner.appendChild(div);
  return div;
}

// v0.5: avisa si alguna visita no se ha podido guardar
async function checkCaptureErrors() {
  const { capture_errors: e } = await chrome.storage.local.get('capture_errors');
  if (!e || !e.count) return;
  const fmt = (t) => new Date(t).toLocaleString(LOC);
  showBanner('err',
    $t`${e.count} visita(s) no se han podido guardar (desde ${fmt(e.first_at)}). Ultimo error (${fmt(e.last_at)}): ${e.last_error}`,
    {
      action: {
        label: $t('Marcar como revisado'),
        onClick: async () => {
          await chrome.storage.local.remove('capture_errors');
          await chrome.action.setBadgeText({ text: '' });
        }
      }
    });
}

function init() {
  if (navigator.platform.toLowerCase().includes('win')) els.hotkey.textContent = 'Ctrl+Shift+H';
  els.sub.textContent = $t('Estadísticas');
  // Pestaña «Historial» -> buscador nuevo; «Stats» es esta.
  document.querySelectorAll('.tab').forEach(t => {
    t.addEventListener('click', () => { if (t.dataset.view === 'history') toSearch(); });
  });
  checkCaptureErrors().catch(err => console.warn('[Infinite History] avisos:', err));
  renderStatsInto(els.stats, { onFilterDomain: (host) => toSearch('site:' + host) });
}
