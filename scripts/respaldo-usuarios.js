#!/usr/bin/env node
/**
 * Respaldo cifrado de usuarios de Perseus. Lo ejecuta SOLO el dueño con su
 * DATABASE_URL (PostgreSQL) o DB_PATH (SQLite local):
 *   PERSEUS_BACKUP_PASSPHRASE='...' DATABASE_URL='...' node scripts/respaldo-usuarios.js salida.json.enc
 * El archivo sale cifrado (scrypt + AES-256-GCM); sin la frase no se puede
 * leer. Contiene hashes bcrypt (necesarios para restaurar cuentas tal cual):
 * guárdalo cifrado y nunca lo subas a un repo ni lo compartas.
 * Restaurar: descifrar con --descifrar y cargar las filas con psql/SQLite
 * siguiendo docs/RECUPERACION.md.
 */
'use strict';
const fs = require('fs');
const crypto = require('crypto');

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

async function readUsers() {
  if (process.env.DATABASE_URL) {
    const { Client } = require('pg');
    const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await client.connect();
    try {
      const r = await client.query('SELECT id, username, username_key, display_name, password_hash, role, active, must_change_password, last_login_at, created_at FROM perseus_users ORDER BY id');
      return r.rows;
    } finally { await client.end(); }
  }
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.env.DB_PATH || './data/perseus.db', { readOnly: true });
  try {
    return db.prepare('SELECT id, username, username_key, display_name, password_hash, role, active, must_change_password, last_login_at, created_at FROM perseus_users ORDER BY id').all();
  } finally { db.close(); }
}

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
  const out = args[0] || 'perseus-usuarios.json.enc';
  const users = await readUsers();
  const plain = JSON.stringify({ exported_at: new Date().toISOString(), users }, null, 2);
  fs.writeFileSync(out, encrypt(plain, passphrase), { mode: 0o600 });
  console.log(`Respaldo cifrado de ${users.length} cuenta(s) en ${out}`);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { encrypt, decrypt };
