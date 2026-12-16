/**
 * API REST de Perseus. Todas las respuestas son JSON.
 * Grupo cerrado: sin registro público. El administrador crea las cuentas
 * desde /api/admin/users; la primera cuenta (admin) se crea con /api/setup
 * y el token SETUP_TOKEN.
 */
'use strict';

const express = require('express');
const crypto = require('crypto');
const db = require('./db');
const auth = require('./auth');
const { ApiError } = require('./services');
const { authLimiter, generalLimiter } = require('./ratelimit');
const { nameKey } = require('./services');
const { version: APP_VERSION } = require('../package.json');

const router = express.Router();
router.use(generalLimiter);
router.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

/** Identificador de ruta válido: entero positivo o error 400. Sin esto, un
 *  id no numérico llegaba como NaN a la base y daba 500. */
function paramId(req) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, 'Identificador inválido.');
  return id;
}

/** Comparación de tokens en tiempo constante (evita filtrar por timing).
 *  Se hashean ambos lados con SHA-256 antes de timingSafeEqual, sin
 *  filtrar la longitud: dos hashes siempre miden lo mismo. */
function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/* ---------- Estado y acceso ---------- */

let setupCache = { at: 0, needed: null };
router.get('/status', asyncHandler(async (req, res) => {
  // COUNT cacheado 5 s: el keepalive sigue tocando la base en cada chequeo
  // (cada 3 días) y una inundación de /status no golpea la base cada vez.
  if (Date.now() - setupCache.at > 5000 || setupCache.needed === null) {
    const count = await db.get('SELECT COUNT(*) AS n FROM perseus_users');
    setupCache = { at: Date.now(), needed: Number(count.n) === 0 };
  }
  res.json({
    version: APP_VERSION,
    setupNeeded: setupCache.needed,
    loggedIn: Boolean(req.user),
    user: auth.publicUser(req.user),
    // Expiración de la sesión propia (null sin sesión): el visor avisa
    // 30 min antes de que expire sin perder el trabajo cargado.
    sessionExpiresAt: req.user ? (req.sessionExpiresAt || null) : null,
  });
}));

router.post('/setup', authLimiter, asyncHandler(async (req, res) => {
  const { username, displayName, password, setupToken } = req.body || {};
  // La primera cuenta solo se crea con el token SETUP_TOKEN (variable de
  // entorno, generado en Render). Si no está configurado, /setup no
  // funciona nunca: nadie puede tomar el sistema si la base se vacía.
  if (!process.env.SETUP_TOKEN) {
    throw new ApiError(403, 'La configuración inicial está desactivada en este despliegue.');
  }
  if (!tokensEqual(setupToken, process.env.SETUP_TOKEN)) {
    throw new ApiError(403, 'Token de configuración inválido.');
  }
  const user = await auth.setupAdmin(username, displayName, password);
  setupCache = { at: Date.now(), needed: false };
  await auth.recordAudit('setup_admin', user, user, req.ip, null);
  await auth.createSession(res, user.id);
  res.json({ ok: true, user: auth.publicUser(user) });
}));

router.post('/auth/login', authLimiter, asyncHandler(async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
    throw new ApiError(400, 'Escribe tu usuario y tu contraseña.');
  }
  let user;
  try {
    user = await auth.loginUser(username, password);
  } catch (err) {
    if (err && err.status === 401) {
      await auth.recordAudit('login_failed', null, { username: nameKey(username) }, req.ip, null);
    }
    throw err;
  }
  await db.run('UPDATE perseus_users SET last_login_at = ? WHERE id = ?', [new Date().toISOString(), user.id]);
  user.last_login_at = new Date().toISOString();
  await auth.recordAudit('login_ok', user, user, req.ip, null);
  const previous = req.cookies && req.cookies[auth.COOKIE_NAME];
  await auth.createSession(res, user.id, previous);
  res.json({ ok: true, user: auth.publicUser(user) });
}));

router.post('/auth/logout', asyncHandler(async (req, res) => {
  if (req.user) await auth.recordAudit('logout', req.user, req.user, req.ip, null);
  await auth.destroySession(req, res);
  res.json({ ok: true });
}));

// Cambio de contraseña desde una sesión iniciada: exige la contraseña
// actual. Con rate limiting (5 fallos/15 min); sus 401 cuentan como fallos.
router.post('/auth/change-password', authLimiter, auth.requireAuth, asyncHandler(async (req, res) => {
  const { currentPassword, newPassword, confirm } = req.body || {};
  if (typeof currentPassword !== 'string') throw new ApiError(400, 'Escribe tu contraseña actual.');
  await auth.changePassword(req.user.id, currentPassword, newPassword, confirm, null);
  await auth.rotateSession(req, res, req.user.id);
  await auth.recordAudit('password_changed', req.user, req.user, req.ip, null);
  res.json({ ok: true, message: 'Contraseña actualizada. Las demás sesiones se cerraron.' });
}));

router.get('/me', auth.requireAuth, asyncHandler(async (req, res) => {
  const row = await db.get(
    'SELECT id, username, display_name, role, active, must_change_password, created_at, last_login_at FROM perseus_users WHERE id = ?',
    [req.user.id]
  );
  res.json({ user: auth.publicUser(row) });
}));

/* ---------- Administración de usuarios (solo admin) ---------- */

router.get('/admin/users', auth.requireAdmin, asyncHandler(async (req, res) => {
  const rows = await db.all(
    'SELECT id, username, display_name, role, active, must_change_password, created_at, last_login_at FROM perseus_users ORDER BY username'
  );
  res.json({ users: rows.map((u) => auth.publicUser(u)) });
}));

router.post('/admin/users', auth.requireAdmin, asyncHandler(async (req, res) => {
  const { username, displayName, password, role } = req.body || {};
  const user = await auth.createUser(username, displayName, password, role === undefined ? 'user' : role);
  setupCache = { at: Date.now(), needed: false };
  await auth.recordAudit('user_created', req.user, user, req.ip, 'rol ' + user.role);
  res.json({ ok: true, user: auth.publicUser(user) });
}));

router.post('/admin/users/:id/deactivate', auth.requireAdmin, asyncHandler(async (req, res) => {
  const out = await auth.setUserActive(req.user.id, paramId(req), false);
  await auth.recordAudit('user_deactivated', req.user, out.user, req.ip, null);
  res.json({ ok: true, active: out.active });
}));

router.post('/admin/users/:id/activate', auth.requireAdmin, asyncHandler(async (req, res) => {
  const out = await auth.setUserActive(req.user.id, paramId(req), true);
  await auth.recordAudit('user_activated', req.user, out.user, req.ip, null);
  res.json({ ok: true, active: out.active });
}));

router.post('/admin/users/:id/role', auth.requireAdmin, asyncHandler(async (req, res) => {
  const { role } = req.body || {};
  const out = await auth.setUserRole(req.user.id, paramId(req), role);
  await auth.recordAudit(role === 'admin' ? 'user_promoted_admin' : 'user_demoted_admin', req.user, out.user, req.ip, null);
  res.json({ ok: true, role: out.role });
}));

router.get('/admin/audit', auth.requireAdmin, asyncHandler(async (req, res) => {
  const rows = await db.all(
    'SELECT id, created_at, actor_username, action, target_username, ip, detail FROM perseus_audit ORDER BY id DESC LIMIT 100'
  );
  res.json({ events: rows });
}));

/** Restablecimiento de la contraseña de un usuario por el administrador.
 *  No admite cuentas de administrador: el admin cambia la suya desde su
 *  sesión con /api/auth/change-password. */
router.post('/admin/users/:id/reset-password', auth.requireAdmin, asyncHandler(async (req, res) => {
  const { password } = req.body || {};
  const id = paramId(req);
  const out = await auth.resetUserPassword(req.user.id, id, password);
  await auth.recordAudit('password_reset', req.user, out.user, req.ip, null);
  res.json({ ok: true });
}));

/* ---------- Errores de cliente (Fase 5) ---------- */
// Registro en servidor sin datos sensibles: solo mensaje/origen/línea
// recortados y sin caracteres de control. Exige sesión, límite propio
// 10/min por usuario+IP y cuerpo pequeño. Se escribe como JSON en el
// log del servidor (Render), sin servicios externos.
const clientErrorBuckets = new Map();
router.post('/client-errors', auth.requireAuth, (req, res) => {
  const key = req.user.id + ':' + (req.ip || 'sin-ip');
  const now = Date.now();
  const list = (clientErrorBuckets.get(key) || []).filter((t) => now - t < 60000);
  if (list.length >= 10) return res.status(429).json({ error: 'Demasiados reportes de error.' });
  list.push(now);
  clientErrorBuckets.set(key, list);
  if (clientErrorBuckets.size > 1000) clientErrorBuckets.clear();
  const clean = (v, max) => String(typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
  const body = req.body || {};
  console.error(JSON.stringify({
    type: 'client_error',
    at: new Date().toISOString(),
    user: req.user.username,
    message: clean(body.message, 300),
    source: clean(body.source, 200),
    line: Number.isInteger(body.line) ? body.line : 0,
    page: clean(body.page, 100),
  }));
  return res.status(204).end();
});

module.exports = router;
