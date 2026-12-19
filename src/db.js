/**
 * Capa de base de datos de Perseus.
 * - Si DATABASE_URL está definida -> PostgreSQL (driver `pg`), para
 *   Render/Supabase. TLS siempre, como en el sistema de apuestas.
 * - Si no -> SQLite local con `node:sqlite` (Node >= 22, sin dependencias
 *   nativas). Archivo en DB_PATH o ./data/perseus.db. Para desarrollo y
 *   pruebas.
 *
 * Toda la lógica usa consultas con placeholders `?`; para PostgreSQL se
 * traducen a $1, $2, ... Las fechas son texto ISO 8601 UTC.
 *
 * Tablas propias (nombres con prefijo `perseus_` para no chocar con otras
 * aplicaciones que compartan la misma base, p. ej. el sistema de apuestas):
 * - perseus_users: cuentas del grupo cerrado (admin / user).
 * - perseus_sessions: sesiones con token hasheado.
 */
'use strict';

const path = require('path');
const fs = require('fs');

const USE_PG = Boolean(process.env.DATABASE_URL);

let pool = null; // pg Pool
let sqlite = null; // node:sqlite DatabaseSync

function pgSql(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

/**
 * Configuración TLS hacia PostgreSQL (Fase 5).
 * - Con DATABASE_CA_CERT (PEM pegado, p. ej. el CA de Supabase) o
 *   DATABASE_CA_CERT_FILE (ruta a un .crt): verificación completa,
 *   rejectUnauthorized: true con ese CA.
 * - Sin ninguna de las dos: comportamiento anterior (cifrado sin
 *   verificar identidad), para no romper producción hasta que el dueño
 *   pegue el CA en Render. Ver README «TLS verificado a Supabase».
 * Una variable presente pero inválida detiene el arranque con mensaje
 * claro: fallar cerrado, nunca degradar en silencio a sin verificar.
 */
function sslConfig(env) {
  const e = env || process.env;
  let ca = null;
  let source = null;
  if (e.DATABASE_CA_CERT && String(e.DATABASE_CA_CERT).trim()) {
    ca = String(e.DATABASE_CA_CERT).replace(/\\n/g, '\n').trim();
    source = 'DATABASE_CA_CERT';
  } else if (e.DATABASE_CA_CERT_FILE && String(e.DATABASE_CA_CERT_FILE).trim()) {
    source = 'DATABASE_CA_CERT_FILE';
    try {
      ca = fs.readFileSync(String(e.DATABASE_CA_CERT_FILE).trim(), 'utf8').trim();
    } catch (err) {
      throw new Error(`DATABASE_CA_CERT_FILE no se pudo leer (${err.code || err.message}). Revisa la ruta del certificado CA.`);
    }
  }
  if (!ca) return { ssl: { rejectUnauthorized: false }, verified: false, source: null };
  if (!ca.includes('-----BEGIN CERTIFICATE-----') || !ca.includes('-----END CERTIFICATE-----')) {
    throw new Error(`${source} no contiene un certificado PEM válido (falta BEGIN/END CERTIFICATE). Pega el contenido completo del .crt de Supabase.`);
  }
  return { ssl: { ca, rejectUnauthorized: true }, verified: true, source };
}

let tlsVerified = false;

function init() {
  if (USE_PG) {
    const { Pool } = require('pg');
    const tls = sslConfig();
    tlsVerified = tls.verified;
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      // TLS siempre en PostgreSQL: usuario, contraseña y datos nunca
      // viajan en texto plano. Identidad verificada solo si hay CA
      // configurado (ver sslConfig arriba).
      ssl: tls.ssl,
      max: 5,
      connectionTimeoutMillis: 5000,
      query_timeout: 10000,
      idleTimeoutMillis: 30000,
    });
    pool.on('error', (err) => console.error('[pg] error del pool:', err.message));
  } else {
    const { DatabaseSync } = require('node:sqlite');
    const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'perseus.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    sqlite = new DatabaseSync(dbPath);
    sqlite.exec('PRAGMA journal_mode = WAL;');
    sqlite.exec('PRAGMA foreign_keys = ON;');
  }
}

/* ---------- API genérica ---------- */

async function all(sql, params = []) {
  if (USE_PG) {
    const res = await pool.query(pgSql(sql), params);
    return res.rows;
  }
  return sqlite.prepare(sql).all(...params);
}

async function get(sql, params = []) {
  const rows = await all(sql, params);
  return rows[0] || null;
}

async function run(sql, params = []) {
  if (USE_PG) {
    const res = await pool.query(pgSql(sql), params);
    return { changes: res.rowCount };
  }
  const info = sqlite.prepare(sql).run(...params);
  return { changes: info.changes, lastID: info.lastInsertRowid };
}

/** INSERT con devolución del id generado. */
async function insert(sql, params = []) {
  if (USE_PG) {
    const res = await pool.query(pgSql(sql) + ' RETURNING id', params);
    return res.rows[0].id;
  }
  const info = sqlite.prepare(sql).run(...params);
  return Number(info.lastInsertRowid);
}

async function exec(sql) {
  if (USE_PG) {
    await pool.query(sql);
  } else {
    sqlite.exec(sql);
  }
}

/** Ejecuta fn(tx) dentro de una transacción. tx expone all/get/run/insert/exec. */
async function tx(fn) {
  if (USE_PG) {
    const client = await pool.connect();
    const t = {
      all: async (sql, p = []) => (await client.query(pgSql(sql), p)).rows,
      get: async (sql, p = []) => (await client.query(pgSql(sql), p)).rows[0] || null,
      run: async (sql, p = []) => ({ changes: (await client.query(pgSql(sql), p)).rowCount }),
      insert: async (sql, p = []) => (await client.query(pgSql(sql) + ' RETURNING id', p)).rows[0].id,
      exec: async (sql) => { await client.query(sql); },
    };
    try {
      await client.query('BEGIN');
      const out = await fn(t);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  const t = {
    all: async (sql, p = []) => sqlite.prepare(sql).all(...p),
    get: async (sql, p = []) => sqlite.prepare(sql).get(...p) || null,
    run: async (sql, p = []) => {
      const info = sqlite.prepare(sql).run(...p);
      return { changes: info.changes, lastID: info.lastInsertRowid };
    },
    insert: async (sql, p = []) => Number(sqlite.prepare(sql).run(...p).lastInsertRowid),
    exec: async (sql) => { sqlite.exec(sql); },
  };
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    const out = await fn(t);
    sqlite.exec('COMMIT');
    return out;
  } catch (err) {
    try { sqlite.exec('ROLLBACK'); } catch (_) { /* ya en rollback */ }
    throw err;
  }
}

/* ---------- Esquema ---------- */

const DDL_SQLITE = `
CREATE TABLE IF NOT EXISTS perseus_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  username_key TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  active INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS perseus_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES perseus_users(id),
  expires_at TEXT NOT NULL,
  last_seen_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_perseus_sessions_user ON perseus_sessions(user_id);
CREATE TABLE IF NOT EXISTS perseus_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL, actor_id INTEGER, actor_username TEXT,
  action TEXT NOT NULL, target_id INTEGER, target_username TEXT,
  ip TEXT, detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_perseus_audit_created ON perseus_audit(created_at DESC);
CREATE TABLE IF NOT EXISTS perseus_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES perseus_users(id),
  name TEXT NOT NULL, name_key TEXT NOT NULL, domain TEXT NOT NULL,
  data TEXT NOT NULL, is_shared INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_perseus_templates_personal ON perseus_templates(owner_id, name_key, domain) WHERE is_shared = 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_perseus_templates_shared ON perseus_templates(name_key, domain) WHERE is_shared = 1;
CREATE TABLE IF NOT EXISTS perseus_recent_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES perseus_users(id),
  file_name TEXT NOT NULL, well_name TEXT NOT NULL DEFAULT '',
  domain TEXT NOT NULL, curve_count INTEGER NOT NULL DEFAULT 0,
  last_opened_at TEXT NOT NULL,
  UNIQUE(user_id, file_name, well_name, domain)
);
CREATE TABLE IF NOT EXISTS perseus_user_prefs (
  user_id INTEGER PRIMARY KEY REFERENCES perseus_users(id),
  auto_apply_template INTEGER NOT NULL DEFAULT 0,
  habitual_kind TEXT, habitual_id INTEGER, habitual_name TEXT,
  updated_at TEXT NOT NULL
);
`;

const DDL_PG = `
CREATE TABLE IF NOT EXISTS perseus_users (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  username_key TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  active INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS perseus_sessions (
  id SERIAL PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES perseus_users(id),
  expires_at TEXT NOT NULL,
  last_seen_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_perseus_sessions_user ON perseus_sessions(user_id);
CREATE TABLE IF NOT EXISTS perseus_audit (
  id SERIAL PRIMARY KEY,
  created_at TEXT NOT NULL, actor_id INTEGER, actor_username TEXT,
  action TEXT NOT NULL, target_id INTEGER, target_username TEXT,
  ip TEXT, detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_perseus_audit_created ON perseus_audit(created_at DESC);

CREATE TABLE IF NOT EXISTS perseus_templates (
  id SERIAL PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES perseus_users(id),
  name TEXT NOT NULL, name_key TEXT NOT NULL, domain TEXT NOT NULL,
  data TEXT NOT NULL, is_shared INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_perseus_templates_personal ON perseus_templates(owner_id, name_key, domain) WHERE is_shared = 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_perseus_templates_shared ON perseus_templates(name_key, domain) WHERE is_shared = 1;
CREATE TABLE IF NOT EXISTS perseus_recent_files (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES perseus_users(id),
  file_name TEXT NOT NULL, well_name TEXT NOT NULL DEFAULT '',
  domain TEXT NOT NULL, curve_count INTEGER NOT NULL DEFAULT 0,
  last_opened_at TEXT NOT NULL,
  UNIQUE(user_id, file_name, well_name, domain)
);
CREATE TABLE IF NOT EXISTS perseus_user_prefs (
  user_id INTEGER PRIMARY KEY REFERENCES perseus_users(id),
  auto_apply_template INTEGER NOT NULL DEFAULT 0,
  habitual_kind TEXT, habitual_id INTEGER, habitual_name TEXT,
  updated_at TEXT NOT NULL
);
`;

async function columnExists(table, column) {
  if (USE_PG) {
    const row = await get(
      'SELECT 1 AS ok FROM information_schema.columns WHERE table_name = ? AND column_name = ?',
      [table, column]
    );
    return Boolean(row);
  }
  const rows = await all(`PRAGMA table_info(${table})`);
  return rows.some((r) => r.name === column);
}

async function migrate() {
  await exec(USE_PG ? DDL_PG : DDL_SQLITE);
  // Migración compatible hacia adelante para bases ya existentes.
  // must_change_password nace en 0: el admin actual no queda bloqueado;
  // solo cuentas creadas/restablecidas tras este despliegue lo llevan en 1.
  const additions = [
    ['perseus_users', 'must_change_password', 'INTEGER NOT NULL DEFAULT 0'],
    ['perseus_users', 'last_login_at', 'TEXT'],
    ['perseus_sessions', 'last_seen_at', 'TEXT'],
  ];
  for (const [table, column, type] of additions) {
    if (!(await columnExists(table, column))) {
      await exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }
  await exec('UPDATE perseus_sessions SET last_seen_at = created_at WHERE last_seen_at IS NULL');
}

/** Prueba de base con timeout corto para /api/health (sin filtrar detalle). */
async function ping(timeoutMs = 2000) {
  let timer;
  try {
    await Promise.race([
      get('SELECT 1 AS ok'),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    return true;
  } catch (_) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function close() {
  if (USE_PG && pool) await pool.end();
  if (sqlite) sqlite.close();
}

module.exports = {
  USE_PG,
  sslConfig,
  // Para los scripts de operación (respaldo/restauración): mismo DDL
  // que crea el servidor, sin duplicarlo en cada script.
  DDL_SQLITE,
  DDL_PG,
  get tlsVerified() { return tlsVerified; },
  init,
  migrate,
  all,
  get,
  run,
  insert,
  exec,
  tx,
  ping,
  close,
};
