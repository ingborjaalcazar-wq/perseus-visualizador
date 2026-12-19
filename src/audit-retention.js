/**
 * Retención de auditoría (Paquete E, v1.7.0).
 *
 * Política: `PERSEUS_AUDIT_RETENTION_DAYS` días (defecto 365). `0`
 * conserva todo (sin limpieza). Valor inválido o fuera de 30–3650:
 * aviso en log y defecto 365 — nunca se borra con una política que el
 * dueño no escribió bien. La limpieza borra por lotes acotados y
 * anuncia en el log cuántas filas son elegibles ANTES de borrar, para
 * que el primer despliegue no borre de golpe en silencio.
 */
'use strict';

const DEFAULT_DAYS = 365;
const MIN_DAYS = 30;
const MAX_DAYS = 3650;
const DEFAULT_BATCH = 5000;

function parseRetentionDays(env, log) {
  const raw = (env || process.env).PERSEUS_AUDIT_RETENTION_DAYS;
  if (raw === undefined || String(raw).trim() === '') {
    return { days: DEFAULT_DAYS, source: 'defecto' };
  }
  const n = Number(String(raw).trim());
  if (n === 0) return { days: 0, source: 'PERSEUS_AUDIT_RETENTION_DAYS=0 (conservar todo)' };
  if (!Number.isInteger(n) || n < MIN_DAYS || n > MAX_DAYS) {
    (log || console).warn(
      `[auditoria] PERSEUS_AUDIT_RETENTION_DAYS="${raw}" no es válido ` +
      `(entero ${MIN_DAYS}–${MAX_DAYS}, o 0 para conservar todo); se usa el defecto de ${DEFAULT_DAYS} días.`);
    return { days: DEFAULT_DAYS, source: 'defecto (valor inválido)' };
  }
  return { days: n, source: 'PERSEUS_AUDIT_RETENTION_DAYS' };
}

function cutoffISO(now, days) {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Limpia (o simula con dryRun) la auditoría anterior al corte.
 * `dbLike` expone get/run con placeholders `?` (src/db). Borra como
 * máximo `batch` filas, las más viejas primero; si quedan más, el
 * siguiente ciclo sigue. Devuelve {days, cutoff, eligible, deleted}.
 */
async function cleanupAudit(dbLike, opts = {}) {
  const log = opts.log || console;
  const now = opts.now || new Date();
  const { days, source } = opts.days !== undefined
    ? { days: opts.days, source: 'parámetro' }
    : parseRetentionDays(opts.env, log);
  if (days === 0) {
    log.log('[auditoria] retención desactivada (conservar todo); no se borra nada.');
    return { days, cutoff: null, eligible: 0, deleted: 0, dryRun: Boolean(opts.dryRun) };
  }
  const cutoff = cutoffISO(now, days);
  const batch = Number.isInteger(opts.batch) && opts.batch > 0 ? opts.batch : DEFAULT_BATCH;
  const row = await dbLike.get(
    'SELECT COUNT(*) AS n FROM perseus_audit WHERE created_at < ?', [cutoff]);
  const eligible = Number(row ? row.n : 0);
  log.log(
    `[auditoria] retención ${days} días (${source}); corte ${cutoff}; ` +
    `${eligible} fila(s) elegibles${opts.dryRun ? ' (simulación: no se borra nada)' : ''}.`);
  if (!eligible || opts.dryRun) {
    return { days, cutoff, eligible, deleted: 0, dryRun: Boolean(opts.dryRun) };
  }
  const out = await dbLike.run(
    'DELETE FROM perseus_audit WHERE id IN ' +
    '(SELECT id FROM perseus_audit WHERE created_at < ? ORDER BY created_at ASC, id ASC LIMIT ?)',
    [cutoff, batch]);
  const deleted = Number(out.changes || 0);
  log.log(
    `[auditoria] borradas ${deleted} fila(s) de auditoría anteriores a ${cutoff}` +
    (eligible > deleted ? `; quedan ${eligible - deleted} para el siguiente ciclo (lote de ${batch}).` : '.'));
  return { days, cutoff, eligible, deleted, dryRun: false };
}

module.exports = { DEFAULT_DAYS, MIN_DAYS, MAX_DAYS, DEFAULT_BATCH, parseRetentionDays, cutoffISO, cleanupAudit };
