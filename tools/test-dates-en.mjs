// Prueba de las fechas en inglés (search/dates.js con idioma 'en'). Uso: TZ=Europe/Madrid node tools/test-dates-en.mjs
import { parseDates } from '../search/dates.js';

const NOW = new Date(2026, 5, 17, 12, 0).getTime();            // miércoles 17 de junio de 2026
let bad = 0;
const day = (t) => { if (t === null) return '…'; const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
function check(text, want, { mdy = true, rest = '' } = {}) {
  const r = parseDates(text, NOW, 'en', mdy);
  const got = [r.from !== null || r.to !== null ? `${day(r.from)}/${day(r.to)}` : '', r.weekdays ? 'wd' + [...r.weekdays].join('') : '', r.hours ? 'h' + r.hours.join('-') : ''].filter(Boolean).join(' ');
  const ok = got === want && r.rest === rest;
  if (!ok) bad++;
  console.log(`${ok ? 'ok ' : 'MAL'} ${text} -> ${got}${ok ? '' : ` (se esperaba ${want}; resto «${r.rest}», se esperaba «${rest}»)`}   [${r.chips.map((c) => c.label).join(' | ')}]`);
}
check('today', '2026-06-17/2026-06-18');
check('yesterday', '2026-06-16/2026-06-17');
check('the day before yesterday', '2026-06-15/2026-06-16');
check('this week', '2026-06-15/2026-06-22');
check('last week', '2026-06-08/2026-06-15');
check('last month', '2026-05-01/2026-06-01');
check('last year', '2025-01-01/2026-01-01');
check('in March', '2026-03-01/2026-04-01');
check('in december', '2025-12-01/2026-01-01');
check('March 2025', '2025-03-01/2025-04-01');
check('in 2024', '2024-01-01/2025-01-01');
check('since 2025', '2025-01-01/…');
check('before May 2025', '…/2025-05-01');
check('after March 15, 2025', '2025-03-16/…');
check('until yesterday', '…/2026-06-17');
check('between March and May 2025', '2025-03-01/2025-06-01');
check('from Jan 5 to Feb 10 2025', '2025-01-05/2025-02-11');
check('between 2023 and 2024', '2023-01-01/2025-01-01');
check('March 5', '2026-03-05/2026-03-06');
check('on the 5th of March 2025', '2025-03-05/2025-03-06');
check('Dec 24', '2025-12-24/2025-12-25');
check('3/4/2025', '2025-03-04/2025-03-05');
check('3/4/2025', '2025-04-03/2025-04-04', { mdy: false });
check('25/4/2025', '2025-04-25/2025-04-26');
check('2025-04-25', '2025-04-25/2025-04-26');
check('2 weeks ago', '2026-05-31/2026-06-07');
check('a couple of days ago', '2026-06-15/2026-06-16');
check('last 10 days', '2026-06-08/2026-06-18');
check('in the past month', '2026-05-18/2026-06-18');
check('last summer', '2025-06-01/2025-09-01');
check('in the fall of 2024', '2024-09-01/2024-12-01');
check('on Mondays', 'wd1');
check('weekends', 'wd06');
check('weekdays', 'wd12345');
check('last weekend', '2026-06-13/2026-06-15');
check('on Monday', '2026-06-15/2026-06-16');
check('last wednesday', '2026-06-10/2026-06-11');
check('at night', 'h21-3');
check('on Fridays in the evening', 'wd5 h18-23');
check('yesterday morning', '2026-06-16/2026-06-17 h6-12');
check('potato omelette recipe last week', '2026-06-08/2026-06-15', { rest: 'potato omelette recipe' });
check('la semana pasada', '2026-06-08/2026-06-15');             // en inglés siguen valiendo las españolas
// Lo que no es una fecha se queda como texto.
for (const t of ['summer camp', 'may the force be with you', 'usa today', 'march madness', 'monday.com', '"last week"', 'fall guys', 'windows 11', 'nights in rome']) check(t, '', { rest: t });
// Y con la interfaz en español, el inglés no se interpreta.
if (parseDates('last week', NOW, 'es').active) { bad++; console.log('MAL last week se interpreta en español'); }
console.log(bad ? `RESULTADO: ${bad} MAL` : 'RESULTADO: todo bien (0 MAL)');
process.exit(bad ? 1 : 0);
