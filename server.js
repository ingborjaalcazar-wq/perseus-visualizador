/**
 * Servidor de Perseus (visualizador de parámetros, web con login).
 * - Sirve la API en /api y la pantalla de acceso en /.
 * - El visor (public/viewer.html) se
 *   sirve SOLO en /viewer y SOLO con sesión iniciada; sin login, el
 *   navegador recibe la pantalla de acceso.
 * - Base de datos: PostgreSQL si DATABASE_URL está definida, SQLite local
 *   si no (mismo patrón que el sistema de apuestas).
 */
'use strict';

const path = require('path');
const express = require('express');
const db = require('./src/db');
const auth = require('./src/auth');
const routes = require('./src/routes');

const PORT = Number(process.env.PORT || 3000);
const app = express();

// Detrás de Render (proxy), req.ip es la IP real del visitante: el
// limitador de intentos fallidos la necesita para bloquear por IP.
app.set('trust proxy', 1);

// Cabeceras de seguridad (sin dependencias nuevas).
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  // SheetJS (xlsx) 0.20.3 se sirve desde el propio servidor
  // (/vendor/xlsx-0.20.3.full.min.js, solo con sesión): ningún script sale
  // del origen. Los archivos .las/.xlsx se procesan en el navegador.
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
  );
  next();
});

// Defensa en profundidad (CVE-2026-111497): rechazar cualquier petición
// con Content-Encoding Brotli ANTES del parser JSON, para que el cuerpo
// nunca llegue al decodificador Brotli de Node/body-parser.
app.use((req, res, next) => {
  const enc = String(req.headers['content-encoding'] || '').toLowerCase();
  if (enc.split(',').map((s) => s.trim()).includes('br')) {
    return res.status(415).json({ error: 'Codificación Brotli no permitida.' });
  }
  next();
});

app.use(express.json({ limit: '256kb' }));

// Cookies sin dependencia extra: parseo mínimo para la cookie de sesión.
app.use((req, res, next) => {
  req.cookies = {};
  const header = req.headers.cookie;
  if (header) {
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i > 0) {
        // Una cookie malformada (secuencia de porcentaje inválida) lanzaba
        // URIError y la petición moría con 500. Se descarta solo esa cookie
        // y la petición sigue.
        try { req.cookies[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch (_) { /* cookie malformada: se ignora */ }
      }
    }
  }
  next();
});

// CSRF: en mutaciones de la API, si la petición trae Origin o Referer, su
// host debe coincidir con el Host de la petición. Sin ninguna de las dos
// (curl, tests, clientes no-navegador), se permite. Va DESPUÉS del parseo
// de cookies y ANTES de las rutas.
app.use((req, res, next) => {
  if (req.path.startsWith('/api') && ['POST', 'PUT', 'DELETE'].includes(req.method)) {
    const origin = req.headers.origin || req.headers.referer;
    if (origin) {
      let host = null;
      try { host = new URL(origin).host; } catch (_) { host = null; }
      if (!host || host !== req.headers.host) {
        return res.status(403).json({ error: 'Origen no permitido.' });
      }
    }
  }
  next();
});

app.use(auth.loadUser);
app.use('/api', routes);

// Salud profunda: prueba la base con timeout corto y no filtra detalle.
// Con Supabase pausado responde 503, así Render no lo ve sano en falso.
app.get('/api/health', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const ok = await db.ping(2000);
  res.status(ok ? 200 : 503).json({ ok });
});

// Páginas con sesión: nunca se guardan en caché del navegador ni de
// intermediarios (evita ver el visor/panel con el botón Atrás tras salir).
function noStore(res) {
  res.setHeader('Cache-Control', 'no-store');
}

// El visor solo con sesión iniciada; sin login, a la pantalla de acceso.
app.get('/viewer', (req, res) => {
  noStore(res);
  if (!req.user) return res.redirect('/');
  if (req.user.must_change_password) return res.redirect('/?cambiar=1');
  res.sendFile(path.join(__dirname, 'public', 'viewer.html'));
});

// SheetJS local, solo con sesión (lo carga el visor ya autenticado).
// El nombre lleva la versión: se puede cachear en privado sin riesgo de
// servir una versión vieja tras actualizar la librería.
app.get('/vendor/xlsx-0.20.3.full.min.js', (req, res) => {
  if (!req.user) return res.redirect('/');
  res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
  res.type('application/javascript');
  res.sendFile(path.join(__dirname, 'public', 'vendor', 'xlsx-0.20.3.full.min.js'));
});

// Archivo de ejemplo LAS, solo con sesión (se genera aquí, sin datos reales).
app.get('/ejemplo.las', (req, res) => {
  if (!req.user) return res.redirect('/');
  noStore(res);
  res.type('text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="perseus-ejemplo.las"');
  res.send([
    '~VERSION INFORMATION', 'VERS. 2.0 : CWLS LOG ASCII STANDARD', '',
    '~WELL INFORMATION', 'WELL. POZO-EJEMPLO : Nombre del pozo', 'NULL. -999.25 : Valor nulo', '',
    '~CURVE INFORMATION', 'DEPT.M : Profundidad', 'ROP .M/H : Velocidad de perforación',
    'WOB .KLB : Peso sobre la barrena', 'TORQ.KLBFT : Torque', '',
    '~ASCII LOG SECTION',
    '1000 12.5 8.2 3.1', '1001 13.1 8.4 3.3', '1002 11.8 8.1 3.0',
    '1003 14.0 8.6 3.5', '1004 13.4 8.3 3.2', '',
  ].join('\n'));
});

// Pantalla de acceso (login / configuración inicial / administración).
app.get('/', (req, res) => {
  noStore(res);
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Cualquier otra ruta no-API vuelve a la pantalla de acceso.
app.use((req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  res.redirect('/');
});

// Errores de la API en JSON y en español.
app.use((err, req, res, next) => {
  if (err && err.status) {
    return res.status(err.status).json({ error: err.message });
  }
  console.error('[api]', err && err.stack ? err.stack : err);
  res.status(500).json({ error: 'Error interno del servidor.' });
});

/* ---------- Limpieza de sesiones expiradas ---------- */

async function cleanSessions() {
  try {
    const out = await db.run(
      'DELETE FROM perseus_sessions WHERE expires_at <= ?',
      [new Date().toISOString()]
    );
    if (out.changes) console.log('[jobs] sesiones expiradas eliminadas:', out.changes);
  } catch (err) {
    console.error('[jobs] error limpiando sesiones:', err.message);
  }
}

async function main() {
  db.init();
  await db.migrate();
  app.listen(PORT, () => {
    console.log(`Perseus en http://localhost:${PORT}`);
    console.log(`Base de datos: ${db.USE_PG ? 'PostgreSQL (DATABASE_URL)' : 'SQLite local'}`);
  });
  await cleanSessions();
  setInterval(cleanSessions, 30 * 60 * 1000);
}

main().catch((err) => {
  console.error('No se pudo arrancar el servidor:', err);
  process.exit(1);
});
