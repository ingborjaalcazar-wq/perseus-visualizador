/**
 * Autenticación de Perseus: contraseñas con bcrypt (nunca en texto plano)
 * y sesiones con token aleatorio guardado con hash SHA-256 en la base de
 * datos. La cookie es httpOnly y dura 7 días. No hay sesiones en memoria
 * del servidor. Mismo patrón que el sistema de apuestas.
 */
'use strict';

const crypto = require('crypto');
const bcrypt = require('bcrypt');
const db = require('./db');
const { nameKey, nowISO, ApiError, cleanName, cleanUsername } = require('./services');

const SESSION_DAYS = 7;
const SESSION_IDLE_MS = 24 * 60 * 60 * 1000; // inactividad máxima: 24 h
const COOKIE_NAME = 'perseus_session';
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 72; // bcrypt trunca silenciosamente a 72 bytes
const MAX_SESSIONS_PER_USER = 5;
// Hash bcrypt válido (coste 12) de una contraseña ficticia que nadie conoce:
// se usa SOLO para que el login tarde lo mismo cuando el usuario no existe
// o está inactivo que cuando la contraseña es incorrecta. No es un secreto:
// ninguna cuenta real tiene esa contraseña.
const DUMMY_HASH = '$2b$12$5MFE9sCPmJ1XXRn96OgR1uaX1.iqLg66.0BOCx9GcmatequgBcLGS';

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function hashPassword(password) {
  return bcrypt.hash(password, 12);
}

/** Auditoría: nunca debe tumbar la operación principal si falla. */
async function recordAudit(action, actor, target, ip, detail) {
  try {
    const clean = (v, n) => (typeof v === 'string' ? v.replace(/[\r\n\t]/g, ' ').slice(0, n) : null);
    await db.insert(
      'INSERT INTO perseus_audit(created_at, actor_id, actor_username, action, target_id, target_username, ip, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [nowISO(), actor && actor.id ? actor.id : null, clean(actor && actor.username, 50),
       action, target && target.id ? target.id : null, clean(target && target.username, 50),
       clean(ip, 64), clean(detail, 200)]
    );
  } catch (err) {
    console.error('[audit] no se pudo registrar', action, err.message);
  }
}

/** Valida una contraseña nueva (mínimo 8, máximo 72 caracteres). */
function validateNewPassword(password, confirm) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new ApiError(400, `La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`);
  }
  if (password.length > MAX_PASSWORD_LENGTH || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_LENGTH) {
    throw new ApiError(400, `La contraseña debe tener como máximo ${MAX_PASSWORD_LENGTH} caracteres.`);
  }
  if (confirm !== undefined && password !== confirm) {
    throw new ApiError(400, 'La contraseña nueva y su confirmación no coinciden.');
  }
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    display_name: u.display_name,
    role: u.role,
    active: u.active === 1 || u.active === true,
    must_change_password: u.must_change_password === 1 || u.must_change_password === true,
    created_at: u.created_at || null,
    last_login_at: u.last_login_at || null,
  };
}

async function createSession(res, userId, previousToken) {
  if (previousToken) {
    await db.run('DELETE FROM perseus_sessions WHERE token_hash = ?', [hashToken(previousToken)]);
  }
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await db.insert(
    'INSERT INTO perseus_sessions(token_hash, user_id, expires_at, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?)',
    [hashToken(token), userId, expires, nowISO(), nowISO()]
  );
  // Máximo 5 sesiones activas por usuario; las más antiguas sobrantes se
  // borran para que las sesiones no se acumulen sin rotación.
  await db.run(
    'DELETE FROM perseus_sessions WHERE user_id = ? AND token_hash NOT IN (SELECT token_hash FROM perseus_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 5)',
    [userId, userId]
  );
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
    path: '/',
  });
  return token;
}

/** Rota el token de la sesión actual (al cambiar contraseña): el token
 *  viejo deja de servir y las demás sesiones se cierran. */
async function rotateSession(req, res, userId) {
  const old = req.cookies && req.cookies[COOKIE_NAME];
  if (old) await db.run('DELETE FROM perseus_sessions WHERE token_hash = ?', [hashToken(old)]);
  await destroyAllSessionsForUser(userId);
  return createSession(res, userId);
}

async function destroySession(req, res) {
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if (token) {
    await db.run('DELETE FROM perseus_sessions WHERE token_hash = ?', [hashToken(token)]);
  }
  // Al borrar la cookie, los mismos atributos que al crearla (httpOnly,
  // sameSite, secure, path); si no, el navegador puede no reconocerla
  // como la misma cookie y no borrarla.
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
  });
}

async function destroyAllSessionsForUser(userId, store = db) {
  await store.run('DELETE FROM perseus_sessions WHERE user_id = ?', [userId]);
}

/** Middleware: carga req.user si hay sesión válida. No exige login. */
async function loadUser(req, res, next) {
  req.user = null;
  req.sessionExpiresAt = null;
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if (token) {
    const row = await db.get(
      'SELECT s.user_id, s.expires_at AS session_expires_at, s.last_seen_at AS session_last_seen_at, s.created_at AS session_created_at, u.* FROM perseus_sessions s JOIN perseus_users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1',
      [hashToken(token), nowISO()]
    );
    if (row) {
      const lastSeen = new Date(row.session_last_seen_at || row.session_created_at).getTime();
      if (!isFinite(lastSeen) || Date.now() - lastSeen > SESSION_IDLE_MS) {
        // Inactividad > 24 h: la sesión caduca aunque no llegue a 7 días.
        await db.run('DELETE FROM perseus_sessions WHERE token_hash = ?', [hashToken(token)]);
      } else {
        const idleExpires = new Date(lastSeen + SESSION_IDLE_MS).toISOString();
        req.sessionExpiresAt = idleExpires < row.session_expires_at ? idleExpires : row.session_expires_at;
        req.user = {
          id: row.user_id,
          username: row.username,
          display_name: row.display_name,
          role: row.role,
          active: row.active,
          must_change_password: row.must_change_password,
          created_at: row.created_at,
          last_login_at: row.last_login_at,
        };
        // Tocar last_seen como máximo cada 15 min para no escribir en
        // cada petición. El chequeo automático de sesión
        // (GET /api/status cada 5 min) NO cuenta como actividad: una
        // pestaña abierta sin uso caduca por inactividad y el aviso de
        // expiración sigue saliendo antes.
        const isStatusCheck = req.method === 'GET' && req.path === '/api/status';
        if (!isStatusCheck && Date.now() - lastSeen > 15 * 60 * 1000) {
          db.run('UPDATE perseus_sessions SET last_seen_at = ? WHERE token_hash = ?', [nowISO(), hashToken(token)])
            .catch((err) => console.error('[auth] last_seen:', err.message));
          req.sessionExpiresAt = new Date(Math.min(
            new Date(row.session_expires_at).getTime(), Date.now() + SESSION_IDLE_MS
          )).toISOString();
        }
      }
    }
  }
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Inicia sesión para continuar.' });
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Inicia sesión para continuar.' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Solo el administrador puede hacer esto.' });
  next();
}

let loginInFlight = 0;
async function loginUser(username, password) {
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
    throw new ApiError(400, 'Escribe tu usuario y tu contraseña.');
  }
  if (password.length > 200) throw new ApiError(400, 'Escribe tu usuario y tu contraseña.');
  // Freno contra credential stuffing: máximo 4 verificaciones bcrypt a la
  // vez; el resto espera poco o recibe 429 sin bloquear a todo el grupo.
  if (loginInFlight >= 4) throw new ApiError(429, 'Demasiados intentos a la vez. Espera unos segundos.');
  loginInFlight++;
  try {
    return await loginUserInner(username, password);
  } finally {
    loginInFlight--;
  }
}

async function loginUserInner(username, password) {
  const user = await db.get('SELECT * FROM perseus_users WHERE username_key = ?', [nameKey(username)]);
  if (!user || !user.active) {
    // Ejecutar SIEMPRE bcrypt.compare, también cuando el usuario no existe
    // o está inactivo, para no filtrar por timing qué cuentas existen. El
    // mensaje es el mismo genérico en todos los casos.
    await bcrypt.compare(password || '', DUMMY_HASH);
    throw new ApiError(401, 'Usuario o contraseña incorrectos.');
  }
  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) throw new ApiError(401, 'Usuario o contraseña incorrectos.');
  return user;
}

/** Crea la primera cuenta (administrador) cuando el sistema arranca vacío.
 *  El alta es atómica: la inserción solo ocurre si la tabla sigue vacía en
 *  el momento de insertar, así dos llamadas simultáneas no crean dos admins.
 *  La ruta /setup además exige el token SETUP_TOKEN (ver routes.js). */
async function setupAdmin(username, displayName, password) {
  username = cleanUsername(username);
  displayName = cleanName(displayName);
  validateNewPassword(password);
  const hash = await hashPassword(password);
  const res = await db.run(
    'INSERT INTO perseus_users(username, username_key, display_name, password_hash, role, created_at) SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM perseus_users) = 0',
    [username, nameKey(username), displayName, hash, 'admin', nowISO()]
  );
  if (res.changes === 0) throw new ApiError(400, 'El sistema ya tiene cuentas creadas.');
  return db.get('SELECT id, username, display_name, role, active, must_change_password, created_at, last_login_at FROM perseus_users WHERE username_key = ?', [nameKey(username)]);
}

/** Crea una cuenta de usuario (rol 'user') desde el panel del administrador.
 *  Por esta ruta solo se crean usuarios normales; el rol del body se ignora.
 *  No hay registro público: grupo cerrado. */
async function createUser(username, displayName, password, role = 'user', store = db) {
  if (role !== 'user' && role !== 'admin') throw new ApiError(400, 'Rol inválido.');
  username = cleanUsername(username);
  displayName = cleanName(displayName);
  validateNewPassword(password);
  const existing = await store.get('SELECT id FROM perseus_users WHERE username_key = ?', [nameKey(username)]);
  if (existing) throw new ApiError(400, 'Ya existe una cuenta con ese usuario.');
  const hash = await hashPassword(password);
  const id = await store.insert(
    'INSERT INTO perseus_users(username, username_key, display_name, password_hash, role, must_change_password, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
    [username, nameKey(username), displayName, hash, role, nowISO()]
  );
  return store.get('SELECT id, username, display_name, role, active, must_change_password, created_at, last_login_at FROM perseus_users WHERE id = ?', [id]);
}

/** Activa o desactiva una cuenta. Al desactivar se cierran todas sus
 *  sesiones. No se puede desactivar la propia cuenta de administrador. */
async function setUserActive(actorId, userId, active, store = db) {
  if (actorId === userId && !active) {
    throw new ApiError(400, 'No puedes desactivar tu propia cuenta.');
  }
  const user = await store.get('SELECT id, username, role, active FROM perseus_users WHERE id = ?', [userId]);
  if (!user) throw new ApiError(404, 'Usuario no encontrado.');
  if (!active && user.role === 'admin') {
    const admins = await store.get("SELECT COUNT(*) AS n FROM perseus_users WHERE role = 'admin' AND active = 1");
    if (Number(admins.n) <= 1) throw new ApiError(400, 'No se puede desactivar al último administrador activo.');
  }
  await store.run('UPDATE perseus_users SET active = ? WHERE id = ?', [active ? 1 : 0, userId]);
  if (!active) await destroyAllSessionsForUser(userId, store);
  return { ok: true, active: Boolean(active), user };
}

/** Promueve/degrada administradores con salvaguardas: nunca cero admins
 *  activos y nadie se degrada a sí mismo si es el último. */
async function setUserRole(actorId, userId, role, store = db) {
  if (role !== 'admin' && role !== 'user') throw new ApiError(400, 'Rol inválido.');
  const user = await store.get('SELECT id, username, role, active FROM perseus_users WHERE id = ?', [userId]);
  if (!user) throw new ApiError(404, 'Usuario no encontrado.');
  if (role === 'user' && user.role === 'admin') {
    const admins = await store.get("SELECT COUNT(*) AS n FROM perseus_users WHERE role = 'admin' AND active = 1");
    if (Number(admins.n) <= 1) throw new ApiError(400, 'No se puede degradar al último administrador activo.');
    if (actorId === userId) throw new ApiError(400, 'No puedes degradarte a ti mismo; pide a otro administrador que lo haga.');
  }
  await store.run('UPDATE perseus_users SET role = ? WHERE id = ?', [role, userId]);
  return { ok: true, role, user };
}

/**
 * Cambio de contraseña desde una sesión iniciada: exige la contraseña
 * actual y una nueva de al menos 8 caracteres. Destruye las demás sesiones
 * del usuario; la sesión actual sigue válida.
 */
async function changePassword(userId, currentPassword, newPassword, confirm, currentTokenHash) {
  validateNewPassword(newPassword, confirm);
  const user = await db.get('SELECT * FROM perseus_users WHERE id = ? AND active = 1', [userId]);
  if (!user) throw new ApiError(401, 'Inicia sesión para continuar.');
  const ok = await bcrypt.compare(currentPassword || '', user.password_hash);
  if (!ok) throw new ApiError(401, 'La contraseña actual no es correcta.');
  const hash = await hashPassword(newPassword);
  await db.run('UPDATE perseus_users SET password_hash = ?, must_change_password = 0 WHERE id = ?', [hash, user.id]);
  if (currentTokenHash) {
    await db.run('DELETE FROM perseus_sessions WHERE user_id = ? AND token_hash != ?', [user.id, currentTokenHash]);
  } else {
    await destroyAllSessionsForUser(user.id);
  }
  return { ok: true };
}

/**
 * Restablecimiento de la contraseña de un usuario por el administrador.
 * Exige mínimo 8 caracteres y cierra todas las sesiones del usuario. No
 * admite cuentas de administrador: el admin cambia la suya desde su sesión
 * con changePassword (que exige la contraseña actual).
 */
async function resetUserPassword(actorId, userId, newPassword, store = db) {
  validateNewPassword(newPassword);
  const user = await store.get('SELECT * FROM perseus_users WHERE id = ?', [userId]);
  if (!user) throw new ApiError(404, 'Usuario no encontrado.');
  if (user.role === 'admin') {
    throw new ApiError(400, 'La contraseña del administrador se cambia desde su sesión, con la contraseña actual.');
  }
  const hash = await hashPassword(newPassword);
  await store.run('UPDATE perseus_users SET password_hash = ?, must_change_password = 1 WHERE id = ?', [hash, user.id]);
  await destroyAllSessionsForUser(user.id, store);
  return { ok: true, user };
}

module.exports = {
  COOKIE_NAME,
  MIN_PASSWORD_LENGTH,
  MAX_SESSIONS_PER_USER,
  hashToken,
  hashPassword,
  createSession,
  rotateSession,
  recordAudit,
  destroySession,
  destroyAllSessionsForUser,
  loadUser,
  requireAuth,
  requireAdmin,
  loginUser,
  setupAdmin,
  createUser,
  setUserActive,
  setUserRole,
  changePassword,
  resetUserPassword,
  publicUser,
};
