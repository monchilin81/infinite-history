// Prueba del service worker (background.js) fuera de Brave: chrome.* y v3/store.js simulados en memoria.
// Comprueba: diario con la URL limpia, creación inicial de la v3 (y que no se hace si ya hay datos),
// bloqueo automático (pantalla bloqueada y 30 min sin usar) y que no se importa db.js.
// Uso: node tools/test-background.mjs
import { register } from 'node:module';
import { readFileSync } from 'node:fs';

let fails = 0;
const check = (name, ok, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'OK ' : 'MAL'} ${name}${extra ? ' — ' + extra : ''}`); };

// 1) background.js no debe tocar la base v2
const src = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
check('background.js no importa db.js', !/from\s+['"]\.\/db\.js['"]/.test(src) && !/import\(['"]\.\/db\.js/.test(src));
check('background.js no abre la base v2 por su nombre', !/indexedDB\.open\(/.test(src));

// 2) v3/store.js simulado (en memoria) en lugar del de verdad
const storeMock = `
const S = globalThis.__ih3 = globalThis.__ih3 || { meta: null, journal: [], saved: [], alert: null };
export async function appendJournal(rec) {
  if (S.alert) throw Object.assign(new Error(S.alert), { code: 'IH_CRYPTO_MISSING' });
  S.journal.push({ key: S.journal.length + 1, rec });
}
export async function cryptoAlert() { return S.alert; }
export async function getMeta(k) { return k === 'snapshot' ? S.meta : null; }
export async function readJournal(after = 0) { return S.journal.filter(r => r.key > after); }
export async function saveSnapshot(model, upTo, { expectGen } = {}) {
  if (expectGen !== undefined && (S.meta ? S.meta.gen : null) !== expectGen) throw Object.assign(new Error('conflicto'), { code: 'IH3_CONFLICT' });
  S.meta = { gen: 1, journalUpTo: upTo, counts: { pages: model.pages.length, visits: model.visits.length } };
  S.saved.push(model);
  return S.meta;
}`;
register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.endsWith('/v3/store.js') || spec === './v3/store.js') return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(storeMock)}), shortCircuit: true };
  return next(spec, ctx);
}`));

// 3) chrome.* simulado
const listeners = {};
const ev = (name) => ({ addListener: (fn) => { (listeners[name] = listeners[name] || []).push(fn); } });
const local = {}, session = {};
const area = (o) => ({
  get: async (k) => { const ks = k == null ? Object.keys(o) : Array.isArray(k) ? k : [k]; const r = {}; for (const x of ks) if (x in o) r[x] = o[x]; return r; },
  set: async (v) => { Object.assign(o, v); },
  remove: async (k) => { for (const x of (Array.isArray(k) ? k : [k])) delete o[x]; }
});
const NOW = Date.now();
const TOK = 'q8ZfK2mN7xR4tB9wLp3VcY6hJd1sGa5E';
const braveHistory = [
  { url: `https://ejemplo.com/cb?code=${TOK}&state=${TOK}`, title: 'Volver', lastVisitTime: NOW - 3600e3 },
  { url: 'https://es.wikipedia.org/wiki/Madrid', title: 'Madrid', lastVisitTime: NOW - 7200e3 },
  { url: 'chrome://settings/', title: 'Ajustes', lastVisitTime: NOW - 100 }
];
const alarms = new Map();
const badge = { text: '' };
let dbsList = [];
globalThis.indexedDB = { databases: async () => dbsList };
globalThis.chrome = {
  history: {
    onVisited: ev('onVisited'),
    search: async () => braveHistory,
    getVisits: async ({ url }) => {
      const it = braveHistory.find(h => h.url === url);
      return it ? [{ visitTime: it.lastVisitTime, transition: 'link', visitId: '7', referringVisitId: '0' }, { visitTime: it.lastVisitTime - 1000, transition: 'typed', visitId: '6', referringVisitId: '0' }] : [];
    }
  },
  storage: { local: area(local), session: area(session) },
  action: { setBadgeText: async ({ text }) => { badge.text = text; }, setBadgeBackgroundColor: async () => {}, setPopup: async () => {}, openPopup: async () => {}, onClicked: ev('actionClicked') },
  notifications: { create: async () => {} },
  commands: { onCommand: ev('onCommand') },
  tabs: { query: async () => [], create: async () => {}, update: async () => {} },
  windows: { update: async () => {} },
  runtime: { getURL: (p) => 'chrome-extension://id/' + p, onInstalled: ev('onInstalled'), onStartup: ev('onStartup') },
  idle: { onStateChanged: ev('idle') },
  alarms: {
    get: async (n) => alarms.get(n), create: async (n, o) => { alarms.set(n, { name: n, ...o }); },
    onAlarm: ev('onAlarm')
  }
};
const lockCalls = [];
Object.defineProperty(globalThis, 'navigator', { value: { locks: { request: async (name, fn) => { lockCalls.push(name); return fn({ name }); } } }, configurable: true });

const origInfo = console.info; console.info = () => {};
await import('../background.js');
const S = globalThis.__ih3;
const tick = () => new Promise(r => setTimeout(r, 20));
await tick();

check('listeners en el nivel superior', ['onVisited', 'idle', 'onAlarm', 'onCommand', 'actionClicked', 'onInstalled', 'onStartup'].every(n => listeners[n] && listeners[n].length === 1));
check('alarma de bloqueo creada (cada 5 min)', alarms.get('ih-autolock')?.periodInMinutes === 5);

// Visita con token -> el diario guarda la URL limpia
for (const fn of listeners.onVisited) fn(braveHistory[0]);
for (const fn of listeners.onVisited) fn(braveHistory[2]);
await tick();
check('diario: una visita (la interna no se guarda)', S.journal.length === 1);
check('diario: URL sin secretos', S.journal[0]?.rec.url === 'https://ejemplo.com/cb', S.journal[0]?.rec.url);
check('diario: tipo de transición y id de visita', S.journal[0]?.rec.tr === 1 && S.journal[0]?.rec.vid === 7);

// Con base v2 presente: no se crea la v3
dbsList = [{ name: 'infinite_history', version: 3 }];
for (const fn of listeners.onInstalled) fn({ reason: 'update' });
await tick();
check('con datos v2: no crea la v3 (lo hace la migración)', S.meta === null && S.saved.length === 0);

// Primera instalación: se crea desde Brave dentro del candado
dbsList = [];
for (const fn of listeners.onInstalled) fn({ reason: 'install' });
await tick();
check('primera instalación: v3 creada', S.meta !== null && S.saved.length === 1);
check('primera instalación: con el candado ih3-snapshot', lockCalls.includes('ih3-snapshot'));
const m = S.saved[0];
check('primera instalación: URLs limpias, sin internas', m && m.pages.map(p => p.url).sort().join(' ') === 'https://ejemplo.com/cb https://es.wikipedia.org/wiki/Madrid', m && m.pages.map(p => p.url).join(' '));
check('primera instalación: visitas de Brave + diario sin duplicar', m && m.visits.length === 4, m && String(m.visits.length));
check('primera instalación: diario integrado hasta su última clave', S.meta.journalUpTo === 1);
check('estado guardado en v3_bootstrap', local.v3_bootstrap?.done === true);

// Si ya existe, no se vuelve a crear
for (const fn of listeners.onStartup) fn();
await tick();
check('ya existe: no se toca', S.saved.length === 1);

// Bloqueo automático
session['ih.key'] = 'clave'; session['ih.lastUse'] = Date.now() - 5 * 60e3;
for (const fn of listeners.onAlarm) fn({ name: 'ih-autolock' });
await tick();
check('alarma: usada hace 5 min -> sigue desbloqueado', session['ih.key'] === 'clave');
session['ih.lastUse'] = Date.now() - 31 * 60e3;
for (const fn of listeners.onAlarm) fn({ name: 'otra' });
await tick();
check('otra alarma: no hace nada', session['ih.key'] === 'clave');
for (const fn of listeners.onAlarm) fn({ name: 'ih-autolock' });
await tick();
check('alarma: 31 min sin usar -> clave borrada', !('ih.key' in session));
session['ih.key'] = 'clave'; session['ih.lastUse'] = Date.now();
for (const fn of listeners.idle) fn('idle');
await tick();
check('inactivo (sin bloquear pantalla): sigue desbloqueado', session['ih.key'] === 'clave');
for (const fn of listeners.idle) fn('locked');
await tick();
check('pantalla bloqueada -> clave borrada', !('ih.key' in session));

// v0.10.1: con la configuración del cifrado desaparecida (posible manipulación) no se guarda nada en claro:
// la visita no se guarda, se avisa con un mensaje claro y el «!»; tampoco se crea la v3.
S.alert = 'La configuración del cifrado ha desaparecido: posible manipulación.';
delete local.capture_errors; badge.text = '';
const nBefore = S.journal.length, savedBefore = S.saved.length;
const origErr = console.error; console.error = () => {};
for (const fn of listeners.onVisited) fn(braveHistory[1]);
await tick();
check('cifrado desaparecido: la visita NO se guarda', S.journal.length === nBefore);
check('cifrado desaparecido: se apunta desde cuándo para recuperar de Brave al desbloquear (ih.hold)', Number.isFinite(local['ih.hold']?.since) && local['ih.hold'].count === 1);
check('cifrado desaparecido: aviso claro y «!»', /posible manipulación/.test(local.capture_errors?.last_error || '') && badge.text === '!', local.capture_errors?.last_error);
S.meta = null;
for (const fn of listeners.onStartup) fn();
await tick();
console.error = origErr;
check('cifrado desaparecido: al arrancar no crea la v3 y deja el «!»', S.saved.length === savedBefore && badge.text === '!');
S.alert = null;

console.info = origInfo;
console.log(fails ? `\n${fails} FALLO(S)` : '\nTodo bien');
process.exit(fails ? 1 : 0);
