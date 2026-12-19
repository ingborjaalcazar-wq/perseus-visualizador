#!/usr/bin/env node
/**
 * Retención de auditoría a mano (Paquete E, v1.7.0). El servidor ya
 * limpia a diario por lotes; este comando sirve para ver qué se
 * borraría (--simular, defecto) o aplicarlo ahora (--aplicar).
 *
 *   DATABASE_URL='...' DATABASE_CA_CERT='...' node scripts/auditoria-retencion.js --simular
 *   DATABASE_URL='...' DATABASE_CA_CERT='...' node scripts/auditoria-retencion.js --aplicar
 *   DB_PATH=./data/perseus.db node scripts/auditoria-retencion.js --simular
 *
 * Política: PERSEUS_AUDIT_RETENTION_DAYS (defecto 365; 0 = conservar
 * todo). TLS a PostgreSQL igual que el respaldo: con CA se verifica
 * la identidad; sin CA se detiene salvo
 * PERSEUS_BACKUP_ALLOW_UNVERIFIED_TLS=1 explícito.
 */
'use strict';
const { openDb } = require('./respaldo-usuarios');
const retention = require('../src/audit-retention');

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--aplicar');
  if (!apply && !args.includes('--simular')) {
    console.error('Uso: node scripts/auditoria-retencion.js --simular | --aplicar');
    process.exit(1);
  }
  const adapter = await openDb(process.env, { readOnlySqlite: !apply });
  try {
    const dbLike = {
      get: async (sql, params) => (await adapter.query(sql, params))[0] || null,
      run: async (sql, params) => {
        const rows = await adapter.query(sql, params);
        // pg devuelve las filas afectadas en rowCount, no en rows;
        // el adaptador de respaldo no lo expone: se recuenta abajo.
        return { changes: rows[0] && rows[0].changes !== undefined ? rows[0].changes : 0 };
      },
    };
    const out = await retention.cleanupAudit(dbLike, { dryRun: !apply, env: process.env });
    console.log(JSON.stringify(out));
  } finally { await adapter.close(); }
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
