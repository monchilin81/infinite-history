// v3/legacy-check.js — comparar la base antigua v2 con el modelo v3 y fusionarla en él. Funciones puras (sin
// IndexedDB), probadas con node. Las usan verify.html («Comprobar»), la migración al cifrado (que fusiona la v2
// antes de cifrar) y el borrado de la v2 (que se bloquea si falta algo).
//
// Comparación (compareLegacy): «¿está todo lo de la v2 en la v3?» DESPUÉS de quitar de las direcciones los datos
// de inicio de sesión. Como al sanear dos páginas pueden quedar con la misma dirección (y se conservan las dos),
// se compara por dirección saneada sumando todas las páginas que la tienen:
//   - URL: cada dirección (saneada) de la v2 tiene al menos una página en la v3;
//   - visitas: para cada (dirección saneada, ms redondeado), la v3 tiene al menos tantas visitas como la v2
//     (multiconjunto: la v2 tiene muchos instantes repetidos dentro de visits[]);
//   - n: la suma de visitas conocidas (n) de la v3 no es menor que la suma de visit_count de la v2.
// Las fechas de cada entrada se leen como buildFromLegacy: visits[] y, si está vacío, last_visit_time.
import { buildFromLegacy } from './model.js';
import { mergeNormalized } from './backup.js';

const legacyTimes = (e) => (Array.isArray(e.visits) && e.visits.length) ? e.visits : (e.last_visit_time ? [e.last_visit_time] : []);

export function compareLegacy(entries, model, sanitize = (u) => u) {
  const s = (u) => { try { const x = sanitize(u); return typeof x === 'string' && x ? x : u; } catch { return u; } };
  const pageUrl = model.pages.map((p) => s(p.url));
  const urls = new Set(pageUrl);
  const nPer = new Map(), have = new Map();
  model.pages.forEach((p, i) => nPer.set(pageUrl[i], (nPer.get(pageUrl[i]) || 0) + (p.n || 0)));
  for (const v of model.visits) {
    if (!Number.isFinite(v[0]) || pageUrl[v[1]] === undefined) continue;
    const k = pageUrl[v[1]] + '\n' + Math.round(v[0]);
    have.set(k, (have.get(k) || 0) + 1);
  }
  const need = new Map(), needN = new Map();
  let missingUrls = 0, legacyTs = 0, invalid = 0;
  for (const e of entries || []) {
    if (!e || typeof e.url !== 'string' || !e.url) { invalid++; continue; }
    const u = s(e.url);
    if (!urls.has(u)) { missingUrls++; continue; }
    for (const t of legacyTimes(e)) {
      if (!Number.isFinite(t)) continue;
      legacyTs++;
      const k = u + '\n' + Math.round(t);
      need.set(k, (need.get(k) || 0) + 1);
    }
    needN.set(u, (needN.get(u) || 0) + (Number.isFinite(e.visit_count) ? e.visit_count : 0));
  }
  let missingTs = 0;
  for (const [k, c] of need) { const h = have.get(k) || 0; if (h < c) missingTs += c - h; }
  let lowN = 0;
  for (const [u, c] of needN) if ((nPer.get(u) || 0) < c) lowN++;
  return { legacyUrls: (entries || []).length, legacyTs, invalid, missingUrls, missingTs, lowN,
    ok: !missingUrls && !missingTs && !lowN };
}

// Fusiona las entradas de la v2 en el modelo con las reglas de las copias (v3/backup.js, mergeNormalized): nada
// se borra ni se reordena, las páginas nuevas al final, multiconjunto en las visitas repetidas. Las direcciones
// van TAL CUAL (sin sanear): quien llame sanea después todas las páginas a la vez (como la migración), para que
// la v2 case con la v3 por su dirección original.
export function mergeLegacyInto(model, entries) {
  const L = buildFromLegacy((entries || []).filter((e) => e && typeof e.url === 'string' && e.url));
  const norm = {
    version: 1,
    pages: L.pages.map((p) => ({ url: p.url, title: p.title || '', first: Number.isFinite(p.first) ? p.first : 0, last: p.last || 0, n: p.n || 0 })),
    visits: L.visits.map((v) => [v[0], v[1], 0, 0, 0]),
    epochs: [],
  };
  return mergeNormalized(model, norm);
}
