// search/dates.js — fechas en lenguaje natural -> filtros. Funciones puras.
// En español siempre; con la interfaz en inglés, además en inglés (search/dates-en.js).
// parseDates(texto, ahora, idioma) -> { from, to, weekdays, hours, chips, rest }
//   from/to: rango [from, to) en ms (hora local) o null
//   weekdays: Set de días (0 = domingo) o null · hours: [desde, hasta) (puede dar la vuelta: [21, 3]) o null
//   chips: [{ text, label, start, end }] · rest: el texto sin las fechas (para buscar)
// Lo que va entre comillas NUNCA se interpreta como fecha: así se "desactiva" un chip.
import { LANG, MDY } from '../i18n.js';
import { fold } from '../semantic/text.js';
import { RULES_EN, MONTHS_EN, WNAMES_EN } from './dates-en.js';

const DAY = 86400000;
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const MSHORT = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
const WNAMES = ['domingos', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados'];
const PLURAL_WD = { domingos: 0, lunes: 1, martes: 2, miercoles: 3, jueves: 4, viernes: 5, sabados: 6 };
const NUMS = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12, quince: 15, veinte: 20 };

const M = '(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)';
const Y = '((?:19|20)\\d{2})';
const N = '(\\d{1,3}|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|quince|veinte)';
const U = '(dias?|semanas?|mes|meses|anos?)';
const WD = '(lunes|martes|miercoles|jueves|viernes|sabado|domingo)';
const SEASON = '(primavera|verano|otono|invierno)';
// Un "punto" en el tiempo (día, mes o año), para entre/desde/hasta/antes/después.
const P = `(?:\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4}|\\d{1,2} de ${M}(?: de(?:l)? ${Y})?|${M}(?: de(?:l)?)? ${Y}|${M}|${Y}|hoy|ayer)`;

const monthIdx = (s) => (s === 'setiembre' ? 8 : MONTHS.indexOf(s));
const num = (s) => (/^\d+$/.test(s) ? +s : NUMS[s]);
export const ymd = (y, m, d = 1) => new Date(y, m, d).getTime();
export const sod = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
export const addDays = (t, k) => { const d = new Date(t); d.setDate(d.getDate() + k); return d.getTime(); };
const unitOf = (u) => (u.startsWith('dia') ? 'd' : u.startsWith('semana') ? 'w' : u.startsWith('mes') ? 'm' : 'y');

// Mes más reciente con ese nombre (este año si ya ha empezado; si no, el pasado).
export function lastMonth(m, now) {
  const d = new Date(now);
  const y = m <= d.getMonth() ? d.getFullYear() : d.getFullYear() - 1;
  return [ymd(y, m), ymd(y, m + 1)];
}

// Interpreta un "punto" (ya en minúsculas y sin tildes) -> [from, to) o null.
function parsePoint(s, now) {
  s = s.trim();
  let m;
  if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/))) {
    let y = +m[3]; if (y < 100) y += 2000;
    const t = ymd(y, +m[2] - 1, +m[1]);
    return [t, addDays(t, 1)];
  }
  if ((m = s.match(new RegExp(`^(\\d{1,2}) de ${M}(?: de(?:l)? ${Y})?$`)))) {
    const mi = monthIdx(m[2]), d = +m[1];
    let y = m[3] ? +m[3] : new Date(now).getFullYear();
    if (!m[3] && ymd(y, mi, d) > now) y -= 1;
    const t = ymd(y, mi, d);
    return [t, addDays(t, 1)];
  }
  if ((m = s.match(new RegExp(`^${M}(?: de(?:l)?)? ${Y}$`)))) { const mi = monthIdx(m[1]); return [ymd(+m[2], mi), ymd(+m[2], mi + 1)]; }
  if ((m = s.match(new RegExp(`^${M}$`)))) return lastMonth(monthIdx(m[1]), now);
  if ((m = s.match(new RegExp(`^${Y}$`)))) return [ymd(+m[1], 0), ymd(+m[1] + 1, 0)];
  if (s === 'hoy') { const t = sod(now); return [t, addDays(t, 1)]; }
  if (s === 'ayer') { const t = addDays(sod(now), -1); return [t, addDays(t, 1)]; }
  return null;
}

// Temporada más reciente (que ya haya empezado); "pasado" = la última ya terminada.
export function season(name, past, year, now) {
  const start = { primavera: 2, verano: 5, otono: 8, invierno: 11 }[name];
  const range = (y) => [ymd(y, start), ymd(y, start + 3)];
  if (year) return name === 'invierno' ? range(year - 1) : range(year);
  let y = new Date(now).getFullYear();
  while (range(y)[0] > now) y--;
  if (past && range(y)[1] > now) y--;
  return range(y);
}

export function relative(n, unit, now) {
  const today = sod(now);
  if (unit === 'd') { const t = addDays(today, -n); const pad = n >= 3 ? 1 : 0; return [addDays(t, -pad), addDays(t, 1 + pad)]; }
  if (unit === 'w') { const t = addDays(today, -7 * n); return [addDays(t, -3), addDays(t, 4)]; }
  if (unit === 'm') { const d = new Date(today); d.setMonth(d.getMonth() - n); const t = d.getTime(); return [addDays(t, -15), addDays(t, 16)]; }
  const d = new Date(today); d.setFullYear(d.getFullYear() - n); const t = d.getTime();
  return [addDays(t, -182), addDays(t, 183)];
}

export function lastUnits(n, unit, now) {
  const end = addDays(sod(now), 1);
  if (unit === 'd') return [addDays(end, -n), end];
  if (unit === 'w') return [addDays(end, -7 * n), end];
  const d = new Date(end);
  if (unit === 'm') d.setMonth(d.getMonth() - n); else d.setFullYear(d.getFullYear() - n);
  return [d.getTime(), end];
}

export function weekStart(t) { const d = new Date(sod(t)); const wd = (d.getDay() + 6) % 7; return addDays(d.getTime(), -wd); }

// Reglas en orden de prioridad. Cada una: [regex (sobre texto plegado), (m, now) => resultado | null]
// resultado: { range?: [from, to], weekdays?: number[], hours?: [a, b] }
const RULES = [
  [`entre semana`, () => ({ weekdays: [1, 2, 3, 4, 5] })],
  [`entre (?:el |la )?${P} y (?:el |la )?${P}`, (m, now) => {
    const parts = m[0].replace(/^entre (?:el |la )?/, '').split(/ y (?:el |la )?/);
    const last = parts[parts.length - 1], yr = last.match(/((?:19|20)\d{2})$/);
    const first = yr && !/\d{4}$/.test(parts[0]) && !/[/.-]/.test(parts[0]) ? `${parts[0]} de ${yr[1]}` : parts[0];   // «entre marzo y mayo de 2025»
    const a = parsePoint(first, now), b = parsePoint(last, now);
    return a && b ? { range: [Math.min(a[0], b[0]), Math.max(a[1], b[1])] } : null;
  }],
  [`(?:desde|a partir de)(?: el| la)? (${P})`, (m, now) => { const r = parsePoint(m[1], now); return r && { range: [r[0], Infinity] }; }],
  [`hasta(?: el| la)? (${P})`, (m, now) => { const r = parsePoint(m[1], now); return r && { range: [-Infinity, r[1]] }; }],
  [`antes de(?:l| el| la)? (${P})`, (m, now) => { const r = parsePoint(m[1], now); return r && { range: [-Infinity, r[0]] }; }],
  [`(?:despues de(?:l| el| la)?|tras(?: el| la)?) (${P})`, (m, now) => { const r = parsePoint(m[1], now); return r && { range: [r[1], Infinity] }; }],
  [`(?:el )?\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4}`, (m, now) => { const r = parsePoint(m[0].replace(/^el /, ''), now); return r && { range: r }; }],
  [`(?:el )?\\d{1,2} de ${M}(?: de(?:l)? ${Y})?`, (m, now) => { const r = parsePoint(m[0].replace(/^el /, ''), now); return r && { range: r }; }],
  [`(?:en |durante )?${M}(?: de(?:l)?)? ${Y}`, (m, now) => ({ range: parsePoint(`${m[1]} ${m[2]}`, now) })],
  [`(?:en|durante) ${M}`, (m, now) => ({ range: lastMonth(monthIdx(m[1]), now) })],
  [`(?:en|durante|en el ano|el ano|del ano|ano) ${Y}`, (m) => ({ range: [ymd(+m[1], 0), ymd(+m[1] + 1, 0)] })],
  [`anteayer|antes de ayer`, (m, now) => { const t = addDays(sod(now), -2); return { range: [t, addDays(t, 1)] }; }],
  [`hoy`, (m, now) => { const t = sod(now); return { range: [t, addDays(t, 1)] }; }],
  [`ayer`, (m, now) => { const t = addDays(sod(now), -1); return { range: [t, addDays(t, 1)] }; }],
  [`esta semana`, (m, now) => { const t = weekStart(now); return { range: [t, addDays(t, 7)] }; }],
  [`(?:la )?semana pasada|(?:la )?pasada semana`, (m, now) => { const t = addDays(weekStart(now), -7); return { range: [t, addDays(t, 7)] }; }],
  [`este mes`, (m, now) => { const d = new Date(now); return { range: [ymd(d.getFullYear(), d.getMonth()), ymd(d.getFullYear(), d.getMonth() + 1)] }; }],
  [`(?:el )?mes pasado|(?:el )?pasado mes`, (m, now) => { const d = new Date(now); return { range: [ymd(d.getFullYear(), d.getMonth() - 1), ymd(d.getFullYear(), d.getMonth())] }; }],
  [`este ano`, (m, now) => { const y = new Date(now).getFullYear(); return { range: [ymd(y, 0), ymd(y + 1, 0)] }; }],
  [`(?:el )?ano pasado|(?:el )?pasado ano`, (m, now) => { const y = new Date(now).getFullYear() - 1; return { range: [ymd(y, 0), ymd(y + 1, 0)] }; }],
  [`hace ${N} ${U}`, (m, now) => { const n = num(m[1]); return n ? { range: relative(n, unitOf(m[2]), now) } : null; }],
  [`(?:en |durante )?(?:l[oa]s |el |la )?ultim[oa]s? (?:${N} )?${U}`, (m, now) => {
    const n = m[1] ? num(m[1]) : 1; return n ? { range: lastUnits(n, unitOf(m[2]), now) } : null;
  }],
  [`(en |este |esta |el |la |durante )?${SEASON}( pasad[oa])?(?: de(?:l)? ${Y})?`, (m, now) => {
    if (!m[1] && !m[3] && !m[4]) return null;               // "cursos de verano" no es una fecha
    return { range: season(m[2], !!m[3], m[4] ? +m[4] : 0, now) };
  }],
  [`(?:todos )?los (lunes|martes|miercoles|jueves|viernes|sabados|domingos)`, (m) => ({ weekdays: [PLURAL_WD[m[1]]] })],
  [`(?:los |el |en el |este |el ultimo )?fin(?:es)? de semana`, () => ({ weekdays: [0, 6] })],
  [`el ${WD}( pasado)?`, (m, now) => {
    const target = WEEKDAYS.indexOf(m[1]); const today = sod(now); const wd = new Date(today).getDay();
    let back = (wd - target + 7) % 7; if (m[2] && back === 0) back = 7;
    const t = addDays(today, -back); return { range: [t, addDays(t, 1)] };
  }],
  [`(?:por|de|a) la manana`, () => ({ hours: [6, 14] })],
  [`(?:por|de|a) la tarde`, () => ({ hours: [14, 21] })],
  [`(?:por|de|a) la noche`, () => ({ hours: [21, 3] })],
  [`(?:de|por la|a la) madrugada`, () => ({ hours: [0, 6] })],
  [`a mediodia`, () => ({ hours: [12, 16] })],
];
const compile = (rules) => rules.map(([src, fn]) => [new RegExp(`(?<![\\p{L}\\d])(?:${src})(?![\\p{L}\\d])`, 'gu'), fn]);
const compiled = {};
const rulesFor = (lang) => (compiled[lang] ||= lang === 'en' ? [...compile(RULES_EN), ...compile(RULES)] : compile(RULES));

function fmtDay(t, withYear, lang) {
  const d = new Date(t);
  if (lang === 'en') return `${MONTHS_EN[d.getMonth()].slice(0, 3)} ${d.getDate()}${withYear ? ', ' + d.getFullYear() : ''}`;
  return `${d.getDate()} ${MSHORT[d.getMonth()]}${withYear ? ' ' + d.getFullYear() : ''}`;
}

export function formatRange(from, to, lang = LANG) {
  const en = lang === 'en';
  const hasF = Number.isFinite(from), hasT = Number.isFinite(to);
  if (!hasF && !hasT) return '';
  if (!hasF) return `${en ? 'until' : 'hasta el'} ${fmtDay(to - 1, true, lang)}`;
  if (!hasT) return `${en ? 'since' : 'desde el'} ${fmtDay(from, true, lang)}`;
  const a = new Date(from), b = new Date(to - 1);
  if (to - from <= DAY + 3600000) return fmtDay(from, true, lang);
  if (a.getDate() === 1 && new Date(to).getDate() === 1) {
    const months = (b.getFullYear() - a.getFullYear()) * 12 + b.getMonth() - a.getMonth() + 1;
    if (months === 12 && a.getMonth() === 0) return String(a.getFullYear());
    if (months === 1) return `${(en ? MONTHS_EN : MONTHS)[a.getMonth()]} ${a.getFullYear()}`;
  }
  const sameYear = a.getFullYear() === b.getFullYear();
  return `${fmtDay(from, !sameYear, lang)} – ${fmtDay(to - 1, true, lang)}`;
}

function describe(r, lang) {
  const en = lang === 'en', hours = r.hours ? `${r.hours[0]}:00 – ${r.hours[1]}:00` : '';
  if (r.range) return formatRange(r.range[0], r.range[1], lang) + (hours ? ', ' + hours : '');
  if (r.weekdays) return r.weekdays.length === 2 && r.weekdays.includes(0) && r.weekdays.includes(6) ? (en ? 'weekends' : 'fines de semana')
    : r.weekdays.length === 5 ? (en ? 'Monday to Friday' : 'de lunes a viernes') : r.weekdays.map((w) => (en ? WNAMES_EN : WNAMES)[w]).join(', ');
  return hours;
}

export function parseDates(raw, now = Date.now(), lang = LANG, mdy = MDY) {
  raw = (raw || '').normalize('NFC');
  let work = fold(raw);
  if (work.length !== raw.length) work = raw.toLowerCase();         // por si el plegado cambia longitudes
  // Lo entrecomillado no se toca.
  work = work.replace(/"[^"]*("|$)/g, (s) => '\u0001'.repeat(s.length));
  const out = { from: -Infinity, to: Infinity, weekdays: null, hours: null, chips: [], rest: raw };
  const spans = [];
  for (const [re, fn] of rulesFor(lang)) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(work))) {
      const r = fn(m, now, mdy);
      if (!r || (r.range && !r.range.every((x) => typeof x === 'number' && !Number.isNaN(x)))) continue;
      const start = m.index, end = m.index + m[0].length;
      if (r.range) { out.from = Math.max(out.from, r.range[0]); out.to = Math.min(out.to, r.range[1]); }
      if (r.weekdays) out.weekdays = out.weekdays ? out.weekdays.filter((w) => r.weekdays.includes(w)) : r.weekdays.slice();
      if (r.hours) out.hours = r.hours;
      out.chips.push({ text: raw.slice(start, end), label: describe(r, lang), start, end });
      spans.push([start, end]);
      work = work.slice(0, start) + '\u0001'.repeat(end - start) + work.slice(end);
      re.lastIndex = end;
    }
  }
  spans.sort((a, b) => b[0] - a[0]);
  let rest = raw;
  for (const [s, e] of spans) rest = rest.slice(0, s) + ' ' + rest.slice(e);
  out.rest = rest.replace(/\s+/g, ' ').trim();
  out.chips.sort((a, b) => a.start - b.start);
  if (!Number.isFinite(out.from)) out.from = null;
  if (!Number.isFinite(out.to)) out.to = null;
  if (out.weekdays) out.weekdays = new Set(out.weekdays);
  out.active = out.from !== null || out.to !== null || !!out.weekdays || !!out.hours;
  return out;
}

// ¿Cumple el instante t los filtros de fecha?
export function dateOk(d, t) {
  if (d.from !== null && t < d.from) return false;
  if (d.to !== null && t >= d.to) return false;
  if (d.weekdays || d.hours) {
    const x = new Date(t);
    if (d.weekdays && !d.weekdays.has(x.getDay())) return false;
    if (d.hours) {
      const h = x.getHours(), [a, b] = d.hours;
      if (a < b ? (h < a || h >= b) : (h < a && h >= b)) return false;
    }
  }
  return true;
}
