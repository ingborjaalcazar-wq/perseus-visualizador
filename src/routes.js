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
const { authLimiter } = require('./ratelimit');

const router = express.Router();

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

router.get('/status', asyncHandler(async (req, res) => {
  const count = await db.get('SELECT COUNT(*) AS n FROM perseus_users');
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    setupNeeded: Number(count.n) === 0,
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
  await auth.createSession(res, user.id);
  res.json({ ok: true, user: auth.publicUser(user) });
}));

router.post('/auth/login', authLimiter, asyncHandler(async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) throw new ApiError(400, 'Escribe tu usuario y tu contraseña.');
  const user = await auth.loginUser(username, password);
  await auth.createSession(res, user.id);
  res.json({ ok: true, user: auth.publicUser(user) });
}));

router.post('/auth/logout', asyncHandler(async (req, res) => {
  await auth.destroySession(req, res);
  res.json({ ok: true });
}));

// Cambio de contraseña desde una sesión iniciada: exige la contraseña
// actual. Con rate limiting (5 fallos/15 min); sus 401 cuentan como fallos.
router.post('/auth/change-password', authLimiter, auth.requireAuth, asyncHandler(async (req, res) => {
  const { currentPassword, newPassword, confirm } = req.body || {};
  const token = req.cookies && req.cookies[auth.COOKIE_NAME];
  await auth.changePassword(req.user.id, currentPassword, newPassword, confirm, token ? auth.hashToken(token) : null);
  res.json({ ok: true, message: 'Contraseña actualizada. Las demás sesiones se cerraron.' });
}));

router.get('/me', auth.requireAuth, asyncHandler(async (req, res) => {
  const row = await db.get(
    'SELECT id, username, display_name, role, active FROM perseus_users WHERE id = ?',
    [req.user.id]
  );
  res.json({ user: auth.publicUser(row) });
}));

/* ---------- Administración de usuarios (solo admin) ---------- */

router.get('/admin/users', auth.requireAdmin, asyncHandler(async (req, res) => {
  const rows = await db.all(
    'SELECT id, username, display_name, role, active, created_at FROM perseus_users ORDER BY username'
  );
  res.json({ users: rows.map((u) => auth.publicUser(u)) });
}));

router.post('/admin/users', auth.requireAdmin, asyncHandler(async (req, res) => {
  const { username, displayName, password } = req.body || {};
  // El rol del body se ignora; por esta ruta solo se crean usuarios normales.
  const user = await auth.createUser(username, displayName, password);
  res.json({ ok: true, user: auth.publicUser(user) });
}));

router.post('/admin/users/:id/deactivate', auth.requireAdmin, asyncHandler(async (req, res) => {
  const out = await auth.setUserActive(req.user.id, paramId(req), false);
  res.json({ ok: true, ...out });
}));

router.post('/admin/users/:id/activate', auth.requireAdmin, asyncHandler(async (req, res) => {
  const out = await auth.setUserActive(req.user.id, paramId(req), true);
  res.json({ ok: true, ...out });
}));

/** Restablecimiento de la contraseña de un usuario por el administrador.
 *  No admite cuentas de administrador: el admin cambia la suya desde su
 *  sesión con /api/auth/change-password. */
router.post('/admin/users/:id/reset-password', auth.requireAdmin, asyncHandler(async (req, res) => {
  const { password } = req.body || {};
  const id = paramId(req);
  await auth.resetUserPassword(id, password);
  res.json({ ok: true });
}));

module.exports = router;
