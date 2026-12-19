/**
 * Verificación de punta a punta de Perseus (local, SQLite).
 * Levanta el servidor en un puerto de pruebas con una base temporal y corre
 * el flujo completo de autenticación:
 *  - /viewer sin sesión -> redirige a / (bloqueado); con sesión -> 200
 *  - /setup con token inválido -> 403; con token válido -> 200 (admin)
 *  - /setup por segunda vez -> 400 (ya hay cuentas)
 *  - login con contraseña incorrecta o usuario inexistente -> 401 con el
 *    mismo mensaje genérico en ambos casos
 *  - login correcto -> 200 + cookie de sesión httpOnly
 *  - el admin crea usuarios; duplicados y contraseñas cortas -> 400
 *  - un usuario normal no puede listar ni crear usuarios -> 403
 *  - cambio de contraseña propia (con la actual); la vieja deja de servir
 *  - restablecimiento de contraseña por el admin (no para cuentas admin)
 *  - desactivar cierra las sesiones y bloquea el login; reactivar lo permite
 *  - el admin no puede desactivar su propia cuenta
 *  - logout destruye la sesión; la cookie vieja ya no abre /viewer
 *  - límite de intentos: 5 logins fallidos y el 6º -> 429 (segundo servidor)
 *  - cookie malformada no tumba el servidor
 *  - Fase 1/2: cabeceras HSTS/Permissions-Policy/CSP sin cdnjs, no-store
 *    en / y /viewer, SheetJS local solo con sesión, /api/status expone
 *    solo la expiración de la sesión propia, /setup sin SETUP_TOKEN -> 403
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Puertos efímeros (PORT=0): nunca puertos fijos que puedan estar
// ocupados por un servidor ajeno ni aceptar respuestas de otro proceso.
let BASE = null;
let BASE2 = null;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'perseus-test-'));
const DB_PATH = path.join(TMP, 'perseus.db');
const TMP2 = fs.mkdtempSync(path.join(os.tmpdir(), 'perseus-test2-'));
const DB_PATH2 = path.join(TMP2, 'perseus.db');
let BASE3 = null;
const TMP3 = fs.mkdtempSync(path.join(os.tmpdir(), 'perseus-test3-'));
const DB_PATH3 = path.join(TMP3, 'perseus.db');
const SETUP_TOKEN = 'token-de-prueba-123';

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) {
    console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    failures++;
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function req(base, method, url, body, cookie, extraHeaders) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    if (cookie) headers.Cookie = cookie;
    const r = http.request(base + url, { method, headers }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (_) { /* no es JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function sessionCookie(res) {
  const set = res.headers['set-cookie'];
  if (!set) return null;
  const m = String(set[0]).match(/^(perseus_session=[^;]+)/);
  return m ? m[1] : null;
}

function startServer(label, dbPath, extraEnv) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, PORT: '0', DB_PATH: dbPath, SETUP_TOKEN, ...(extraEnv || {}) };
    if (extraEnv && extraEnv.SETUP_TOKEN === null) delete env.SETUP_TOKEN;
    const child = spawn('node', ['server.js'], {
      cwd: path.join(__dirname, '..'),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; child.kill(); reject(new Error('servidor ' + label + ' no arrancó en 30 s')); }
    }, 30000);
    child.stdout.on('data', (d) => {
      const text = String(d);
      process.stdout.write(`[srv${label}] ${text}`);
      const m = text.match(/http:\/\/localhost:(\d+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ child, base: `http://127.0.0.1:${m[1]}` });
      }
    });
    child.stderr.on('data', (d) => process.stdout.write(`[srv${label} err] ${d}`));
    child.on('exit', (code) => {
      if (!settled) { settled = true; clearTimeout(timer); reject(new Error('servidor ' + label + ' salió con código ' + code)); }
    });
  });
}

async function waitReady(base, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await req(base, 'GET', '/api/health');
      if (r.status === 200 && r.json && r.json.ok) return true;
    } catch (_) { /* aún no arranca */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function main() {
  const started1 = await startServer(1, DB_PATH);
  const started2 = await startServer(2, DB_PATH2);
  const started3 = await startServer(3, DB_PATH3, { SETUP_TOKEN: null });
  const srv1 = started1.child; BASE = started1.base;
  const srv2 = started2.child; BASE2 = started2.base;
  const srv3 = started3.child; BASE3 = started3.base;
  try {
    check('servidor 1 listo', await waitReady(BASE));
    check('servidor 2 listo', await waitReady(BASE2));
    check('servidor 3 listo (sin SETUP_TOKEN)', await waitReady(BASE3));

    console.log('\n-- Salud y estado inicial --');
    let r = await req(BASE, 'GET', '/api/health');
    check('GET /api/health -> 200 {ok:true}', r.status === 200 && r.json && r.json.ok === true);
    r = await req(BASE, 'GET', '/api/status');
    check('GET /api/status -> setupNeeded true, loggedIn false',
      r.status === 200 && r.json.setupNeeded === true && r.json.loggedIn === false);
    check('/api/status sin sesión -> sessionExpiresAt null',
      r.json.sessionExpiresAt === null);
    check('cabeceras de seguridad en /api/status',
      String(r.headers['strict-transport-security'] || '').includes('max-age=')
      && String(r.headers['permissions-policy'] || '').includes('camera=()')
      && String(r.headers['content-security-policy'] || '').includes("script-src 'self'")
      && !String(r.headers['content-security-policy'] || '').includes('cdnjs'));
    check('CSP Fase 5 sin unsafe-inline (script y style)',
      !String(r.headers['content-security-policy'] || '').includes('unsafe-inline')
      && String(r.headers['content-security-policy'] || '').includes("style-src 'self'")
      && String(r.headers['content-security-policy'] || '').includes("worker-src 'self'"));
    check('/api/status expone versión', typeof r.json.version === 'string' && r.json.version.length > 0);
    r = await req(BASE, 'GET', '/api/status', null, 'perseus_session=%E0%A4%A');
    check('cookie malformada no tumba el servidor', r.status === 200);

    console.log('\n-- Visor bloqueado sin sesión --');
    r = await req(BASE, 'GET', '/viewer');
    check('GET /viewer sin sesión -> 302 a /', r.status === 302 && r.headers.location === '/');
    r = await req(BASE, 'GET', '/');
    check('GET / sirve la pantalla de acceso', r.status === 200 && r.raw.includes('id="login-form"') && r.raw.includes('PERSEUS'));
    check('GET / -> Cache-Control no-store', String(r.headers['cache-control'] || '').includes('no-store'));
    check('login trae estado despertando y modal de restablecer',
      r.raw.includes('Despertando el servidor') && r.raw.includes('id="reset-overlay"') && !r.raw.includes('prompt('));
    r = await req(BASE, 'GET', '/vendor/xlsx-0.20.3.full.min.js');
    check('SheetJS local sin sesión -> 302 a /', r.status === 302 && r.headers.location === '/');
    const pkgVersion = require('../package.json').version;
    r = await req(BASE, 'GET', '/assets/index.css?v=' + pkgVersion);
    check('CSS del acceso sin sesión -> 200 inmutable', r.status === 200
      && String(r.headers['cache-control'] || '').includes('immutable')
      && String(r.headers['content-type'] || '').includes('css'));
    r = await req(BASE, 'GET', '/assets/theme.js?v=' + pkgVersion);
    check('theme.js sin sesión -> 200', r.status === 200 && r.raw.includes('perseus_theme'));
    r = await req(BASE, 'GET', '/assets/viewer.js?v=' + pkgVersion);
    check('JS del visor sin sesión -> 302 a /', r.status === 302 && r.headers.location === '/');
    r = await req(BASE, 'GET', '/assets/parse-worker.js?v=' + pkgVersion);
    check('worker sin sesión -> 302 a /', r.status === 302);
    r = await req(BASE, 'GET', '/assets/no-existe.js');
    check('asset fuera de lista blanca -> 302 a /', r.status === 302);
    r = await req(BASE, 'POST', '/api/client-errors', { message: 'x' });
    check('errores de cliente sin sesión -> 401', r.status === 401);

    console.log('\n-- Configuración inicial (/setup) --');
    r = await req(BASE, 'POST', '/api/setup', { username: 'admin', displayName: 'Valentín', password: 'admin1234', setupToken: 'token-malo' });
    check('setup con token inválido -> 403', r.status === 403);
    r = await req(BASE, 'POST', '/api/setup', { username: 'admin', displayName: 'Valentín', password: 'corta', setupToken: SETUP_TOKEN });
    check('setup con contraseña corta -> 400', r.status === 400);
    r = await req(BASE, 'POST', '/api/setup', { username: 'admin', displayName: 'Valentín Borja', password: 'admin1234', setupToken: SETUP_TOKEN });
    check('setup con token válido -> 200, rol admin', r.status === 200 && r.json.user && r.json.user.role === 'admin');
    const adminCookie = sessionCookie(r);
    check('setup crea cookie de sesión httpOnly',
      Boolean(adminCookie) && String(r.headers['set-cookie'][0]).toLowerCase().includes('httponly'));
    r = await req(BASE, 'POST', '/api/setup', { username: 'otro', displayName: 'Otro', password: 'otro1234', setupToken: SETUP_TOKEN });
    check('segundo /setup -> 400 (ya hay cuentas)', r.status === 400);

    console.log('\n-- Visor con sesión --');
    r = await req(BASE, 'GET', '/viewer', null, adminCookie);
    check('GET /viewer con sesión -> 200, assets propios y SheetJS perezoso (no en HTML)',
      r.status === 200 && r.raw.includes('Perseus - Análisis de Parámetros Operativos')
      && r.raw.includes('/assets/viewer.js?v=') && !r.raw.includes('/vendor/xlsx')
      && !r.raw.includes('cdnjs') && !r.raw.includes('style="'));
    check('GET /viewer -> Cache-Control no-store', String(r.headers['cache-control'] || '').includes('no-store'));
    check('visor trae usuario, cerrar sesión y exportar/importar plantillas',
      r.raw.includes('id="lasLogoutBtn"') && r.raw.includes('id="lasUserName"')
      && r.raw.includes('lasExportTemplateBtn') && r.raw.includes('lasImportTemplateInput'));
    r = await req(BASE, 'GET', '/vendor/xlsx-0.20.3.full.min.js', null, adminCookie);
    check('SheetJS local con sesión -> 200 JavaScript, caché 1 año inmutable',
      r.status === 200 && String(r.headers['content-type'] || '').includes('javascript') && r.raw.length > 500000
      && String(r.headers['cache-control'] || '').includes('max-age=31536000'));
    r = await req(BASE, 'GET', '/assets/viewer.js?v=' + require('../package.json').version, null, adminCookie);
    check('JS del visor con sesión -> 200 privado inmutable', r.status === 200
      && String(r.headers['cache-control'] || '').includes('private')
      && String(r.headers['cache-control'] || '').includes('immutable'));
    r = await req(BASE, 'POST', '/api/client-errors', { message: 'Error de prueba\ncon salto', source: '/viewer', line: 1, page: '/viewer' }, adminCookie);
    check('errores de cliente con sesión -> 204', r.status === 204);
    r = await req(BASE, 'GET', '/api/status', null, adminCookie);
    check('GET /api/status con sesión -> loggedIn true, admin',
      r.status === 200 && r.json.loggedIn === true && r.json.user.role === 'admin');
    check('/api/status con sesión -> sessionExpiresAt futura (ISO)',
      typeof r.json.sessionExpiresAt === 'string' && new Date(r.json.sessionExpiresAt).getTime() > Date.now());

    console.log('\n-- Login: errores genéricos y éxito --');
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'admin', password: 'incorrecta1' });
    check('login con contraseña incorrecta -> 401 genérico',
      r.status === 401 && r.json.error === 'Usuario o contraseña incorrectos.');
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'nadie', password: 'incorrecta1' });
    check('login con usuario inexistente -> 401 con el MISMO mensaje',
      r.status === 401 && r.json.error === 'Usuario o contraseña incorrectos.');
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'admin' });
    check('login sin contraseña -> 400', r.status === 400);
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'admin', password: 'admin1234' }, null, { Origin: 'http://malicioso.example' });
    check('login con Origin de otro host -> 403 (CSRF)', r.status === 403);
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'admin', password: 'admin1234' });
    check('login correcto -> 200', r.status === 200 && r.json.user && r.json.user.username === 'admin');
    const adminCookie2 = sessionCookie(r);
    check('login crea cookie de sesión', Boolean(adminCookie2));
    r = await req(BASE, 'GET', '/api/me', null, adminCookie2);
    check('GET /api/me -> usuario admin', r.status === 200 && r.json.user.username === 'admin');

    console.log('\n-- Administración de usuarios --');
    r = await req(BASE, 'POST', '/api/admin/users', { username: 'ana', displayName: 'Ana', password: 'ana12345' }, adminCookie2);
    check('admin crea usuaria ana -> 200, rol user',
      r.status === 200 && r.json.user && r.json.user.username === 'ana' && r.json.user.role === 'user');
    const anaId = r.json.user.id;
    r = await req(BASE, 'POST', '/api/admin/users', { username: 'ANA', displayName: 'Ana 2', password: 'ana12345' }, adminCookie2);
    check('crear usuario duplicado (sin importar mayúsculas) -> 400', r.status === 400);
    r = await req(BASE, 'POST', '/api/admin/users', { username: 'luis', displayName: 'Luis', password: 'corta' }, adminCookie2);
    check('crear usuario con contraseña corta -> 400', r.status === 400);
    r = await req(BASE, 'GET', '/api/admin/users', null, adminCookie2);
    check('admin lista usuarios (2 cuentas)',
      r.status === 200 && Array.isArray(r.json.users) && r.json.users.length === 2
      && !('password_hash' in r.json.users[0]));
    check('la lista no expone password_hash', r.status === 200 && !JSON.stringify(r.json).includes('password_hash'));

    console.log('\n-- Permisos de usuario normal --');
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'ana', password: 'ana12345' });
    check('ana entra con contraseña temporal y must_change_password', r.status === 200 && r.json.user.must_change_password === true);
    const anaCookie = sessionCookie(r);
    r = await req(BASE, 'GET', '/viewer', null, anaCookie);
    check('con cambio forzado pendiente, /viewer redirige a Mi cuenta', r.status === 302);
    r = await req(BASE, 'GET', '/api/admin/users', null, anaCookie);
    check('ana no puede listar usuarios -> 403', r.status === 403);
    r = await req(BASE, 'POST', '/api/admin/users', { username: 'x', displayName: 'X', password: 'xxxx1234' }, anaCookie);
    check('ana no puede crear usuarios -> 403', r.status === 403);
    r = await req(BASE, 'GET', '/viewer', null, anaCookie);
    check('ana aún no abre el visor hasta cambiar la temporal', r.status === 302);
    r = await req(BASE, 'POST', '/api/admin/users', { username: 'x', displayName: 'X', password: 'xxxx1234' });
    check('crear usuario sin sesión -> 401', r.status === 401);
    // Paquete A: con contraseña temporal la API entera se bloquea,
    // no solo /viewer; solo status/cambio/logout siguen vivos.
    r = await req(BASE, 'GET', '/api/status', null, anaCookie);
    check('A temporal: /api/status sigue vivo y avisa cambio forzado',
      r.status === 200 && r.json.user.must_change_password === true);
    for (const [method, url, body] of [
      ['GET', '/api/templates', null],
      ['POST', '/api/templates', { name: 'X', data: { domain: 'depth', tracks: [['ROP']] } }],
      ['GET', '/api/recents', null],
      ['POST', '/api/recents', { fileName: 'p.las', wellName: 'P', domain: 'depth', curveCount: 1 }],
      ['GET', '/api/prefs', null],
      ['GET', '/api/me', null],
      ['POST', '/api/client-errors', { message: 'x' }],
      ['POST', '/api/auth/activity', {}],
    ]) {
      r = await req(BASE, method, url, body, anaCookie);
      check('A temporal bloquea ' + method + ' ' + url + ' -> 403',
        r.status === 403 && r.json.mustChangePassword === true);
    }

    console.log('\n-- Cambio de contraseña propia --');
    r = await req(BASE, 'POST', '/api/auth/change-password', { currentPassword: 'malactual', newPassword: 'anaNueva12', confirm: 'anaNueva12' }, anaCookie);
    check('cambio con contraseña actual incorrecta -> 401', r.status === 401);
    r = await req(BASE, 'POST', '/api/auth/change-password', { currentPassword: 'ana12345', newPassword: 'anaNueva12', confirm: 'anaNueva12' }, anaCookie);
    check('cambio con contraseña actual correcta -> 200 y rota la sesión', r.status === 200 && Boolean(sessionCookie(r)) && sessionCookie(r) !== anaCookie);
    const anaCookieRotated = sessionCookie(r);
    r = await req(BASE, 'GET', '/viewer', null, anaCookie);
    check('la cookie anterior al cambio ya no abre el visor', r.status === 302);
    r = await req(BASE, 'GET', '/viewer', null, anaCookieRotated);
    check('tras cambiar la temporal, ana abre el visor -> 200', r.status === 200 && r.raw.includes('Perseus'));
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'ana', password: 'ana12345' });
    check('la contraseña vieja ya no sirve -> 401', r.status === 401);
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'ana', password: 'anaNueva12' });
    check('la contraseña nueva sí sirve -> 200', r.status === 200);
    const anaCookie2 = sessionCookie(r);

    console.log('\n-- Restablecimiento por el admin --');
    r = await req(BASE, 'POST', `/api/admin/users/${anaId}/reset-password`, { password: 'anaReset12' }, adminCookie2);
    check('admin restablece la contraseña de ana -> 200', r.status === 200);
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'ana', password: 'anaNueva12' });
    check('tras el reset, la contraseña anterior ya no sirve -> 401', r.status === 401);
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'ana', password: 'anaReset12' });
    check('tras el reset, la contraseña nueva sí sirve -> 200', r.status === 200);
    const anaCookie3 = sessionCookie(r);
    check('tras reset del admin también hay cambio forzado', r.json.user.must_change_password === true);
    r = await req(BASE, 'POST', '/api/auth/change-password', { currentPassword: 'anaReset12', newPassword: 'anaFinal123', confirm: 'anaFinal123' }, anaCookie3);
    check('ana cambia la temporal del reset -> 200', r.status === 200);
    const anaCookieFinal = sessionCookie(r);
    const adminRow = await req(BASE, 'GET', '/api/admin/users', null, adminCookie2);
    const adminId = adminRow.json.users.find((u) => u.username === 'admin').id;
    r = await req(BASE, 'POST', `/api/admin/users/${adminId}/reset-password`, { password: 'adminReset12' }, adminCookie2);
    check('el admin NO puede restablecer su propia contraseña por esta ruta -> 400', r.status === 400);

    console.log('\n-- Desactivar / reactivar --');
    r = await req(BASE, 'POST', `/api/admin/users/${anaId}/deactivate`, {}, adminCookie2);
    check('admin desactiva a ana -> 200', r.status === 200);
    r = await req(BASE, 'GET', '/viewer', null, anaCookieFinal);
    check('la sesión de ana deja de abrir el visor -> 302', r.status === 302);
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'ana', password: 'anaFinal123' });
    check('ana desactivada no puede entrar -> 401', r.status === 401);
    r = await req(BASE, 'POST', `/api/admin/users/${adminId}/deactivate`, {}, adminCookie2);
    check('el admin no puede desactivar su propia cuenta -> 400', r.status === 400);
    r = await req(BASE, 'POST', `/api/admin/users/${anaId}/activate`, {}, adminCookie2);
    check('admin reactiva a ana -> 200', r.status === 200);
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'ana', password: 'anaFinal123' });
    check('ana reactivada entra de nuevo -> 200', r.status === 200);

    console.log('\n-- Fase 3/4: segundo admin, auditoría, tipos --');
    r = await req(BASE, 'POST', '/api/auth/login', { username: { x: 1 }, password: 'admin1234' }, adminCookie2);
    check('login con username no-string -> 400 (no 500)', r.status === 400);
    r = await req(BASE, 'POST', '/api/admin/users', { username: 'segundo', displayName: 'Segundo Admin', password: 'segundo123', role: 'admin' }, adminCookie2);
    check('admin crea segundo administrador -> 200 rol admin', r.status === 200 && r.json.user.role === 'admin');
    const segundoId = r.json.user.id;
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'segundo', password: 'segundo123' });
    const segundoCookie = sessionCookie(r);
    check('A segundo admin entra con temporal', r.status === 200 && r.json.user.must_change_password === true);
    r = await req(BASE, 'GET', '/api/admin/users', null, segundoCookie);
    check('A segundo admin con temporal NO usa /api/admin/* -> 403',
      r.status === 403 && r.json.mustChangePassword === true);
    r = await req(BASE, 'POST', '/api/admin/users', { username: 'y', displayName: 'Y', password: 'yyyy1234' }, segundoCookie);
    check('A segundo admin con temporal no crea usuarios -> 403', r.status === 403);
    r = await req(BASE, 'POST', '/api/auth/logout', {}, segundoCookie);
    check('A temporal: logout sigue permitido -> 200', r.status === 200);
    r = await req(BASE, 'POST', `/api/admin/users/${adminId}/role`, { role: 'user' }, adminCookie2);
    check('no degradarse a sí mismo -> 400', r.status === 400);
    r = await req(BASE, 'POST', `/api/admin/users/${segundoId}/role`, { role: 'user' }, adminCookie2);
    check('degradar al segundo admin -> 200', r.status === 200);
    r = await req(BASE, 'POST', `/api/admin/users/${adminId}/role`, { role: 'user' }, adminCookie2);
    check('no degradar al último admin -> 400', r.status === 400);
    r = await req(BASE, 'GET', '/api/admin/users', null, adminCookie2);
    check('lista trae alta y último acceso', r.json.users.every((u) => 'created_at' in u && 'last_login_at' in u));
    check('last_login del admin registrado', Boolean(r.json.users.find((u) => u.username === 'admin').last_login_at));
    r = await req(BASE, 'GET', '/api/admin/audit', null, adminCookie2);
    check('auditoría con eventos de login/alta/rol', r.status === 200 && r.json.events.some((e) => e.action === 'login_ok')
      && r.json.events.some((e) => e.action === 'user_created') && r.json.events.some((e) => e.action === 'user_demoted_admin'));
    r = await req(BASE, 'GET', '/ejemplo.las', null, adminCookie2);
    check('LAS de ejemplo con sesión -> 200', r.status === 200 && r.raw.includes('~CURVE'));
    r = await req(BASE, 'GET', '/ejemplo.las');
    check('LAS de ejemplo sin sesión -> 302', r.status === 302);

    console.log('\n-- Fase D: plantillas servidor/equipo, recientes, prefs, PWA --');
    const tplData = { domain: 'depth', tracks: [['ROP'], ['WOB']], trackWidths: [240, 240], trackNames: ['A', 'B'],
      colors: { ROP: '#ff0000' }, curveScales: {}, curveStyles: {}, monitorCurves: ['ROP'], calculatedDefs: [] };
    r = await req(BASE, 'POST', '/api/templates', { name: 'Mi plantilla', data: tplData }, adminCookie2);
    check('admin guarda plantilla personal en servidor', r.status === 200 && r.json.template && r.json.template.shared === false);
    const personalId = r.json.template.id;
    r = await req(BASE, 'POST', '/api/templates', { name: 'Equipo oficial', data: tplData, shared: true }, adminCookie2);
    check('admin publica plantilla de equipo', r.status === 200 && r.json.template.shared === true);
    const sharedId = r.json.template.id;
    r = await req(BASE, 'POST', '/api/templates', { name: 'Mala', data: { domain: 'depth', tracks: [['ROP']], colors: { ROP: 'red;evil' } } }, adminCookie2);
    check('plantilla servidor pasa por lista blanca (color saneado)', r.status === 200 && r.json.template.data.colors.ROP !== 'red;evil');
    r = await req(BASE, 'POST', '/api/templates', { name: '__proto__', data: tplData }, adminCookie2);
    check('nombre de plantilla prohibido -> 400', r.status === 400);
    r = await req(BASE, 'POST', '/api/templates', { name: 'Sin datos', data: { domain: 'depth', tracks: 'x' } }, adminCookie2);
    check('plantilla inválida -> 400', r.status === 400);
    r = await req(BASE, 'GET', '/api/templates');
    check('plantillas sin sesión -> 401', r.status === 401);
    r = await req(BASE, 'POST', '/api/admin/users', { username: 'operador', displayName: 'Operador', password: 'operador123', role: 'user' }, adminCookie2);
    check('admin crea operador para Fase D', r.status === 200);
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'operador', password: 'operador123' });
    const opCookie = sessionCookie(r);
    check('operador entra (debe cambiar clave)', Boolean(opCookie));
    r = await req(BASE, 'POST', '/api/auth/change-password', { currentPassword: 'operador123', newPassword: 'operador456' }, opCookie);
    const opCookie2 = sessionCookie(r) || opCookie;
    check('operador cambia su clave', r.status === 200);
    r = await req(BASE, 'GET', '/api/templates', null, opCookie2);
    check('operador no ve personales ajenas y sí la de equipo',
      r.status === 200 && r.json.personal.length === 0 && r.json.shared.some((t) => t.id === sharedId));
    r = await req(BASE, 'PUT', '/api/templates/' + personalId, { name: 'Robada', data: tplData }, opCookie2);
    check('operador no edita personal ajena -> 404', r.status === 404);
    r = await req(BASE, 'DELETE', '/api/templates/' + personalId, null, opCookie2);
    check('operador no borra personal ajena -> 404', r.status === 404);
    r = await req(BASE, 'POST', '/api/templates', { name: 'Compartida falsa', data: tplData, shared: true }, opCookie2);
    check('no-admin no publica compartida -> 403', r.status === 403);
    r = await req(BASE, 'PUT', '/api/templates/' + sharedId, { name: 'Equipo oficial', data: tplData }, opCookie2);
    check('no-admin no edita compartida -> 403', r.status === 403);
    r = await req(BASE, 'DELETE', '/api/templates/' + sharedId, null, opCookie2);
    check('no-admin no borra compartida -> 403', r.status === 403);
    r = await req(BASE, 'POST', '/api/templates/' + sharedId + '/copy', {}, opCookie2);
    check('operador copia la de equipo a personal', r.status === 200 && r.json.template.shared === false);
    r = await req(BASE, 'GET', '/api/templates', null, opCookie2);
    check('la copia queda en personales del operador', r.json.personal.length === 1);
    r = await req(BASE, 'POST', '/api/recents', { fileName: 'pozo1.las', wellName: 'POZO-1', domain: 'depth', curveCount: 12 }, opCookie2);
    check('registra reciente', r.status === 200);
    await req(BASE, 'POST', '/api/recents', { fileName: 'pozo1.las', wellName: 'POZO-1', domain: 'depth', curveCount: 13 }, opCookie2);
    r = await req(BASE, 'GET', '/api/recents', null, opCookie2);
    check('reciente se actualiza sin duplicar', r.json.recents.length === 1 && r.json.recents[0].curve_count === 13);
    r = await req(BASE, 'GET', '/api/recents', null, adminCookie2);
    check('recientes de otro usuario no se ven', r.json.recents.length === 0);
    r = await req(BASE, 'PUT', '/api/prefs', { autoApplyTemplate: true, habitualKind: null, habitualId: null, habitualName: null }, opCookie2);
    check('auto-aplicar sin habitual queda apagado', r.json.prefs.autoApplyTemplate === false);
    r = await req(BASE, 'PUT', '/api/prefs', { autoApplyTemplate: true, habitualKind: 'shared', habitualId: sharedId, habitualName: 'Equipo oficial' }, opCookie2);
    check('habitual de equipo guardada', r.json.prefs.autoApplyTemplate === true && r.json.prefs.habitualName === 'Equipo oficial');
    r = await req(BASE, 'GET', '/api/prefs', null, adminCookie2);
    check('prefs de otro usuario no se mezclan', r.json.prefs.autoApplyTemplate === false && !r.json.prefs.habitualName);
    r = await req(BASE, 'POST', '/api/auth/activity', {}, opCookie2);
    check('A actividad real en visor renueva sesión -> 200 con expiración',
      r.status === 200 && typeof r.json.sessionExpiresAt === 'string'
      && new Date(r.json.sessionExpiresAt).getTime() > Date.now());
    r = await req(BASE, 'POST', '/api/auth/activity', {});
    check('A actividad sin sesión -> 401', r.status === 401);
    await req(BASE, 'POST', '/api/recents', { fileName: 'POZO1.LAS', wellName: 'pozo-1', domain: 'depth', curveCount: 14 }, opCookie2);
    r = await req(BASE, 'GET', '/api/recents', null, opCookie2);
    check('reciente no duplica por mayúsculas', r.json.recents.length === 1 && r.json.recents[0].curve_count === 14);
    r = await req(BASE, 'GET', '/api/admin/audit', null, adminCookie2);
    check('auditoría registra publicar compartida', r.json.events.some((e) => e.action === 'template_shared_published'));
    r = await req(BASE, 'DELETE', '/api/templates/' + sharedId, null, adminCookie2);
    check('admin borra compartida', r.status === 200);
    r = await req(BASE, 'GET', '/api/prefs', null, opCookie2);
    check('borrar la habitual compartida limpia la preferencia',
      r.json.prefs.autoApplyTemplate === false && !r.json.prefs.habitualName);
    r = await req(BASE, 'GET', '/api/admin/audit', null, adminCookie2);
    check('auditoría registra borrar compartida', r.json.events.some((e) => e.action === 'template_shared_deleted'));
    r = await req(BASE, 'GET', '/manifest.webmanifest');
    check('manifest PWA válido', r.status === 200 && r.json && r.json.short_name === 'Perseus' && Array.isArray(r.json.icons));
    r = await req(BASE, 'GET', '/sw.js');
    check('service worker: caché por versión y API fuera de caché',
      r.status === 200 && r.raw.includes('perseus-shell-v') && r.raw.includes('/api/') && !r.raw.includes('__PERSEUS_VERSION__'));
    r = await req(BASE, 'GET', '/icons/icon-192.png');
    check('icono PWA 192 servido', r.status === 200);

    {
      const badJson = await new Promise((resolve, reject) => {
        const rq = http.request(BASE + '/api/auth/login', { method: 'POST',
          headers: { 'Content-Type': 'application/json' } }, (res) => {
          let raw = ''; res.on('data', (c) => { raw += c; });
          res.on('end', () => resolve({ status: res.statusCode, raw }));
        });
        rq.on('error', reject); rq.end('{no-json');
      });
      check('JSON inválido -> 400 en español', badJson.status === 400 && badJson.raw.includes('JSON válido'));
    }
    console.log('\n-- Logout --');
    r = await req(BASE, 'POST', '/api/auth/logout', {}, adminCookie2);
    check('logout -> 200', r.status === 200);
    r = await req(BASE, 'GET', '/viewer', null, adminCookie2);
    check('la cookie tras logout ya no abre el visor -> 302', r.status === 302);

    console.log('\n-- Límite de intentos (servidor 2, proceso limpio) --');
    r = await req(BASE2, 'POST', '/api/setup', { username: 'admin', displayName: 'Admin', password: 'admin1234', setupToken: SETUP_TOKEN });
    check('setup en servidor 2 -> 200', r.status === 200);
    let blocked = false;
    const variantes = ['admin', 'ádmin', 'ADMIN', 'admín', ' admin ', 'admin'];
    for (let i = 1; i <= 6; i++) {
      // IP distinta cada vez: solo el bucket de cuenta (normalizado sin
      // acentos) puede bloquear el 6º intento.
      r = await req(BASE2, 'POST', '/api/auth/login', { username: variantes[i - 1], password: 'incorrecta1' }, null, { 'X-Forwarded-For': '203.0.113.' + i });
      if (i <= 5) check(`intento fallido ${i} (${variantes[i - 1]}) -> 401`, r.status === 401);
      else { check('6º intento con variante de acento -> 429 por cuenta', r.status === 429); blocked = r.status === 429; }
    }
    check('el bloqueo por fuerza bruta se activó', blocked);
    r = await req(BASE2, 'POST', '/api/auth/login', { username: 'admin', password: 'admin1234' }, null, { 'X-Forwarded-For': '203.0.113.99' });
    check('con la cuenta bloqueada, hasta el login correcto da 429', r.status === 429);

    console.log('\n-- Setup sin SETUP_TOKEN (servidor 3) --');
    r = await req(BASE3, 'GET', '/api/status');
    check('servidor 3 sin cuentas -> setupNeeded true', r.status === 200 && r.json.setupNeeded === true);
    r = await req(BASE3, 'POST', '/api/setup', { username: 'admin', displayName: 'Admin', password: 'admin1234', setupToken: 'lo-que-sea' });
    check('/setup sin SETUP_TOKEN en el entorno -> 403 desactivado',
      r.status === 403 && String(r.json.error || '').includes('desactivada'));
    console.log('\n-- Fase 3/4: respaldo cifrado y contraste paleta clara --');
    const backup = require('../scripts/respaldo-usuarios');
    const enc = backup.encrypt('{"users":[]}', 'frase-de-prueba-larga');
    check('respaldo cifrado no contiene el texto plano', !enc.includes('"users"'));
    check('respaldo descifra con la frase correcta', backup.decrypt(enc, 'frase-de-prueba-larga') === '{"users":[]}');
    const viewerHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'viewer.html'), 'utf8');
    const viewerJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'assets', 'viewer.js'), 'utf8');
    const lightPalette = viewerJs.match(/PALETTE_LIGHT = \[([^\]]+)\]/)[1].match(/#[0-9a-f]{6}/gi);
    const lum = (hex) => {
      const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    check('paleta clara contraste >= 4.5:1 sobre blanco',
      lightPalette.length === 10 && lightPalette.every((hex) => 1.05 / (lum(hex) + 0.05) >= 4.5),
      lightPalette.map((hex) => (1.05 / (lum(hex) + 0.05)).toFixed(2)).join(', '));
    check('visor sin alert() ni prompt() y con ayuda/renovación/resumen',
      !viewerJs.includes('alert(') && !viewerJs.includes('prompt(') && viewerHtml.includes('lasHelpModal')
      && viewerHtml.includes('lasRenewModal') && viewerHtml.includes('lasSummaryPanel') && !viewerHtml.includes('lasSummaryModal'));
    const renderYaml = fs.readFileSync(path.join(__dirname, '..', 'render.yaml'), 'utf8');
    check('render.yaml no resucita SETUP_TOKEN', !renderYaml.includes('generateValue'));
  } finally {
    srv1.kill();
    srv2.kill();
    srv3.kill();
  }

  console.log(`\n${failures === 0 ? 'TODO VERDE' : failures + ' FALLOS'} (${failures} fallos)`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* limpieza best-effort */ }
  try { fs.rmSync(TMP2, { recursive: true, force: true }); } catch (_) { /* limpieza best-effort */ }
  try { fs.rmSync(TMP3, { recursive: true, force: true }); } catch (_) { /* limpieza best-effort */ }
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error('Error en la verificación:', err);
  process.exit(1);
});
