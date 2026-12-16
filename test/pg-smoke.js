/**
 * Humo PostgreSQL (Fase 5): migración + auditoría contra una base REAL
 * de prueba. Solo corre si test/viewer.js lo lanza con
 * PERSEUS_TEST_DATABASE_URL (nunca contra producción: usa una base
 * desechable; crea las tablas perseus_* si no existen y borra su fila
 * de auditoría al terminar).
 *
 * Uso manual:
 *   PERSEUS_TEST_DATABASE_URL=postgres://... npm test
 */
'use strict';

const db = require('../src/db');

async function main() {
  if (!db.USE_PG) throw new Error('DATABASE_URL no definida: pg-smoke requiere PostgreSQL.');
  db.init();
  await db.migrate();
  await db.migrate(); // idempotente
  const marker = 'pg-smoke-' + Date.now();
  const id = await db.insert(
    'INSERT INTO perseus_audit (created_at, actor_id, actor_username, action, target_id, target_username, ip, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [new Date().toISOString(), null, 'pg-smoke', 'test', null, null, null, marker]
  );
  const row = await db.get('SELECT detail FROM perseus_audit WHERE id = ?', [id]);
  if (!row || row.detail !== marker) throw new Error('la fila de auditoría no se leyó de vuelta');
  await db.run('DELETE FROM perseus_audit WHERE id = ?', [id]);
  const ping = await db.ping(2000);
  if (!ping) throw new Error('ping a PostgreSQL falló');
  console.log('  ✓ PostgreSQL: migración idempotente, auditoría insert/select/delete, ping');
  await db.close();
}

main().catch((err) => {
  console.error('  ✗ PostgreSQL:', err.message);
  process.exit(1);
});
