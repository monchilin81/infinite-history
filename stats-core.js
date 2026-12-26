// stats-core.js — cálculo de las estadísticas (funciones puras, sin DOM ni base de datos), para
// poder probarlas con node (tools/test-stats.mjs). Entradas con la forma de la exportación antigua:
// { url, title, first_seen, last_visit_time, visit_count, visits: [ms…] } (ver v3/legacy-view.js).
import { $t, LOC } from './i18n.js';

export const DAY = 24 * 60 * 60 * 1000;

export function startOfDay(ts = Date.now()) {
  const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime();
}
export function yearOf(ts) { return new Date(ts).getFullYear(); }
export function hostnameOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
}
export function formatNum(n) { return n.toLocaleString(LOC); }
export function fmtDate(ts) {
  return new Date(ts).toLocaleDateString(LOC, { day: 'numeric', month: 'short', year: 'numeric' });
}

export function windowFor(year) {
  if (year === 'all') return { from: 0, to: Infinity, label: $t('todos los tiempos'), isYear: false };
  const y = parseInt(year, 10);
  return {
    from: new Date(y, 0, 1).getTime(),
    to: new Date(y + 1, 0, 1).getTime() - 1,
    label: String(y), isYear: true, year: y
  };
}

// v0.5.1: TODAS las estadisticas usan las fechas reales de cada visita (e.visits).
// Antes se usaba solo la ultima visita de cada URL y se le sumaban todas sus visitas.
export function visitTimes(e) {
  if (Array.isArray(e.visits) && e.visits.length) return e.visits;
  return e.last_visit_time ? [e.last_visit_time] : [];
}

export function computeStats(entries, year) {
  const win = windowFor(year);
  let totalVisits = 0, totalUrls = 0;
  let minTs = Infinity, maxTs = -Infinity;
  const domainCount = new Map();
  const domainVisits = new Map();
  const domainUrlsTop = new Map();
  const hourBuckets = new Array(24).fill(0);
  const dowBuckets = new Array(7).fill(0);
  const dayBuckets = new Map();
  const urlRows = [];

  for (const e of entries) {
    let n = 0;
    for (const t of visitTimes(e)) {
      if (t < win.from || t > win.to) continue;
      n++;
      if (t < minTs) minTs = t;
      if (t > maxTs) maxTs = t;
      const d = new Date(t);
      hourBuckets[d.getHours()]++;
      dowBuckets[(d.getDay() + 6) % 7]++;
      const k = startOfDay(t);
      dayBuckets.set(k, (dayBuckets.get(k) || 0) + 1);
    }
    if (!n) continue;
    totalUrls++;
    totalVisits += n;
    const row = { ...e, visit_count: n }; // visitas DENTRO del periodo
    urlRows.push(row);
    const host = hostnameOf(e.url);
    if (host) {
      domainCount.set(host, (domainCount.get(host) || 0) + 1);
      domainVisits.set(host, (domainVisits.get(host) || 0) + n);
      if (!domainUrlsTop.has(host)) domainUrlsTop.set(host, []);
      domainUrlsTop.get(host).push(row);
    }
  }

  const topDomains = [...domainVisits.entries()]
    .map(([host, visits]) => ({ host, visits, urls: domainCount.get(host) }))
    .sort((a, b) => b.visits - a.visits)
    .slice(0, 20);
  for (const arr of domainUrlsTop.values()) arr.sort((a, b) => b.visit_count - a.visit_count);
  const topUrls = urlRows.sort((a, b) => b.visit_count - a.visit_count).slice(0, 20);

  return {
    totalUrls, totalVisits,
    minTs: minTs === Infinity ? null : minTs,
    maxTs: maxTs === -Infinity ? null : maxTs,
    topDomains, topUrls, hourBuckets, dowBuckets, dayBuckets,
    domainUrlsTop, win
  };
}

export function compareWindows(entries, year) {
  const winInfo = windowFor(year);
  let curFrom, curTo, prevFrom, prevTo, curLabel, prevLabel;
  if (winInfo.isYear) {
    curFrom = winInfo.from; curTo = winInfo.to; curLabel = String(winInfo.year);
    prevFrom = new Date(winInfo.year - 1, 0, 1).getTime();
    prevTo = new Date(winInfo.year, 0, 1).getTime() - 1;
    prevLabel = String(winInfo.year - 1);
  } else {
    const now = Date.now();
    curFrom = now - 30 * DAY; curTo = now; curLabel = $t('ultimos 30 dias');
    prevFrom = now - 60 * DAY; prevTo = now - 30 * DAY - 1; prevLabel = $t('30 dias previos');
  }

  let curVisits = 0, prevVisits = 0;
  const curUrls = new Set(), prevUrls = new Set();
  const curDomains = new Set(), prevDomains = new Set();
  for (const e of entries) {
    const h = hostnameOf(e.url);
    for (const t of visitTimes(e)) {
      if (t >= curFrom && t <= curTo) {
        curVisits++; curUrls.add(e.url); if (h) curDomains.add(h);
      } else if (t >= prevFrom && t <= prevTo) {
        prevVisits++; prevUrls.add(e.url); if (h) prevDomains.add(h);
      }
    }
  }
  return {
    curLabel, prevLabel,
    curUrls: curUrls.size, curVisits, curDomains: curDomains.size,
    prevUrls: prevUrls.size, prevVisits, prevDomains: prevDomains.size,
    prevExists: prevVisits > 0
  };
}

export function recentDiscoveries(entries, year) {
  const win = windowFor(year);
  const now = Date.now();
  let cutFrom, cutTo, label;
  if (!win.isYear) {
    cutTo = now; cutFrom = now - 30 * DAY; label = $t('el ultimo mes');
  } else {
    cutTo = Math.min(win.to, now);
    cutFrom = cutTo - 30 * DAY;
    if (cutFrom < win.from) cutFrom = win.from;
    label = $t`los ultimos 30 dias de ${win.year}`;
  }

  const firstSeenByDomain = new Map();
  const visitsByDomain = new Map();
  for (const e of entries) {
    const h = hostnameOf(e.url);
    if (!h) continue;
    const times = visitTimes(e);
    let fs = e.first_seen || Infinity;
    for (const t of times) if (t < fs) fs = t;
    if (fs !== Infinity) {
      const cur = firstSeenByDomain.get(h);
      if (!cur || fs < cur) firstSeenByDomain.set(h, fs);
    }
    visitsByDomain.set(h, (visitsByDomain.get(h) || 0) + times.length);
  }

  const news = [];
  for (const [host, fs] of firstSeenByDomain) {
    if (fs >= cutFrom && fs <= cutTo) {
      news.push({ host, firstSeen: fs, visits: visitsByDomain.get(host) || 1 });
    }
  }
  news.sort((a, b) => b.firstSeen - a.firstSeen);
  return { discoveries: news.slice(0, 10), label };
}
