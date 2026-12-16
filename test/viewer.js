/**
 * Tests del visor y de robustez (Fase 5), sin navegador:
 *  - Parseo LAS/Excel con fixtures (mismo parse-core que usa el Worker).
 *  - LAS grande generado: progreso por filas y tiempo de parseo.
 *  - XSS: escapeHTML, colores/escalas de plantilla, nombres peligrosos.
 *  - CSV seguro contra inyección de fórmulas.
 *  - CSP sin inline: HTML/JS sin style=/onclick=/<script>/<style>/prompt,
 *    SheetJS perezoso (no va en el HTML), Worker + cancelación +
 *    autoguardado por usuario presentes en el código servido.
 *  - TLS CA: sslConfig sin CA / con PEM / inválido / archivo.
 *  - PostgreSQL: solo si PERSEUS_TEST_DATABASE_URL está definida
 *    (ver test/pg-smoke.js); si no, se declara omitido, no fingido.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const core = require('../public/assets/parse-core');
const db = require('../src/db');

const ROOT = path.join(__dirname, '..');
let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
  else { failures++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

console.log('\n-- Parseo LAS (fixture) --');
const las = core.parseLAS(fs.readFileSync(path.join(__dirname, 'fixtures', 'ejemplo.las'), 'utf8'));
check('LAS: pozo y curvas', las.wellInfo.WELL === 'POZO-PRUEBA' && las.curves.length === 3);
check('LAS: depth es curves[0] (depthIndex 0)', las.depthIndex === 0 && las.depth === las.curves[0]);
check('LAS: nulo -999.25 -> NaN', Number.isNaN(las.curves[1].data[1]));
check('LAS: valores y min/max', las.curves[1].data[0] === 12.5 && las.curves[1].min === 11.8 && las.curves[1].max === 12.5);
let lasError = '';
try { core.parseLAS('~WELL\nWELL. X : x\n'); } catch (e) { lasError = e.message; }
check('LAS sin ~CURVE -> error claro', lasError.includes('~CURVE'));

console.log('\n-- Parseo Excel (fixture, SheetJS local) --');
const XLSX = require('../public/vendor/xlsx-0.20.3.full.min.js');
const xlsxBuf = fs.readFileSync(path.join(__dirname, 'fixtures', 'reporte.xlsx'));
const xl = core.parseTimeReportXLSX(xlsxBuf, XLSX);
check('Excel: curvas con unidad entre paréntesis', xl.curves.length === 2 && xl.curves[0].mnem === 'ROP' && xl.curves[0].unit === 'M/H');
check('Excel: índice tiempo dd/mm/aaaa hh:mm', xl.indexIsTime && new Date(xl.depth.data[0]).getHours() === 6);
check('Excel: -9999 -> NaN', Number.isNaN(xl.curves[0].data[1]));
let xlError = '';
try {
  const ws = XLSX.utils.aoa_to_sheet([['FECHA', 'ROP'], ['01/12/2026 06:00', 1]]);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'D');
  core.parseTimeReportXLSX(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), XLSX);
} catch (e) { xlError = e.message; }
check('Excel sin DATE -> error claro', xlError.includes('DATE'));

console.log('\n-- LAS grande generado (progreso + tiempo) --');
{
  const rows = 200000;
  const parts = ['~WELL INFORMATION', 'WELL. GRANDE : x', 'NULL. -999.25 : n', '', '~CURVE INFORMATION', 'DEPT.M : d', 'ROP .M/H : r', '', '~ASCII LOG SECTION'];
  for (let i = 0; i < rows; i++) parts.push(`${1000 + i} ${(i % 50) + 0.5}`);
  let progressCalls = 0;
  const t0 = Date.now();
  const big = core.parseLAS(parts.join('\n'), () => { progressCalls++; });
  const ms = Date.now() - t0;
  check(`LAS ${rows} filas parseado`, big.curves[0].data.length === rows, `${ms} ms`);
  check('progreso reportado por filas', progressCalls >= 5, `${progressCalls} avisos`);
}

console.log('\n-- XSS de plantillas y nombres --');
check('escapeHTML neutraliza script', core.escapeHTML('<script>alert(1)</script>') === '&lt;script&gt;alert(1)&lt;/script&gt;');
check('escapeHTML neutraliza atributo', core.escapeHTML('"><img src=x onerror=alert(1)>').includes('&quot;&gt;&lt;img'));
check('validColor rechaza javascript:/url()/expression', ['javascript:alert(1)', 'url(evil)', 'expression(alert(1))', 'red; background:url(x)'].every((c) => core.validColor(c) === '#4fd6c9'));
check('validColor acepta hex y rgba válidos', core.validColor('#0f766e') === '#0f766e' && core.validColor('rgba(1,2,3,0.5)') === 'rgba(1,2,3,0.5)');
const evil = core.sanitizeTemplates(JSON.parse('{"__proto__":{"tracks":[["ROP"]]},"<img src=x onerror=alert(1)>":{"domain":"time","tracks":[["ROP",123]],"colors":{"ROP":"javascript:alert(1)"},"curveScales":{"ROP":"log;evil"},"trackNames":["<b>Pista</b>"]}}'));
check('plantilla __proto__ descartada', !Object.prototype.hasOwnProperty.call(evil, '__proto__') && ({}).polluted === undefined);
const evilTpl = evil['<img src=x onerror=alert(1)>'];
check('color/escala maliciosos saneados', evilTpl && evilTpl.colors.ROP === '#4fd6c9' && evilTpl.curveScales.ROP === 'lin');
check('nombre de pista queda como texto (se escapa al pintar)', evilTpl && core.escapeHTML(evilTpl.trackNames[0]) === '&lt;b&gt;Pista&lt;/b&gt;');
check('sanitizeTemplates tolera basura', Object.keys(core.sanitizeTemplates(null)).length === 0 && Object.keys(core.sanitizeTemplates('x')).length === 0);

console.log('\n-- CSV seguro --');
check('csvCell neutraliza fórmulas', ['=1+1', '+1+1', '-1+1', '@SUM(A1)'].every((v) => core.csvCell(v).startsWith('"\'') ));
check('csvCell entrecomilla y dobla comillas', core.csvCell('a"b,c') === '"a""b,c"');
check('csvCell NaN/nulo -> vacío', core.csvCell(NaN) === '""' && core.csvCell(null) === '""');

console.log('\n-- CSP sin inline y SheetJS perezoso --');
const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const viewerHtml = fs.readFileSync(path.join(ROOT, 'public', 'viewer.html'), 'utf8');
const viewerJs = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'viewer.js'), 'utf8');
const indexJs = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'index.js'), 'utf8');
const workerJs = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'parse-worker.js'), 'utf8');
const pkg = require('../package.json');
for (const [name, text] of [['index.html', indexHtml], ['viewer.html', viewerHtml], ['index.js', indexJs], ['viewer.js', viewerJs]]) {
  check(`${name} sin style=/onclick=/script/style inline ni prompt(`,
    !text.includes('style="') && !/\son\w+="/.test(text) && !text.includes('<script>') && !text.includes('<style>') && !text.includes('prompt('));
}
check('viewer.html NO descarga SheetJS al abrir (perezoso)', !viewerHtml.includes('/vendor/xlsx'));
check('worker importa SheetJS solo para Excel', workerJs.includes('ensureSheetJs') && workerJs.includes("kind === 'excel'"));
check('visor parsea en Worker con cancelación', viewerJs.includes('new Worker(') && viewerJs.includes('parseWorker.terminate()'));
check('respaldo hilo principal avisado', viewerJs.includes('procesamiento en segundo plano no estuvo disponible'));
check('autoguardado IndexedDB por usuario', viewerJs.includes("indexedDB.open('perseus-workspace'") && viewerJs.includes("'ws:' + currentUsername"));
check('autoguardado sin contraseñas/tokens', !/wsPut\([^)]*(password|token)/i.test(viewerJs));
check('versión coherente paquete/HTML/worker',
  viewerHtml.includes('Perseus v' + pkg.version) && indexHtml.includes('Perseus v' + pkg.version)
  && workerJs.includes("'" + pkg.version + "'") && viewerJs.includes("'" + pkg.version + "'"));
check('assets versionados en HTML', viewerHtml.includes('/assets/viewer.js?v=' + pkg.version) && indexHtml.includes('/assets/index.js?v=' + pkg.version));
check('tema externo síncrono en head (sin flash)', viewerHtml.indexOf('/assets/theme.js') < viewerHtml.indexOf('</head>') && !viewerHtml.includes('theme.js?v=' + pkg.version + '" defer'));
check('diálogos plantilla/restaurar presentes', viewerHtml.includes('lasSaveTemplateModal') && viewerHtml.includes('lasRestoreModal') && viewerHtml.includes('lasLoadingCancel'));

console.log('\n-- Worker de parseo (simulado en Node, mismo código) --');
{
  const vm = require('vm');
  const loaded = [];
  const messages = [];
  const sandbox = { console, TextDecoder, setTimeout };
  sandbox.self = sandbox;
  sandbox.postMessage = (m) => messages.push(m);
  sandbox.importScripts = (url) => {
    loaded.push(url);
    const file = url.startsWith('/vendor/') ? 'public/vendor/xlsx-0.20.3.full.min.js'
      : 'public/assets/' + url.split('/').pop().split('?')[0];
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/assets/parse-worker.js'), 'utf8'), sandbox);
  check('worker arranca sin SheetJS', !loaded.some((u) => u.includes('vendor')));
  const lasBuf = fs.readFileSync(path.join(__dirname, 'fixtures', 'ejemplo.las'));
  sandbox.self.onmessage({ data: { id: 1, kind: 'las', buffer: lasBuf.buffer.slice(lasBuf.byteOffset, lasBuf.byteOffset + lasBuf.byteLength) } });
  const lasRes = messages.find((m) => m.id === 1 && m.type === 'result');
  check('worker parsea LAS y transfiere curvas', Boolean(lasRes) && lasRes.parsed.curves.length === 3 && lasRes.parsed.depthIndex === 0);
  check('LAS en worker NO descargó SheetJS', !loaded.some((u) => u.includes('vendor')));
  const xlBuf2 = fs.readFileSync(path.join(__dirname, 'fixtures', 'reporte.xlsx'));
  sandbox.__xlBytes = Array.from(xlBuf2);
  const xlArrayBuffer = vm.runInContext('new Uint8Array(__xlBytes).buffer', sandbox);
  sandbox.self.onmessage({ data: { id: 2, kind: 'excel', buffer: xlArrayBuffer } });
  const xlRes = messages.find((m) => m.id === 2 && m.type === 'result');
  check('worker parsea Excel (SheetJS perezoso al primer Excel)', Boolean(xlRes) && xlRes.parsed.curves.length === 2
    && loaded.filter((u) => u.includes('vendor')).length === 1);
  sandbox.self.onmessage({ data: { id: 3, kind: 'las', buffer: new TextEncoder().encode('basura').buffer } });
  check('worker reporta error claro', messages.some((m) => m.id === 3 && m.type === 'error'));
}

console.log('\n-- TLS CA a PostgreSQL (sslConfig) --');
check('sin CA: cifrado sin verificar (compatibilidad)', db.sslConfig({}).verified === false && db.sslConfig({}).ssl.rejectUnauthorized === false);
const pem = '-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----';
const withCa = db.sslConfig({ DATABASE_CA_CERT: pem });
check('con DATABASE_CA_CERT: verifica con CA', withCa.verified === true && withCa.ssl.rejectUnauthorized === true && withCa.ssl.ca === pem);
check('PEM con \\n escapados se normaliza', db.sslConfig({ DATABASE_CA_CERT: pem.replace(/\n/g, '\\n') }).ssl.ca === pem);
let caError = '';
try { db.sslConfig({ DATABASE_CA_CERT: 'basura' }); } catch (e) { caError = e.message; }
check('CA inválido detiene con mensaje claro', caError.includes('PEM válido'));
const tmpCa = path.join(__dirname, 'fixtures', 'ca-test.crt');
fs.writeFileSync(tmpCa, pem);
check('DATABASE_CA_CERT_FILE lee el archivo', db.sslConfig({ DATABASE_CA_CERT_FILE: tmpCa }).verified === true);
fs.unlinkSync(tmpCa);

console.log('\n-- PostgreSQL (migración/auditoría) --');
if (process.env.PERSEUS_TEST_DATABASE_URL) {
  const out = spawnSync('node', [path.join(__dirname, 'pg-smoke.js')], {
    env: { ...process.env, DATABASE_URL: process.env.PERSEUS_TEST_DATABASE_URL },
    encoding: 'utf8',
  });
  process.stdout.write(out.stdout || '');
  process.stderr.write(out.stderr || '');
  check('humo PostgreSQL (migración + auditoría)', out.status === 0);
} else {
  console.log('  – OMITIDO: sin PERSEUS_TEST_DATABASE_URL en este entorno (no hay PostgreSQL local).');
  console.log('    Prueba preparada en test/pg-smoke.js; ver README «Tests».');
}

console.log(`\n${failures === 0 ? 'VISOR TODO VERDE' : failures + ' FALLOS DEL VISOR'} (${failures} fallos)`);
process.exit(failures ? 1 : 0);
