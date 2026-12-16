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

const PORT = 3201;
const BASE = `http://127.0.0.1:${PORT}`;
const PORT2 = 3202;
const BASE2 = `http://127.0.0.1:${PORT2}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'perseus-test-'));
const DB_PATH = path.join(TMP, 'perseus.db');
const TMP2 = fs.mkdtempSync(path.join(os.tmpdir(), 'perseus-test2-'));
const DB_PATH2 = path.join(TMP2, 'perseus.db');
const PORT3 = 3203;
const BASE3 = `http://127.0.0.1:${PORT3}`;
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

function startServer(port, dbPath, extraEnv) {
  const env = { ...process.env, PORT: String(port), DB_PATH: dbPath, SETUP_TOKEN, ...(extraEnv || {}) };
  if (extraEnv && extraEnv.SETUP_TOKEN === null) delete env.SETUP_TOKEN;
  const child = spawn('node', ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.stdout.write(`[srv${port}] ${d}`));
  child.stderr.on('data', (d) => process.stdout.write(`[srv${port} err] ${d}`));
  return child;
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
  const srv1 = startServer(PORT, DB_PATH);
  const srv2 = startServer(PORT2, DB_PATH2);
  const srv3 = startServer(PORT3, DB_PATH3, { SETUP_TOKEN: null });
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
    check('GET /viewer con sesión -> 200 con el visor y SheetJS local',
      r.status === 200 && r.raw.includes('Perseus - Análisis de Parámetros Operativos')
      && r.raw.includes('/vendor/xlsx-0.20.3.full.min.js') && !r.raw.includes('cdnjs'));
    check('GET /viewer -> Cache-Control no-store', String(r.headers['cache-control'] || '').includes('no-store'));
    check('visor trae usuario, cerrar sesión y exportar/importar plantillas',
      r.raw.includes('id="lasLogoutBtn"') && r.raw.includes('id="lasUserName"')
      && r.raw.includes('lasExportTemplateBtn') && r.raw.includes('lasImportTemplateInput'));
    r = await req(BASE, 'GET', '/vendor/xlsx-0.20.3.full.min.js', null, adminCookie);
    check('SheetJS local con sesión -> 200 JavaScript',
      r.status === 200 && String(r.headers['content-type'] || '').includes('javascript') && r.raw.length > 500000);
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
    check('ana entra con su contraseña', r.status === 200);
    const anaCookie = sessionCookie(r);
    r = await req(BASE, 'GET', '/api/admin/users', null, anaCookie);
    check('ana no puede listar usuarios -> 403', r.status === 403);
    r = await req(BASE, 'POST', '/api/admin/users', { username: 'x', displayName: 'X', password: 'xxxx1234' }, anaCookie);
    check('ana no puede crear usuarios -> 403', r.status === 403);
    r = await req(BASE, 'GET', '/viewer', null, anaCookie);
    check('ana abre el visor -> 200', r.status === 200 && r.raw.includes('Perseus'));
    r = await req(BASE, 'POST', '/api/admin/users', { username: 'x', displayName: 'X', password: 'xxxx1234' });
    check('crear usuario sin sesión -> 401', r.status === 401);

    console.log('\n-- Cambio de contraseña propia --');
    r = await req(BASE, 'POST', '/api/auth/change-password', { currentPassword: 'malactual', newPassword: 'anaNueva12', confirm: 'anaNueva12' }, anaCookie);
    check('cambio con contraseña actual incorrecta -> 401', r.status === 401);
    r = await req(BASE, 'POST', '/api/auth/change-password', { currentPassword: 'ana12345', newPassword: 'anaNueva12', confirm: 'anaNueva12' }, anaCookie);
    check('cambio con contraseña actual correcta -> 200', r.status === 200);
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
    const adminRow = await req(BASE, 'GET', '/api/admin/users', null, adminCookie2);
    const adminId = adminRow.json.users.find((u) => u.username === 'admin').id;
    r = await req(BASE, 'POST', `/api/admin/users/${adminId}/reset-password`, { password: 'adminReset12' }, adminCookie2);
    check('el admin NO puede restablecer su propia contraseña por esta ruta -> 400', r.status === 400);

    console.log('\n-- Desactivar / reactivar --');
    r = await req(BASE, 'POST', `/api/admin/users/${anaId}/deactivate`, {}, adminCookie2);
    check('admin desactiva a ana -> 200', r.status === 200);
    r = await req(BASE, 'GET', '/viewer', null, anaCookie3);
    check('la sesión de ana deja de abrir el visor -> 302', r.status === 302);
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'ana', password: 'anaReset12' });
    check('ana desactivada no puede entrar -> 401', r.status === 401);
    r = await req(BASE, 'POST', `/api/admin/users/${adminId}/deactivate`, {}, adminCookie2);
    check('el admin no puede desactivar su propia cuenta -> 400', r.status === 400);
    r = await req(BASE, 'POST', `/api/admin/users/${anaId}/activate`, {}, adminCookie2);
    check('admin reactiva a ana -> 200', r.status === 200);
    r = await req(BASE, 'POST', '/api/auth/login', { username: 'ana', password: 'anaReset12' });
    check('ana reactivada entra de nuevo -> 200', r.status === 200);

    console.log('\n-- Logout --');
    r = await req(BASE, 'POST', '/api/auth/logout', {}, adminCookie2);
    check('logout -> 200', r.status === 200);
    r = await req(BASE, 'GET', '/viewer', null, adminCookie2);
    check('la cookie tras logout ya no abre el visor -> 302', r.status === 302);

    console.log('\n-- Límite de intentos (servidor 2, proceso limpio) --');
    r = await req(BASE2, 'POST', '/api/setup', { username: 'admin', displayName: 'Admin', password: 'admin1234', setupToken: SETUP_TOKEN });
    check('setup en servidor 2 -> 200', r.status === 200);
    let blocked = false;
    for (let i = 1; i <= 6; i++) {
      r = await req(BASE2, 'POST', '/api/auth/login', { username: 'victima', password: 'incorrecta1' });
      if (i <= 5) check(`intento fallido ${i} -> 401`, r.status === 401);
      else { check('6º intento fallido -> 429', r.status === 429); blocked = r.status === 429; }
    }
    check('el bloqueo por fuerza bruta se activó', blocked);
    r = await req(BASE2, 'POST', '/api/auth/login', { username: 'admin', password: 'admin1234' });
    check('con la IP bloqueada, hasta el login correcto da 429', r.status === 429);

    console.log('\n-- Setup sin SETUP_TOKEN (servidor 3) --');
    r = await req(BASE3, 'GET', '/api/status');
    check('servidor 3 sin cuentas -> setupNeeded true', r.status === 200 && r.json.setupNeeded === true);
    r = await req(BASE3, 'POST', '/api/setup', { username: 'admin', displayName: 'Admin', password: 'admin1234', setupToken: 'lo-que-sea' });
    check('/setup sin SETUP_TOKEN en el entorno -> 403 desactivado',
      r.status === 403 && String(r.json.error || '').includes('desactivada'));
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
