/**
 * Limitador de intentos fallidos para los endpoints de autenticación, sin
 * dependencias externas: máximo 5 intentos fallidos en 15 minutos por IP y
 * por cuenta. Los intentos exitosos limpian el contador. Requiere
 * app.set('trust proxy', 1) para que req.ip sea la IP real detrás de Render.
 *
 * Nota: el límite es por proceso (una sola instancia en Render Free). Si el
 * servicio se reinicia, los contadores se pierden: es un freno contra fuerza
 * bruta, no un bloqueo permanente. Mismo patrón que el sistema de apuestas.
 */
'use strict';

const { nameKey } = require('./services');

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED = 5;

const buckets = new Map(); // clave -> [timestamps de fallos]
// Carrera éxito/fallo: un fallo que empezó antes de que un éxito
// limpiara el contador y termina después no debe re-sumarse y bloquear
// el login correcto siguiente. Cada limpieza anota la secuencia global
// y solo cuentan fallos que empezaron después de la última limpieza.
const clearedAtSeq = new Map(); // clave -> secuencia de la limpieza
let requestSeq = 0;

function prune(key, now) {
  const list = (buckets.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (list.length) buckets.set(key, list);
  else buckets.delete(key);
  return list;
}

function recordFailure(key) {
  const now = Date.now();
  const list = prune(key, now);
  list.push(now);
  buckets.set(key, list);
}

function isBlocked(key) {
  return prune(key, Date.now()).length >= MAX_FAILED;
}

function accountKey(req) {
  const raw = req.body && (typeof req.body.username === 'string'
    ? req.body.username
    : req.body.name);
  // Misma normalización que el login (sin acentos/mayúsculas): variar
  // acentos ya no crea un bucket nuevo para la misma cuenta.
  const name = typeof raw === 'string' ? nameKey(raw) : '';
  return name ? `acct:${name}` : null;
}

function authLimiter(req, res, next) {
  const startSeq = ++requestSeq;
  const ipKey = `ip:${req.ip || 'sin-ip'}`;
  const acct = accountKey(req);
  if (isBlocked(ipKey) || (acct && isBlocked(acct))) {
    return res.status(429).json({ error: 'Demasiados intentos fallidos. Espera 15 minutos antes de intentarlo de nuevo.' });
  }
  res.on('finish', () => {
    // Cuentan como fallos los 400/401/404 de autenticación y también los
    // 403 SOLO cuando req.path === '/setup': el token de /setup se podía
    // probar sin límite porque su 403 no contaba. Un 403 de otra ruta no
    // es un intento de adivinar contraseña y no cuenta.
    const failed = [400, 401, 404].includes(res.statusCode)
      || (res.statusCode === 403 && req.path === '/setup');
    if (failed) {
      if (startSeq > (clearedAtSeq.get(ipKey) || 0)) recordFailure(ipKey);
      // Mitigación del bloqueo por cuenta: el bucket de cuenta (acct:)
      // solo se alimenta cuando la contraseña enviada tiene formato válido
      // (string de longitud >= 8). Si no, cualquiera podría bloquear la
      // cuenta del administrador enviando 5 logins fallidos con su nombre
      // y cualquier texto corto como contraseña. El bucket por IP sigue
      // contando todos los fallos.
      const pw = req.body && (req.body.password !== undefined ? req.body.password : req.body.currentPassword);
      if (acct && typeof pw === 'string' && pw.length >= 8
        && startSeq > (clearedAtSeq.get(acct) || 0)) recordFailure(acct);
      console.log(`[auth] intento fallido en ${req.path} (IP ${String(req.ip || '').replace(/[^0-9a-fA-F.:]/g, '')}${acct ? ', cuenta ' + acct.slice(5).replace(/[^\p{L}\p{N}._-]/gu, '') : ''})`);
    } else if (res.statusCode < 400) {
      buckets.delete(ipKey);
      if (clearedAtSeq.size > 5000) clearedAtSeq.clear();
      clearedAtSeq.set(ipKey, requestSeq);
      if (acct) { buckets.delete(acct); clearedAtSeq.set(acct, requestSeq); }
    }
  });
  next();
}

/* Freno general por IP para toda la API: evita inundar la instancia Free
 * (status/login bcrypt) sin bloquear a todo el grupo por un atacante.
 * 300 peticiones/min por IP es muy por encima del uso normal del visor. */
const generalBuckets = new Map();
function generalLimiter(req, res, next) {
  const now = Date.now();
  const key = `gen:${req.ip || 'sin-ip'}`;
  const list = (generalBuckets.get(key) || []).filter((t) => now - t < 60000);
  list.push(now);
  generalBuckets.set(key, list);
  if (generalBuckets.size > 5000) generalBuckets.clear();
  if (list.length > 300) {
    return res.status(429).json({ error: 'Demasiadas peticiones. Espera un minuto.' });
  }
  next();
}

function _resetForTests() { buckets.clear(); clearedAtSeq.clear(); generalBuckets.clear(); requestSeq = 0; }
module.exports = { authLimiter, generalLimiter, MAX_FAILED, WINDOW_MS, _resetForTests, _buckets: buckets };
