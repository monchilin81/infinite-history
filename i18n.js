// i18n.js — idioma de la interfaz: español si el navegador está en español; si no, inglés.
// El código y el HTML se escriben en español; los textos ingleses están en i18n-en.js.
//   $t('Cerrar')  ·  $t`${n} páginas`  (la clave es «{0} páginas»)
// Funciona igual en las páginas, en el service worker y en node (pruebas: siempre español).
import EN from './i18n-en.js';

function uiLanguage() {
  try { return chrome.i18n.getUILanguage() || 'en'; } catch { return 'es'; }
}
const ui = uiLanguage();
export const LANG = /^es\b/i.test(ui) ? 'es' : 'en';
// Formato de números y fechas: el inglés del navegador si lo es (EE. UU., Reino Unido…); si no, el internacional.
export const LOC = LANG === 'es' ? 'es-ES' : /^en\b/i.test(ui) ? (ui === 'en' ? 'en-US' : ui) : 'en-GB';
// 3/4/2025: mes/día en Estados Unidos; día/mes en el resto.
export const MDY = LOC === 'en-US';

const lookup = (key) => (LANG === 'es' ? key : Object.hasOwn(EN, key) ? EN[key] : key);

export function $t(s, ...vals) {
  if (typeof s === 'string') return lookup(s);
  const key = s.reduce((a, part, i) => a + (i ? `{${i - 1}}` : '') + part, '');
  return lookup(key).replace(/\{(\d+)\}/g, (_, i) => String(vals[i]));
}

const MES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sept', 'oct', 'nov', 'dic'];
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const monthShort = (m) => (LANG === 'es' ? MES : MONTH)[m];
// «5 mar 2025» / «Mar 5, 2025»
export function dayText(d, withYear) {
  return LANG === 'es' ? `${d.getDate()} ${monthShort(d.getMonth())}${withYear ? ' ' + d.getFullYear() : ''}`
    : `${monthShort(d.getMonth())} ${d.getDate()}${withYear ? ', ' + d.getFullYear() : ''}`;
}

// Páginas: traduce lo que viene escrito en el HTML. Solo toca textos que estén en el diccionario.
function translatePage() {
  document.documentElement.lang = LANG;
  if (LANG === 'es') return;
  const tr = (v) => { const k = v.replace(/\s+/g, ' ').trim(); return k && Object.hasOwn(EN, k) ? v.match(/^\s*/)[0] + EN[k] + v.match(/\s*$/)[0] : v; };
  document.title = tr(document.title);
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) { const n = walker.currentNode; const v = tr(n.nodeValue); if (v !== n.nodeValue) n.nodeValue = v; }
  for (const attr of ['placeholder', 'title', 'aria-label']) {
    for (const e of document.querySelectorAll(`[${attr}]`)) e.setAttribute(attr, tr(e.getAttribute(attr)));
  }
}
if (typeof document !== 'undefined' && document.body && typeof chrome !== 'undefined' && chrome.runtime) translatePage();
