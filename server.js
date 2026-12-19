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
const auditRetention = require('./src/audit-retention');
const { version: APP_VERSION } = require('./package.json');

const PORT = Number(process.env.PORT || 3000);
const app = express();

// Detrás de Render (proxy), req.ip es la IP real del visitante: el
// limitador de intentos fallidos la necesita para bloquear por IP.
app.set('trust proxy', 1);

// Id por petición para logs estructurados (errores 5xx y de cliente).
let requestSeq = 0;
app.use((req, res, next) => {
  req.id = (++requestSeq).toString(36) + '-' + Date.now().toString(36);
  next();
});

// Cabeceras de seguridad (sin dependencias nuevas).
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  // Fase 5: CSS/JS en archivos propios y cero handlers/estilos inline,
  // así el CSP ya no necesita 'unsafe-inline' ni en script ni en style.
  // SheetJS 0.20.3 se sirve local solo con sesión y solo se descarga al
  // cargar un Excel. Worker de parseo: worker-src 'self'.
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self'; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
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
  // Nombre versionado: caché privada larga e inmutable (1 año).
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.type('application/javascript');
  res.sendFile(path.join(__dirname, 'public', 'vendor', 'xlsx-0.20.3.full.min.js'));
});

// CSS/JS propios (Fase 5). Lista blanca cerrada: nada más de public/ se
// sirve. Los del acceso van sin sesión; los del visor (incluido el
// worker y el núcleo de parseo) exigen sesión como /viewer. URL con
// ?v=<versión>: caché inmutable de 1 año; sin versión, revalidar.
const ASSETS = {
  'theme.js': { auth: false, type: 'application/javascript' },
  'index.css': { auth: false, type: 'text/css' },
  'index.js': { auth: false, type: 'application/javascript' },
  'client-errors.js': { auth: false, type: 'application/javascript' },
  'pwa.js': { auth: false, type: 'application/javascript' },
  'viewer.css': { auth: true, type: 'text/css' },
  'viewer.js': { auth: true, type: 'application/javascript' },
  'parse-core.js': { auth: true, type: 'application/javascript' },
  'viewer-utils.js': { auth: true, type: 'application/javascript' },
  'parse-worker.js': { auth: true, type: 'application/javascript' },
};
app.get('/assets/:file', (req, res) => {
  const asset = ASSETS[req.params.file];
  if (!asset) return res.redirect('/');
  if (asset.auth && !req.user) return res.redirect('/');
  if (asset.auth && req.user.must_change_password) return res.redirect('/?cambiar=1');
  const scope = asset.auth ? 'private' : 'public';
  res.setHeader('Cache-Control', req.query.v === APP_VERSION
    ? `${scope}, max-age=31536000, immutable`
    : `${scope}, max-age=0, must-revalidate`);
  res.type(asset.type);
  res.sendFile(path.join(__dirname, 'public', 'assets', req.params.file));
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


// PWA (Fase D): manifest, iconos y service worker públicos. La cáscara
// offline nunca cachea la API ni sirve /viewer sin sesión previa en
// línea (ver public/sw.js). El SW se sirve sin caché para detectar
// versiones nuevas; la versión va inyectada en el nombre de su caché.
app.get('/manifest.webmanifest', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('application/manifest+json');
  res.sendFile(path.join(__dirname, 'public', 'manifest.webmanifest'));
});
app.get('/icons/:file', (req, res) => {
  if (!['icon-192.png', 'icon-512.png'].includes(req.params.file)) return res.redirect('/');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.type('image/png');
  res.sendFile(path.join(__dirname, 'public', 'icons', req.params.file));
});
app.get('/sw.js', (req, res) => {
  noStore(res);
  res.type('application/javascript');
  const fs = require('fs');
  const code = fs.readFileSync(path.join(__dirname, 'public', 'sw.js'), 'utf8')
    .replace('__PERSEUS_VERSION__', APP_VERSION);
  res.send(code);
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
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return res.status(400).json({ error: 'El cuerpo de la petición no es JSON válido.' });
  }
  if (err && err.status) {
    return res.status(err.status).json({ error: err.message });
  }
  console.error(JSON.stringify({
    type: 'server_error', at: new Date().toISOString(), reqId: req.id || null,
    method: req.method, path: req.path,
    message: String((err && err.message) || err).slice(0, 300),
  }));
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

/* ---------- Retención de auditoría (Paquete E) ---------- */
// Política anunciada en el log al arrancar; la primera limpieza va
// diferida 10 min (aviso previo, nunca borrado de golpe al desplegar)
// y después diaria, por lotes acotados con conteo previo en el log.
// PERSEUS_AUDIT_RETENTION_DAYS: defecto 365, 0 = conservar todo.
async function cleanAudit() {
  try {
    await auditRetention.cleanupAudit(db, {});
  } catch (err) {
    console.error('[auditoria] error en la limpieza de retención:', err.message);
  }
}

async function main() {
  db.init();
  await db.migrate();
  const server = app.listen(PORT, () => {
    console.log(`Perseus v${APP_VERSION} en http://localhost:${server.address().port}`);
    console.log(`Base de datos: ${db.USE_PG ? 'PostgreSQL (DATABASE_URL)' : 'SQLite local'}`);
    if (db.USE_PG) console.log(`TLS a PostgreSQL: ${db.tlsVerified ? 'identidad verificada con CA' : 'cifrado SIN verificar identidad (falta DATABASE_CA_CERT)'}`);
    const { days, source } = auditRetention.parseRetentionDays(process.env);
    console.log(days === 0
      ? '[auditoria] retención desactivada (PERSEUS_AUDIT_RETENTION_DAYS=0): se conserva todo.'
      : `[auditoria] retención de ${days} días (${source}); primera limpieza en 10 min y luego diaria por lotes de ${auditRetention.DEFAULT_BATCH}, con conteo previo en el log.`);
  });
  await cleanSessions();
  setInterval(cleanSessions, 30 * 60 * 1000);
  setTimeout(cleanAudit, 10 * 60 * 1000);
  setInterval(cleanAudit, 24 * 60 * 60 * 1000);
}

main().catch((err) => {
  console.error('No se pudo arrancar el servidor:', err);
  process.exit(1);
});
