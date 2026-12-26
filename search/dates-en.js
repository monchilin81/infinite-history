// search/dates-en.js — reglas de fechas en inglés para search/dates.js (mismo formato que sus RULES).
import { sod, addDays, ymd, lastMonth, season, relative, lastUnits, weekStart } from './dates.js';

export const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const WNAMES_EN = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const SEASONS = { spring: 'primavera', summer: 'verano', autumn: 'otono', fall: 'otono', winter: 'invierno' };
const NUMS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20 };
const HOURS = { morning: [6, 12], afternoon: [12, 18], evening: [18, 23], night: [21, 3] };

// Un mes suelto («may», «march») no es una fecha: hace falta «in», «since»…, el día o el año.
const M = '(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)';
const Mx = M.replace('(', '(?:');
const Y = '((?:19|20)\\d{2})', Yx = '(?:19|20)\\d{2}';
const D = '\\d{1,2}(?:st|nd|rd|th)?';
const N = '(\\d{1,3}|an?|a couple of|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty)';
const U = '(days?|weeks?|months?|years?)';
const WD = `(${DAYS.join('|')})`;
const NUMERIC = '(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4})';
const DATE = `(?:${Mx} ${D}(?:,? ${Yx})?|${D}(?: of)? ${Mx}(?:,? ${Yx})?)`;
const P = `(?:${NUMERIC}|${DATE}|${Mx}(?: of)?,? ${Yx}|${Mx}|${Yx}|today|yesterday)`;

const monthIdx = (s) => MONTHS_EN.findIndex((x) => x.toLowerCase().startsWith(s.slice(0, 3)));
const num = (s) => (/^\d+$/.test(s) ? +s : s === 'a couple of' ? 2 : NUMS[s]);
const unitOf = (u) => u[0];                                   // d, w, m, y
const oneDay = (t) => [t, addDays(t, 1)];
const validDay = (y, m, d) => { const x = new Date(y, m, d); return x.getMonth() === m && x.getDate() === d ? oneDay(x.getTime()) : null; };

// Interpreta un "punto" -> [desde, hasta) o null. mdy: 3/4/2025 es 4 de marzo (EE. UU.) en vez de 3 de abril.
function parsePoint(s, now, mdy) {
  s = s.trim().replace(/,/g, '').replace(/\bof /g, '');
  let m;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) return validDay(+m[1], +m[2] - 1, +m[3]);
  if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/))) {
    const y = +m[3] < 100 ? +m[3] + 2000 : +m[3];
    const [a, b] = [+m[1], +m[2]];
    return mdy ? validDay(y, a - 1, b) || validDay(y, b - 1, a) : validDay(y, b - 1, a) || validDay(y, a - 1, b);
  }
  const day = s.match(new RegExp(`^${M} (\\d{1,2})(?:st|nd|rd|th)?(?: ${Y})?$`));
  const dayFirst = day ? null : s.match(new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)? ${M}(?: ${Y})?$`));
  if (day || dayFirst) {
    const mi = monthIdx(day ? day[1] : dayFirst[2]), d = +(day ? day[2] : dayFirst[1]), yr = (day || dayFirst)[3];
    let y = yr ? +yr : new Date(now).getFullYear();
    if (!yr && ymd(y, mi, d) > now) y -= 1;
    return validDay(y, mi, d);
  }
  if ((m = s.match(new RegExp(`^${M} ${Y}$`)))) return [ymd(+m[2], monthIdx(m[1])), ymd(+m[2], monthIdx(m[1]) + 1)];
  if ((m = s.match(new RegExp(`^${M}$`)))) return lastMonth(monthIdx(m[1]), now);
  if ((m = s.match(new RegExp(`^${Y}$`)))) return [ymd(+m[1], 0), ymd(+m[1] + 1, 0)];
  if (s === 'today') return oneDay(sod(now));
  if (s === 'yesterday') return oneDay(addDays(sod(now), -1));
  return null;
}
const point = (s, now, mdy) => { const r = parsePoint(s, now, mdy); return r && { range: r }; };

export const RULES_EN = [
  [`(?:the )?day before yesterday`, (m, now) => ({ range: oneDay(addDays(sod(now), -2)) })],
  [`(?:between|from) (${P}) (?:and|to|until|till) (${P})`, (m, now, mdy) => {
    const yr = m[2].match(/((?:19|20)\d{2})$/);
    const bare = new RegExp(`^(?:${Mx}(?: ${D})?|${D}(?: of)? ${Mx})$`).test(m[1]);
    const a = parsePoint(yr && bare ? `${m[1]} ${yr[1]}` : m[1], now, mdy), b = parsePoint(m[2], now, mdy);      // «between March and May 2025»
    return a && b ? { range: [Math.min(a[0], b[0]), Math.max(a[1], b[1])] } : null;
  }],
  [`(?:since|starting(?: from| in| on)?) (${P})|from (${P}) on(?:wards?)?`, (m, now, mdy) => { const r = parsePoint(m[1] || m[2], now, mdy); return r && { range: [r[0], Infinity] }; }],
  [`(?:until|till|up to) (${P})`, (m, now, mdy) => { const r = parsePoint(m[1], now, mdy); return r && { range: [-Infinity, r[1]] }; }],
  [`before (${P})`, (m, now, mdy) => { const r = parsePoint(m[1], now, mdy); return r && { range: [-Infinity, r[0]] }; }],
  [`after (${P})`, (m, now, mdy) => { const r = parsePoint(m[1], now, mdy); return r && { range: [r[1], Infinity] }; }],
  [`(?:on |from )?(?:the )?(${NUMERIC}|${DATE})`, (m, now, mdy) => point(m[1], now, mdy)],
  [`(?:in |during |from )?(${Mx}(?: of)?,? ${Yx})`, (m, now) => point(m[1], now)],
  [`(?:in|during|last) ${M}`, (m, now) => ({ range: lastMonth(monthIdx(m[1]), now) })],
  [`(?:in|during|from|in the year|the year|year) ${Y}`, (m, now) => point(m[1], now)],
  [`last night`, (m, now) => { const y = new Date(addDays(sod(now), -1)); y.setHours(21); const t = new Date(sod(now)); t.setHours(3); return { range: [y.getTime(), t.getTime()] }; }],
  [`(this|yesterday) (morning|afternoon|evening)`, (m, now) => ({ range: oneDay(addDays(sod(now), m[1] === 'this' ? 0 : -1)), hours: HOURS[m[2]] })],
  [`(?<!usa )today`, (m, now) => point('today', now)],
  [`yesterday`, (m, now) => point('yesterday', now)],
  [`this week`, (m, now) => { const t = weekStart(now); return { range: [t, addDays(t, 7)] }; }],
  [`last week`, (m, now) => { const t = addDays(weekStart(now), -7); return { range: [t, addDays(t, 7)] }; }],
  [`(this|last) month`, (m, now) => { const d = new Date(now), k = d.getMonth() - (m[1] === 'last' ? 1 : 0); return { range: [ymd(d.getFullYear(), k), ymd(d.getFullYear(), k + 1)] }; }],
  [`(this|last) year`, (m, now) => { const y = new Date(now).getFullYear() - (m[1] === 'last' ? 1 : 0); return { range: [ymd(y, 0), ymd(y + 1, 0)] }; }],
  [`(?:about |around )?${N} ${U} ago`, (m, now) => { const n = num(m[1]); return n ? { range: relative(n, unitOf(m[2]), now) } : null; }],
  [`(?:in |during |over )?(?:the )?(?:last|past) (?:${N} )?${U}`, (m, now) => { const n = m[1] ? num(m[1]) : 1; return n ? { range: lastUnits(n, unitOf(m[2]), now) } : null; }],
  [`(in |during |over )?(?:the )?(this |last )?(spring|summer|autumn|fall|winter)(?:(?: of)? ${Y})?`, (m, now) => {
    if (!m[1] && !m[2] && !m[4]) return null;                  // "summer camp" no es una fecha
    return { range: season(SEASONS[m[3]], m[2] === 'last ', m[4] ? +m[4] : 0, now) };
  }],
  [`(?:on |during )?weekdays`, () => ({ weekdays: [1, 2, 3, 4, 5] })],
  [`(?:on |every )?${WD.replace(/([a-z])([|)])/g, '$1s$2')}`, (m) => ({ weekdays: [DAYS.indexOf(m[1].slice(0, -1))] })],
  [`(last|this) weekend`, (m, now) => { const t = addDays(weekStart(now), m[1] === 'last' ? -2 : 5); return { range: [t, addDays(t, 2)] }; }],
  [`(?:on |at |over )?(?:the )?weekends?`, () => ({ weekdays: [0, 6] })],
  [`(on|last) ${WD}`, (m, now) => {
    const today = sod(now), wd = new Date(today).getDay();
    let back = (wd - DAYS.indexOf(m[2]) + 7) % 7; if (m[1] === 'last' && back === 0) back = 7;
    return { range: oneDay(addDays(today, -back)) };
  }],
  [`(?:in the |every )(morning|afternoon|evening)s?`, (m) => ({ hours: HOURS[m[1]] })],
  [`(?:at|every) night`, () => ({ hours: HOURS.night })],
  [`(?:after midnight|in the early hours)`, () => ({ hours: [0, 6] })],
  [`(?:at|around) (?:noon|midday|lunchtime)`, () => ({ hours: [12, 15] })],
];
