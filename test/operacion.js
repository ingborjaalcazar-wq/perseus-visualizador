/**
 * Tests del Paquete E (operación, v1.7.0), sin usuarios reales:
 *  - Respaldo cifrado COMPLETO -> restauración en SQLite desechable
 *    limpia (conteos y contenido; sesiones fuera; auditoría según
 *    retención), negativa a restaurar encima y --forzar, formato
 *    viejo de solo usuarios, TLS sin CA se detiene.
 *  - Retención de auditoría: política, simulación y borrado por lote.
 *  - SheetJS vendorizado: inventario/hash/referencias y comparación
 *    de versiones (sin red).
 *  - Topes de parseo Excel/LAS con el archivo legítimo grande
 *    (130 000 filas × 29 curvas) siguiendo cargando.
 *  - Plantillas locales por usuario y limpieza al salir (código).
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
  else { failures++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'perseus-operacion-'));
const PASS = 'frase-de-prueba-larga';
const FAKE_HASH = '$2b$12$hashficticiodepruebapararespaldo0000000000000000000';

function runScript(script, args, env) {
  return spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: '', DATABASE_CA_CERT: '', ...env },
    encoding: 'utf8',
  });
}

async function seedSource(dbPath) {
  process.env.DB_PATH = dbPath;
  delete process.env.DATABASE_URL;
  const db = require('../src/db');
  db.init();
  await db.migrate();
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 400 * 24 * 3600 * 1000).toISOString();
  await db.run(
    'INSERT INTO perseus_users(id, username, username_key, display_name, password_hash, role, active, must_change_password, last_login_at, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?)',
    [1, 'admin.prueba', 'admin.prueba', 'Admin Prueba', FAKE_HASH, 'admin', now, now]);
  await db.run(
    'INSERT INTO perseus_users(id, username, username_key, display_name, password_hash, role, active, must_change_password, last_login_at, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1, NULL, ?)',
    [2, 'monitor.prueba', 'monitor.prueba', 'Monitor Prueba', FAKE_HASH, 'user', now]);
  const tplData = JSON.stringify({ domain: 'time', tracks: [['ROP']], colors: {}, curveScales: {}, curveStyles: {}, monitorCurves: ['ROP'], calculatedDefs: [] });
  await db.run(
    'INSERT INTO perseus_templates(id, owner_id, name, name_key, domain, data, is_shared, created_at, updated_at) VALUES (1, 2, ?, ?, ?, ?, 0, ?, ?)',
    ['Personal prueba', 'personal prueba', 'time', tplData, now, now]);
  await db.run(
    'INSERT INTO perseus_templates(id, owner_id, name, name_key, domain, data, is_shared, created_at, updated_at) VALUES (2, 1, ?, ?, ?, ?, 1, ?, ?)',
    ['Equipo prueba', 'equipo prueba', 'time', tplData, now, now]);
  await db.run(
    'INSERT INTO perseus_user_prefs(user_id, auto_apply_template, habitual_kind, habitual_id, habitual_name, updated_at) VALUES (2, 1, ?, 2, ?, ?)',
    ['shared', 'Equipo prueba', now]);
  await db.run(
    'INSERT INTO perseus_recent_files(id, user_id, file_name, well_name, domain, curve_count, last_opened_at) VALUES (1, 2, ?, ?, ?, 29, ?)',
    ['pozo-prueba.xlsx', 'POZO-PRUEBA', 'time', now]);
  await db.run(
    'INSERT INTO perseus_sessions(token_hash, user_id, expires_at, last_seen_at, created_at) VALUES (?, 1, ?, ?, ?)',
    ['token-ficticio-no-debe-viajar', now, now, now]);
  await db.run(
    'INSERT INTO perseus_audit(id, created_at, actor_id, actor_username, action, target_id, target_username, ip, detail) VALUES (1, ?, 1, ?, ?, 2, ?, ?, NULL)',
    [now, 'admin.prueba', 'user_created', 'monitor.prueba', '127.0.0.1']);
  await db.run(
    'INSERT INTO perseus_audit(id, created_at, actor_id, actor_username, action, target_id, target_username, ip, detail) VALUES (2, ?, 1, ?, ?, 1, ?, ?, NULL)',
    [old, 'admin.prueba', 'login_ok', 'admin.prueba', '127.0.0.1']);
  await db.close();
}

function readDb(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const sqlite = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const all = (sql) => sqlite.prepare(sql).all();
    return {
      users: all('SELECT * FROM perseus_users ORDER BY id'),
      templates: all('SELECT * FROM perseus_templates ORDER BY id'),
      prefs: all('SELECT * FROM perseus_user_prefs'),
      recents: all('SELECT * FROM perseus_recent_files'),
      audit: all('SELECT * FROM perseus_audit ORDER BY id'),
      sessions: all('SELECT * FROM perseus_sessions'),
    };
  } finally { sqlite.close(); }
}

async function main() {
  console.log('\n-- E respaldo completo: exportar -> restaurar en BD limpia --');
  const srcPath = path.join(tmp, 'origen.db');
  const dstPath = path.join(tmp, 'destino.db');
  const encPath = path.join(tmp, 'perseus-completo.json.enc');
  await seedSource(srcPath);

  let r = runScript('respaldo-usuarios.js', [encPath], {
    DB_PATH: srcPath, PERSEUS_BACKUP_PASSPHRASE: PASS,
  });
  check('E exportar respaldo completo', r.status === 0, (r.stdout + r.stderr).trim());
  const encText = fs.readFileSync(encPath, 'utf8');
  check('E el .enc no expone usuarios ni hashes en claro',
    !encText.includes('admin.prueba') && !encText.includes(FAKE_HASH)
    && !encText.includes('token-ficticio'));

  r = runScript('respaldo-usuarios.js', ['--restaurar', encPath], {
    DB_PATH: dstPath, PERSEUS_BACKUP_PASSPHRASE: PASS,
  });
  check('E restaurar en SQLite limpia (crea tablas)', r.status === 0, (r.stdout + r.stderr).trim());
  const dst = readDb(dstPath);
  check('E usuarios restaurados con rol y hash intactos',
    dst.users.length === 2 && dst.users[0].role === 'admin'
    && dst.users[0].password_hash === FAKE_HASH && dst.users[1].must_change_password === 1);
  check('E plantillas personal y de equipo restauradas',
    dst.templates.length === 2 && dst.templates[0].is_shared === 0
    && dst.templates[1].is_shared === 1 && dst.templates[1].name === 'Equipo prueba'
    && JSON.parse(dst.templates[0].data).tracks[0][0] === 'ROP');
  check('E preferencias y recientes restaurados',
    dst.prefs.length === 1 && dst.prefs[0].habitual_kind === 'shared'
    && dst.prefs[0].habitual_id === 2 && dst.recents.length === 1
    && dst.recents[0].curve_count === 29);
  check('E auditoría según retención (365 d): la de 400 d no viaja',
    dst.audit.length === 1 && dst.audit[0].action === 'user_created');
  check('E sesiones NO restauradas', dst.sessions.length === 0);

  r = runScript('respaldo-usuarios.js', ['--restaurar', encPath], {
    DB_PATH: dstPath, PERSEUS_BACKUP_PASSPHRASE: PASS,
  });
  check('E restaurar encima sin --forzar se niega',
    r.status === 1 && /ya tiene datos/.test(r.stderr), r.stderr.trim());
  r = runScript('respaldo-usuarios.js', ['--restaurar', encPath, '--forzar'], {
    DB_PATH: dstPath, PERSEUS_BACKUP_PASSPHRASE: PASS,
  });
  check('E restaurar con --forzar reemplaza', r.status === 0 && readDb(dstPath).users.length === 2,
    (r.stdout + r.stderr).trim());
  r = runScript('respaldo-usuarios.js', ['--restaurar', encPath, '--forzar'], {
    DB_PATH: dstPath, PERSEUS_BACKUP_PASSPHRASE: 'frase-equivocada-larga',
  });
  check('E frase equivocada no restaura', r.status === 1);

  // Formato viejo (solo usuarios) sigue restaurable.
  const backup = require('../scripts/respaldo-usuarios');
  const oldEnc = path.join(tmp, 'viejo.json.enc');
  fs.writeFileSync(oldEnc, backup.encrypt(JSON.stringify({
    exported_at: new Date().toISOString(),
    users: [{
      id: 7, username: 'viejo.prueba', username_key: 'viejo.prueba',
      display_name: 'Viejo Prueba', password_hash: FAKE_HASH, role: 'admin',
      active: 1, must_change_password: 0, last_login_at: null,
      created_at: new Date().toISOString(),
    }],
  }), PASS));
  const oldDst = path.join(tmp, 'viejo-destino.db');
  r = runScript('respaldo-usuarios.js', ['--restaurar', oldEnc], {
    DB_PATH: oldDst, PERSEUS_BACKUP_PASSPHRASE: PASS,
  });
  check('E respaldo viejo de solo usuarios sigue restaurable',
    r.status === 0 && readDb(oldDst).users[0].username === 'viejo.prueba',
    (r.stdout + r.stderr).trim());

  console.log('\n-- E TLS del respaldo: verificar identidad o detenerse --');
  let tlsError = '';
  try { backup.assertTlsPolicy({ DATABASE_URL: 'postgresql://x' }); } catch (e) { tlsError = e.message; }
  check('E sin CA y sin aceptación explícita se detiene',
    /DATABASE_CA_CERT/.test(tlsError) && /PERSEUS_BACKUP_ALLOW_UNVERIFIED_TLS/.test(tlsError));
  const pem = '-----BEGIN CERTIFICATE-----\nMIIBprueba\n-----END CERTIFICATE-----';
  check('E con DATABASE_CA_CERT verifica identidad',
    backup.assertTlsPolicy({ DATABASE_URL: 'postgresql://x', DATABASE_CA_CERT: pem }).verified === true);
  check('E aceptación explícita sin CA queda marcada no verificada',
    backup.assertTlsPolicy({ DATABASE_URL: 'postgresql://x', PERSEUS_BACKUP_ALLOW_UNVERIFIED_TLS: '1' }).verified === false);

  console.log('\n-- E retención de auditoría --');
  const retention = require('../src/audit-retention');
  check('E retención defecto 365 días',
    retention.parseRetentionDays({}).days === 365
    && retention.parseRetentionDays({ PERSEUS_AUDIT_RETENTION_DAYS: '90' }).days === 90
    && retention.parseRetentionDays({ PERSEUS_AUDIT_RETENTION_DAYS: '0' }).days === 0);
  const warnings = [];
  check('E retención inválida avisa y usa defecto (no borra a ciegas)',
    retention.parseRetentionDays(
      { PERSEUS_AUDIT_RETENTION_DAYS: 'ayer' },
      { warn: (m) => warnings.push(m) }).days === 365 && warnings.length === 1);
  {
    // Simulación y borrado por lote sobre la BD origen (1 reciente, 1 de 400 d).
    const adapter = await backup.openDb({ DB_PATH: srcPath });
    const dbLike = {
      get: async (sql, p) => (await adapter.query(sql, p))[0] || null,
      run: async (sql, p) => ({ changes: (await adapter.query(sql, p))[0].changes }),
    };
    const logs = [];
    const log = { log: (m) => logs.push(m), warn: (m) => logs.push(m) };
    const dry = await retention.cleanupAudit(dbLike, { dryRun: true, log, env: {} });
    check('E simulación cuenta sin borrar',
      dry.eligible === 1 && dry.deleted === 0 && readDb(srcPath).audit.length === 2);
    const done = await retention.cleanupAudit(dbLike, { log, env: {}, batch: 1 });
    const after = readDb(srcPath);
    check('E limpieza borra solo lo anterior al corte, con aviso previo en log',
      done.deleted === 1 && after.audit.length === 1
      && after.audit[0].action === 'user_created'
      && logs.some((m) => /elegibles/.test(m)) && logs.some((m) => /borradas 1/.test(m)));
    const off = await retention.cleanupAudit(dbLike, {
      log, env: { PERSEUS_AUDIT_RETENTION_DAYS: '0' },
    });
    check('E retención 0 conserva todo', off.days === 0 && off.deleted === 0);
    await adapter.close();
  }
  r = runScript('auditoria-retencion.js', ['--simular'], { DB_PATH: dstPath });
  check('E comando de retención --simular', r.status === 0, (r.stdout + r.stderr).trim());

  console.log('\n-- E SheetJS vendorizado --');
  const sheetjs = require('../scripts/verificar-sheetjs');
  const local = sheetjs.checkLocal();
  check('E inventario/hash/referencias de SheetJS coinciden',
    local.problems.length === 0 && local.reported === '0.20.3',
    local.problems.join('; ') || local.inventory.archivo);
  check('E comparación de versiones y lectura de la oficial',
    sheetjs.compareVersions('0.20.3', '0.20.10') < 0
    && sheetjs.compareVersions('0.20.3', '0.20.3') === 0
    && sheetjs.parseOfficialVersion('The current version is 0.20.3 and can be') === '0.20.3');
  r = runScript('verificar-sheetjs.js', [], {});
  check('E script verificar-sheetjs sin red sale 0', r.status === 0, r.stdout.trim().split('\n')[0]);

  console.log('\n-- E topes de parseo --');
  const core = require('../public/assets/parse-core');
  const XLSX = require('../public/vendor/xlsx-0.20.3.full.min.js');
  check('E topes documentados holgados (500k filas, 256 columnas, 10M celdas)',
    core.PARSE_LIMITS.maxRows === 500000 && core.PARSE_LIMITS.maxColumns === 256
    && core.PARSE_LIMITS.maxCells === 10000000);
  let err = '';
  try { core.checkParseLimits(500001, 2, 'LAS'); } catch (e) { err = e.message; }
  check('E tope de filas con error claro', /500,001 filas supera el máximo de 500,000/.test(err), err);
  err = '';
  try { core.checkParseLimits(100000, 200, 'Excel'); } catch (e) { err = e.message; }
  check('E tope de celdas con error claro', /celdas\) supera el máximo de 10,000,000/.test(err), err);
  // LAS con demasiadas curvas.
  const manyCurves = ['~WELL', 'WELL. X : x', '~CURVE',
    ...Array.from({ length: 257 }, (_, i) => `C${i}.M : curva ${i}`),
    '~ASCII', Array.from({ length: 257 }, () => '1').join(' ')].join('\n');
  err = '';
  try { core.parseLAS(manyCurves); } catch (e) { err = e.message; }
  check('E LAS con 257 curvas se rechaza claro', /257 columnas\/curvas supera el máximo de 256/.test(err), err);
  // Excel: el rango declarado manda antes de expandir la hoja.
  let expanded = false;
  const fakeXlsx = {
    read: () => ({ SheetNames: ['Datos'], Sheets: { Datos: { '!ref': 'A1:B1000001' } } }),
    utils: {
      decode_range: XLSX.utils.decode_range,
      sheet_to_json: () => { expanded = true; return []; },
    },
  };
  err = '';
  try { core.parseTimeReportXLSX(new ArrayBuffer(8), fakeXlsx); } catch (e) { err = e.message; }
  check('E Excel gigante se rechaza por !ref sin expandir la hoja',
    /filas supera el máximo/.test(err) && !expanded, err);
  // El archivo legítimo grande sigue cargando: 130 000 filas × 29 curvas.
  {
    const header = ['DATE', ...Array.from({ length: 29 }, (_, i) => 'CURVA' + i + ' (u)')];
    const rows = [header];
    const base = Date.UTC(2026, 11, 1, 6, 0, 0);
    for (let i = 0; i < 130000; i++) {
      const d = new Date(base + i * 30000);
      const pad = (n) => String(n).padStart(2, '0');
      rows.push([
        `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`,
        ...Array.from({ length: 29 }, (_, c) => i + c / 10),
      ]);
    }
    const ws = XLSX.utils.aoa_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Datos');
    const parsed = core.parseTimeReportXLSX(
      XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), XLSX);
    check('E Excel legítimo 130 000 × 29 sigue cargando',
      parsed.curves.length === 29 && parsed.depth.data.length === 130000,
      parsed.curves.length + ' curvas, ' + parsed.depth.data.length + ' filas');
  }

  console.log('\n-- E plantillas locales por usuario y limpieza al salir --');
  const viewerJs = fs.readFileSync(path.join(ROOT, 'public/assets/viewer.js'), 'utf8');
  const indexJs = fs.readFileSync(path.join(ROOT, 'public/assets/index.js'), 'utf8');
  check('E plantillas locales por usuario con migración de la global',
    viewerJs.includes("'las_templates:' + String(user).toLowerCase()")
    && viewerJs.includes("localStorage.removeItem('las_templates')"));
  check('E al salir se limpia memoria y cáscara offline, sin borrar lo guardado por usuario',
    viewerJs.includes('customTemplates = {}; customTemplatesOwner = \'\';')
    && viewerJs.includes("k.startsWith('perseus-shell-')")
    && indexJs.includes("k.startsWith('perseus-shell-')")
    && !viewerJs.includes("localStorage.removeItem(customTemplatesKey")
    && !viewerJs.includes("localStorage.removeItem('las_templates:'"));

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failures ? `\n${failures} fallo(s) en operación.` : '\nOperación (Paquete E): todo verde.');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
