// Pruebas de v3/sanitize.js (quitar secretos de las URLs). Casos sintéticos y, si se pasa una
// exportación, recuento sobre el historial real SIN mostrar ninguna URL.
// Uso: node tools/test-sanitize.mjs [export.json]
import { readFileSync } from 'node:fs';
import { sanitizeUrl, sanitizeUrlDetailed, looksRandom, PATH_MARK } from '../v3/sanitize.js';

let fails = 0;
const check = (name, ok, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'OK ' : 'MAL'} ${name}${extra ? ' — ' + extra : ''}`); };
const same = (u) => { const r = sanitizeUrl(u); check(`se conserva: ${u}`, r === u, r === u ? '' : '-> ' + r); };
const to = (u, want) => { const r = sanitizeUrl(u); check(`${u}\n      -> ${want}`, r === want, r === want ? '' : 'sale ' + r); };

// Tokens inventados (con forma de token real; no salen de ningún historial).
const T32 = 'q8ZfK2mN7xR4tB9wLp3VcY6hJd1sGa5E';
const T43 = 'Xk9_aP2mQz7Lr4Tn8Wc1Vb6Hy3Js5Df0Gu-Ei2Ro7Ka';
const HEX40 = '3f9a1c7e5b2d8f0a4c6e1b3d5f7a9c2e4b6d8f01';
const JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwiZXhwIjo5OTk5OTk5OTk5fQ.Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA';
const LOWER = 'kxqzvbtrwplmnhgfdjcsyxqkzvbt';   // solo minúsculas, sin apenas vocales

console.log('— looksRandom');
check('token base64url largo', looksRandom(T43));
check('hex de 40', looksRandom(HEX40));
check('JWT', looksRandom(JWT));
check('minúsculas sin vocales', looksRandom(LOWER, 20));
for (const w of ['madrid', 'es', 'zapatillas-running-hombre-talla-44', 'MiDocumentoDeTrabajoFinal', 'universidad-francisco-de-vitoria',
  'como hacer pan casero', 'producto12345', '2026-11-21T18:00:00', 'universidadfranciscodevitoriamadrid', 'aaaaaaaaaaaaaaaaaaaaaaaa1'])
  check(`no aleatorio: ${w}`, !looksRandom(w, 12));

console.log('— parámetros con nombre de secreto');
to(`https://ejemplo.com/cuenta?token=${T32}&lang=es`, 'https://ejemplo.com/cuenta?lang=es');
to(`https://ejemplo.com/cb?code=${T43}&state=${T32}`, 'https://ejemplo.com/cb');
to(`https://ejemplo.com/a?x=1&access_token=abc&y=2`, 'https://ejemplo.com/a?x=1&y=2');           // siempre secreto
to(`https://ejemplo.com/a?password=hunter2`, 'https://ejemplo.com/a');
to(`https://ejemplo.com/a?otp=123456&paso=2`, 'https://ejemplo.com/a?paso=2');
to(`https://maps.ejemplo.com/api/js?key=AIzaSyB${T32}&libraries=places`, 'https://maps.ejemplo.com/api/js?libraries=places');
to(`https://bucket.s3.amazonaws.com/informe.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLE%2F20261121%2Feu-west-1%2Fs3%2Faws4_request&X-Amz-Date=20261121T180000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=${HEX40}${HEX40.slice(0, 24)}`,
  'https://bucket.s3.amazonaws.com/informe.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=20261121T180000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host');
to(`https://login.ejemplo.com/saml?SAMLRequest=fZJdT8IwFIb%2FStN7th8&RelayState=${T32}`, 'https://login.ejemplo.com/saml');
to(`https://ejemplo.com/x?sig=${T43}&se=2026-12-01&sp=r`, 'https://ejemplo.com/x?se=2026-12-01&sp=r');
to(`https://ejemplo.com/x?csrftoken=${T32}&q=hola`, 'https://ejemplo.com/x?q=hola');
to(`https://ejemplo.com/x?foo=${JWT}`, 'https://ejemplo.com/x');                             // JWT con cualquier nombre
to(`https://ejemplo.com/x?foo=${JWT}&b=1`, 'https://ejemplo.com/x?b=1');
to(`https://campus.ejemplo.es/course/view.php?id=12&sesskey=Ab3dE5fG7h`, 'https://campus.ejemplo.es/course/view.php?id=12');
to(`https://ejemplo.com/?state=${T32}&response_type=code&client_id=app`, 'https://ejemplo.com/?response_type=code&client_id=app');
to(`https://ejemplo.com/oauth?state=k3J9xQ2mZ8pL&client_id=app`, 'https://ejemplo.com/oauth?client_id=app');   // state corto en flujo OAuth

console.log('— falsos positivos típicos (se conservan)');
same('https://ejemplo.com/tienda?code=es');
same('https://ejemplo.com/tiempo?state=madrid');
same('https://ejemplo.com/tiempo?state=castilla-la-mancha&country=es');
same('https://www.google.com/search?q=como+hacer+pan+casero&sca_esv=abc123&ei=XyZ');
same(`https://www.google.com/search?q=${encodeURIComponent('token de acceso caducado')}&oq=token`);
same('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s');
same('https://www.youtube.com/results?search_query=receta+tortilla&sp=EgIQAQ%253D%253D');
same('https://docs.google.com/document/d/1Hx9aQ2mZ8pL7rT4nW1cV6bY3jS5dF0gU-eI2oK7aXq/edit#heading=h.3znysh7');
same('https://docs.google.com/spreadsheets/d/1Bx9aQ2mZ8pL7rT4nW1cV6bY3jS5dF0gU-eI2oK7aXq/edit#gid=0');
same('https://drive.google.com/drive/folders/1Zx9aQ2mZ8pL7rT4nW1cV6bY3jS5dF0gU');
same('https://mail.google.com/mail/u/0/#inbox/FMabcdEFGHijklMNOPqrstUVWXyz');
same('https://ejemplo.com/presentacion#slide-5');
same('https://es.wikipedia.org/wiki/Madrid#Historia');
same('https://ejemplo.com/app#/proyectos/42/tareas?filtro=abiertas');
same('https://accounts.google.com/AccountChooser?authuser=1&continue=https%3A%2F%2Fmail.google.com%2F');
same('https://ejemplo.com/a?keywords=zapatillas+running&field-keywords=B08XYZ');
same('https://ejemplo.com/buscar?key=valor&hash=abc');
same('https://ejemplo.com/files?pwd=/home/usuario/documentos');
same('https://github.com/usuario/repo/commit/3f9a1c7e5b2d8f0a4c6e1b3d5f7a9c2e4b6d8f01');
same('https://ejemplo.com/verify/como-saber-si-una-noticia-es-falsa-guia-completa');
same('https://ejemplo.com/reset');
same('https://ejemplo.com/login?next=%2Fpanel');
same('https://ejemplo.com/login#formulario');
same('https://ejemplo.com/a?b=1&b=2&&c=%E2%82%AC+x');                 // codificación rara: intacta
same('http://[::1]:8080/a?token=corto');
same('file:///Users/yo/doc.pdf?token=' + T32);                          // no http(s): tal cual
same('chrome-extension://abc/search.html?q=x');
same('data:text/plain,hola');
same('no es una url');
same('');
check('null y no-string se devuelven tal cual', sanitizeUrl(null) === null && sanitizeUrl(undefined) === undefined);

console.log('— v0.10.1 (M5): más secretos');
to(`https://admin:S3cr3tP4ss@panel.ejemplo.com/inicio?x=1`, 'https://panel.ejemplo.com/inicio?x=1');               // userinfo
to(`https://x-access-token:ghp_${T32}@github.com/org/repo.git`, 'https://github.com/org/repo.git');
to(`http://192.168.1.1/login.cgi?user=admin&pass=hunter2xy`, 'http://192.168.1.1/login.cgi?user=admin');            // pass ≥ 6
same('https://ejemplo.com/a?pass=1');                                                                            // trivial
to(`https://us02web.zoom.us/j/84512345678?pwd=${T32}`, 'https://us02web.zoom.us/j/84512345678');
to(`https://api.ejemplo.com/v1/datos?api-key=${T32}&q=1`, 'https://api.ejemplo.com/v1/datos?q=1');
to(`https://api.ejemplo.com/v1/datos?x-api-key=${T32}`, 'https://api.ejemplo.com/v1/datos');
to(`https://onedrive.live.com/redir?resid=ABC!123&authkey=!AbCdEf123456`, 'https://onedrive.live.com/redir?resid=ABC!123');
to(`https://www.dropbox.com/scl/fi/abc123/doc.pdf?rlkey=ab12c3defgh4i56jkl789mno0&dl=0`, 'https://www.dropbox.com/scl/fi/abc123/doc.pdf?dl=0');
to(`https://app.ejemplo.com/join?invite=${T32}`, 'https://app.ejemplo.com/join');
to(`https://github.com/orgs/ejemplo/invitation?invitation_token=${HEX40}`, 'https://github.com/orgs/ejemplo/invitation');
to(`https://join.slack.com/t/equipo/shared_invite/zt-1a2bcde3f-AbCdEfGh1i2jk3LM4nOpq`, `https://join.slack.com/t/equipo/shared_invite/${PATH_MARK}`);
to(`https://discord.com/invite/AbCd3fGh`, `https://discord.com/invite/${PATH_MARK}`);
to(`https://discord.gg/AbCd3fGh`, `https://discord.gg/${PATH_MARK}`);
to(`https://chat.whatsapp.com/Kx7Qp2Lm9Rt4Vb8Nc1Zy6H`, `https://chat.whatsapp.com/${PATH_MARK}`);
to(`https://t.me/+Ab3dE5fG7hJ9kL1m`, `https://t.me/${PATH_MARK}`);
same('https://t.me/canal_de_noticias');
to(`https://login.ejemplo.com/passwordless/verify_redirect?verification_code=482913&connection=email`, 'https://login.ejemplo.com/passwordless/verify_redirect?connection=email');
to(`https://ejemplo.com/cuenta?otp_code=48291377`, 'https://ejemplo.com/cuenta');
to(`https://ejemplo.com/verify?code=482913`, 'https://ejemplo.com/verify');                                         // código en página de verificación
same('https://ejemplo.com/tienda?code=280001');                                                                 // código postal, página normal
to(`https://app.ejemplo.com/tg?id=123&first_name=A&auth_date=1795200000&hash=${HEX40}${HEX40.slice(0, 24)}`, 'https://app.ejemplo.com/tg?id=123&first_name=A&auth_date=1795200000');
same('https://ejemplo.com/buscar?hash=3f9a1c7e5b2d8f0a4c6e1b3d5f7a9c2e');                                       // hash sin auth_date: se queda
to(`https://wetransfer.com/downloads/${HEX40.slice(0, 32)}/a1b2c3`, `https://wetransfer.com/downloads/${PATH_MARK}/${PATH_MARK}`);
to(`https://we.tl/t-Ab3dE5fG7h`, `https://we.tl/${PATH_MARK}`);
to(`https://accounts.google.com/x?psig=${T32}&a=1`, 'https://accounts.google.com/x?a=1');                           // psig
to(`https://ejemplo.com/x?psig=AOvVaw${T32.slice(0, 22)}&ust=1`, 'https://ejemplo.com/x?ust=1');
to(`https://medium.com/m/callback/email?token=1234abcd5678&operation=login`, 'https://medium.com/m/callback/email?operation=login');
to(`https://www.ejemplo.com/es/cuenta/restablecer?clave=Abc123XyZ987QwE456`, 'https://www.ejemplo.com/es/cuenta/restablecer');
same('https://www.ejemplo.com/es/diccionario?clave=palabra');
for (const u of [`https://admin:S3cr3tP4ss@panel.ejemplo.com/`, `https://discord.gg/AbCd3fGh`, `https://wetransfer.com/downloads/${HEX40.slice(0, 32)}/a1b2c3`])
  check(`idempotente: ${u.slice(0, 40)}…`, sanitizeUrl(sanitizeUrl(u)) === sanitizeUrl(u));

console.log('— fragmentos');
to(`https://app.ejemplo.com/auth/callback#access_token=${JWT}&token_type=bearer&expires_in=3600`, 'https://app.ejemplo.com/auth/callback');
to(`https://ejemplo.com/inicio#access_token=${T43}&expires_in=3600&vista=lista`, 'https://ejemplo.com/inicio#expires_in=3600&vista=lista');
to(`https://ejemplo.com/inicio#${JWT}`, 'https://ejemplo.com/inicio');
to(`https://ejemplo.com/inicio#${T43}`, 'https://ejemplo.com/inicio');
to(`https://paste.ejemplo.net/?0a1b2c3d4e5f6789#${T43}`, 'https://paste.ejemplo.net/?0a1b2c3d4e5f6789');      // clave de descifrado en el fragmento
to(`https://correo.ejemplo.com/mail/#code=1.AQsA${T43}&client_info=eyJ1aWQiOiJ4In0&session_state=${T32}`, 'https://correo.ejemplo.com/mail/');
to(`https://ejemplo.com/auth/callback?next=%2F#access_token=${JWT}&expires_at=1900000000&expires_in=3600&refresh_token=${T32}&sb=&token_type=bearer`, 'https://ejemplo.com/auth/callback?next=%2F');
to(`https://ejemplo.com/login#/acceso/${T43}`, `https://ejemplo.com/login#/acceso/${PATH_MARK}`);
to(`https://ejemplo.com/magic-link#k3J9xQ2mZ8pL`, 'https://ejemplo.com/magic-link');              // página de acceso
to(`https://ejemplo.com/app#/login?token=${T32}&volver=inicio`, 'https://ejemplo.com/app#/login?volver=inicio');
same('https://ejemplo.com/magic-link#ayuda');

console.log('— rutas de enlaces de un solo uso');
to(`https://ejemplo.com/reset/${T43}`, `https://ejemplo.com/reset/${PATH_MARK}`);
to(`https://ejemplo.com/password/reset/${T43}?email=x`, `https://ejemplo.com/password/reset/${PATH_MARK}?email=x`);
to(`https://ejemplo.com/verify-email/12345/${HEX40}`, `https://ejemplo.com/verify-email/12345/${PATH_MARK}`);
to(`https://ejemplo.com/magic-link/${T43}`, `https://ejemplo.com/magic-link/${PATH_MARK}`);
to(`https://ejemplo.com/invite/${T32}/aceptar`, `https://ejemplo.com/invite/${PATH_MARK}/aceptar`);
to(`https://ejemplo.com/confirm/6f1c2a7e-3b9d-4e5f-8a0c-1d2e3f4a5b6c`, `https://ejemplo.com/confirm/${PATH_MARK}`);
to(`https://ejemplo.com/api/${JWT}/datos`, `https://ejemplo.com/api/${PATH_MARK}/datos`);
to('https://tienda.ejemplo.com/carrito;jsessionid=A1B2C3D4E5F6A7B8C9D0E1F2?paso=2', 'https://tienda.ejemplo.com/carrito?paso=2');
same(`https://ejemplo.com/reset/corto123`);
same(`https://ejemplo.com/articulos/${T43}`);                          // sin palabra de un solo uso: se queda
same('https://empresa.sharepoint.com/:f:/t/Equipo/Ab9xQ2mZ8pL7rT4nW1cV6bY3jS5dF0gU-eI2oK7aXq');   // enlace compartido: identifica el archivo
same('https://console.cloud.google.com/auth/clients/123456789012-abcdefghij0123456789klmnopqrst.apps.googleusercontent.com');
same('https://login.ejemplo.com/?rid=x#/authenticate-adv/org/mi-universidad');            // ruta de SPA en página de acceso
same('https://developer.ejemplo.com/account/#/membership/AB12CD34EF');
same('https://correo.ejemplo.com/popout?ver=1#attid%253Datt_0123456789abcdef_0.0.1%25252Fimage0.jpeg');

console.log('— URL anidada');
to(`https://ejemplo.com/salir?continue=${encodeURIComponent(`https://otra.ejemplo.com/panel?token=${T32}&tab=2`)}`,
  `https://ejemplo.com/salir?continue=${encodeURIComponent('https://otra.ejemplo.com/panel?tab=2')}`);
same(`https://ejemplo.com/salir?continue=${encodeURIComponent('https://otra.ejemplo.com/panel?tab=2')}`);
to(`https://campus.ejemplo.es/auth/oauth2/login.php?state=${encodeURIComponent('/auth/oauth2/login.php?wantsurl=%2Fcourse%2Fview.php&sesskey=Xy7Kq2Lm9P')}&id=1`,
  `https://campus.ejemplo.es/auth/oauth2/login.php?state=${encodeURIComponent('/auth/oauth2/login.php?wantsurl=%2Fcourse%2Fview.php')}&id=1`);

console.log('— host, esquema e idempotencia');
const many = [
  `https://ejemplo.com/cb?code=${T43}&state=${T32}#frag`, `https://LOGIN.Ejemplo.com:8443/reset/${T43}?token=${T32}`,
  `https://ejemplo.com/app#/x?sessionid=${T32}`, `https://ejemplo.com/a?continue=${encodeURIComponent(`https://b.com/c?sig=${T43}`)}&sig=${T43}`
];
for (const u of many) {
  const a = sanitizeUrl(u), b = sanitizeUrl(a);
  const hostOf = (x) => { const m = /^([a-z]+:\/\/[^\/?#]*)/i.exec(x); return m && m[1]; };
  check(`idempotente y mismo origen: ${u.slice(0, 60)}…`, a === b && hostOf(a) === hostOf(u), a === b ? '' : `${a} != ${b}`);
}
check('detallado: reglas', JSON.stringify(sanitizeUrlDetailed(`https://ejemplo.com/reset/${T43}?token=${T32}#${JWT}`).rules.sort()) === '["fragment","param","path-token"]');

// ---------- historial real ----------
const file = process.argv[2];
if (file) {
  console.log(`\n— Exportación real (${file}); no se muestra ninguna URL`);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const entries = Array.isArray(data) ? data : data.entries;
  const byRule = new Map();
  let changed = 0, notIdem = 0, originChanged = 0, merged = 0, visitsChanged = 0, total = 0;
  const outSet = new Map();
  const t0 = performance.now();
  for (const e of entries) {
    if (!e || !e.url) continue;
    total++;
    const { url, rules } = sanitizeUrlDetailed(e.url);
    if (url !== e.url) {
      changed++;
      visitsChanged += (e.visits || []).length;
      for (const r of rules) byRule.set(r, (byRule.get(r) || 0) + 1);
      if (sanitizeUrl(url) !== url) notIdem++;
      const o = (x) => { try { const u = new URL(x); return u.protocol + '//' + u.host; } catch { return null; } };
      if (o(url) !== o(e.url)) originChanged++;
    }
    outSet.set(url, (outSet.get(url) || 0) + 1);
  }
  for (const n of outSet.values()) if (n > 1) merged += n - 1;
  const ms = performance.now() - t0;
  console.log(`   ${total.toLocaleString('es-ES')} URLs, ${changed.toLocaleString('es-ES')} cambiadas (${(100 * changed / total).toFixed(2)} %), ${visitsChanged.toLocaleString('es-ES')} visitas afectadas, ${(ms).toFixed(0)} ms`);
  for (const [r, n] of [...byRule].sort((a, b) => b[1] - a[1])) console.log(`   regla ${r}: ${n}`);
  console.log(`   URLs que pasan a coincidir con otra tras limpiar: ${merged}`);
  check('historial real: idempotente en todas', notIdem === 0, String(notIdem));
  check('historial real: nunca cambia esquema ni host', originChanged === 0, String(originChanged));
}

console.log(fails ? `\n${fails} FALLO(S)` : '\nTodo bien');
process.exit(fails ? 1 : 0);
