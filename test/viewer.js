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

console.log('\n-- Utilidades Fases A/B (viewer-utils) --');
const U = require('../public/assets/viewer-utils');
// Estadísticas de tramo con conversión y nulos
{
  const idx = Float64Array.from([1000, 1001, 1002, 1003, 1004]);
  const vals = Float64Array.from([10, NaN, 20, 30, 40]);
  const st = U.selectionStats(idx, vals, 0, 4, 2, 1); // convertidos: 21, -, 41, 61, 81
  check('stats n y % nulos', st.n === 4 && st.nullPct === 20);
  check('stats min/max con profundidad', st.min === 21 && st.minAt === 1000 && st.max === 81 && st.maxAt === 1004);
  check('stats promedio/mediana', st.mean === 51 && st.median === 51);
  check('stats P10/P90', Math.abs(st.p10 - 27) < 1e-9 && Math.abs(st.p90 - 75) < 1e-9);
  check('stats desv. y pendiente', st.std > 25 && st.std < 27 && Math.abs(st.slope - 14.857) < 0.01, 'slope=' + st.slope);
  const tsv = U.statsTableTSV([{ mnem: 'ROP', unit: 'M/H', stats: st }], false);
  check('stats TSV copiable con encabezado', tsv.includes('Curva\tUnidad') && tsv.includes('ROP\tM/H\t4\t20.0'));
  const empty = U.selectionStats(idx, Float64Array.from([NaN, NaN, NaN, NaN, NaN]), 0, 4, 1, 0);
  check('stats todo nulos sin romper', empty.n === 0 && empty.nullPct === 100 && isNaN(empty.mean));
}
// CSV de reporte convertido, unidades, tiempo legible + epoch, anti-fórmulas
{
  const t0 = new Date(2026, 11, 15, 6, 0, 0).getTime();
  const csv = U.buildReportCsv({
    wellName: 'POZO-1', fileName: 'rep.xlsx', indexIsTime: true,
    indexData: Float64Array.from([t0, t0 + 60000, t0 + 120000]),
    curves: [{ mnem: '=ROP', unit: 'M/H', data: Float64Array.from([10, NaN, 20]), multiplier: 2, offset: 1 }],
    rangeTop: t0, rangeBottom: t0 + 120000, exportedAt: '15/12/2026 07:00:00', username: 'valentin',
  });
  check('CSV reporte nota de conversión y pozo', csv.includes('# Valores convertidos') && csv.includes('# Pozo: POZO-1'));
  check('CSV reporte encabezado con unidad y epoch', csv.includes('Fecha y hora') && csv.includes('Epoch (ms)') && csv.includes('(M/H)'));
  check('CSV reporte valor convertido 10*2+1=21 y nulo vacío', csv.includes('"21.0000"') && csv.includes('""'));
  check('CSV reporte mnem fórmula neutralizado', csv.includes('"\'=ROP (M/H)"'));
  check('CSV reporte tiempo legible', csv.includes('15/12/2026 06:00:00'));
}
// Anotaciones: saneado, orden, CSV
{
  const anns = U.sanitizeAnnotations([
    { val: 1200, domain: 'depth', mnem: 'TORQ', category: 'Torque', text: 'errático', wellName: 'P1' },
    { val: 'basura', text: 'x' },
    { val: 1100, domain: 'depth', category: 'Inventada', text: '=formula' },
    'basura', null,
  ]);
  check('anotaciones saneadas y ordenadas', anns.length === 2 && anns[0].val === 1100 && anns[0].category === 'Evento');
  const acsv = U.annotationsCsv(anns, false);
  check('anotaciones CSV con categoría y nota segura', acsv.includes('Torque') && acsv.includes('"\'=formula"'));
  check('anotaciones basura -> []', U.sanitizeAnnotations('x').length === 0);
}
// Sinónimos, favoritos, recientes
check('sinónimo torque encuentra TORQ', U.curveMatches('TORQ', 'Torque', 'torque'));
check('sinónimo presión de bomba encuentra SPP', U.curveMatches('SPP', 'Standpipe', 'presión de bomba'));
check('sinónimo ritmo encuentra ROP', U.curveMatches('ROP', 'Rate', 'ritmo'));
check('exacto sigue funcionando y no-match no', U.curveMatches('WOB', '', 'wob') && !U.curveMatches('WOB', '', 'xyz123'));
check('favoritos saneados sin duplicados', U.sanitizeMnemList(['ROP', 'ROP', 123, ' WOB ']).join(',') === 'ROP,WOB');
check('recientes: último primero sin duplicar', U.pushRecent(['ROP', 'WOB'], 'WOB').join(',') === 'WOB,ROP');
// Umbrales y autoescala
check('umbral alto/bajo/nulo', U.thresholdState(11, { thresholdMax: 10 }) === 'alto'
  && U.thresholdState(4, { thresholdMin: 5 }) === 'bajo'
  && U.thresholdState(7, { thresholdMin: 5, thresholdMax: 10 }) === null
  && U.thresholdState(NaN, { thresholdMax: 10 }) === null);
check('umbrales invertidos se ordenan', U.sanitizeThresholds({ thresholdMin: 10, thresholdMax: 5 }).thresholdMin === 5);
{
  const vals = Float64Array.from({ length: 101 }, (_, i) => i); // 0..100, pico no: P1=1 P99=99
  const sc = U.percentileScale(vals, 0, 100, 1, 0, 1, 99);
  check('autoescala P1-P99', sc && Math.abs(sc.min - 1) < 1e-9 && Math.abs(sc.max - 99) < 1e-9);
  const withPeak = Float64Array.from([10, 11, 12, 13, 14, 15, 16, 17, 18, 10000]);
  const sc2 = U.percentileScale(withPeak, 0, 9, 1, 0, 1, 99);
  check('autoescala recorta pico espurio', sc2 && sc2.max < 10000);
}
// Parte de calidad
{
  const parsed = {
    indexIsTime: false, depth: { mnem: 'DEPT', unit: 'FT', data: Float64Array.from([1000, 1001, 1001, 999, 2000]) },
    curves: [
      { mnem: 'DEPT', unit: 'FT', data: Float64Array.from([1000, 1001, 1001, 999, 2000]) },
      { mnem: 'ROP', unit: 'M/H', data: Float64Array.from([NaN, NaN, NaN, NaN, NaN]) },
      { mnem: 'WOB', unit: 'KLB', data: Float64Array.from([8, 8, 8, 8, 8]) },
    ],
    qualityHints: {},
  };
  parsed.curves[0] = parsed.depth;
  const q = U.qualityReport(parsed, 'sucio.las');
  const txt = q.lines.join(' ');
  check('calidad detecta duplicados y desorden', q.duplicates === 1 && q.disorder >= 1 && txt.includes('duplicados'));
  check('calidad avisa pies como deducción', txt.includes('pies') && txt.includes('Deducción'));
  check('calidad curva todo nulos y constante', txt.includes('ROP todo nulos') && txt.includes('WOB constante'));
  const clean = U.qualityReport({ indexIsTime: false, depth: { mnem: 'DEPT', unit: 'M', data: Float64Array.from([1000, 1001, 1002]) },
    curves: [{ mnem: 'ROP', data: Float64Array.from([1, 2, 3]) }] }, 'limpio.las');
  check('calidad limpio sin avisos', clean.warnings === 0 && clean.lines.join(' ').includes('sin avisos'));
}
// Excel fechas numéricas de serie
{
  const ws = XLSX.utils.aoa_to_sheet([['DATE', 'ROP (M/H)'], [46000.25, 10], [46000.5, 12]]);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'D');
  const parsed = core.parseTimeReportXLSX(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), XLSX);
  check('Excel serie numérica convertida a fecha', parsed.qualityHints.excelNumericDates === 2
    && new Date(parsed.depth.data[0]).getUTCFullYear() === 2025);
}
// Encabezado/leyenda PNG y nombre seguro
{
  const head = U.reportHeader({ wellName: 'POZO-1', fileName: 'a.las', indexIsTime: false,
    rangeTop: 1000, rangeBottom: 2000, exportedAt: '15/12/2026 07:00:00', username: 'valentin' });
  check('encabezado reporte pozo/rango/usuario', head[0].includes('POZO-1') && head[1].includes('1000.0 m a 2000.0 m') && head[1].includes('valentin'));
  const legend = U.legendEntries([{ mnem: 'ROP', unit: 'M/H', color: '#fff', min: 0, max: 30, scale: 'log' }]);
  check('leyenda con unidad/escala', legend[0].label.includes('ROP (M/H)') && legend[0].label.includes('LOG'));
  check('nombre archivo seguro', U.safeFilename('Pozo Ñandú / 1') === 'pozo-nandu-1');
}
// Integración en código servido
check('visor carga viewer-utils y lo usa', viewerHtml.includes('/assets/viewer-utils.js?v=' + pkg.version) && viewerJs.includes('window.PerseusUtils'));
check('PNG/print/anotaciones/eventos presentes', viewerHtml.includes('lasExportPngBtn') && viewerHtml.includes('lasPrintModal')
  && viewerHtml.includes('lasAnnotationModal') && viewerHtml.includes('lasEventsModal') && viewerJs.includes('composeReportCanvas'));
check('CSV diálogo propio sin confirm de dominio', viewerHtml.includes('lasExportModal') && !viewerJs.includes('Click en Cancelar para exportar'));
check('medir/zoom/fullscreen/pinch presentes', viewerHtml.includes('lasMeasureBtn') && viewerJs.includes('zoomDomain')
  && viewerJs.includes('toggleFullscreen') && viewerJs.includes('pinchStart'));
check('umbrales en config/monitor/plantilla', viewerJs.includes('cfg-thr-min') && viewerJs.includes('thresholdState')
  && core.sanitizeTemplate({ domain: 'depth', tracks: [['ROP']], curveStyles: { ROP: { thresholdMin: 1, thresholdMax: 9 } } }).curveStyles.ROP.thresholdMax === 9);
check('calidad integrada en resumen de carga', viewerJs.includes('U.qualityReport(parsed, f.name)'));
check('anotaciones en autoguardado', viewerJs.includes('annotations: U.sanitizeAnnotations(w.annotations'));
check('favoritos/recientes por usuario', viewerJs.includes('perseus_prefs:') && viewerJs.includes('las-fav-btn'));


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
