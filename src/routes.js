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
const { sanitizeTemplate } = require('../public/assets/parse-core');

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

// Contraseña temporal: la API también la bloquea, no solo /viewer.
// Hasta cambiarla solo sirven /status, /auth/logout y
// /auth/change-password (definidos arriba); todo lo demás —admin,
// plantillas, recientes, prefs, errores de cliente, actividad—
// responde 403. Sin esto, un segundo admin con temporal podía usar
// /api/admin/* sin cambiarla y la UI prometía un cambio forzado falso.
router.use((req, res, next) => {
  if (req.user && (req.user.must_change_password === 1 || req.user.must_change_password === true)) {
    return res.status(403).json({
      error: 'Debes cambiar tu contraseña temporal antes de continuar.',
      mustChangePassword: true,
    });
  }
  next();
});

// Actividad real en el visor: renueva la ventana de inactividad
// (loadUser toca last_seen como máximo cada 15 min). El chequeo
// automático de /status NO renueva; esto solo se llama con uso real
// (puntero/teclado/rueda) o presentación de sala visible.
router.post('/auth/activity', auth.requireAuth, asyncHandler(async (req, res) => {
  res.json({ ok: true, sessionExpiresAt: req.sessionExpiresAt || null });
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


/* ---------- Plantillas en servidor, recientes y preferencias (Fase D) ---------- */
// Plantillas personales por cuenta y compartidas de equipo (solo admin
// publica/borra compartidas). La misma lista blanca del visor sanea el
// contenido; nadie ve ni edita plantillas personales de otro.
const MAX_TEMPLATES_PER_USER = 50;
const MAX_SHARED_TEMPLATES = 50;
const MAX_TEMPLATE_BYTES = 128 * 1024;

function cleanTemplateName(name) {
  const clean = typeof name === 'string' ? name.trim().slice(0, 80) : '';
  if (!clean || ['__proto__', 'constructor', 'prototype'].includes(clean)) {
    throw new ApiError(400, 'Escribe un nombre de plantilla válido (máximo 80 caracteres).');
  }
  return clean;
}
function cleanTemplateData(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.tracks)) throw new ApiError(400, 'La plantilla no es válida.');
  const clean = sanitizeTemplate(data);
  if (!clean) throw new ApiError(400, 'La plantilla no es válida.');
  const json = JSON.stringify(clean);
  if (Buffer.byteLength(json, 'utf8') > MAX_TEMPLATE_BYTES) {
    throw new ApiError(400, 'La plantilla supera el tamaño máximo de 128 KB.');
  }
  return { clean, json };
}
function publicTemplate(row) {
  let data = null;
  try { data = sanitizeTemplate(JSON.parse(row.data)); } catch (_) { data = null; }
  return {
    id: row.id, name: row.name, domain: row.domain, data,
    shared: row.is_shared === 1 || row.is_shared === true,
    owner_name: row.owner_name || null,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}
const TEMPLATE_SELECT = 'SELECT t.*, u.display_name AS owner_name FROM perseus_templates t LEFT JOIN perseus_users u ON u.id = t.owner_id';

router.get('/templates', auth.requireAuth, asyncHandler(async (req, res) => {
  const personal = await db.all(
    TEMPLATE_SELECT + ' WHERE t.owner_id = ? AND t.is_shared = 0 ORDER BY t.domain, t.name_key', [req.user.id]);
  const shared = await db.all(
    TEMPLATE_SELECT + ' WHERE t.is_shared = 1 ORDER BY t.domain, t.name_key');
  res.json({ personal: personal.map(publicTemplate), shared: shared.map(publicTemplate) });
}));

router.post('/templates', auth.requireAuth, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const name = cleanTemplateName(body.name);
  const { clean, json } = cleanTemplateData(body.data);
  const shared = body.shared === true;
  if (shared && req.user.role !== 'admin') {
    throw new ApiError(403, 'Solo el administrador puede publicar plantillas compartidas.');
  }
  const nameKey = name.toLowerCase();
  const existing = shared
    ? await db.get('SELECT * FROM perseus_templates WHERE is_shared = 1 AND name_key = ? AND domain = ?', [nameKey, clean.domain])
    : await db.get('SELECT * FROM perseus_templates WHERE owner_id = ? AND is_shared = 0 AND name_key = ? AND domain = ?', [req.user.id, nameKey, clean.domain]);
  const now = new Date().toISOString();
  let id;
  if (existing) {
    await db.run('UPDATE perseus_templates SET name = ?, data = ?, owner_id = ?, updated_at = ? WHERE id = ?',
      [name, json, req.user.id, now, existing.id]);
    id = existing.id;
  } else {
    const count = shared
      ? await db.get('SELECT COUNT(*) AS n FROM perseus_templates WHERE is_shared = 1')
      : await db.get('SELECT COUNT(*) AS n FROM perseus_templates WHERE owner_id = ? AND is_shared = 0', [req.user.id]);
    const max = shared ? MAX_SHARED_TEMPLATES : MAX_TEMPLATES_PER_USER;
    if (Number(count.n) >= max) throw new ApiError(400, `Límite de ${max} plantillas alcanzado; borra una antes de guardar otra.`);
    id = await db.insert(
      'INSERT INTO perseus_templates(owner_id, name, name_key, domain, data, is_shared, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [req.user.id, name, nameKey, clean.domain, json, shared ? 1 : 0, now, now]);
  }
  if (shared) await auth.recordAudit(existing ? 'template_shared_updated' : 'template_shared_published', req.user, req.user, req.ip, name + ' (' + clean.domain + ')');
  const row = await db.get(TEMPLATE_SELECT + ' WHERE t.id = ?', [id]);
  res.json({ ok: true, template: publicTemplate(row) });
}));

async function templateForWrite(req, id) {
  const row = await db.get('SELECT * FROM perseus_templates WHERE id = ?', [id]);
  if (!row) throw new ApiError(404, 'Plantilla no encontrada.');
  const shared = row.is_shared === 1 || row.is_shared === true;
  if (shared && req.user.role !== 'admin') throw new ApiError(403, 'Solo el administrador puede modificar plantillas compartidas.');
  if (!shared && row.owner_id !== req.user.id) throw new ApiError(404, 'Plantilla no encontrada.');
  return row;
}

router.put('/templates/:id', auth.requireAuth, asyncHandler(async (req, res) => {
  const row = await templateForWrite(req, paramId(req));
  const body = req.body || {};
  const name = body.name === undefined ? row.name : cleanTemplateName(body.name);
  const { clean, json } = cleanTemplateData(body.data === undefined ? JSON.parse(row.data) : body.data);
  if (clean.domain !== row.domain) throw new ApiError(400, 'No se puede cambiar el dominio de una plantilla guardada; guárdala como nueva.');
  const clash = row.is_shared
    ? await db.get('SELECT id FROM perseus_templates WHERE is_shared = 1 AND name_key = ? AND domain = ? AND id != ?', [name.toLowerCase(), row.domain, row.id])
    : await db.get('SELECT id FROM perseus_templates WHERE owner_id = ? AND is_shared = 0 AND name_key = ? AND domain = ? AND id != ?', [req.user.id, name.toLowerCase(), row.domain, row.id]);
  if (clash) throw new ApiError(400, 'Ya existe otra plantilla con ese nombre en ese dominio.');
  await db.run('UPDATE perseus_templates SET name = ?, name_key = ?, data = ?, updated_at = ? WHERE id = ?',
    [name, name.toLowerCase(), json, new Date().toISOString(), row.id]);
  await db.run('UPDATE perseus_user_prefs SET habitual_name = ? WHERE habitual_id = ? AND habitual_kind = ?',
    [name, row.id, (row.is_shared === 1 || row.is_shared === true) ? 'shared' : 'personal']);
  if (row.is_shared) await auth.recordAudit('template_shared_updated', req.user, req.user, req.ip, name + ' (' + row.domain + ')');
  const out = await db.get(TEMPLATE_SELECT + ' WHERE t.id = ?', [row.id]);
  res.json({ ok: true, template: publicTemplate(out) });
}));

router.delete('/templates/:id', auth.requireAuth, asyncHandler(async (req, res) => {
  const row = await templateForWrite(req, paramId(req));
  await db.run('DELETE FROM perseus_templates WHERE id = ?', [row.id]);
  // Si era la habitual de alguien, limpiar la preferencia para que no
  // avise en cada carga apuntando a una plantilla que ya no existe.
  await db.run(
    'UPDATE perseus_user_prefs SET auto_apply_template = 0, habitual_kind = NULL, habitual_id = NULL, habitual_name = NULL WHERE habitual_id = ? AND habitual_kind = ?',
    [row.id, (row.is_shared === 1 || row.is_shared === true) ? 'shared' : 'personal']);
  if (row.is_shared) await auth.recordAudit('template_shared_deleted', req.user, req.user, req.ip, row.name + ' (' + row.domain + ')');
  res.json({ ok: true });
}));

router.post('/templates/:id/copy', auth.requireAuth, asyncHandler(async (req, res) => {
  const row = await db.get('SELECT * FROM perseus_templates WHERE id = ?', [paramId(req)]);
  if (!row || (!(row.is_shared === 1 || row.is_shared === true) && row.owner_id !== req.user.id)) {
    throw new ApiError(404, 'Plantilla no encontrada.');
  }
  const count = await db.get('SELECT COUNT(*) AS n FROM perseus_templates WHERE owner_id = ? AND is_shared = 0', [req.user.id]);
  if (Number(count.n) >= MAX_TEMPLATES_PER_USER) throw new ApiError(400, `Límite de ${MAX_TEMPLATES_PER_USER} plantillas alcanzado; borra una antes de copiar otra.`);
  let name = row.name.slice(0, 80);
  for (let i = 2; await db.get('SELECT id FROM perseus_templates WHERE owner_id = ? AND is_shared = 0 AND name_key = ? AND domain = ?', [req.user.id, name.toLowerCase(), row.domain]); i++) {
    const suffix = ' (' + i + ')';
    name = row.name.slice(0, 80 - suffix.length) + suffix;
  }
  const now = new Date().toISOString();
  const id = await db.insert(
    'INSERT INTO perseus_templates(owner_id, name, name_key, domain, data, is_shared, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
    [req.user.id, name, name.toLowerCase(), row.domain, row.data, now, now]);
  const out = await db.get(TEMPLATE_SELECT + ' WHERE t.id = ?', [id]);
  res.json({ ok: true, template: publicTemplate(out) });
}));

// Recientes: solo metadatos (nombre de archivo/pozo/dominio), nunca el
// archivo completo en servidor. El contenido sigue en el autoguardado
// local del navegador.
router.get('/recents', auth.requireAuth, asyncHandler(async (req, res) => {
  const rows = await db.all(
    'SELECT id, file_name, well_name, domain, curve_count, last_opened_at FROM perseus_recent_files WHERE user_id = ? ORDER BY last_opened_at DESC LIMIT 20',
    [req.user.id]);
  res.json({ recents: rows });
}));

router.post('/recents', auth.requireAuth, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const clean = (v, n) => (typeof v === 'string' ? v.replace(/[\r\n\t]/g, ' ').trim().slice(0, n) : '');
  const fileName = clean(body.fileName, 200);
  const wellName = clean(body.wellName, 120);
  const domain = body.domain === 'time' ? 'time' : 'depth';
  const curveCount = Math.max(0, Math.min(10000, Math.floor(Number(body.curveCount) || 0)));
  if (!fileName) throw new ApiError(400, 'Falta el nombre de archivo.');
  const now = new Date().toISOString();
  // Sin distinguir mayúsculas: Pozo1.las y pozo1.las son el mismo
  // reciente, no dos entradas.
  const existing = await db.get(
    'SELECT id FROM perseus_recent_files WHERE user_id = ? AND LOWER(file_name) = LOWER(?) AND LOWER(well_name) = LOWER(?) AND domain = ?',
    [req.user.id, fileName, wellName, domain]);
  if (existing) {
    await db.run('UPDATE perseus_recent_files SET file_name = ?, well_name = ?, curve_count = ?, last_opened_at = ? WHERE id = ?',
      [fileName, wellName, curveCount, now, existing.id]);
  } else {
    await db.insert(
      'INSERT INTO perseus_recent_files(user_id, file_name, well_name, domain, curve_count, last_opened_at) VALUES (?, ?, ?, ?, ?, ?)',
      [req.user.id, fileName, wellName, domain, curveCount, now]);
  }
  // Conservar solo los 20 más recientes por usuario.
  const old = await db.all(
    'SELECT id FROM perseus_recent_files WHERE user_id = ? ORDER BY last_opened_at DESC LIMIT 100 OFFSET 20', [req.user.id]);
  for (const row of old) await db.run('DELETE FROM perseus_recent_files WHERE id = ?', [row.id]);
  res.json({ ok: true });
}));

// Preferencias de plantilla habitual / aplicación automática al cargar.
router.get('/prefs', auth.requireAuth, asyncHandler(async (req, res) => {
  const row = await db.get('SELECT * FROM perseus_user_prefs WHERE user_id = ?', [req.user.id]);
  res.json({ prefs: row ? {
    autoApplyTemplate: row.auto_apply_template === 1 || row.auto_apply_template === true,
    habitualKind: row.habitual_kind || null,
    habitualId: row.habitual_id || null,
    habitualName: row.habitual_name || null,
  } : { autoApplyTemplate: false, habitualKind: null, habitualId: null, habitualName: null } });
}));

router.put('/prefs', auth.requireAuth, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const kinds = ['personal', 'shared', 'local', 'preset'];
  const kind = kinds.includes(body.habitualKind) ? body.habitualKind : null;
  const habitualId = kind && Number.isInteger(body.habitualId) && body.habitualId > 0 ? body.habitualId : null;
  const habitualName = kind && typeof body.habitualName === 'string' ? body.habitualName.trim().slice(0, 80) : null;
  const autoApply = body.autoApplyTemplate === true && Boolean(kind) ? 1 : 0;
  const now = new Date().toISOString();
  const existing = await db.get('SELECT user_id FROM perseus_user_prefs WHERE user_id = ?', [req.user.id]);
  if (existing) {
    await db.run('UPDATE perseus_user_prefs SET auto_apply_template = ?, habitual_kind = ?, habitual_id = ?, habitual_name = ?, updated_at = ? WHERE user_id = ?',
      [autoApply, kind, habitualId, habitualName, now, req.user.id]);
  } else {
    await db.insert('INSERT INTO perseus_user_prefs(user_id, auto_apply_template, habitual_kind, habitual_id, habitual_name, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [req.user.id, autoApply, kind, habitualId, habitualName, now]);
  }
  res.json({ ok: true, prefs: { autoApplyTemplate: Boolean(autoApply), habitualKind: kind, habitualId, habitualName } });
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
