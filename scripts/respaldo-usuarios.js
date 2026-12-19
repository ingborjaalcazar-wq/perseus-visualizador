#!/usr/bin/env node
/**
 * Respaldo cifrado COMPLETO de Perseus (Paquete E, v1.7.0).
 * Lo ejecuta SOLO el dueño, con DATABASE_URL (PostgreSQL) o DB_PATH
 * (SQLite local). El nombre del script se conserva por compatibilidad
 * con el runbook anterior; ya no respalda solo usuarios.
 *
 * Exportar (usuarios + plantillas personales/de equipo + preferencias
 * + recientes + auditoría dentro de la retención; NUNCA sesiones):
 *   PERSEUS_BACKUP_PASSPHRASE='...' DATABASE_URL='...' \
 *   DATABASE_CA_CERT='...' node scripts/respaldo-usuarios.js perseus-completo.json.enc
 *
 * Restaurar en una base limpia (crea las tablas si faltan; se niega
 * si ya hay datos, salvo --forzar explícito que reemplaza):
 *   PERSEUS_BACKUP_PASSPHRASE='...' DATABASE_URL='...' \
 *   DATABASE_CA_CERT='...' node scripts/respaldo-usuarios.js --restaurar perseus-completo.json.enc
 *
 * Descifrar a JSON (contiene hashes bcrypt: borrar tras usarlo):
 *   PERSEUS_BACKUP_PASSPHRASE='...' node scripts/respaldo-usuarios.js --descifrar entrada.enc salida.json
 *
 * Cifrado: scrypt + AES-256-GCM (mismo formato .enc de siempre; el
 * contenido interno pasa a formato 2 y los respaldos viejos de solo
 * usuarios siguen restaurables). TLS a PostgreSQL: con
 * DATABASE_CA_CERT / DATABASE_CA_CERT_FILE se verifica la identidad;
 * sin CA el script SE DETIENE (no degrada en silencio) salvo que el
 * dueño acepte el riesgo con PERSEUS_BACKUP_ALLOW_UNVERIFIED_TLS=1.
 * Procedimiento completo: docs/RECUPERACION.md y docs/OPERACION.md.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dbModule = require('../src/db');
const retention = require('../src/audit-retention');

/* ---------- Cifrado (formato .enc histórico) ---------- */

function encrypt(plain, passphrase) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return JSON.stringify({
    app: 'perseus-backup', version: 1,
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'),
  }, null, 2);
}

function decrypt(payload, passphrase) {
  const o = JSON.parse(payload);
  if (o.app !== 'perseus-backup') throw new Error('No es un respaldo de Perseus.');
  const key = crypto.scryptSync(passphrase, Buffer.from(o.salt, 'base64'), 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(o.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(o.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(o.data, 'base64')), decipher.final()]).toString('utf8');
}

/* ---------- Tablas del respaldo ---------- */
// Orden de restauración: usuarios primero (FK), auditoría al final.
// perseus_sessions NO viaja: son tokens vivos; tras restaurar todos
// vuelven a entrar.
const TABLES = [
  {
    key: 'users', table: 'perseus_users',
    columns: ['id', 'username', 'username_key', 'display_name', 'password_hash', 'role',
      'active', 'must_change_password', 'last_login_at', 'created_at'],
  },
  {
    key: 'templates', table: 'perseus_templates',
    columns: ['id', 'owner_id', 'name', 'name_key', 'domain', 'data', 'is_shared',
      'created_at', 'updated_at'],
  },
  {
    key: 'prefs', table: 'perseus_user_prefs',
    columns: ['user_id', 'auto_apply_template', 'habitual_kind', 'habitual_id',
      'habitual_name', 'updated_at'],
  },
  {
    key: 'recent_files', table: 'perseus_recent_files',
    columns: ['id', 'user_id', 'file_name', 'well_name', 'domain', 'curve_count',
      'last_opened_at'],
  },
  {
    key: 'audit', table: 'perseus_audit',
    columns: ['id', 'created_at', 'actor_id', 'actor_username', 'action', 'target_id',
      'target_username', 'ip', 'detail'],
  },
];
const SERIAL_TABLES = ['perseus_users', 'perseus_templates', 'perseus_recent_files', 'perseus_audit'];

/* ---------- TLS: verificar identidad o detenerse ---------- */

function assertTlsPolicy(env) {
  const e = env || process.env;
  if (!e.DATABASE_URL) return { verified: null, source: 'SQLite local' };
  const tls = dbModule.sslConfig(e); // CA inválido -> error claro, nunca degrada
  if (tls.verified) return { verified: true, source: tls.source };
  if (String(e.PERSEUS_BACKUP_ALLOW_UNVERIFIED_TLS || '') === '1') {
    console.error(
      'AVISO: conexión a PostgreSQL cifrada SIN verificar identidad ' +
      '(aceptado con PERSEUS_BACKUP_ALLOW_UNVERIFIED_TLS=1). ' +
      'Configura DATABASE_CA_CERT para verificarla; ver docs/OPERACION.md.');
    return { verified: false, source: 'aceptado explícitamente sin CA' };
  }
  throw new Error(
    'Falta DATABASE_CA_CERT (o DATABASE_CA_CERT_FILE): sin CA no se puede verificar ' +
    'la identidad de PostgreSQL y el respaldo no degrada en silencio. Pega el CA de ' +
    'Supabase (docs/OPERACION.md) o, aceptando el riesgo desde tu red de confianza, ' +
    'repite con PERSEUS_BACKUP_ALLOW_UNVERIFIED_TLS=1.');
}

/* ---------- Adaptadores PG / SQLite con la misma interfaz ---------- */
// query(sqlCon?, params) -> filas; exec(sql) para DDL/transacción.

async function openDb(env, { readOnlySqlite = false } = {}) {
  const e = env || process.env;
  if (e.DATABASE_URL) {
    assertTlsPolicy(e);
    const tls = dbModule.sslConfig(e);
    const { Client } = require('pg');
    const client = new Client({ connectionString: e.DATABASE_URL, ssl: tls.ssl });
    await client.connect();
    let n = 0;
    return {
      kind: 'pg',
      ddl: dbModule.DDL_PG,
      async query(sql, params = []) {
        n = 0;
        const res = await client.query(sql.replace(/\?/g, () => `$${++n}`), params);
        if (/^\s*(SELECT|WITH)/i.test(sql)) return res.rows;
        return [{ changes: res.rowCount }];
      },
      async exec(sql) { await client.query(sql); },
      async close() { await client.end(); },
    };
  }
  const { DatabaseSync } = require('node:sqlite');
  const dbPath = e.DB_PATH || path.join(__dirname, '..', 'data', 'perseus.db');
  if (!readOnlySqlite) fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const sqlite = new DatabaseSync(dbPath, readOnlySqlite ? { readOnly: true } : {});
  if (!readOnlySqlite) sqlite.exec('PRAGMA foreign_keys = ON;');
  return {
    kind: 'sqlite',
    ddl: dbModule.DDL_SQLITE,
    async query(sql, params = []) {
      const stmt = sqlite.prepare(sql);
      if (/^\s*(SELECT|WITH)/i.test(sql)) return stmt.all(...params);
      const info = stmt.run(...params);
      return [{ changes: info.changes }];
    },
    async exec(sql) { sqlite.exec(sql); },
    async close() { sqlite.close(); },
  };
}

async function tableExists(adapter, table) {
  if (adapter.kind === 'pg') {
    const rows = await adapter.query(
      'SELECT 1 AS ok FROM information_schema.tables WHERE table_name = ?', [table]);
    return rows.length > 0;
  }
  const rows = await adapter.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
  return rows.length > 0;
}

/* ---------- Exportar ---------- */

async function collectBackup(adapter, opts = {}) {
  const now = opts.now || new Date();
  const { days } = retention.parseRetentionDays(opts.env);
  const tables = {};
  let auditExcludedOlder = 0;
  for (const def of TABLES) {
    if (!(await tableExists(adapter, def.table))) { tables[def.key] = []; continue; }
    if (def.key === 'audit' && days > 0) {
      const cutoff = retention.cutoffISO(now, days);
      const older = await adapter.query(
        'SELECT COUNT(*) AS n FROM perseus_audit WHERE created_at < ?', [cutoff]);
      auditExcludedOlder = Number(older[0] ? older[0].n : 0);
      tables[def.key] = await adapter.query(
        `SELECT ${def.columns.join(', ')} FROM ${def.table} WHERE created_at >= ? ORDER BY id`,
        [cutoff]);
    } else {
      const order = def.columns.includes('id') ? ' ORDER BY id' : ' ORDER BY user_id';
      tables[def.key] = await adapter.query(
        `SELECT ${def.columns.join(', ')} FROM ${def.table}${order}`);
    }
  }
  return {
    format: 'perseus-backup-completo',
    version: 2,
    exported_at: now.toISOString(),
    audit_retention_days: days,
    audit_excluded_older: auditExcludedOlder,
    sessions_included: false,
    tables,
  };
}

function countsOf(backup) {
  const out = {};
  for (const def of TABLES) out[def.key] = (backup.tables[def.key] || []).length;
  return out;
}

/* ---------- Restaurar ---------- */

// Normaliza formato 2 y el viejo formato 1 ({users:[...]}).
function normalizeBackup(parsed) {
  if (parsed && parsed.format === 'perseus-backup-completo' && parsed.tables) {
    const tables = {};
    for (const def of TABLES) tables[def.key] = Array.isArray(parsed.tables[def.key]) ? parsed.tables[def.key] : [];
    return { version: 2, tables };
  }
  if (parsed && Array.isArray(parsed.users)) {
    const tables = {};
    for (const def of TABLES) tables[def.key] = [];
    tables.users = parsed.users;
    return { version: 1, tables };
  }
  throw new Error('El contenido descifrado no es un respaldo completo ni de usuarios de Perseus.');
}

async function restoreBackup(adapter, backup, opts = {}) {
  const { tables } = normalizeBackup(backup);
  await adapter.exec(adapter.ddl); // crea tablas si faltan (base limpia)
  const existing = {};
  let totalExisting = 0;
  for (const def of TABLES) {
    const rows = await adapter.query(`SELECT COUNT(*) AS n FROM ${def.table}`);
    existing[def.key] = Number(rows[0] ? rows[0].n : 0);
    totalExisting += existing[def.key];
  }
  if (totalExisting > 0 && !opts.force) {
    throw new Error(
      'La base destino ya tiene datos (' +
      TABLES.map((d) => `${d.key}=${existing[d.key]}`).join(', ') +
      '). Restaurar encima mezclaría cuentas: usa una base limpia o repite con --forzar ' +
      'para REEMPLAZAR todo el contenido de esas tablas.');
  }
  await adapter.exec('BEGIN');
  try {
    if (opts.force) {
      // Hijas primero por las FK; sesiones fuera: nadie queda dentro
      // con tokens de la base reemplazada.
      await adapter.query('DELETE FROM perseus_sessions');
      for (const def of [...TABLES].reverse()) await adapter.query(`DELETE FROM ${def.table}`);
    }
    for (const def of TABLES) {
      const rows = tables[def.key];
      if (!rows.length) continue;
      const placeholders = def.columns.map(() => '?').join(', ');
      const sql = `INSERT INTO ${def.table}(${def.columns.join(', ')}) VALUES (${placeholders})`;
      for (const row of rows) {
        await adapter.query(sql, def.columns.map((c) => (row[c] === undefined ? null : row[c])));
      }
    }
    if (adapter.kind === 'pg') {
      // Los id restaurados no avanzan las secuencias SERIAL: sin esto,
      // el primer alta chocaría con un id existente.
      for (const table of SERIAL_TABLES) {
        await adapter.query(
          `SELECT setval(pg_get_serial_sequence('${table}', 'id'), ` +
          `COALESCE((SELECT MAX(id) FROM ${table}), 1), ` +
          `(SELECT COUNT(*) FROM ${table}) > 0)`);
      }
    }
    await adapter.exec('COMMIT');
  } catch (err) {
    try { await adapter.exec('ROLLBACK'); } catch (_) { /* ya en rollback */ }
    throw err;
  }
  return countsOf({ tables });
}

/* ---------- CLI ---------- */

async function main() {
  const passphrase = process.env.PERSEUS_BACKUP_PASSPHRASE;
  if (!passphrase || passphrase.length < 12) {
    console.error('Define PERSEUS_BACKUP_PASSPHRASE con al menos 12 caracteres.');
    process.exit(1);
  }
  const args = process.argv.slice(2);
  if (args[0] === '--descifrar') {
    if (!args[1] || !args[2]) { console.error('Uso: --descifrar entrada.enc salida.json'); process.exit(1); }
    fs.writeFileSync(args[2], decrypt(fs.readFileSync(args[1], 'utf8'), passphrase), { mode: 0o600 });
    console.log('Respaldo descifrado en', args[2], '(contiene hashes: bórralo tras restaurar).');
    return;
  }
  if (args[0] === '--restaurar') {
    const file = args[1];
    if (!file) { console.error('Uso: --restaurar entrada.enc [--forzar]'); process.exit(1); }
    const backup = JSON.parse(decrypt(fs.readFileSync(file, 'utf8'), passphrase));
    const adapter = await openDb(process.env);
    try {
      const counts = await restoreBackup(adapter, backup, { force: args.includes('--forzar') });
      console.log('Restauración completa:', JSON.stringify(counts),
        '(sesiones no restauradas: todos vuelven a entrar).');
    } finally { await adapter.close(); }
    return;
  }
  const out = args[0] || 'perseus-completo.json.enc';
  const adapter = await openDb(process.env, { readOnlySqlite: true });
  try {
    const backup = await collectBackup(adapter, { env: process.env });
    fs.writeFileSync(out, encrypt(JSON.stringify(backup, null, 2), passphrase), { mode: 0o600 });
    console.log(`Respaldo cifrado completo en ${out}:`, JSON.stringify(countsOf(backup)),
      backup.audit_excluded_older
        ? `(auditoría anterior a la retención de ${backup.audit_retention_days} días excluida: ${backup.audit_excluded_older})`
        : '');
  } finally { await adapter.close(); }
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = {
  encrypt, decrypt, assertTlsPolicy, openDb, collectBackup,
  normalizeBackup, restoreBackup, countsOf, TABLES,
};
