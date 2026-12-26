// stats.js — vista Stats con filtro temporal + features avanzadas
// v0.10: lee de la v3 (loadModel) a través de v3/legacy-view.js; ya no abre la base antigua v2.
import { $t, LOC, LANG } from './i18n.js';
import { ensureUnlocked } from './sec/lock-ui.js';
import { loadModel } from './v3/store.js';
import { modelToLegacyEntries } from './v3/legacy-view.js';
import { DAY, startOfDay, yearOf, hostnameOf, formatNum, fmtDate, visitTimes, computeStats, compareWindows, recentDiscoveries } from './stats-core.js';

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'style' && typeof v === 'object') Object.assign(n.style, v);
    else if (k.startsWith('on') && typeof v === 'function') n[k] = v;
    else if (v !== false && v !== null && v !== undefined) n.setAttribute(k, v);
  }
  for (const c of children) {
    if (c == null || c === false) continue;
    n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return n;
}
function faviconUrl(host) {
  // Desde la caché de iconos de Brave (permiso «favicon»): no sale nada a la red.
  return chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent('https://' + host + '/')}&size=32`);
}

function renderHeader(stats, allEntries, currentYear, onYearChange) {
  const rangeStr = (stats.minTs && stats.maxTs) ? `${fmtDate(stats.minTs)} → ${fmtDate(stats.maxTs)}` : '—';
  const years = new Set();
  for (const e of allEntries) for (const t of visitTimes(e)) years.add(yearOf(t));
  const yearsArr = [...years].sort((a, b) => b - a);

  const sel = el('select', { class: 'year-select' });
  const optAll = el('option', { value: 'all' }, $t('Todo el tiempo'));
  if (currentYear === 'all') optAll.setAttribute('selected', '');
  sel.appendChild(optAll);
  for (const y of yearsArr) {
    const opt = el('option', { value: String(y) }, $t`Año ${y}`);
    if (String(currentYear) === String(y)) opt.setAttribute('selected', '');
    sel.appendChild(opt);
  }
  sel.addEventListener('change', () => onYearChange(sel.value));

  return el('div', { class: 'stats-header' },
    el('div', { class: 'stat-card' },
      el('div', { class: 'stat-label' }, 'URLs'),
      el('div', { class: 'stat-value' }, formatNum(stats.totalUrls))
    ),
    el('div', { class: 'stat-card' },
      el('div', { class: 'stat-label' }, $t('Visitas')),
      el('div', { class: 'stat-value' }, formatNum(stats.totalVisits))
    ),
    el('div', { class: 'stat-card' },
      el('div', { class: 'stat-label' }, $t('Rango')),
      el('div', { class: 'stat-value-sm' }, rangeStr)
    ),
    el('div', { class: 'stat-card stat-card-select' },
      el('div', { class: 'stat-label' }, $t('Periodo')),
      sel
    )
  );
}

function renderComparison(comp) {
  function deltaSpan(cur, prev) {
    if (!comp.prevExists) return el('span', { class: 'delta delta-na' }, '—');
    if (prev === 0) return el('span', { class: 'delta delta-up' }, $t('nuevo'));
    const pct = Math.round(((cur - prev) / prev) * 100);
    const cls = pct > 0 ? 'delta delta-up' : pct < 0 ? 'delta delta-down' : 'delta delta-zero';
    const arrow = pct > 0 ? '▲' : pct < 0 ? '▼' : '·';
    return el('span', { class: cls }, `${arrow} ${pct > 0 ? '+' : ''}${pct}%`);
  }
  return el('section', { class: 'stats-section' },
    el('h2', {}, $t`Comparacion: ${comp.curLabel} vs ${comp.prevLabel}`),
    el('div', { class: 'compare-grid' },
      el('div', { class: 'compare-card' },
        el('div', { class: 'compare-label' }, $t('URLs visitadas')),
        el('div', { class: 'compare-row' },
          el('span', { class: 'compare-now' }, formatNum(comp.curUrls)),
          deltaSpan(comp.curUrls, comp.prevUrls)
        ),
        el('div', { class: 'compare-prev' }, $t`previo: ${formatNum(comp.prevUrls)}`)
      ),
      el('div', { class: 'compare-card' },
        el('div', { class: 'compare-label' }, $t('Total visitas')),
        el('div', { class: 'compare-row' },
          el('span', { class: 'compare-now' }, formatNum(comp.curVisits)),
          deltaSpan(comp.curVisits, comp.prevVisits)
        ),
        el('div', { class: 'compare-prev' }, $t`previo: ${formatNum(comp.prevVisits)}`)
      ),
      el('div', { class: 'compare-card' },
        el('div', { class: 'compare-label' }, $t('Dominios unicos')),
        el('div', { class: 'compare-row' },
          el('span', { class: 'compare-now' }, formatNum(comp.curDomains)),
          deltaSpan(comp.curDomains, comp.prevDomains)
        ),
        el('div', { class: 'compare-prev' }, $t`previo: ${formatNum(comp.prevDomains)}`)
      )
    )
  );
}

function renderHeatmap(stats) {
  const today = startOfDay();
  let start, end;
  if (stats.win.isYear) {
    start = new Date(stats.win.year, 0, 1).getTime();
    end = Math.min(new Date(stats.win.year, 11, 31).getTime(), today);
  } else {
    end = today;
    start = today - 364 * DAY;
  }
  const startDate = new Date(start);
  const offset = (startDate.getDay() + 6) % 7;
  const gridStart = start - offset * DAY;
  const weeks = Math.ceil((end - gridStart) / DAY / 7) + 1;

  let maxDay = 0;
  for (let t = start; t <= end; t += DAY) {
    const v = stats.dayBuckets.get(startOfDay(t)) || 0;
    if (v > maxDay) maxDay = v;
  }
  function level(v) {
    if (!v || !maxDay) return 0;
    const ratio = v / maxDay;
    if (ratio < 0.2) return 1;
    if (ratio < 0.45) return 2;
    if (ratio < 0.75) return 3;
    return 4;
  }

  const cellSize = 12, gap = 2;
  const totalW = weeks * (cellSize + gap);
  const totalH = 7 * (cellSize + gap) + 20;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', totalW);
  svg.setAttribute('height', totalH);
  svg.setAttribute('class', 'heatmap-svg');

  let lastMonth = -1, lastLabel = null, lastLabelWeek = -9;
  for (let w = 0; w < weeks; w++) {
    for (let d = 0; d < 7; d++) {
      const ts = gridStart + (w * 7 + d) * DAY;
      if (ts > end || ts < start) continue;
      const v = stats.dayBuckets.get(startOfDay(ts)) || 0;
      const lv = level(v);
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.setAttribute('x', w * (cellSize + gap));
      rect.setAttribute('y', d * (cellSize + gap) + 20);
      rect.setAttribute('width', cellSize);
      rect.setAttribute('height', cellSize);
      rect.setAttribute('rx', 2);
      rect.setAttribute('class', 'heat-cell heat-level-' + lv);
      const date = new Date(ts);
      rect.innerHTML = $t`<title>${date.toLocaleDateString(LOC, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}: ${v} visita${v !== 1 ? 's' : ''}</title>`;
      svg.appendChild(rect);
      const m = date.getMonth();
      if (d === 0 && m !== lastMonth) {
        if (lastLabel && w - lastLabelWeek < 3) lastLabel.remove();       // un mes cortado al principio no pisa al siguiente
        const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        text.setAttribute('x', w * (cellSize + gap));
        text.setAttribute('y', 12);
        text.setAttribute('class', 'heat-month-label');
        text.textContent = date.toLocaleDateString(LOC, { month: 'short' });
        svg.appendChild(text);
        lastMonth = m; lastLabel = text; lastLabelWeek = w;
      }
    }
  }

  const legend = el('div', { class: 'heatmap-legend' },
    el('span', {}, $t('Menos')),
    ...[0, 1, 2, 3, 4].map(lv => el('span', { class: 'heat-cell heat-level-' + lv, style: { width: '12px', height: '12px', display: 'inline-block', borderRadius: '2px' } })),
    el('span', {}, $t('Mas'))
  );

  const title = stats.win.isYear ? $t`Actividad en ${stats.win.year}` : $t('Actividad del ultimo año');
  return el('section', { class: 'stats-section' },
    el('h2', {}, title),
    el('p', { class: 'stats-hint' }, $t('Cada celda es un dia. Cuenta las visitas de ese dia, con su fecha real.')),
    el('div', { class: 'heatmap-wrap' }, svg),
    legend
  );
}

function renderTopDomains(stats, onFilter) {
  const maxV = stats.topDomains[0]?.visits || 1;
  const rows = stats.topDomains.map((d, i) => {
    const pct = (d.visits / maxV) * 100;
    const urlsOfDomain = (stats.domainUrlsTop.get(d.host) || []).slice(0, 10);
    const arrow = el('span', { class: 'bar-toggle' }, '▸');
    const filterBtn = el('button', {
      class: 'bar-filter-btn',
      title: $t('Ver en historial'),
      onclick: (ev) => { ev.stopPropagation(); onFilter(d.host); }
    }, '→');

    const main = el('div', { class: 'bar-row bar-row-domain' },
      arrow,
      el('span', { class: 'bar-rank' }, `${i + 1}.`),
      el('img', { class: 'bar-favicon', src: faviconUrl(d.host), onerror: function() { this.style.visibility = 'hidden'; } }),
      el('span', { class: 'bar-label' }, d.host),
      el('div', { class: 'bar-track' }, el('div', { class: 'bar-fill', style: { width: pct + '%' } })),
      el('span', { class: 'bar-value' }, formatNum(d.visits)),
      el('span', { class: 'bar-secondary' }, `${d.urls} URL${d.urls !== 1 ? 's' : ''}`),
      filterBtn
    );

    const subList = el('div', { class: 'subdomain-list' },
      urlsOfDomain.length === 0
        ? el('div', { class: 'sub-empty' }, $t('Sin URLs en este periodo'))
        : null,
      ...urlsOfDomain.map(u => el('div', { class: 'sub-row' },
        el('span', { class: 'sub-count' }, `${u.visit_count || 1}x`),
        el('a', { class: 'sub-url', href: u.url, target: '_blank', rel: 'noopener', title: u.url }, u.title || u.url)
      ))
    );
    const wrap = el('div', { class: 'bar-row-wrap' }, main, subList);
    main.addEventListener('click', () => {
      const isOpen = wrap.classList.toggle('open');
      arrow.textContent = isOpen ? '▾' : '▸';
    });
    return wrap;
  });

  return el('section', { class: 'stats-section' },
    el('h2', {}, $t('Top 20 dominios')),
    el('p', { class: 'stats-hint' }, $t('Click expande las URLs del dominio. Boton → filtra el historial.')),
    el('div', { class: 'bar-list' }, ...rows)
  );
}

function renderTopUrls(stats) {
  const maxV = stats.topUrls[0]?.visit_count || 1;
  const rows = stats.topUrls.map((u, i) => {
    const pct = ((u.visit_count || 1) / maxV) * 100;
    const host = hostnameOf(u.url) || '';
    return el('div', { class: 'bar-row' },
      el('span', { class: 'bar-rank' }, `${i + 1}.`),
      el('img', { class: 'bar-favicon', src: faviconUrl(host), onerror: function() { this.style.visibility = 'hidden'; } }),
      el('a', { class: 'bar-label bar-link', href: u.url, target: '_blank', rel: 'noopener', title: u.url }, u.title || u.url),
      el('div', { class: 'bar-track' }, el('div', { class: 'bar-fill', style: { width: pct + '%' } })),
      el('span', { class: 'bar-value' }, `${u.visit_count || 1}x`)
    );
  });
  return el('section', { class: 'stats-section' },
    el('h2', {}, $t('Top 20 URLs')),
    el('div', { class: 'bar-list' }, ...rows)
  );
}

function renderDiscoveries(disc) {
  const { discoveries, label } = disc;
  return el('section', { class: 'stats-section' },
    el('h2', {}, $t('Descubrimientos recientes')),
    el('p', { class: 'stats-hint' }, $t`Dominios vistos por primera vez en ${label}.`),
    discoveries.length === 0
      ? el('div', { class: 'empty' }, $t('Sin descubrimientos en este periodo.'))
      : el('div', { class: 'discoveries-list' },
        ...discoveries.map(d => el('div', { class: 'discovery-row' },
          el('img', { class: 'bar-favicon', src: faviconUrl(d.host), onerror: function() { this.style.visibility = 'hidden'; } }),
          el('span', { class: 'discovery-host' }, d.host),
          el('span', { class: 'discovery-date' }, fmtDate(d.firstSeen)),
          el('span', { class: 'discovery-visits' }, $t`${formatNum(d.visits)} visitas`)
        ))
      )
  );
}

function renderHourly(stats) {
  const max = Math.max(...stats.hourBuckets, 1);
  const bars = stats.hourBuckets.map((v, h) => {
    const pct = (v / max) * 100;
    return el('div', { class: 'hour-col', title: $t`${h}:00 — ${formatNum(v)} visitas` },
      el('div', { class: 'hour-bar-wrap' }, el('div', { class: 'hour-bar', style: { height: pct + '%' } })),
      el('div', { class: 'hour-label' }, h % 3 === 0 ? String(h) : '')
    );
  });
  return el('section', { class: 'stats-section stats-half' },
    el('h2', {}, $t('Por hora del dia')),
    el('div', { class: 'hour-chart' }, ...bars)
  );
}

function renderDayOfWeek(stats) {
  const labels = LANG === 'es' ? ['L', 'M', 'X', 'J', 'V', 'S', 'D'] : ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
  const labelsFull = [$t('Lunes'), $t('Martes'), $t('Miercoles'), $t('Jueves'), $t('Viernes'), $t('Sabado'), $t('Domingo')];
  const max = Math.max(...stats.dowBuckets, 1);
  const bars = stats.dowBuckets.map((v, i) => {
    const pct = (v / max) * 100;
    const isWeekend = i >= 5;
    return el('div', { class: 'hour-col' + (isWeekend ? ' weekend' : ''), title: $t`${labelsFull[i]} — ${formatNum(v)} visitas` },
      el('div', { class: 'hour-bar-wrap' }, el('div', { class: 'hour-bar', style: { height: pct + '%' } })),
      el('div', { class: 'hour-label' }, labels[i])
    );
  });
  return el('section', { class: 'stats-section stats-half' },
    el('h2', {}, $t('Por dia de la semana')),
    el('div', { class: 'hour-chart hour-chart-7' }, ...bars)
  );
}

let cachedEntries = null;
let currentYear = 'all';

export async function renderStatsInto(container, { onFilterDomain } = {}) {
  container.innerHTML = $t('<div class="stats-loading">Calculando…</div>');
  try {
    if (!cachedEntries) {
      await ensureUnlocked();                 // F4: los datos están cifrados; pide desbloquear si hace falta
      const { model } = await loadModel();
      cachedEntries = model ? modelToLegacyEntries(model) : [];
    }
    const entries = cachedEntries;
    if (!entries.length) {
      container.innerHTML = '';
      container.appendChild(el('div', { class: 'empty' }, $t('Aun no hay datos. Navega o importa para ver stats.')));
      return;
    }
    renderForYear(container, entries, onFilterDomain);
  } catch (err) {
    container.innerHTML = '';
    container.appendChild(el('div', { class: 'banner err' }, 'Error: ' + err.message));
  }
}

export function invalidateStatsCache() {
  cachedEntries = null;
}

function renderForYear(container, entries, onFilterDomain) {
  const stats = computeStats(entries, currentYear);
  const comp = compareWindows(entries, currentYear);
  const disc = recentDiscoveries(entries, currentYear);

  container.innerHTML = '';
  container.appendChild(renderHeader(stats, entries, currentYear, (y) => {
    currentYear = y;
    renderForYear(container, entries, onFilterDomain);
  }));
  container.appendChild(renderComparison(comp));
  container.appendChild(renderHeatmap(stats));
  container.appendChild(renderTopDomains(stats, onFilterDomain || (() => {})));
  container.appendChild(renderTopUrls(stats));
  container.appendChild(renderDiscoveries(disc));
  container.appendChild(el('div', { class: 'stats-half-grid' },
    renderHourly(stats), renderDayOfWeek(stats)
  ));
}
