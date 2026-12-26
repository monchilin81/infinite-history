// v3/legacy-view.js — vista del modelo v3 con la forma de las entradas de la base antigua (exportAll()
// de db.js), para las estadísticas (stats-core.js). Función pura: no toca IndexedDB ni el modelo.
//
// Modelo v3:   pages[i] = { url, title, first, last, n };  visits[j] = [t, pageIndex, tr, vid, ref]
// Entrada:     { url, title, first_seen, last_visit_time, visit_count, visits: [t…] }  (t en ms, ascendente)
//
// Lo que usa stats-core.js de cada entrada: url, title, visits (fechas reales de cada visita),
// last_visit_time (solo si no hay visits), first_seen (descubrimientos) y visit_count (se sustituye
// por las visitas dentro del periodo). Las páginas salen en el mismo orden que en el modelo.
export function modelToLegacyEntries(model) {
  if (!model || !Array.isArray(model.pages)) return [];
  const times = model.pages.map(() => []);
  for (const v of model.visits || []) {
    const i = v[1];
    if (times[i] && Number.isFinite(v[0])) times[i].push(v[0]);
  }
  const out = new Array(model.pages.length);
  for (let i = 0; i < model.pages.length; i++) {
    const p = model.pages[i];
    const ts = times[i].sort((a, b) => a - b);
    const first = Number.isFinite(p.first) ? p.first : (ts.length ? ts[0] : 0);
    const last = Math.max(Number.isFinite(p.last) ? p.last : 0, ts.length ? ts[ts.length - 1] : 0);
    out[i] = {
      url: p.url,
      title: p.title || '',
      first_seen: first,
      last_visit_time: last,
      visit_count: Math.max(p.n || 0, ts.length),
      visits: ts
    };
  }
  return out;
}
