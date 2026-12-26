// v3/sanitize.js — quita SECRETOS de las URLs antes de guardarlas (F4).
//
// Decisión: la página se tiene que seguir encontrando (el buscador usa las palabras de la ruta y el
// título); el token, en cambio, da igual perderlo. Por eso solo se quitan trozos que son a la vez:
//   1) parámetros con nombre de secreto (token, state, code, sig, X-Amz-Signature…) cuyo valor
//      parece aleatorio (largo y con mezcla de letras, números y mayúsculas);
//   2) fragmentos (#…) con forma de token, o de páginas de inicio de sesión que no son un ancla normal;
//   3) trozos aleatorios largos de la ruta en enlaces de un solo uso (/reset/<token>, /magic-link/<token>…),
//      que se sustituyen por «…»; y los ;jsessionid=… de la ruta.
// v0.10.1 (M5): también el usuario:contraseña@ de la URL; contraseñas (pass, password, pwd…) de 6 caracteres o
// más; claves de API (api-key, x-api-key…), authkey, rlkey; invitaciones (invite=, invitation_token=,
// /shared_invite/…, /invite/<código>, discord.gg, chat.whatsapp.com, t.me/+…); códigos numéricos de verificación
// (6–8 cifras) en verification_code/otp/… (y en code/token/pin en páginas de verificación); el hash del inicio de
// sesión de Telegram; enlaces de WeTransfer; y firmas acabadas en «sig» (psig, midsig…).
// Nunca cambia el esquema, el host ni el resto de la URL: se trabaja sobre el texto original, trozo a
// trozo, sin volver a serializar con URL()/URLSearchParams (que cambiarían la codificación).
// Pura, determinista e idempotente: sanitizeUrl(sanitizeUrl(u)) === sanitizeUrl(u).

export const PATH_MARK = '%E2%80%A6';   // «…» ya codificado: la URL sigue siendo canónica

// ---------- ¿parece aleatorio? ----------

const JWT_RE = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*$/;

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function entropy(s) {
  const f = new Map();
  for (const c of s) f.set(c, (f.get(c) || 0) + 1);
  let h = 0;
  for (const n of f.values()) { const p = n / s.length; h -= p * Math.log2(p); }
  return h;
}

const cls = (c) => (c >= 'a' && c <= 'z') ? 1 : (c >= 'A' && c <= 'Z') ? 2 : (c >= '0' && c <= '9') ? 3 : 0;

// Mira el valor ya decodificado. minLen = caracteres alfanuméricos mínimos.
// Señales: JWT; hexadecimal largo con letras y números; muchos cambios de tipo de carácter
// (minúscula/mayúscula/número) como en base64; o solo letras pero sin apenas vocales (no son palabras).
export function looksRandom(value, minLen = 16) {
  let v = String(value || '');
  for (let k = 0; k < 2 && /%[0-9A-Fa-f]{2}/.test(v); k++) v = safeDecode(v);   // doble codificación
  if (JWT_RE.test(v)) return true;
  if (/\s/.test(v)) return false;                       // texto con espacios: es una búsqueda, no un token
  if (/^(\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(v)) return false;   // una URL o una ruta: se limpia aparte
  const core = v.replace(/[^A-Za-z0-9]/g, '');
  if (core.length < minLen) return false;
  const H = entropy(core);
  if (/^[0-9]+$/.test(core)) return core.length >= Math.max(minLen, 16) && H >= 2.8;   // id numérico largo
  if (/^[0-9a-f]+$/i.test(core) && /[0-9]/.test(core) && /[a-f]/i.test(core)) {
    const digits = core.replace(/[^0-9]/g, '').length;
    return digits >= 3 && core.length - digits >= 3 && H >= 3.0;
  }
  if (H < 3.0) return false;
  let sw = 0;
  // Cambios de tipo de carácter; el paso de mayúscula a minúscula no cuenta (inicio de palabra en CamelCase).
  for (let i = 1; i < core.length; i++) {
    const a = cls(core[i - 1]), b = cls(core[i]);
    if (a !== b && !(a === 2 && b === 1)) sw++;
  }
  const rate = sw / (core.length - 1);
  if (rate >= 0.22) return true;
  // Solo letras (o casi): las palabras tienen ~40 % de vocales; una cadena aleatoria, ~20 %.
  const letters = core.replace(/[^A-Za-z]/g, '');
  if (letters.length >= Math.max(minLen, 20)) {
    const vow = (letters.match(/[aeiouAEIOU]/g) || []).length / letters.length;
    if (vow < 0.28 && H >= 3.6) return true;
  }
  return false;
}

// ---------- nombres de parámetro ----------

// Siempre secretos (si el valor no está vacío ni es un sí/no): contraseñas, OTP, claves de API, tokens
// de acceso y firmas de URLs firmadas.
const ALWAYS = new Set([
  'password', 'passwd', 'pwd', 'otp', 'otp_code', 'otpcode', 'totp', 'secret', 'client_secret',
  'api_key', 'apikey', 'access_token', 'accesstoken', 'id_token', 'idtoken', 'refresh_token', 'refreshtoken',
  'jwt', 'samlrequest', 'samlresponse', 'saml_request', 'saml_response',
  'x-amz-signature', 'x-amz-credential', 'x-amz-security-token',
  'x-goog-signature', 'x-goog-credential', 'oauth_token', 'oauth_verifier', 'code_verifier'
]);
const TRIVIAL = /^(|0|1|true|false|yes|no|null|undefined|on|off|si|sí)$/i;

// Secretos solo si el valor parece aleatorio. Lista explícita + patrones de nombre.
const EXACT = new Set([
  'token', 'tok', 'auth', 'code', 'oobcode', 'oauth2code', 'oauth_code', 'authorization_code',
  'verification_code', 'verificationcode', 'preauthorizationcode', 'session_code', 'login_code', 'magic_code',
  'activation_code', 'confirmation_code', 'reset_code', 'user_code', 'usercode', 'device_code',
  'key', 'sig', 'session', 'sid', 'ssid', 'sidt', 'osidt', 'ticket', 'tickets', 'nonce', 'state',
  'relaystate', 'session_state', 'auth_state', 'magic', 'magic_link', 'rapt', 'hmac', 'login', 'loginlink',
  'sectok', 'sesskey', 'key-pair-id', 'sk', 'clave'
]);
// v0.10.1 (M5). Contraseñas: se quitan si el valor tiene 6 caracteres o más (y siempre, si no es trivial, para
// password/passwd/pwd, que están en ALWAYS). pwd=/ruta (un directorio) se queda.
const PW_NAMES = new Set(['pass', 'passwd', 'password', 'pwd', 'contrasena', 'contraseña', 'passcode', 'pass_code']);
// Se quitan si el valor no es trivial y tiene al menos LONG_MIN caracteres: claves de API, claves de enlaces
// compartidos (rlkey de Dropbox, authkey de OneDrive), invitaciones de un solo uso y cookies de sesión.
const LONG_MIN = { key: 8, invite: 10, session: 12 };
const LONG = new Map([
  ['authkey', 'key'], ['auth_key', 'key'], ['rlkey', 'key'], ['x-api-key', 'key'], ['api-key', 'key'],
  ['invite', 'invite'], ['invite_code', 'invite'], ['invitecode', 'invite'], ['invite_token', 'invite'],
  ['invitation', 'invite'], ['invitation_code', 'invite'], ['invitation_token', 'invite'], ['invitationtoken', 'invite'],
  ['phpsessid', 'session'], ['jsessionid', 'session'], ['aspsessionid', 'session'], ['cfid', 'session'], ['cftoken', 'session'],
]);
const LONG_PATTERNS = [[/-?api-?key$/, 'key'], [/api[-_]key$/, 'key']];
// Códigos de verificación numéricos (6–8 cifras): con estos nombres, siempre; con nombres genéricos
// (code, token, pin), solo en páginas de inicio de sesión o verificación.
const CODE_NAMES = new Set(['verification_code', 'verificationcode', 'verify_code', 'otp', 'otp_code', 'otpcode', 'totp',
  'confirmation_code', 'confirm_code', 'activation_code', 'login_code', 'magic_code', 'reset_code', 'security_code',
  'sms_code', 'smscode', 'auth_code', 'authcode', 'mfa_code', 'twofactor_code', 'one_time_code', 'onetimecode', 'passcode']);
const GENERIC_CODE = new Set(['code', 'token', 'pin', 'otc', 'c']);
const NUM_CODE = /^\d{6,8}$/;
const PATTERNS = [
  /token$/,                                  // statetoken, csrftoken, redir_token, authenticity_token…
  /(^|[_.-])ticket$/, /^__clerk_ticket$/,
  /sig$/, /signature$/,                      // sig, psig, midsig, openid.sig, x-amz-signature…
  /sessionid$/, /session_id$/, /sessid$/,
  /secret$/, /(^|[_.-])nonce$/,
  /apikey$/, /api_key$/, /jwt/, /password/,
  /verifier$/, /assertion$/, /authcode$/, /auth_code$/
];

function normName(rawName) {
  return safeDecode(rawName.replace(/\+/g, ' ')).trim().toLowerCase();
}

function nameKind(n) {
  if (!n) return null;
  if (PW_NAMES.has(n) || /pass(word|wd)/.test(n)) return 'pw';
  if (ALWAYS.has(n)) return 'always';
  if (LONG.has(n)) return 'long';
  for (const [re] of LONG_PATTERNS) if (re.test(n)) return 'long';
  if (EXACT.has(n)) return 'random';
  for (const re of PATTERNS) if (re.test(n)) return 'random';
  return null;
}

// Longitud mínima del valor según lo genérico que es el nombre: 'state', 'code', 'key'… se usan para
// cosas normales (provincia, idioma, clave de producto), así que fuera de un flujo de inicio de sesión
// se pide un valor más largo. sesskey (Moodle) es corto pero es la clave de la sesión.
const GENERIC = new Set(['code', 'state', 'key', 'auth', 'session', 'login', 'tickets', 'ticket', 'magic', 'sid', 'ssid', 'sk']);
function minLenFor(n, ctx) {
  if (n === 'sesskey') return 8;
  if (GENERIC.has(n)) return ctx.oauth ? 12 : 20;
  return ctx.auth ? 12 : 16;                  // en páginas de inicio de sesión, tokens más cortos también
}
function longMin(n) {
  const k = LONG.get(n) || (LONG_PATTERNS.find(([re]) => re.test(n)) || [])[1] || 'key';
  return LONG_MIN[k];
}

// ¿La consulta es de un flujo OAuth/OpenID/SAML? (para 'state' y 'code' cortos)
const OAUTH_KEYS = /(^|&)(response_type|client_id|redirect_uri|code_challenge|scope|session_state|samlrequest|samlresponse|relaystate)=/i;

// ---------- reglas ----------

// Partes de host o de ruta que indican una página de inicio de sesión o de enlace de un solo uso.
const AUTH_WORD = /(^|[-_.])(log-?in|sign-?in|signin|sign_in|signon|auth|oauth2?|openid|authori[sz]e|authenticate|authentication|callback|sso|saml2?|verify|verification|reset|confirm|confirmation|magic|magic-?link|magiclink|activate|activation|passwordless|password|otp|2fa|mfa|restablecer|recuperar|verificar|confirmar)([-_.]|$)/i;
// En el host también «accounts» (accounts.google.com…); en la ruta no («/account/» es la página de la cuenta).
const AUTH_HOST = /^(accounts?|id|idp|identity|login|auth|sso|signin|secure)$/i;
// Palabras de la ruta tras las que suele ir un token de un solo uso.
const ONE_TIME_WORD = /^(reset|reset[-_]?password|password[-_]?reset|reset[-_]?pass|forgot[-_]?password|verify|verify[-_]?email|email[-_]?verification|verification|confirm|confirm[-_]?email|confirmation|confirm[-_]?account|magic|magic[-_]?link|magiclink|activate|activation|invite|invitation|invitations|accept[-_]?invite|token|tokens|login|signin|sign[-_]in|auth|sso|passwordless|one[-_]?time|otp|unsubscribe|email[-_]?confirm|validate|validation|set[-_]?password|new[-_]?password|recover|recovery|shared[-_]?invite|joinchat|restablecer|recuperar|verificar|confirmar)$/i;
// Tras estas palabras van códigos de invitación de un solo uso, a menudo cortos (8+ caracteres).
const INVITE_WORD = /^(invite|invites|invitation|invitations|accept[-_]?invite|shared[-_]?invite|joinchat)$/i;

function isAuthPage(host, path) {
  for (const lbl of host.toLowerCase().split('.')) if (AUTH_WORD.test(lbl) || AUTH_HOST.test(lbl)) return true;
  for (const seg of path.split('/')) if (seg && AUTH_WORD.test(safeDecode(seg))) return true;
  return false;
}

// Ancla normal (#seccion, #slide-3, #h.p_1234): palabras, sin pinta de token.
function isPlainAnchor(frag) {
  const f = safeDecode(frag);
  if (!f) return true;
  if (f.length > 64) return false;
  if (!/^[\p{L}\p{N}_.:~!-]+$/u.test(f)) return false;
  return !looksRandom(f, 12);
}

// Quita los parámetros secretos de una cadena «a=1&b=2» (sin «?»). Devuelve la cadena nueva (igual,
// byte a byte, si no hay nada que quitar). ctx = { auth, oauth, depth } (y apunta dropped/nested).
function cleanParams(qs, ctx) {
  if (!qs) return qs;
  ctx.tg = /(^|&)auth_date=\d+(&|$)/.test(qs);         // widget de inicio de sesión de Telegram
  const parts = qs.split('&');
  const out = [];
  let changed = false;
  for (const part of parts) {
    const eq = part.indexOf('=');
    const rawName = eq >= 0 ? part.slice(0, eq) : part;
    const rawVal = eq >= 0 ? part.slice(eq + 1) : '';
    const val = safeDecode(rawVal);
    const n = normName(rawName);
    const kind = nameKind(n);
    let drop = false;
    if (kind === 'pw') drop = !TRIVIAL.test(val) && !val.startsWith('/') && (val.length >= 6 || ALWAYS.has(n));   // pwd=/ruta: directorio
    else if (kind === 'always') drop = !TRIVIAL.test(val);
    else if (kind === 'long') drop = !TRIVIAL.test(val) && val.length >= longMin(n);
    else if (kind === 'random') drop = looksRandom(val, minLenFor(n, ctx));
    else drop = JWT_RE.test(val);                           // un JWT, se llame como se llame
    // Códigos numéricos de verificación (6–8 cifras) y el hash del inicio de sesión de Telegram.
    if (!drop && NUM_CODE.test(val) && (CODE_NAMES.has(n) || (ctx.auth && GENERIC_CODE.has(n)))) drop = true;
    if (!drop && n === 'hash' && ctx.tg && /^[0-9a-f]{32,}$/i.test(val)) drop = true;
    if (drop) { changed = true; ctx.dropped = true; continue; }
    // URL anidada (continue=, redirect_uri=, next=, state=/ruta?…): se limpia también (como mucho dos niveles).
    if (ctx.depth < 2 && /^(https?:\/\/|\/[^\/])/i.test(val) && /[?#;\/]/.test(val.slice(1))) {
      const rel = val[0] === '/';
      const base = 'https://relativa.invalid';
      let inner = clean(rel ? base + val : val, new Set(), ctx.depth + 1);
      if (rel) inner = inner.slice(base.length);
      if (inner !== val) { out.push(rawName + '=' + encodeURIComponent(inner)); changed = true; ctx.nested = true; continue; }
    }
    out.push(part);
  }
  return changed ? out.join('&') : qs;
}

// Cola de un flujo OAuth en el fragmento que, sin el token, no aporta nada.
const OAUTH_TAIL = /^(token_type|expires_in|expires_at|scope|type|state|session_state|authuser|prompt|client_info|sb|iss)$/i;

// Fragmento sin «#». Devuelve el nuevo ('' para quitarlo entero).
function cleanFragment(frag, ctx) {
  const dec = safeDecode(frag);
  // Token suelto: JWT o una sola cadena larga aleatoria (base64, hex, uuid…). Lo que lleva puntos,
  // barras o «%» (nombres de archivo, rutas) no se trata como token.
  if (JWT_RE.test(dec) || (/^[A-Za-z0-9_~+-]{24,}={0,2}$/.test(dec) && looksRandom(dec, 24))) return '';
  // Ruta de SPA con parámetros: «#/ruta?a=1&b=2» -> se limpian los parámetros y se conserva la ruta.
  const q = frag.indexOf('?');
  if (q >= 0) {
    const route = frag.slice(0, q), qs = frag.slice(q + 1);
    const c = cleanParams(qs, { ...ctx, oauth: ctx.oauth || OAUTH_KEYS.test(qs) });
    return c === qs ? frag : (c ? route + '?' + c : route);
  }
  // Parámetros directos: «#access_token=…&token_type=bearer&expires_in=3600»
  if (/^[^=&\/#]+=/.test(frag)) {
    const c = cleanParams(frag, { ...ctx, oauth: true });
    if (c === frag) return frag;
    const left = c ? c.split('&').map(p => normName(p.split('=')[0])) : [];
    return left.every(k => OAUTH_TAIL.test(k)) ? '' : c;
  }
  // Ruta de SPA sin parámetros («#/authenticate/org/empresa»): se conserva (tiene palabras), salvo los
  // trozos aleatorios largos, que pasan a «…» como en la ruta normal.
  if (frag.startsWith('/') || frag.startsWith('!/')) {
    const segs = frag.split('/');
    let changed = false;
    for (let i = 1; i < segs.length; i++) {
      const d = safeDecode(segs[i]);
      if (d && /^[A-Za-z0-9_.~=-]+$/.test(d) && (JWT_RE.test(d) || looksRandom(d, 24))) { segs[i] = PATH_MARK; changed = true; }
    }
    return changed ? segs.join('/') : frag;
  }
  // Página de inicio de sesión: solo se conserva un ancla normal.
  if (ctx.auth && !isPlainAnchor(frag)) return '';
  return frag;
}

// Ruta: «;jsessionid=…» fuera; tras una palabra de enlace de un solo uso, trozos aleatorios largos -> «…».
// Enlaces de un solo uso de servicios concretos (v0.10.1, M5): devuelve true si el trozo i de la ruta es el código.
//   WeTransfer: /downloads/<id>/<clave>…  · we.tl/t-<código>  · discord.gg/<código>  · chat.whatsapp.com/<código>
//   t.me/+<código> y t.me/joinchat/<código> (este último, por INVITE_WORD).
function serviceToken(host, segs, i, d) {
  const h = host.toLowerCase();
  if (/(^|\.)wetransfer\.com$/.test(h)) return segs.slice(1, i).some((x) => /^downloads$/i.test(x)) && /^[0-9a-f]{6,}$/i.test(d);
  if (h === 'we.tl') return /^t-[A-Za-z0-9]{6,}$/.test(d);
  if (h === 'discord.gg' || /(^|\.)chat\.whatsapp\.com$/.test(h)) return i === 1 && /^[A-Za-z0-9_-]{6,}$/.test(d);
  if (h === 't.me' || h === 'telegram.me') return i === 1 && /^\+[A-Za-z0-9_-]{8,}$/.test(d);
  return false;
}

// Ruta: «;jsessionid=…» fuera; tras una palabra de enlace de un solo uso, trozos aleatorios largos -> «…»
// (tras una palabra de invitación, también los cortos de 8+); y los códigos de servicios concretos.
function cleanPath(path, hits, host = '') {
  let p = path;
  const js = p.replace(/;(jsessionid|phpsessid|sessionid)=[^\/;?#]*/gi, '');
  if (js !== p) { hits.add('path-session'); p = js; }
  if (!p.includes('/')) return p;
  const segs = p.split('/');
  let after = false, invite = false, changed = false;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (!s) continue;
    const d = safeDecode(s);
    if (JWT_RE.test(d)) { segs[i] = PATH_MARK; changed = true; continue; }
    if (serviceToken(host, segs, i, d)) { segs[i] = PATH_MARK; changed = true; continue; }
    // Sin puntos: «id.apps.googleusercontent.com», «archivo.pdf»… no son tokens.
    if (after && /^[A-Za-z0-9_~=-]+$/.test(d)) {
      const core = d.replace(/[^A-Za-z0-9]/g, '').length;
      if ((core >= 24 && looksRandom(d, 24)) || (invite && core >= 8 && looksRandom(d, 8))) { segs[i] = PATH_MARK; changed = true; continue; }
    }
    if (ONE_TIME_WORD.test(d)) after = true;
    if (INVITE_WORD.test(d)) invite = true;
  }
  if (changed) { hits.add('path-token'); p = segs.join('/'); }
  return p;
}

const URL_RE = /^(https?:\/\/[^\/?#]*)([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/i;

function clean(url, hits, depth) {
  const m = URL_RE.exec(url);
  if (!m) return url;                                     // no es http(s) o no se entiende: tal cual
  let host;
  try { host = new URL(url).hostname; } catch { return url; }
  // usuario:contraseña@ (userinfo) fuera: el host y el resto, tal cual.
  let origin = m[1];
  const at = origin.lastIndexOf('@');
  if (at > origin.indexOf('//') + 1) { origin = origin.slice(0, origin.indexOf('//') + 2) + origin.slice(at + 1); hits.add('userinfo'); }
  const path = cleanPath(m[2] || '', hits, host);
  let query = m[3] || '';                                 // con «?»
  let frag = m[4] || '';                                  // con «#»
  const auth = isAuthPage(host, m[2] || '');
  const oauth = auth || OAUTH_KEYS.test(query.slice(1));

  if (query.length > 1) {
    const ctx = { auth, oauth, depth, nested: false, dropped: false };
    const c = cleanParams(query.slice(1), ctx);
    if (c !== query.slice(1)) {
      if (ctx.dropped) hits.add('param');
      if (ctx.nested) hits.add('nested');
      query = c ? '?' + c : '';
    }
  }
  if (frag.length > 1) {
    const c = cleanFragment(frag.slice(1), { auth, oauth, depth, nested: false });
    if (c !== frag.slice(1)) { hits.add('fragment'); frag = c ? '#' + c : ''; }
  }
  return origin + path + query + frag;
}

// Devuelve { url, rules } con las reglas aplicadas: 'param', 'nested' (solo dentro de una URL anidada),
// 'fragment', 'path-token', 'path-session', 'userinfo'.
export function sanitizeUrlDetailed(url) {
  if (typeof url !== 'string' || !url) return { url, rules: [] };
  const hits = new Set();
  let out;
  try { out = clean(url, hits, 0); } catch { return { url, rules: [] }; }
  return { url: out, rules: [...hits] };
}

export function sanitizeUrl(url) {
  return sanitizeUrlDetailed(url).url;
}
