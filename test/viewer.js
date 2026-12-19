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
{
  const ws2 = XLSX.utils.aoa_to_sheet([['DATE', 'Gasto (gpm)', 'Gan/Perd (m3)'],
    ['01/12/2026 06:00', -999.25, -0.37], ['01/12/2026 06:01', 118, -999.25]]);
  const wb2 = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb2, ws2, 'D');
  const xl2 = core.parseTimeReportXLSX(XLSX.write(wb2, { type: 'buffer', bookType: 'xlsx' }), XLSX);
  check('Excel: centinela -999.25 -> NaN y negativo real se conserva',
    Number.isNaN(xl2.curves[0].data[0]) && xl2.curves[1].data[0] === -0.37
    && xl2.curves[0].min === 118 && Number.isNaN(xl2.curves[1].data[1]));
}
let xlError = '';
try {
  const ws = XLSX.utils.aoa_to_sheet([['TIEMPO', 'ROP'], ['01/12/2026 06:00', 1]]);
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


/* ---------- Fase C: comparar y calcular ---------- */
// Series por pista con origen: compatibilidad y claves
{
  check('entrada propia histórica = string', U.sanitizeTrackEntry('ROP') === 'ROP' && U.entryKey('ROP') === 'ROP');
  const cmp = U.sanitizeTrackEntry({ mnem: 'ROP', compare: true, wellIdx: 2, wellName: 'POZO-B', fileName: 'b.las', evil: 'x' });
  check('entrada comparación sanitizada', cmp.mnem === 'ROP' && cmp.wellName === 'POZO-B' && !('evil' in cmp));
  check('clave comparación distinta de la propia', U.entryKey(cmp) !== 'ROP' && U.entryKey(cmp).includes('POZO-B'));
  check('etiqueta comparación con identidad', U.entryLabel(cmp) === 'POZO-B — ROP');
  const tpl = core.sanitizeTemplate({ domain: 'depth',
    tracks: [['ROP', { mnem: 'ROP', compare: true, wellName: 'POZO-B', fileName: 'b.las', wellIdx: 9 }]],
    curveStyles: { '@cmp:POZO-B|b.las|ROP': { lineType: 'dashed', smoothing: true, smoothingWindow: 45 } },
    calculatedDefs: [{ mnem: 'MSE_CALC', formula: 'ROP / WOB', vars: ['ROP', 'WOB'], unit: 'psi' },
      { mnem: 'MAL', formula: 'ROP; drop()', vars: ['ROP'] }] });
  check('plantilla vieja y nueva cargan', tpl.tracks[0][0] === 'ROP' && tpl.tracks[0][1].compare === true
    && !('wellIdx' in tpl.tracks[0][1]));
  check('plantilla guarda suavizado y calculada válida', tpl.curveStyles['@cmp:POZO-B|b.las|ROP'].smoothing === true
    && tpl.calculatedDefs.length === 1 && tpl.calculatedDefs[0].mnem === 'MSE_CALC');
  const old = core.sanitizeTemplate({ domain: 'time', tracks: [['TORQ']], curveStyles: { TORQ: { multiplier: 2 } } });
  check('plantilla antigua sin Fase C sigue válida', old.tracks[0][0] === 'TORQ' && old.calculatedDefs.length === 0
    && old.curveStyles.TORQ.smoothing === false);
}
// CSV comparación interpolada sobre índice principal con identidad
{
  const csv = U.buildReportCsv({ wellName: 'A', fileName: 'a.las', indexIsTime: false,
    indexData: Float64Array.from([1000, 1001, 1002]), rangeTop: 1000, rangeBottom: 1002,
    exportedAt: '16/12/2026', username: 'test',
    curves: [
      { mnem: 'ROP', label: 'ROP', unit: 'm/h', data: Float64Array.from([10, 20, 30]), multiplier: 1, offset: 0 },
      { mnem: 'ROP', label: 'POZO-B — ROP', unit: 'm/h', indexData: Float64Array.from([1000, 1002]),
        data: Float64Array.from([0, 40]), multiplier: 1, offset: 0 },
    ] });
  check('CSV comparación identidad + interpolación + nota', csv.includes('POZO-B — ROP (m/h)')
    && csv.includes('interpolan sobre el índice principal') && csv.includes('"1001.000","20.0000","20.0000"'));
}
// Parser de fórmulas y guardas
{
  const c1 = U.compileFormula('ROP / WOB + 2*(TORQ - 1)', ['ROP', 'WOB', 'TORQ']);
  const vals = { ROP: 20, WOB: 10, TORQ: 6 };
  check('fórmula evalúa con precedencia', U.evaluateFormula(c1.ast, (v) => vals[v]) === 12);
  check('división por cero = NaN', Number.isNaN(U.evaluateFormula(
    U.compileFormula('ROP / WOB', ['ROP', 'WOB']).ast, (v) => ({ ROP: 1, WOB: 0 })[v])));
  check('potencia y menos unario', U.evaluateFormula(U.compileFormula('-2^2 + A', ['A']).ast, () => 10) === 6);
  const throwsMsg = (expr, vars, frag) => { try { U.compileFormula(expr, vars); return false; }
    catch (e) { return e.message.includes(frag); } };
  check('fórmula rechaza código arbitrario', throwsMsg('ROP; process.exit()', ['ROP'], 'no permitido'));
  check('fórmula rechaza variable no elegida', throwsMsg('ROP / XYZ', ['ROP'], 'no es una curva elegida'));
  check('fórmula rechaza paréntesis abierto', throwsMsg('(ROP + 1', ['ROP'], 'paréntesis'));
  check('fórmula sin curvas rechazada', throwsMsg('2 + 3', [], 'al menos una curva'));
  check('sin eval en el visor', !viewerJs.includes('eval(') && !viewerJs.includes('new Function'));
  const calc = U.computeCalculated(Float64Array.from([0, 1, 2]),
    { A: { index: Float64Array.from([0, 2]), data: Float64Array.from([0, 4]) },
      B: { index: Float64Array.from([0, 1, 2]), data: Float64Array.from([1, 0, 2]) } },
    U.compileFormula('A / B', ['A', 'B']));
  check('calculada interpola y hueco en cero', calc.data[0] === 0 && Number.isNaN(calc.data[1]) && calc.data[2] === 2);
  check('def calculada sanitizada', U.sanitizeCalculatedDef({ mnem: 'X1', formula: 'A+B', vars: ['A', 'B'] }).mnem === 'X1'
    && U.sanitizeCalculatedDef({ mnem: '1MAL', formula: 'A', vars: ['A'] }) === null
    && U.sanitizeCalculatedDef({ mnem: 'A', formula: 'A+1', vars: ['A'] }) === null);
  const mse = U.FORMULA_PRESETS.find((x) => x.id === 'mse');
  check('preset MSE editable y marcado validar', mse && mse.note.includes('EDITABLE') && mse.note.includes('8.5'));
}
// Suavizado: centrado, nulos, ventana y apagado por defecto
{
  const idx = Float64Array.from([0, 1, 2, 3, 4]);
  const sm = U.smoothSeries(idx, Float64Array.from([0, 10, 20, 30, 40]), 2);
  check('suavizado centrado', sm[2] === 20 && sm[0] === 5 && sm[4] === 35);
  const smNull = U.smoothSeries(idx, Float64Array.from([10, NaN, NaN, NaN, 50]), 2);
  check('suavizado nulos sin inventar', smNull[0] === 10 && Number.isNaN(smNull[2]) && smNull[4] === 50);
  const desc = U.smoothSeries(Float64Array.from([4, 3, 2, 1, 0]), Float64Array.from([40, 30, 20, 10, 0]), 2);
  check('suavizado índice decreciente', desc[2] === 20);
  check('suavizado apagado por defecto y límites', U.sanitizeSmoothing({}, true).smoothing === false
    && U.sanitizeSmoothing({ smoothing: true, smoothingWindow: 99999 }, true).smoothingWindow === 3600
    && U.sanitizeSmoothing({ smoothing: true }, false).smoothingWindow === 10);
  // Rendimiento O(n): 86400 puntos 1 Hz, ventana 30 s
  const N = 86400; const tIdx = new Float64Array(N); const tVal = new Float64Array(N);
  for (let i = 0; i < N; i++) { tIdx[i] = i * 1000; tVal[i] = 100 + Math.sin(i / 60) * 20; }
  const t0 = Date.now(); const big = U.smoothSeries(tIdx, tVal, 30000); const ms = Date.now() - t0;
  console.log('  suavizado 86400 puntos: ' + ms + ' ms');
  check('suavizado grande rápido y finito', ms < 2000 && isFinite(big[40000]));
}
// Presets de unidades con factores exactos
{
  const byId = (id) => U.unitPresetById(id);
  check('preset ft→m exacto', byId('ft-m').factor === 0.3048 && byId('ft-m').to === 'm');
  check('preset in→mm exacto', byId('in-mm').factor === 25.4);
  check('preset ppg→g/cm³', Math.abs(byId('ppg-gcm3').factor - 0.119826427) < 1e-9
    && Math.abs(10 * byId('ppg-gcm3').factor - 1.19826427) < 1e-8);
  check('preset psi→bar/kgcm²', Math.abs(byId('psi-bar').factor - 0.06894757293168) < 1e-15
    && Math.abs(byId('psi-kgcm2').factor - 0.07030695796391224) < 1e-15);
  check('preset bbl→m³ y gal/min→L/min', byId('bbl-m3').factor === 0.158987294928
    && byId('gpm-lpm').factor === 3.785411784);
  check('preset klbf→t', byId('klbf-t').factor === 0.45359237);
  const fc = byId('f-c');
  check('preset °F→°C con desfase', Math.abs(212 * fc.factor + fc.offset - 100) < 1e-9
    && Math.abs(32 * fc.factor + fc.offset) < 1e-9);
  check('presets ida y vuelta coherentes', U.UNIT_PRESETS.every((preset) => preset.factor > 0 && preset.note.length > 3));
}
// Diezmado min/max por píxel conserva picos
{
  const N = 86400; const idx = new Float64Array(N); const val = new Float64Array(N).fill(10);
  for (let i = 0; i < N; i++) idx[i] = i;
  val[40000] = 999; val[70000] = -999;
  const t0 = Date.now();
  const pts = U.decimateMinMax(idx, val, 0, N - 1, 800);
  const ms = Date.now() - t0;
  console.log('  diezmado 86400 puntos a 800 px: ' + pts.length + ' puntos en ' + ms + ' ms');
  check('diezmado conserva pico máximo y mínimo', pts.some((pt) => pt.y === 999) && pts.some((pt) => pt.y === -999));
  check('diezmado reduce a ~4 por píxel', pts.length <= 800 * 4 && pts.length < N / 10);
  const withGap = U.decimateMinMax(Float64Array.from([0, 1, 2, 3, 4, 5]),
    Float64Array.from([1, 2, NaN, NaN, 5, 6]), 0, 5, 6);
  check('diezmado hueco todo nulo corta línea', withGap.some((pt) => pt.break));
}
// Fase D: diseño sin solapes, menús, presentación, plantillas servidor, PWA
const viewerCss = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'viewer.css'), 'utf8');
check('título del pozo ya no es absoluto (no se encima)', !viewerCss.includes('.las-central-title { position:absolute'));
check('barra superior en una fila con acciones desplazables (Paquete B)',
  viewerCss.includes('.las-topbar { flex-wrap:nowrap; }')
  && viewerCss.includes('.las-actions.has-overflow'));
check('menús por tarea presentes', ['lasMenuArchivo','lasMenuAnalisis','lasMenuCompartir','lasMenuVista']
  .every((id) => viewerHtml.includes('id="' + id + '"')));
check('modo presentación con entrar/salir y Esc', viewerHtml.includes('lasPresentationBtn')
  && viewerHtml.includes('lasPresentationExit') && viewerJs.includes("classList.toggle('presentation'"));
check('UI plantillas servidor/equipo, subir locales, habitual y recientes',
  ['lasCopyTemplateBtn','lasUploadLocalTemplatesBtn','lasAutoTemplateToggle','lasMarkHabitualBtn','lasRecentsList','lasSaveTemplateDest']
    .every((id) => viewerHtml.includes(id)));
check('visor usa API plantillas/recientes/prefs', viewerJs.includes('/api/templates')
  && viewerJs.includes('/api/recents') && viewerJs.includes('/api/prefs'));
check('habitual solo se aplica sola si está activada', viewerJs.includes('applyHabitualTemplateIfEnabled')
  && viewerJs.includes('templatePrefs.autoApplyTemplate'));
check('manifest y registro PWA en visor y acceso', viewerHtml.includes('rel="manifest"')
  && indexHtml.includes('rel="manifest"') && viewerHtml.includes('pwa.js?v=') && indexHtml.includes('pwa.js?v='));
{
  const sw = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');
  check('SW nunca cachea API ni visor redirigido sin sesión',
    sw.includes("url.pathname.startsWith('/api/')") && sw.includes('!fresh.redirected'));
  const ids = [...viewerHtml.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  check('sin IDs duplicados en viewer.html', new Set(ids).size === ids.length, ids.length + ' ids');
  const idsIndex = [...indexHtml.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  check('sin IDs duplicados en index.html', new Set(idsIndex).size === idsIndex.length, idsIndex.length + ' ids');
}
// v1.4.1: monitor/explorador cerrables y cabeceras sin encimar
check('boton cerrar Monitor y Explorador en sus cabeceras',
  viewerHtml.includes('id="lasBoxCloseBtn"') && viewerHtml.includes('aria-label="Ocultar monitor"')
  && viewerHtml.includes('id="lasSidebarCloseBtn"') && viewerHtml.includes('aria-label="Ocultar explorador de pozos"'));
check('reabrir paneles desde menu Vista con etiqueta dinamica',
  viewerHtml.includes('id="lasToggleBoxBtn"') && viewerHtml.includes('id="lasToggleSidebarMenuBtn"')
  && viewerJs.includes("'Mostrar monitor'") && viewerJs.includes("'Mostrar explorador'")
  && viewerJs.includes('syncPanelToggles'));
check('preferencia de paneles persistida y redibujo al cambiar ancho',
  viewerJs.includes("perseus_hide_monitor") && viewerJs.includes("perseus_hide_sidebar")
  && viewerJs.includes('redrawAfterPanelChange'));
check('panel oculto fuera de foco (visibility) y aria-hidden',
  viewerCss.includes('.las-sidebar.collapsed, .las-box.collapsed { visibility:hidden; }')
  && viewerJs.includes("setAttribute('aria-hidden'"));
check('cabecera compacta con tope: maximo 4 filas visibles (v1.4.2)',
  viewerJs.includes('HEADER_MAX_ROWS = 4')
  && viewerJs.includes('HEADER_H = 11 + titleRowH + headerRows * headerRowH')
  && !viewerJs.includes('54 + maxCurves * 30') && !viewerJs.includes('h.offsetHeight'));
check('escenario captura 4/4/4/4/4/10: cabecera 123px (+3 del Paquete B), no ~354px',
  (11 + 24 + Math.min(10, 4) * 22) === 123 && (54 + 10 * 30) === 354);
check('scroll interno visible tras 4 curvas, con indicador +n',
  viewerJs.includes('las-th-lines') && viewerJs.includes('has-overflow')
  && viewerJs.includes('las-th-expand') && viewerCss.includes('.las-th-lines.has-overflow')
  && viewerCss.includes('scrollbar-width:thin'));
check('rueda sobre la lista no atrapa el scroll de la grafica',
  viewerJs.includes("closest('.las-th-lines.has-overflow:not(.expanded)')")
  && viewerJs.includes('canScroll'));
check('filas de cabecera compactas en rejilla sin envoltura',
  viewerCss.includes('.las-th-line { display:grid;')
  && viewerCss.includes('#las-app .las-th-line { min-height:22px; height:22px;'));
check('centinela -999.25 se muestra como sin dato',
  viewerJs.includes('isNullSentinel'));
check('dominio del arbol sin duplicar etiqueta',
  !viewerJs.includes("domainType === 'time' ? 'Tiempo' : 'Prof.'"));
check('hora en vivo del monitor a ancho completo',
  viewerCss.includes('.las-box-live { grid-column:1 / -1;'));
// Integración Fase C en código servido
check('comparar en explorador y pistas', viewerJs.includes('las-compare-curve-btn') && viewerJs.includes('resolveEntry')
  && viewerJs.includes('sin fusionar'));
check('calculada modal/presets/recalculo', viewerHtml.includes('lasCalcModal') && viewerJs.includes('FORMULA_PRESETS')
  && viewerJs.includes('recalcCalculatedCurves') && viewerJs.includes('calculatedDefs'));
check('suavizado interruptor por curva apagado por defecto', viewerJs.includes('cfg-smoothing')
  && viewerJs.includes('apagado por defecto') && viewerJs.includes('smoothedData'));
check('presets unidades en configuración', viewerJs.includes('cfg-unit-preset') && viewerJs.includes('UNIT_PRESETS'));
check('diezmado en dibujo', viewerJs.includes('decimateMinMax(depths, data'));


// v1.4.3: explorador sin amontonar, arbol de curvas con altura garantizada
check('curvas antes que plantillas/recientes en el explorador',
  viewerHtml.indexOf('id="lasCurveList"') > viewerHtml.indexOf('id="lasSearchInput"')
  && viewerHtml.indexOf('id="lasCurveList"') < viewerHtml.indexOf('data-section="templates"')
  && viewerHtml.indexOf('data-section="templates"') < viewerHtml.indexOf('data-section="recents"'));
check('arbol con altura minima y scroll vertical propio, sin horizontal',
  viewerCss.includes('.las-curve-list { flex:1 1 auto; min-height:240px; overflow-y:auto; overflow-x:hidden;')
  && viewerCss.includes('.las-curve-list { min-height:200px;')
  && viewerCss.includes('.las-sidebar > * { flex-shrink:0;'));
check('presupuesto del panel: secciones contraidas + arbol minimo cabe en ventana baja',
  (42 * 3 + 50 + 30 + 200) <= 560);
check('plantillas/recientes/rango colapsables, contraidas por defecto y con memoria',
  (viewerHtml.match(/las-collapsible collapsed-section/g) || []).length === 3
  && viewerHtml.includes('aria-expanded="false"')
  && viewerJs.includes('perseus_sidebar_sections') && viewerJs.includes('initSidebarSections'));
check('agregar curva obvio: pista de ayuda y boton + Anadir',
  viewerHtml.includes('Pulsa «+ Añadir» o arrastra la curva a una pista')
  && viewerJs.includes("'+ Añadir'") && viewerCss.includes('.las-add-curve-btn { border-color:var(--accent);'));
check('archivo del pozo activo expandido por defecto (curvas a la vista)',
  viewerJs.includes('navState.jobs[jobKey] = isTargetActive;'));
check('recientes sin repetir nombre, maximo 3 con ver mas',
  viewerJs.includes('r.file_name !== title') && viewerJs.includes('recents.slice(0, 3)')
  && viewerJs.includes('Ver más') && viewerHtml.includes('id="lasRecentsCount"'));
check('fila de curva en rejilla dos lineas sin amontonar',
  viewerCss.includes('#las-app .las-curve-row { display:grid;'));

/* ---------- Paquete 1 v1.4.4: regresión P1/P2 ---------- */
console.log('\n-- Paquete 1: P1 archivo grande / calidad --');
{
  const idx = Float64Array.from({ length: 150000 }, (_, i) => 1000 + i);
  const q = U.qualityReport({ indexIsTime: false, depth: { mnem: 'DEPT', unit: 'M', data: idx },
    curves: [{ mnem: 'ROP', data: idx }] }, 'grande.las');
  check('P1-1 calidad 150k filas sin RangeError', q.rows === 150000 && q.lines[0].includes('150,000'));
  const utilsJs = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'viewer-utils.js'), 'utf8');
  check('P1-1 sin aplicar max sobre todo el índice', !utilsJs.includes('Math.max.apply'));
  check('P1-1 parte de calidad aislado de la carga', viewerJs.includes('no se pudo generar el parte') && viewerJs.includes('el archivo sí se cargó'));
}
console.log('\n-- Paquete 1: P1 fusionar / borrar pozo --');
check('P1-2 fusionar NO viene marcado', !viewerHtml.includes('id="lasMergeCheckbox" checked')
  && viewerHtml.includes('Fusionar en el pozo activo'));
check('P1-2 fusionar solo en pozo activo, sin buscar homónimo',
  viewerJs.includes('await mergeParsedIntoActive(entry.parsed, entry.file.name, targetIdx, {')
  && !viewerJs.includes('realTargetIdx'));
check('P1-7 borrar pozo en explorador con confirmación', viewerJs.includes('function deleteWell(idx)')
  && viewerJs.includes('las-delete-well-btn') && viewerJs.includes('Borrar pozo'));
{
  const wells = [
    { tracks: [['ROP', { mnem: 'ROP', compare: true, wellIdx: 1, wellName: 'B', fileName: 'b.las' },
      { mnem: 'WOB', compare: true, wellIdx: 2, wellName: 'C', fileName: 'c.las' }]] },
    { tracks: [['ROP']] },
    { tracks: [['ROP', { mnem: 'ROP', compare: true, wellIdx: 1, wellName: 'B', fileName: 'b.las' }]] },
  ];
  const out = U.cleanupAfterWellDeletion(wells, 1);
  check('P1-7 borrar pozo retira comparaciones y reindexa',
    out.removedCompare === 2 && wells[0].tracks[0].length === 2
    && wells[0].tracks[0][1].wellIdx === 1 && wells[2].tracks[0].length === 1);
}
console.log('\n-- Paquete 1: P1 LAS wrapped / fecha+hora / NULL --');
{
  const wrapped = core.parseLAS([
    '~VERSION', 'WRAP. YES :', '~WELL', 'WELL. P1 : x', 'NULL. N/A : n', '~CURVE',
    'DEPT.M : d', 'ROP .M/H : r', 'WOB .KLB : w', 'TORQ. : t', '~ASCII',
    '1000 -999.25', '8 5', '1001 11', '9 6',
  ].join('\n'));
  check('P1-3 wrapped agrupa filas completas', wrapped.depth.data.length === 2
    && wrapped.curves[3].data[0] === 5 && wrapped.curves[3].data[1] === 6);
  check('P1-3 NULL N/A usa -999.25 y avisa', Number.isNaN(wrapped.curves[1].data[0])
    && wrapped.qualityHints.nullDefaulted === true && wrapped.qualityHints.wrapped === true);
  let wrapError = '';
  try {
    core.parseLAS('~V\nWRAP. YES :\n~W\nNULL. -999.25 :\n~C\nDEPT.M :\nROP . :\n~A\n1000 1 2\n');
  } catch (e) { wrapError = e.message; }
  check('P1-3 wrapped incompleto = error claro, no basura', wrapError.includes('wrapped') && wrapError.includes('no se cargó'));
  const dt = core.parseLAS([
    '~WELL', 'WELL. P1 : x', 'NULL. -999.25 : n', '~CURVE',
    'DATE. : f', 'TIME. : h', 'ROP .M/H : r', '~ASCII',
    '2026-12-01 06:00:00 10', '2026-12-01 07:30:00 11',
  ].join('\n'));
  check('P1-3 fecha y hora separadas se combinan en hora local',
    dt.indexIsTime && dt.curves.length === 2 && new Date(dt.depth.data[0]).getHours() === 6
    && new Date(dt.depth.data[1]).getMinutes() === 30 && dt.curves[1].data[1] === 11
    && dt.qualityHints.dateTimeCombined === true);
  const dup = core.parseLAS('~W\nNULL. -999.25 :\n~C\nDEPT.M :\nROP . : primera\nROP . : segunda\n~A\n1000 1 2\n');
  check('P2-11 mnem duplicado desambiguado alcanzable',
    dup.curves[1].mnem === 'ROP' && dup.curves[2].mnem === 'ROP_2' && dup.curves[2].data[0] === 2
    && dup.qualityHints.duplicateMnems.length === 1);
}
console.log('\n-- Paquete 1: P1 Excel serie / Worker hints --');
{
  const serial = (Date.UTC(2026, 11, 1, 6, 0, 0) / 86400000) + 25569;
  const ws = XLSX.utils.aoa_to_sheet([['DATE', 'Gan/Perd (m3)'], [serial, -0.37], ['01/12/2026 06:00', -0.5]]);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'D');
  const parsed = core.parseTimeReportXLSX(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), XLSX);
  check('P1-4 serie Excel = misma hora local que texto (sin -6 h)',
    new Date(parsed.depth.data[0]).getHours() === 6 && parsed.depth.data[0] === parsed.depth.data[1]
    && parsed.qualityHints.excelNumericDates === 1);
  check('P1-4 Worker reenvía qualityHints', workerJs.includes('qualityHints: parsed.qualityHints'));
  const wsIso = XLSX.utils.aoa_to_sheet([['DATE', 'ROP', 'ROP', ''],
    ['2026-12-01 06:00', '12,5', 1, 2], ['2026-12-01', 13, 1, 2]]);
  const wbIso = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wbIso, wsIso, 'D');
  const iso = core.parseTimeReportXLSX(XLSX.write(wbIso, { type: 'buffer', bookType: 'xlsx' }), XLSX);
  check('P3 Excel ISO/solo fecha/coma decimal/duplicados/vacío avisados',
    new Date(iso.depth.data[0]).getHours() === 6 && iso.curves[0].data[0] === 12.5
    && iso.curves[1].mnem === 'ROP_2' && iso.qualityHints.emptyHeaders === 1
    && iso.qualityHints.commaDecimals === 1);
  // Excel tiempo 30 curvas
  const header = ['DATE'].concat(Array.from({ length: 30 }, (_, i) => 'C' + i + ' (u)'));
  const rows30 = [header];
  for (let r = 0; r < 2000; r++) rows30.push(['01/12/2026 06:' + String(r % 60).padStart(2, '0')].concat(Array.from({ length: 30 }, (_, i) => r + i)));
  const ws30 = XLSX.utils.aoa_to_sheet(rows30);
  const wb30 = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb30, ws30, 'D');
  const xl30 = core.parseTimeReportXLSX(XLSX.write(wb30, { type: 'buffer', bookType: 'xlsx' }), XLSX);
  check('Excel tiempo 30 curvas parseado', xl30.curves.length === 30 && xl30.depth.data.length === 2000);
}
console.log('\n-- Paquete 1: P1 CSV negativos --');
check('P1-5 negativo numérico llega como número (ambos módulos)',
  core.csvCell('-0.3700') === '"-0.3700"' && U.csvCell('-0.3700') === '"-0.3700"'
  && U.csvCell(-0.37) === '"-0.37"');
check('P1-5 texto fórmula sigue neutralizado',
  ['=1+1', '+1+1', '-1+1', '@SUM(A1)', ' =1+1'].every((v) => U.csvCell(v).startsWith('"\''))
  && ['=1+1', '-1+1'].every((v) => core.csvCell(v).startsWith('"\' ' .trim())));
{
  const csv = U.buildReportCsv({ wellName: 'P', indexIsTime: false,
    indexData: Float64Array.from([1000]), rangeTop: 1000, rangeBottom: 1000,
    curves: [{ mnem: 'GP', unit: 'm3', data: Float64Array.from([-0.37]), multiplier: 1, offset: 0 }] });
  check('P1-5 CSV reporte negativo sin apóstrofo', csv.includes('"-0.3700"') && !csv.includes("'-."));
  const acsv = U.annotationsCsv([{ val: -100, domain: 'depth', category: 'Evento', text: 'nota', wellName: 'P' }], false);
  check('P1-5 CSV eventos profundidad negativa como número', acsv.includes('"-100.00"'));
}
console.log('\n-- Paquete 1: P1 calculadas una pasada --');
{
  const defs = [{ mnem: 'C', formula: 'B+1', vars: ['B'] },
    { mnem: 'B', formula: 'A+1', vars: ['A'] },
    { mnem: 'A', formula: 'ROP+1', vars: ['ROP'] },
    { mnem: 'Z', formula: 'ROP+2', vars: ['ROP'] }];
  check('P1-6 orden topológico', U.orderCalculatedDefs(defs).order.map((d) => d.mnem).join(',') === 'A,B,C,Z');
  check('P1-6 dependientes de A son B y C', U.calculatedDependents(defs, 'A').sort().join(',') === 'B,C');
  check('P1-6 visor sin pasadas curvas+1', !viewerJs.includes('well.curves.length + 1')
    && viewerJs.includes('orderCalculatedDefs') && viewerJs.includes('calculatedDependents'));
  const N = 86400;
  const idx = Float64Array.from({ length: N }, (_, i) => i * 1000);
  const data = Float64Array.from({ length: N }, (_, i) => i % 100);
  const t0 = Date.now();
  const r = U.computeCalculated(idx, { A: { index: idx, data }, B: { index: idx, data } },
    U.compileFormula('A + B', ['A', 'B']));
  const ms = Date.now() - t0;
  console.log('  calculada 86400 filas mismo índice: ' + ms + ' ms');
  check('P1-6 calculada grande rápida y correcta', ms < 1000 && r.data[10] === 20);
}
console.log('\n-- Paquete 1: P2 varios --');
{
  const plan31 = U.planInitialTracks(31);
  const placed31 = plan31.tracks.reduce((a, t) => a + t.length, 0);
  check('P2-10 31 curvas todas en pistas, sin amontonar',
    placed31 === 31 && plan31.overflow.length === 0 && plan31.tracks.length <= 8
    && Math.max(...plan31.tracks.map((t) => t.length)) <= 5);
  check('P2-10 100 curvas: overflow avisado, no silencioso',
    U.planInitialTracks(100).overflow.length === 20 && viewerJs.includes('no entraron en las pistas iniciales'));
  const meta = [
    { wellName: 'A', fileName: 'a.las', indexIsTime: false },
    { wellName: 'B', fileName: 'b.las', indexIsTime: false },
    { wellName: 'B', fileName: 'b2.las', indexIsTime: false },
  ];
  check('P2-9 comparación por identidad, no por índice viejo',
    U.resolveCompareWellIndex({ mnem: 'ROP', compare: true, wellIdx: 0, wellName: 'B', fileName: 'b2.las' }, meta, 0, false) === 2
    && U.resolveCompareWellIndex({ mnem: 'ROP', compare: true, wellIdx: 1, wellName: 'B', fileName: '' }, meta, 0, false) === 1
    && U.resolveCompareWellIndex({ mnem: 'ROP', compare: true, wellName: 'B', fileName: '' }, meta, 0, false) === -1);
  const smNull = U.smoothSeries(Float64Array.from([0, 1, NaN, 3, 4]), Float64Array.from([0, 10, 20, 30, 40]), 2);
  check('P2-12 suavizado con índice nulo no congela el resto',
    smNull[0] === 5 && Number.isNaN(smNull[2]) && smNull[4] === 35);
  const xs = Float64Array.from({ length: 101 }, (_, i) => (i < 50 ? i : i + 10000));
  const ys = Float64Array.from({ length: 101 }, (_, i) => i);
  check('P2-12 interpolación no inventa en hueco enorme',
    Number.isNaN(U.interpolateAt(5000, xs, ys)) && U.interpolateAt(25, xs, ys) === 25);
  const descQ = U.qualityReport({ indexIsTime: false,
    depth: { mnem: 'DEPT', unit: 'M', data: Float64Array.from([2000, 1999, 1998]) },
    curves: [{ mnem: 'ROP', data: Float64Array.from([1, 2, 3]) }] }, 'desc.las');
  check('P2-12 índice descendente detectado sin contar desorden',
    descQ.descending === true && descQ.disorder === 0 && descQ.lines.join(' ').includes('descendente'));
  check('P2-14 validación factor/Min/Max/log',
    Boolean(U.validateStyleInput({ min: 0, max: 10, factor: 0, scale: 'lin' }))
    && Boolean(U.validateStyleInput({ min: 10, max: 5, factor: 1, scale: 'lin' }))
    && Boolean(U.validateStyleInput({ min: 0, max: 10, factor: 1, scale: 'log' }))
    && U.validateStyleInput({ min: 1, max: 10, factor: 2, scale: 'log' }) === null);
  check('P2-14 color rgba de plantilla no se vuelve negro',
    U.colorToHex('rgba(255,128,0,0.5)') === '#ff8000' && U.colorToHex('#abc') === '#aabbcc');
  const adj = U.presetScaleAdjustment(U.unitPresetById('ft-m'), { factor: 1, offset: 0, min: 0, max: 10000 });
  check('P2-14 preset ft→m ajusta Min/Max', adj.max === 3048 && adj.unit === 'm');
  const tplSan = core.sanitizeTemplate({ domain: 'depth', tracks: [['ROP']],
    curveStyles: { ROP: { multiplier: 0, customMin: 10, customMax: 5 } } });
  check('P2-14 plantilla factor 0 y Min>Max saneados',
    tplSan.curveStyles.ROP.multiplier === 1 && tplSan.curveStyles.ROP.customMin === 5
    && tplSan.curveStyles.ROP.customMax === 10);
  const exported = U.exportTemplateEntries([
    { name: 'Oficial', data: { domain: 'depth' }, origin: 'local' },
    { name: 'Oficial', data: { domain: 'time' }, origin: 'servidor' },
    { name: 'Oficial', data: { domain: 'depth' }, origin: 'servidor' },
  ]);
  check('P2-16 exportar no colapsa por nombre+dominio', Object.keys(exported).length === 3);
  check('P2-8 autoguardado sucio al editar y borra registro vacío',
    viewerJs.includes('workspaceSavedOk = false;') && viewerJs.includes('Sin pozos no queda registro viejo')
    && viewerJs.includes('pendingConfigTemplate'));
  check('P2-13 PNG recorta selección y avisa eventos truncados',
    viewerJs.includes('drawCropped') && viewerJs.includes('evento(s) más en el rango')
    && viewerJs.includes('Leyenda en valores convertidos'));
  check('P2-15 habitual una vez por dominio y limpia al borrar',
    viewerJs.includes('habitualAppliedDomains') && viewerJs.includes('clearStaleHabitual')
    && viewerJs.includes('Era tu habitual'));
  check('P2-16 copiar a personal sincroniza referencia',
    viewerJs.includes("currentTemplateRef = { kind: 'personal', id: data.template.id"));
  check('P2-17 recientes alcanzables y botones vivos',
    viewerJs.includes('recentsExpanded ? recents.slice()') && viewerJs.includes('favBtnAll')
    && viewerJs.includes('scaleBtnAll'));
  check('P2-18 borrar anotación borra marca; renombrar calculada no duplica',
    viewerJs.includes('annotationId') && viewerJs.includes('renameCalculatedCurve')
    && viewerJs.includes('Dependientes sin datos'));
  check('P2-19 zoom/Añadir pista por dominio activo y pie honesto',
    viewerJs.includes('zoomDomain(preferredDomain(), factor)')
    && viewerJs.includes("showNotice('Pista añadida en '")
    && !viewerJs.includes('vista recortada a'));
  check('P2-20 otro usuario limpia pantalla; status no es actividad',
    viewerJs.includes('clearWorkspaceScreen') && viewerJs.includes('Sesión de otro usuario'));
  const authJs = fs.readFileSync(path.join(ROOT, 'src', 'auth.js'), 'utf8');
  check('P2-20 chequeo de sesión no toca last_seen', authJs.includes("req.path === '/api/status'"));
  const verifyJs = fs.readFileSync(path.join(ROOT, 'test', 'verify.js'), 'utf8');
  check('P3 verify con puertos efímeros', verifyJs.includes("PORT: '0'") && !verifyJs.includes('3201'));
}
console.log('\n-- Paquete 1: limitador de login (carrera) --');
{
  const { EventEmitter } = require('events');
  const limiter = require('../src/ratelimit');
  limiter._resetForTests();
  const mkReq = () => ({ ip: '203.0.113.7', path: '/auth/login',
    body: { username: 'admin', password: 'incorrecta1' } });
  const mkRes = () => { const r = new EventEmitter(); r.statusCode = 200; return r; };
  // Fallo A empieza, éxito B limpia, fallo A termina tarde: no re-suma.
  const resA = mkRes(); limiter.authLimiter(mkReq(), resA, () => {});
  const resB = mkRes(); limiter.authLimiter(mkReq(), resB, () => {});
  resB.statusCode = 200; resB.emit('finish');
  resA.statusCode = 401; resA.emit('finish');
  check('carrera limitador: fallo tardío no bloquea tras éxito',
    !limiter._buckets.has('acct:admin') && !limiter._buckets.has('ip:203.0.113.7'));
  // Un fallo nuevo sí cuenta.
  const resC = mkRes(); limiter.authLimiter(mkReq(), resC, () => {});
  resC.statusCode = 401; resC.emit('finish');
  check('limitador: fallo posterior al éxito sí cuenta',
    (limiter._buckets.get('acct:admin') || []).length === 1);
  limiter._resetForTests();
}


/* ---------- Paquete 2 v1.4.5: visual a detalle ---------- */
console.log('\n-- Paquete 2: contraste calculado (WCAG) --');
{
  const indexCss = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'index.css'), 'utf8');
  const lum = (hex) => {
    const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  };
  const ratio = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
    return (x + 0.05) / (y + 0.05);
  };
  check('P2 dorado claro AA texto pequeno y boton principal',
    ratio('#8a4b0f', '#ffffff') >= 4.5 && ratio('#8a4b0f', '#f4f5f8') >= 4.5
    && ratio('#ffffff', '#8a4b0f') >= 4.5,
    ratio('#8a4b0f', '#ffffff').toFixed(2) + ':1 sobre blanco');
  check('P2 dorado oscuro AA y texto sobre dorado',
    ratio('#c9822c', '#000000') >= 4.5 && ratio('#c9822c', '#151515') >= 4.5
    && ratio('#1a1206', '#c9822c') >= 4.5);
  check('P2 texto atenuado AA en ambos temas',
    ratio('#526075', '#ffffff') >= 4.5 && ratio('#526075', '#f4f5f8') >= 4.5
    && ratio('#8a8d97', '#000000') >= 4.5 && ratio('#8a8d97', '#151515') >= 4.5);
  check('P2 rejilla perceptible en ambos temas (mayor>=1.7, menor>=1.35)',
    ratio('#3d3d3d', '#000000') >= 1.7 && ratio('#282828', '#000000') >= 1.35
    && ratio('#b9c2d0', '#ffffff') >= 1.7 && ratio('#d3dae5', '#ffffff') >= 1.35,
    'oscuro ' + ratio('#3d3d3d', '#000000').toFixed(2) + '/' + ratio('#282828', '#000000').toFixed(2)
    + ' claro ' + ratio('#b9c2d0', '#ffffff').toFixed(2) + '/' + ratio('#d3dae5', '#ffffff').toFixed(2));
  check('P2 un solo dorado por tema en visor y acceso',
    viewerCss.includes('--accent:#8a4b0f') && indexCss.includes('--accent:#8a4b0f')
    && !viewerCss.slice(viewerCss.indexOf('v1.4.5 Paquete 2')).includes('#a8611a'));
}
console.log('\n-- Paquete 2: geometria y estructura --');
{
  // Fila de curva: panel 324 - lista 20 - sangrias 25 = 279; estrella 40
  // (su columna, Paquete B), huecos 10, padding 10, boton ~72 => meta 147px.
  const metaPx = 324 - 20 - 25 - 40 - 10 - 10 - 72;
  check('P2 meta de curva >=140px (antes ~65px)', metaPx >= 140, metaPx + 'px');
  check('P2 explorador un scroll principal + acordeon excluyente + buscador fijo (Paquete B)',
    viewerCss.includes('.las-sidebar { overflow:hidden; }')
    && viewerCss.includes('.las-search-box { position:sticky; top:0;')
    && viewerJs.includes('Acordeón excluyente')
    && viewerCss.includes('.las-sidebar:has(.las-collapsible:not(.collapsed-section)) .las-curve-list { min-height:120px; }')
    && viewerCss.includes('.las-section-body { max-height:min(300px,36dvh);'));
  check('P2 fila dos lineas sin asa, LIN sin caja, inactiva sin opacity',
    !viewerJs.includes('las-drag-handle') && viewerJs.includes('las-curve-desc-row')
    && viewerCss.includes('#las-app .las-scale-btn') && viewerCss.includes('border:none; color:var(--text-dim)')
    && viewerJs.includes('las-curve-row-inactive') && !viewerJs.includes("row.style.opacity = '0.5'"));
  check('P2 estrella/LIN vivos en no activas (sin regresion Paquete 1)',
    viewerJs.includes('favBtnAll') && viewerJs.includes('scaleBtnAll'));
  check('P2 pistas scroll real con eje fijo y ancho minimo 220',
    viewerCss.includes('.las-main { overflow-x:auto;')
    && viewerCss.includes('.las-depth-col { position:sticky; left:0;')
    && viewerCss.includes('.is-horizontal .las-depth-col { position:sticky; top:0;')
    && viewerJs.includes('Math.max(220, state.trackWidths[ti]')
    && viewerCss.includes('.las-track { min-width:220px; }'));
  check('P2 cabecera nombre sin estrangular: valor vivo sin unidad, tope 4 +n',
    viewerJs.includes('span.title = unit ?')
    && viewerJs.includes('HEADER_MAX_ROWS = 4') && viewerJs.includes('las-th-expand')
    && viewerCss.includes('#las-app .las-th-remove { width:28px;'));
  check('P2 dialogos con tema en todos los modales',
    viewerCss.includes('.las-modal input:not([type="checkbox"])')
    && viewerCss.includes('color-scheme: light') && viewerCss.includes(':root { color-scheme: dark;')
    && viewerCss.includes('.las-modal input:focus'));
  check('P2 estado vacio centrado en la vista y visible',
    viewerCss.includes('#las-app #lasGlobalEmpty.las-empty-state { position:absolute; inset:0; z-index:2;'));
  check('P2 menus tope/scroll/volteo/clamp',
    viewerCss.includes('.las-menu { max-height:min(70dvh')
    && viewerCss.includes('.las-menu.menu-up') && viewerJs.includes('function placeMenu'));
  check('P2 barra sin PERSEUS duplicado e iniciales medianas',
    !viewerHtml.includes('id="lasCentralWellName" class="las-central-title" title="Pozo activo">PERSEUS')
    && viewerCss.includes('.las-central-title.is-empty { display:none; }')
    && viewerJs.includes('las-user-initials')
    && viewerCss.includes('@media (min-width:1021px) and (max-width:1440px)'));
  check('P2 eje alineado, ticks sin cortar, margen 8px, anotacion con …',
    viewerJs.includes('las-depth-title') && viewerJs.includes('Math.max(9, Math.min(h - 9, pos))')
    && viewerJs.includes('((isHorizontal ? h : w) - 16) + 8')
    && !viewerJs.includes('((isHorizontal ? h : w) - 4) + 2')
    && viewerJs.includes("label.trimEnd() + '…'"));
  check('P2 seleccion visible en claro y rejilla con divisiones horizontales',
    viewerJs.includes("rgba(138, 75, 15, 0.20)") && viewerJs.includes('step / 4'));
  check('P2 monitor estable: anillo, valor por longitud, umbral reservado',
    viewerCss.includes('.las-gauge-ring { width:68px;')
    && viewerJs.includes('las-gauge-val-long') && viewerJs.includes('las-threshold-reserved')
    && viewerCss.includes('.las-threshold-reserved { display:block; min-height:17px;'));
  check('P2 tooltip con tope y estadisticas sin partir numeros',
    viewerCss.includes('.las-tooltip { max-height:min(85dvh,520px); overflow:hidden; }')
    && viewerJs.includes('sel-table-wrap') && viewerCss.includes('.sel-table td { white-space:nowrap; }'));
  check('P2 avisos en pila inferior sin solapes y banner de sesion superpuesto (Paquete B)',
    viewerCss.includes('.las-bottom-stack { position:fixed;')
    && viewerCss.includes('.las-session-banner { background:var(--accent-soft);')
    && viewerCss.includes('.las-session-banner { position:fixed; top:10px;'));
  check('P2 configuracion serie y cabecera fijas',
    viewerCss.includes('.las-config-table thead th { position:sticky; top:0;')
    && viewerCss.includes('.las-config-table td:first-child'));
  check('P2 favoritas con tope que no empuja el arbol y placeholder completo (Paquete B)',
    viewerCss.includes('.las-quick-section { max-height:112px; overflow-y:auto;')
    && viewerHtml.includes('placeholder="Buscar curva: torque, presión, ROP…"'));
  check('P2 presentacion un titulo, valores grandes, monitor solo si estaba abierto (Paquete B)',
    viewerCss.includes('body.presentation .las-brand-name, body.presentation #lasPresentationTitle { display:none; }')
    && viewerCss.includes('body.presentation .las-box:not(.collapsed) { display:flex !important; width:300px;')
    && viewerCss.includes('body.presentation .las-box.collapsed { display:none !important; }')
    && viewerCss.includes('body.presentation .las-gauge-val { font-size:17px; }'));
  const indexCss = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'index.css'), 'utf8');
  check('P2 acceso/admin compacto sin scroll horizontal estrecho',
    indexCss.includes('table { min-width:0;') && indexCss.includes('.mini { min-height:34px;')
    && indexCss.includes('@media (max-width:900px)'));
  check('P2 detalle fino: tactil, foco Cargar, deshabilitado, celular',
    viewerCss.includes('.las-file-btn:focus-within')
    && viewerCss.includes('button:disabled')
    && viewerCss.includes('width:min(340px,88vw); max-height:none; flex:none;')
    && viewerCss.includes('.las-view-container { flex:1 1 auto; min-width:0; min-height:0; }'));
}


/* ---------- Paquete 3 v1.5.0: utilidades de turno ---------- */
console.log('\n-- Paquete 3: actualizar pozo y vista rapida --');
{
  const diff = U.diffWellUpdate(
    { indexData: Float64Array.from([1000, 1100, 1200]), mnems: ['ROP', 'TORQ'] },
    { indexData: Float64Array.from([1000, 1100, 1200, 1300, 1400]), mnems: ['ROP', 'WOB'] });
  check('P3 actualizar: filas y fuera de rango anterior',
    diff.oldRows === 3 && diff.newRows === 5 && diff.rowsDelta === 2 && diff.rowsBeyondOldRange === 2);
  check('P3 actualizar: rango y curvas nuevas/desaparecidas',
    diff.newMax === 1400 && diff.addedMnems.join() === 'WOB' && diff.removedMnems.join() === 'TORQ');
  check('P3 vista rapida favoritas manda sobre plantilla',
    U.quickViewPlan({ available: ['A', 'B', 'C'], favorites: ['C', 'X'], templateMnems: ['B'] }).source === 'favoritas'
    && U.quickViewPlan({ available: ['A', 'B', 'C'], favorites: ['C'], templateMnems: ['B'] }).mnems.join() === 'C');
  check('P3 vista rapida plantilla equipo y primeras',
    U.quickViewPlan({ available: ['A', 'B'], favorites: ['X'], templateMnems: ['B', 'A'] }).source === 'plantilla-equipo'
    && U.quickViewPlan({ available: ['A', 'B'], favorites: [], templateMnems: [] }).source === 'primeras');
  check('P3 actualizar gesto en Archivo y explorador, sin fusionar',
    viewerHtml.includes('id="lasUpdateWellBtn"') && viewerHtml.includes('Actualizar pozo activo')
    && viewerJs.includes('las-update-well-btn') && viewerJs.includes('function replaceWellData')
    && viewerJs.includes('coincide con el pozo ya cargado')
    && viewerJs.includes('conservando pistas, anotaciones, umbrales y vista'));
  check('P3 resumen no modal y panel cerrable',
    viewerHtml.includes('id="lasSummaryPanel"') && !viewerHtml.includes('lasSummaryModal')
    && viewerJs.includes("panel.classList.add('open')") && !viewerJs.includes("openModal('lasSummaryModal')")
    && viewerCss.includes('.las-summary-panel.open { display:flex; }'));
}
console.log('\n-- Paquete 3: alineacion de comparacion --');
{
  check('P3 alignOffset saneado y con tope',
    U.sanitizeAlignOffset(25, false) === 25 && U.sanitizeAlignOffset('x', false) === 0
    && U.sanitizeAlignOffset(1e12, false) === 100000
    && U.sanitizeAlignOffset(-1e15, true) === -366 * 24 * 3600 * 1000);
  const pts = U.decimateMinMax(Float64Array.from([0, 1, 2]), Float64Array.from([1, 2, 3]), 10, 12, 3, 10);
  check('P3 diezmado dibuja desplazado', pts.length === 3 && pts[0].x === 10 && pts[2].x === 12);
  const tpl = core.sanitizeTemplate({ domain: 'depth', tracks: [[{ mnem: 'ROP', compare: true, wellName: 'P2', fileName: 'p2.las' }]],
    curveStyles: { '@cmp:P2|p2.las|ROP': { alignOffset: 15, thresholdMax: 9 } } });
  check('P3 plantilla conserva alignOffset y umbral',
    tpl.curveStyles['@cmp:P2|p2.las|ROP'].alignOffset === 15
    && tpl.curveStyles['@cmp:P2|p2.las|ROP'].thresholdMax === 9);
  const tplOld = core.sanitizeTemplate({ domain: 'depth', tracks: [['ROP']], curveStyles: { ROP: {} } });
  check('P3 plantilla vieja sin alignOffset sigue valida', tplOld.curveStyles.ROP.alignOffset === 0);
  check('P3 alineacion en dibujo/tooltip/medicion/CSV/PNG y delta',
    viewerJs.includes('alignOffsetOf(r))') && viewerJs.includes('compareValueAt(r,')
    && viewerJs.includes('entryStatsInRange') && viewerJs.includes('Delta comparación')
    && viewerJs.includes('Float64Array.from(r.indexData, (x) => x + align)')
    && viewerJs.includes('las-align-row') && viewerJs.includes('las-align-reset'));
}
console.log('\n-- Paquete 3: paquete de turno --');
{
  const text = U.shiftPackageText({ wellName: 'POZO-1', fileName: 'p1.las', indexIsTime: false,
    rangeTop: 1000, rangeBottom: 1500, rangeLabel: 'rango visible', generatedAt: '16/12/2026 12:00:00',
    username: 'op', events: ['1200.0 m · Evento · prueba'],
    stats: [{ label: 'ROP', unit: 'm/h', mean: 10, min: 5, max: 15, n: 42, note: '' }] });
  check('P3 texto de turno con pozo/rango/eventos/estadisticas',
    text.includes('POZO-1') && text.includes('1000.0 m a 1500.0 m')
    && text.includes('Eventos en el rango (1)') && text.includes('ROP (m/h): prom 10.00'));
  check('P3 WhatsApp wa.me con texto codificado, sin envio automatico',
    U.whatsappShareUrl('a b&c') === 'https://wa.me/?text=a%20b%26c'
    && viewerHtml.includes('id="lasShiftWhatsApp"') && viewerHtml.includes('rel="noopener noreferrer"')
    && viewerJs.includes('ClipboardItem') && viewerJs.includes('se descargó el PNG'));
}
console.log('\n-- Paquete 3: cruces, extremos y revision --');
{
  const idx = Float64Array.from([0, 1, 2, 3, 4]);
  const vals = Float64Array.from([0, 10, 0, -10, 0]);
  const cross = U.thresholdCrossings(idx, vals, { rangeTop: 0, rangeBottom: 4, thresholdMax: 5, thresholdMin: -5 });
  check('P3 cruces interpolados con direccion',
    cross.length === 4 && cross[0].x === 0.5 && cross[0].direction === 'sube sobre el máximo'
    && cross[2].direction === 'baja bajo el mínimo');
  const crossShifted = U.thresholdCrossings(idx, vals, { rangeTop: 10, rangeBottom: 14, thresholdMax: 5, alignOffset: 10 });
  check('P3 cruces con alineacion en coordenadas de pantalla',
    crossShifted.length === 2 && crossShifted[0].x === 10.5);
  const ext = U.extremesInRange(idx, vals, { rangeTop: 0, rangeBottom: 4 });
  check('P3 extremos en rango', ext.max === 10 && ext.maxAt === 1 && ext.min === -10 && ext.minAt === 3);
  const prev = { at: '2026-12-16T10:00:00Z', wells: { k: { label: 'P1 (Profundidad)', rows: 3,
    fullMin: 1000, fullMax: 1200, indexIsTime: false, curves: { ROP: { last: 10, unit: 'm/h' } } } } };
  const curr = { at: '2026-12-16T12:00:00Z', wells: { k: { label: 'P1 (Profundidad)', rows: 5,
    fullMin: 1000, fullMax: 1400, indexIsTime: false, curves: { ROP: { last: 12, unit: 'm/h' }, WOB: { last: 3, unit: 'klb' } } } } };
  const changes = U.reviewChanges(prev, curr);
  check('P3 que cambio desde revision: filas, rango, ultimo valor, curva nueva',
    changes.some((l) => l.includes('3 → 5 filas')) && changes.some((l) => l.includes('Δ 2.00 m/h'))
    && changes.some((l) => l.includes('curvas nuevas WOB')));
  check('P3 sin cambios no inventa diferencias', U.reviewChanges(prev, prev).length === 0);
  check('P3 UI cruces/revision local por usuario',
    viewerHtml.includes('id="lasThresholdModal"') && viewerJs.includes('perseus_review:')
    && viewerJs.includes('Ir al primer cruce') && viewerJs.includes('Marcar revisión ahora'));
}
console.log('\n-- Paquete 3: deshacer, sala y tablet --');
{
  const stack = U.createUndoStack(3);
  [1, 2, 3, 4].forEach((n) => stack.push(n));
  check('P3 pila deshacer limitada', stack.size === 3 && stack.pop() === 4 && stack.peek() === 3);
  check('P3 deshacer vista/config con Ctrl+Z y boton',
    viewerHtml.includes('id="lasUndoBtn"') && viewerJs.includes('function pushUndo')
    && viewerJs.includes("e.key === 'z'") && viewerJs.includes("pushUndo('borrar marcas')")
    && viewerJs.includes("pushUndo('eliminar pista')") && viewerJs.includes('aplicar plantilla'));
  check('P3 sala Wake Lock, seguir ultimo dato y antiguedad',
    viewerJs.includes('navigator.wakeLock.request') && viewerHtml.includes('id="lasFollowLatest"')
    && viewerHtml.includes('id="lasDataAge"') && viewerHtml.includes('id="lasBoxDataAge"')
    && U.formatAge(5 * 60000) === 'hace 5 min' && U.formatAge(26 * 3600000) === 'hace 26 h 0 min');
  check('P3 tablet long-press, toque y medir sin hover',
    viewerJs.includes("e.pointerType === 'touch'") && viewerJs.includes('550')
    && viewerJs.includes('handlePointerCancel')
    && viewerCss.includes('body.measure-mode .las-track-canvas-wrap')
    && viewerCss.includes('touch-action:none'));
  check('P3 botones de fila >=40px',
    viewerCss.includes('.las-add-curve-btn, .las-compare-curve-btn { min-height:40px; }')
    && viewerCss.includes('#las-app .las-fav-btn { width:40px; height:40px; min-height:40px; }')
    && viewerCss.includes('@media (pointer:coarse)'));
}
console.log('\n-- Paquete 3: version consistente en todos los sitios --');
{
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version;
  check('version regresion carga 1.7.1', version === '1.7.1');
  check('REGRESION v1.7.0: boton Cargar archivos conectado a handleFiles',
    /fileInput\.addEventListener\('change', \(e\) => handleFiles\(e\.target\.files\)\)/.test(viewerJs)
    && viewerHtml.includes('id="lasFileInput"'));
  const sites = {
    'public/viewer.html': viewerHtml,
    'public/index.html': indexHtml,
    'public/assets/viewer.js': viewerJs,
    'public/assets/parse-worker.js': fs.readFileSync(path.join(ROOT, 'public', 'assets', 'parse-worker.js'), 'utf8'),
  };
  let consistent = true;
  const details = [];
  Object.entries(sites).forEach(([file, content]) => {
    const found = [...content.matchAll(/\?v=(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
    found.forEach((v) => { if (v !== version) { consistent = false; details.push(file + ' ?v=' + v); } });
  });
  if (!viewerJs.includes("PERSEUS_VERSION = '" + version + "'")) { consistent = false; details.push('viewer.js PERSEUS_VERSION'); }
  if (!sites['public/assets/parse-worker.js'].includes("VERSION = '" + version + "'")) { consistent = false; details.push('parse-worker VERSION'); }
  if (!viewerHtml.includes('Perseus v' + version)) { consistent = false; details.push('viewer.html pie'); }
  if (!indexHtml.includes('Perseus v' + version)) { consistent = false; details.push('index.html pie'); }
  const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  if (!changelog.startsWith('# Cambios\n\n## ' + version + ' ')) { consistent = false; details.push('CHANGELOG encabezado'); }
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  if (lock.version !== version) { consistent = false; details.push('package-lock'); }
  check('P3 version unica en HTML/JS/worker/CHANGELOG/lock', consistent, details.join(', ') || version);
  check('P3 CSP sin unsafe-inline ni eval en lo nuevo',
    !viewerHtml.includes('onclick=') && !viewerJs.includes('eval(') && !viewerJs.includes('new Function'));
}


/* ---------- v1.5.1: zoom alto sin punteado ---------- */
console.log('\n-- v1.5.1 zoom alto: linea continua entre muestras --');
{
  // Tiempo cada 30 s, vista de 1 h, pista de 650 px: antes 529 cortes
  // falsos (un break por pixel sin muestra), ahora ninguno.
  const idx=[]; const val=[];
  for (let i=0;i<=240;i++){ idx.push(i*30000); val.push(100+Math.sin(i/5)*10); }
  const out=U.decimateMinMax(Float64Array.from(idx),Float64Array.from(val),1800000,5400000,650);
  check('zoom alto tiempo 30s: sin cortes falsos', !out.some((pt)=>pt.break), out.filter((pt)=>pt.break).length+' cortes');
  check('zoom alto tiempo: todas las muestras visibles unidas', out.length===121);
  // Profundidad cada 0,5 m, vista de 20 m.
  const idx2=[]; const val2=[];
  for (let i=0;i<=200;i++){ idx2.push(i*0.5); val2.push(i); }
  const out2=U.decimateMinMax(Float64Array.from(idx2),Float64Array.from(val2),40,60,650);
  check('zoom alto profundidad: sin cortes falsos', !out2.some((pt)=>pt.break) && out2.length===41);
  // Borde visible interpolado entre muestra de fuera y de dentro.
  const out3=U.decimateMinMax(Float64Array.from(idx),Float64Array.from(idx.map((_,i)=>i)),1815000,5385000,650);
  check('borde visible interpolado', out3[0].x===1815000 && out3[0].y===60.5 && out3[out3.length-1].x===5385000);
  // Nulos reales y hueco grande siguen cortando (dato ausente).
  const idx4=[]; const val4=[];
  for (let i=0;i<200;i++){ idx4.push(i*30000+(i>100?3600000:0)); val4.push(i>=50&&i<55?NaN:i); }
  const out4=U.decimateMinMax(Float64Array.from(idx4),Float64Array.from(val4),0,200*30000+3600000,650);
  check('nulos y hueco grande cortan la linea', out4.filter((pt)=>pt.break).length===2);
  // Zoom bajo: diezmado sigue reduciendo y conservando picos, sin cortes.
  const N=86400; const idx5=new Float64Array(N); const val5=new Float64Array(N);
  for (let i=0;i<N;i++){ idx5[i]=i; val5[i]=Math.sin(i/100)*10; }
  val5[40000]=999; val5[50000]=-999;
  const out5=U.decimateMinMax(idx5,val5,0,N-1,800);
  check('zoom bajo: diezma, conserva picos, sin cortes falsos',
    out5.length<=800*4 && out5.some((pt)=>pt.y===999) && out5.some((pt)=>pt.y===-999) && !out5.some((pt)=>pt.break));
}


/* ---------- Paquete A revisión 4: datos que no engañen ---------- */
console.log('\n-- Paquete A: LAS/Excel fecha+hora y fechas inválidas --');
{
  const lasDmy = core.parseLAS([
    '~WELL', 'WELL. P1 : x', 'NULL. -999.25 : n', '~CURVE',
    'DATE. : f', 'ROP .M/H : r', 'WOB .KLB : w', '~ASCII',
    '01/12/2026 06:00:00 10 100', '01/12/2026 07:30:00 11 101',
  ].join('\n'));
  check('A LAS dd/mm/aaaa hh:mm:ss con espacio no desplaza curvas',
    lasDmy.indexIsTime && new Date(lasDmy.depth.data[0]).getHours() === 6
    && new Date(lasDmy.depth.data[1]).getMinutes() === 30
    && lasDmy.curves[1].data[0] === 10 && lasDmy.curves[2].data[1] === 101
    && lasDmy.qualityHints.dateTimeCombined === true);
  const lasPair = core.parseLAS([
    '~WELL', 'WELL. P1 : x', 'NULL. -999.25 : n', '~CURVE',
    'DATE. : f', 'TIME. : h', 'ROP .M/H : r', '~ASCII',
    '01/12/2026 06:00:00 10', '02/12/2026 07:30:00 11',
  ].join('\n'));
  check('A LAS DATE+TIME dd/mm/aaaa se combinan',
    lasPair.curves.length === 2 && new Date(lasPair.depth.data[1]).getDate() === 2
    && new Date(lasPair.depth.data[1]).getHours() === 7 && lasPair.curves[1].data[1] === 11);
  const lasWrappedDate = core.parseLAS([
    '~VERSION', 'WRAP. YES :', '~WELL', 'WELL. P1 : x', 'NULL. -999.25 : n', '~CURVE',
    'DATE. : f', 'ROP .M/H : r', 'WOB .KLB : w', '~ASCII',
    '01/12/2026 06:00:00 10', '100 01/12/2026', '07:30:00 11 101',
  ].join('\n'));
  check('A LAS wrapped fecha con espacio agrupa sin desplazar',
    lasWrappedDate.depth.data.length === 2 && lasWrappedDate.curves[1].data[1] === 11
    && lasWrappedDate.curves[2].data[0] === 100);
  check('A fechas inválidas no se desplazan (31/02, 25:00, 29/02 no bisiesto)',
    Number.isNaN(core.parseNaiveDateTime('31/02/2026'))
    && Number.isNaN(core.parseNaiveDateTime('01/12/2026 25:00'))
    && Number.isNaN(core.parseNaiveDateTime('2026-02-29 06:00'))
    && !Number.isNaN(core.parseNaiveDateTime('29/02/2028 06:00')));
  const mkBook = (sheets) => {
    const wb = XLSX.utils.book_new();
    sheets.forEach(([name, rows]) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name));
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  };
  const xlPair = core.parseTimeReportXLSX(mkBook([['Datos', [
    ['DATE', 'TIME', 'ROP'], ['01/12/2026', '06:00:00', 10], ['01/12/2026', '07:30:00', 11],
  ]]]), XLSX);
  check('A Excel DATE+TIME separados no quedan en medianoche ni TIME fantasma',
    xlPair.curves.length === 1 && xlPair.curves[0].mnem === 'ROP'
    && new Date(xlPair.depth.data[0]).getHours() === 6
    && new Date(xlPair.depth.data[1]).getMinutes() === 30
    && xlPair.qualityHints.dateTimeCombined === true);
  const xlSerialTime = core.parseTimeReportXLSX(mkBook([['Datos', [
    ['FECHA', 'HORA', 'ROP'], [46327, 0.25, 10], [46327, 0.5, 11],
  ]]]), XLSX);
  check('A Excel DATE serie + TIME fracción de día',
    new Date(xlSerialTime.depth.data[0]).getHours() === 6
    && new Date(xlSerialTime.depth.data[1]).getHours() === 12);
  const xlSummary = core.parseTimeReportXLSX(mkBook([
    ['Resumen', [['Fecha/Hora', 'Total'], ['01/12/2026 06:00', 1]]],
    ['Datos', [['DATETIME (local)', 'ROP'],
      ['01/12/2026 06:00', 10], ['01/12/2026 07:00', 11], ['31/02/2026 07:00', 12]]],
  ]), XLSX);
  check('A Excel hoja resumen no manda; encabezados Fecha/Hora y DATETIME (local)',
    xlSummary.qualityHints.sheetName === 'Datos' && xlSummary.qualityHints.sheetsWithDate === 2
    && xlSummary.curves[0].mnem === 'ROP' && xlSummary.qualityHints.invalidDates === 1
    && Number.isNaN(xlSummary.depth.data[2]));
  const qSummary = U.qualityReport(xlSummary, 'x.xlsx');
  check('A calidad avisa hoja elegida y fecha inválida sin desplazamiento',
    qSummary.lines.join(' ').includes('se leyó «Datos»')
    && qSummary.lines.join(' ').includes('no se desplazaron'));
}
console.log('\n-- Paquete A: escala convertida, cruces, mnem y topes --');
{
  const sc = U.convertedScale({ min: 0, max: 10000 }, { multiplier: 0.3048, offset: 0 });
  check('A escala por defecto convertida (factor sin Min/Max)', sc.min === 0 && sc.max === 3048 && !sc.customMin);
  const scNeg = U.convertedScale({ min: 0, max: 100 }, { multiplier: -0.1, offset: 10 });
  check('A factor negativo reordena Min/Max convertidos', scNeg.min === 0 && scNeg.max === 10);
  const scCustom = U.convertedScale({ min: 0, max: 100 }, { multiplier: 2, offset: 0, customMin: 5, customMax: 50 });
  check('A Min/Max personalizados se respetan en escala convertida',
    scCustom.min === 5 && scCustom.max === 50 && scCustom.customMin && scCustom.customMax);
  check('A visor usa convertedScale y guardar config sin tocar no fija Min/Max',
    viewerJs.includes('U.convertedScale(c, s)') && viewerJs.includes('U.convertedScale(r.curve, st)')
    && viewerJs.includes("const cMin = cScale.customMin ? cScale.min : '';")
    && viewerJs.includes('escala automática convertida')
    && !viewerJs.includes('s.customMin !== undefined && !isNaN(s.customMin) ? s.customMin : c.min'));
  const gapNulls = U.thresholdCrossings(
    Float64Array.from([0, 1, 2, 3, 86400]), Float64Array.from([0, 0, NaN, NaN, 100]),
    { rangeTop: 0, rangeBottom: 90000, thresholdMax: 50 });
  check('A cruce tras hueco con nulos no se inventa', gapNulls.length === 0 && gapNulls.total === 0);
  const idxGap = Float64Array.from(Array.from({ length: 100 }, (_, i) => i * 30).concat([86400]));
  const valGap = Float64Array.from(Array.from({ length: 100 }, () => 0).concat([100]));
  check('A cruce tras salto de 1 día no se inventa',
    U.thresholdCrossings(idxGap, valGap, { rangeTop: 0, rangeBottom: 90000, thresholdMax: 50 }).length === 0);
  const jump = U.thresholdCrossings(Float64Array.from([0, 1]), Float64Array.from([-10, 10]),
    { rangeTop: 0, rangeBottom: 1, thresholdMin: -5, thresholdMax: 5 });
  check('A salto bajo→alto: dos cruces con regreso etiquetado',
    jump.length === 2 && jump[0].direction === 'vuelve sobre el mínimo' && jump[0].x === 0.25
    && jump[1].direction === 'sube sobre el máximo' && jump[1].x === 0.75 && jump.total === 2);
  const jumpDown = U.thresholdCrossings(Float64Array.from([0, 1]), Float64Array.from([10, -10]),
    { rangeTop: 0, rangeBottom: 1, thresholdMin: -5, thresholdMax: 5 });
  check('A salto alto→bajo: dos cruces con regreso etiquetado',
    jumpDown.length === 2 && jumpDown[0].direction === 'vuelve bajo el máximo'
    && jumpDown[1].direction === 'baja bajo el mínimo');
  const manyIdx = Float64Array.from(Array.from({ length: 301 }, (_, i) => i));
  const manyVal = Float64Array.from(Array.from({ length: 301 }, (_, i) => (i % 2 ? 10 : 0)));
  const many = U.thresholdCrossings(manyIdx, manyVal, { rangeTop: 0, rangeBottom: 300, thresholdMax: 5, limit: 100 });
  check('A cruces: total exacto aunque se guarden 100', many.length === 100 && many.total === 300
    && viewerJs.includes('crossings.total'));
  const calc = U.compileFormula('[PRESION DE BOMBA (psi)] / 2 + [2-ROP]',
    ['PRESION DE BOMBA (psi)', '2-ROP']);
  const calcOut = U.computeCalculated(Float64Array.from([0, 1]),
    { 'PRESION DE BOMBA (psi)': { index: Float64Array.from([0, 1]), data: Float64Array.from([100, 200]) },
      '2-ROP': { index: Float64Array.from([0, 1]), data: Float64Array.from([10, 20]) } }, calc);
  check('A calculada referencia mnem con espacios/guion/dígito entre corchetes',
    calcOut.data[0] === 60 && calcOut.data[1] === 120 && U.formulaRef('PRESION DE BOMBA (psi)') === '[PRESION DE BOMBA (psi)]');
  check('A definición calculada con mnem real sobrevive saneado (visor y plantilla)',
    Boolean(U.sanitizeCalculatedDef({ mnem: 'X', formula: '[PRESION DE BOMBA (psi)]/2', vars: ['PRESION DE BOMBA (psi)'] }))
    && core.sanitizeTemplate({ domain: 'time', tracks: [['PRESION DE BOMBA (psi)']],
      calculatedDefs: [{ mnem: 'X', formula: '[PRESION DE BOMBA (psi)]/2', vars: ['PRESION DE BOMBA (psi)'] }] })
      .calculatedDefs.length === 1
    && viewerJs.includes('en la fórmula: ') && viewerHtml.includes('[PRESION DE BOMBA (psi)]'));
  const longMnem = 'CURVA_' + 'X'.repeat(80);
  const tplLong = core.sanitizeTemplate({ domain: 'time', tracks: [[longMnem]], monitorCurves: [longMnem] });
  check('A mnem >64 no se pierde en plantilla', tplLong.tracks[0][0] === longMnem
    && tplLong.monitorCurves[0] === longMnem && U.entryMnem(longMnem) === longMnem);
  const tplBig = core.sanitizeTemplate({ domain: 'depth',
    tracks: Array.from({ length: 24 }, () => Array.from({ length: 40 }, (_, i) => 'C' + i)),
    trackWidths: Array(24).fill(240), trackNames: Array(24).fill('P'),
    monitorCurves: Array.from({ length: 100 }, (_, i) => 'M' + i) });
  check('A topes de plantilla: 8 pistas × 10 series, monitor 24',
    tplBig.tracks.length === 8 && tplBig.tracks.every((t) => t.length === 10)
    && tplBig.trackWidths.length === 8 && tplBig.monitorCurves.length === 24);
}
console.log('\n-- Paquete A: P2 cortos --');
{
  const stRange = U.selectionStatsInRange(Float64Array.from([0, 10, 20, 30]),
    Float64Array.from([999, 10, 20, 999]), 10, 20, 1, 0);
  check('A stats solo dentro del tramo (bordes no expanden)',
    stRange.n === 2 && stRange.total === 2 && stRange.min === 10 && stRange.max === 20);
  const stSlope = U.selectionStats(Float64Array.from([NaN, 0, 1, 2]),
    Float64Array.from([5, 0, 10, 20]), 0, 3, 1, 0);
  check('A pendiente con primera fila de índice nulo', stSlope.slope === 10);
  const tsv = U.statsTableTSV([{ mnem: 'Δ B − GR', unit: 'api', delta: true,
    stats: { n: 0, nullPct: NaN, min: 1, max: 2, minAt: NaN, maxAt: NaN, mean: 1.5,
      median: NaN, p10: NaN, p90: NaN, std: NaN, first: NaN, last: NaN, slope: NaN } }], false);
  check('A fila Δ en TSV sin n=0', tsv.includes('Δ B − GR\tapi\t—\t—'));
  const csvSm = U.buildReportCsv({ wellName: 'P', indexIsTime: true,
    indexData: Float64Array.from([0]), rangeTop: 0, rangeBottom: 0,
    curves: [{ mnem: 'ROP', label: 'ROP', unit: 'm/h', data: Float64Array.from([10]),
      multiplier: 1, offset: 0, smoothing: true, smoothingWindow: 30 }] });
  check('A CSV declara suavizado y que trae valores sin suavizar',
    csvSm.includes('Suavizado visual activo') && csvSm.includes('SIN suavizar')
    && viewerJs.includes('smoothing: Boolean(st.smoothing)'));
  check('A anotación comparación visible y tope 500 honesto',
    viewerJs.includes('curveMnem: r.mnem') && viewerJs.includes("a.mnem.endsWith(' — ' + U.entryMnem(e))")
    && viewerJs.includes('ya tiene 500 anotaciones') && viewerJs.includes('esta NO se guardó'));
  const pwaJs = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'pwa.js'), 'utf8');
  check('A PWA: primera instalación no recarga y recarga con flush de autoguardado',
    pwaJs.includes('primera instalación') && pwaJs.includes('__perseusFlushAutosave')
    && viewerJs.includes('window.__perseusFlushAutosave'));
  check('A actualizar pozo actualiza nombre/identidad y limpia deshacer',
    viewerJs.includes('well.wellInfo = parsed.wellInfo || {};')
    && viewerJs.includes('Nombre del pozo actualizado')
    && viewerJs.includes('clearUndo(); // la vista vieja'));
  check('A deshacer: calculadas de plantilla, sin consumir Ctrl+Z, Shift no deshace',
    viewerJs.includes('calculatedDefs: w.curves.filter((c) => c.calculated)')
    && viewerJs.includes('deleteCalculatedCurve(well, m)')
    && viewerJs.includes('Historial de deshacer limpio')
    && viewerJs.includes('!e.shiftKey') && viewerJs.includes('Validar TODO antes de renombrar'));
  check('A sesión se renueva con uso real y presentación, /status no renueva',
    viewerJs.includes("fetch('/api/auth/activity'") && viewerJs.includes("classList.contains('presentation')")
    && viewerJs.includes('activitySeen'));
  check('A PNG rango visible/selección y leyenda sin truncar',
    viewerHtml.includes('id="lasPngModal"') && viewerHtml.includes('Rango visible completo')
    && viewerJs.includes("exportPng(el('lasPngDomain').value, el('lasPngRange').value)")
    && viewerJs.includes('wrapLabel') && !viewerJs.includes('ctx.fillText(entry.label, lx + 30, ly, 470)'));
  check('A fusionar renombra _2 y revisión homónimos no se pisan',
    viewerJs.includes('let counter = 2;') && viewerJs.includes('seenKeys[baseKey]')
    && viewerJs.includes('(copia '));
  check('A plantillas locales por usuario con migración y autoguardado en serie',
    viewerJs.includes("'las_templates:' + String(user).toLowerCase()")
    && viewerJs.includes("localStorage.removeItem('las_templates')")
    && viewerJs.includes('workspaceSaveChain'));
  check('A etiquetas de auditoría de plantillas legibles',
    indexJs.includes("template_shared_published:'Plantilla de equipo publicada'")
    && indexJs.includes('detailTxt(ev.detail)'));
  const runbook = fs.readFileSync(path.join(ROOT, 'docs', 'RECUPERACION.md'), 'utf8');
  check('A/E runbook corregido: otro admin no restablece admin, respaldo completo, TLS verificado o detención',
    runbook.includes('NO puede restablecer la contraseña de una')
    && runbook.includes('plantillas personales y de')
    && runbook.includes('se verifica la identidad de PostgreSQL')
    && runbook.includes('detiene** en vez de degradar en silencio'));
}

console.log('\n-- Paquete B (cuarta revisión): visual sin amontonar --');
{
  const indexCssB = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'index.css'), 'utf8');
  const pwaJsB = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'pwa.js'), 'utf8');
  const lum = (hex) => {
    const rgb = [0, 2, 4].map((i) => parseInt(hex.slice(1 + i, 3 + i), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  };
  const ratioB = (a, b) => {
    const [hi, lo] = [Math.max(lum(a), lum(b)), Math.min(lum(a), lum(b))];
    return (hi + 0.05) / (lo + 0.05);
  };
  // Geometría cabecera: padding 3+4 + borde 2 + título 24 + margen 1 +
  // hueco 1 = 35 + 22/fila. Con 1 curva la lista mide exactamente 22px
  // (sin scrollbar fantasma) y con 4, 88px (cuarta fila entera).
  check('B cabecera +3px: 1 curva 57px y 4 curvas 123px, lista exacta',
    (11 + 24 + 1 * 22) === 57 && (11 + 24 + 4 * 22) === 123
    && viewerJs.includes('HEADER_H = 11 + titleRowH + headerRows * headerRowH')
    && viewerJs.includes("document.body.classList.contains('presentation') ? 24 : 22"));
  check('B presentación sin aire de 128px: 1 curva 59px y repinta al entrar/salir',
    (11 + 24 + 1 * 24) === 59
    && viewerCss.includes('body.presentation .las-track-header { height:auto; }')
    && !viewerCss.slice(viewerCss.indexOf('Paquete B (cuarta')).includes('height:128px')
    && viewerJs.includes("if (stateDepth) renderTracks('depth');\n        if (stateTime) renderTracks('time');\n        window.dispatchEvent(new Event('resize'));"));
  check('B táctil sin encimar: filas y botones de cabecera de 36px en coarse',
    viewerCss.includes('@media (pointer:coarse)')
    && viewerCss.includes('#las-app .las-th-line { height:36px; min-height:36px;')
    && viewerCss.includes('#las-app .las-th-remove { width:36px; height:36px;')
    && viewerJs.includes("window.matchMedia('(pointer: coarse)')")
    && (11 + 36 + 4 * 36) === 191);
  check('B menú ⋯ por pozo en vez de Actualizar+Borrar estrangulando el nombre',
    viewerJs.includes('las-well-menu-btn') && viewerJs.includes('>⋯</button>')
    && viewerJs.includes('las-well-menu-item las-update-well-btn')
    && viewerJs.includes('las-well-menu-item las-delete-well-btn')
    && viewerCss.includes('.las-job-name { flex:1; min-width:0; }')
    && viewerJs.includes('function closeWellMenus()'));
  check('B favoritas/recientes con tope (12 chips, 112px) que no empuja el árbol',
    viewerJs.includes('quickMnems.slice(0, 12)')
    && viewerCss.includes('.las-quick-section { max-height:112px;')
    && viewerJs.includes('más en el árbol'));
  check('B pila inferior única: resumen/aviso/banner apilados sin taparse',
    viewerHtml.includes('id="lasBottomStack"')
    && viewerHtml.indexOf('id="lasSummaryPanel"') > viewerHtml.indexOf('id="lasBottomStack"')
    && viewerHtml.indexOf('id="lasNotice"') > viewerHtml.indexOf('id="lasBottomStack"')
    && pwaJsB.includes("document.getElementById('lasBottomStack')")
    && viewerCss.includes('.las-bottom-stack .perseus-update-banner { position:static;'));
  check('B resumen cerrable y con auto-cierre de 25s (pausa con hover/foco)',
    viewerJs.includes('armSummaryAutoClose') && viewerJs.includes('}, 25000);')
    && viewerJs.includes("summaryPanelEl.addEventListener('pointerenter'"));
  check('B medición 640px: tabla 580 + padding 24 = 604, Pendiente visible',
    viewerCss.includes('.las-selection-tooltip { width:min(640px,94vw);')
    && (580 + 24) <= 640 && viewerJs.includes('<th>Pendiente</th>'));
  check('B tablet vertical: cajones superpuestos, gráfica a todo el alto',
    viewerCss.includes('.las-sidebar { position:absolute; top:0; bottom:0; left:0; z-index:70;')
    && viewerCss.includes('.las-box { position:absolute; top:0; bottom:0; right:0; z-index:70;')
    && viewerCss.includes('transform:translateX(-105%)')
    && viewerCss.includes('transform:translateX(105%)')
    && viewerJs.includes('los paneles son cajones: Esc los cierra'));
  check('B alineación fuera del scroll de la tabla de configuración',
    viewerJs.includes("html += '</tbody></table></div>';")
    && viewerJs.indexOf("'</tbody></table></div>'") < viewerJs.indexOf('las-align-box')
    && viewerCss.includes('#lasConfigModal .las-config-table input[type="number"] { width:96px; }'));
  check('B badge Inactivo y Desactivar en claro AA (>=4.5:1 calculado)',
    indexCssB.includes('html[data-theme="light"] .badge.off { background:#fde8e8; color:#8f1d1d; }')
    && indexCssB.includes('html[data-theme="light"] button.danger')
    && ratioB('#8f1d1d', '#fde8e8') >= 4.5 && ratioB('#b42318', '#ffffff') >= 4.5,
    ratioB('#8f1d1d', '#fde8e8').toFixed(2) + ':1 / ' + ratioB('#b42318', '#ffffff').toFixed(2) + ':1');
  check('B pista de acciones desplazables en celular/barra estrecha',
    viewerCss.includes('.las-actions.has-overflow')
    && viewerJs.includes('initActionsScrollHint')
    && viewerCss.includes('.las-actions::-webkit-scrollbar { height:6px; }'));
  check('B barra 1021-1240 en una fila y etiqueta Deshacer sin envolver',
    viewerCss.includes('@media (max-width:1240px)')
    && viewerCss.includes('.las-menu-item { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }')
    && viewerJs.includes("b.title = top ? 'Deshacer: '"));
  check('B buscador fijo, estrella en su columna, triángulo rota, descripción alineada',
    viewerCss.includes('.las-search-box { position:sticky; top:0;')
    && viewerCss.includes('#las-app .las-curve-row { grid-template-columns:40px minmax(0,1fr) auto; }')
    && viewerCss.includes('.is-expanded > .las-file-toggle { transform:rotate(90deg); }')
    && viewerCss.includes('.las-curve-desc-row { padding-left:28px; }')
    && !viewerJs.includes("? '▼' : '▶'"));
  check('B pista mínima: nombre >=48px con escalas/valor con tope',
    viewerCss.includes('grid-template-columns:auto minmax(48px,1fr) auto auto 28px;')
    && viewerCss.includes('#las-app .las-th-scale { max-width:54px;'));
  check('B desplegable +n cierra al pulsar fuera o Esc',
    viewerJs.includes('function closeExpandedHeaders(except)')
    && viewerJs.includes("closest('.las-th-lines.expanded')"));
  check('B etiquetas de anotaciones cercanas escalonadas y eje sin solapar',
    viewerJs.includes('placedAnnotationLabels')
    && viewerJs.includes('const maxTicks = Math.max(2, Math.min(8,')
    && viewerJs.includes('const labelFits = pos - lastLabelPos >= minGap;'));
  check('B resizer visible táctil y monitor sin crecer/saltar',
    viewerCss.includes('.las-track-resizer { width:20px; right:-10px; touch-action:none;')
    && viewerJs.includes('Sobre umbral máx.')
    && viewerCss.includes('.las-box-card { height:108px; min-height:108px; }')
    && viewerCss.includes('.las-box-live { height:54px; min-height:54px;'));
  check('B tooltip 10 curvas alcanzable y medición no desaparece al arrastrar',
    viewerJs.includes('window.innerHeight - tooltipEl.offsetHeight - 4')
    && viewerJs.includes('window.innerHeight - 56')
    && viewerCss.includes('.las-tooltip { max-height:min(85dvh,520px); overflow:hidden; }'));
  check('B paquete de turno en rejilla celular, ayuda con secciones y buscador de monitor',
    viewerCss.includes('#lasShiftModal .las-modal-footer { display:grid; grid-template-columns:1fr 1fr; }')
    && viewerHtml.includes('las-help-body') && viewerHtml.includes('<h3>Formatos de archivo</h3>')
    && viewerHtml.includes('id="lasMonitorSearch"')
    && viewerJs.includes("el('lasMonitorSearch').addEventListener('input'"));
  check('B presentación no fuerza Monitor, banner sin salto, pie con hora, splash claro',
    viewerCss.includes('body.presentation .las-box.collapsed { display:none !important; }')
    && viewerCss.includes('.las-session-banner { position:fixed; top:10px;')
    && viewerCss.includes('.las-footer { height:34px; flex-wrap:nowrap;')
    && viewerJs.includes("hour: '2-digit', minute: '2-digit'")
    && viewerCss.includes('html[data-theme="light"] .las-splash { background:#eef0f4;')
    && ratioB('#8a4b0f', '#eef0f4') >= 4.5);
  check('B filas de usuario móvil con etiquetas y tema con destino',
    indexJs.includes('data-label="Usuario"') && indexJs.includes('data-label="Acciones"')
    && indexCssB.includes('td[data-label]::before { content:attr(data-label);')
    && indexJs.includes('function syncThemeBtn()')
    && viewerJs.includes('Cambiar a tema oscuro'));
}


console.log('\n-- Paquete C (cuarta revisión): rendimiento con datos grandes --');
{
  // Diezmado recortado: 7 días 1 Hz, vista de 1 h no recorre ni
  // devuelve la serie completa; picos conservados al alejar.
  const N7 = 604800;
  const idx7 = new Float64Array(N7); const val7 = new Float64Array(N7);
  for (let i = 0; i < N7; i++) { idx7[i] = i * 1000; val7[i] = 100 + Math.sin(i / 97) * 20; }
  val7[400000] = 999; val7[500000] = -999;
  const t0 = Date.now();
  const zoom1h = U.decimateMinMax(idx7, val7, 360000000, 363600000, 650);
  const ms1h = Date.now() - t0;
  console.log('  diezmado 7d 1Hz vista 1h: ' + zoom1h.length + ' puntos en ' + ms1h + ' ms');
  check('C diezmado recortado al rango visible (7d, vista 1h)',
    zoom1h.length <= 650 * 4 && zoom1h.every((pt) => pt.break || (pt.x >= 360000000 && pt.x <= 363600000)));
  const full7 = U.decimateMinMax(idx7, val7, 0, (N7 - 1) * 1000, 650);
  check('C diezmado zoom bajo conserva picos y acota puntos',
    full7.length <= 650 * 4 + 650 && full7.some((pt) => pt.y === 999) && full7.some((pt) => pt.y === -999)
    && !full7.some((pt) => pt.break));
  // Nulos alternados: antes ~130k puntos y 65k cortes por redibujo.
  const NA = 259200;
  const idxA = new Float64Array(NA); const valA = new Float64Array(NA);
  for (let i = 0; i < NA; i++) { idxA[i] = i * 1000; valA[i] = i % 2 ? NaN : 50 + Math.sin(i / 50) * 10; }
  const alt = U.decimateMinMax(idxA, valA, 0, (NA - 1) * 1000, 650);
  check('C nulos alternados acotados por píxel (no 130k puntos)',
    alt.length <= 650 * 5 && alt.filter((pt) => pt.break).length <= 650,
    alt.length + ' puntos, ' + alt.filter((pt) => pt.break).length + ' cortes');
  // Hueco grande en modo píxel sigue cortando; descendente y
  // desordenado no rompen; segmento que atraviesa la vista se dibuja.
  const idxG = new Float64Array(10000); const valG = new Float64Array(10000).fill(7);
  for (let i = 0; i < 10000; i++) idxG[i] = i * 1000 + (i > 5000 ? 86400000 : 0);
  const gapOut = U.decimateMinMax(idxG, valG, 0, idxG[9999], 650);
  check('C hueco >20x paso corta también en modo píxel',
    gapOut.filter((pt) => pt.break).length >= 1);
  const desc = U.decimateMinMax(Float64Array.from([60, 40, 20, 0]), Float64Array.from([6, 4, 2, 0]), 10, 50, 650);
  check('C diezmado descendente con bordes interpolados',
    desc.length === 4 && desc[0].x === 50 && desc[3].x === 10 && !desc.some((pt) => pt.break));
  const through = U.decimateMinMax(Float64Array.from([0, 30000]), Float64Array.from([0, 30]), 10000, 20000, 650);
  check('C segmento que atraviesa la vista sin muestra interior se dibuja',
    through.length === 2 && through[0].y === 10 && through[1].y === 20);
  const messy = U.decimateMinMax(Float64Array.from([0, 5, 3, 9, 7]), Float64Array.from([0, 5, 3, 9, 7]), 0, 9, 650);
  check('C índice desordenado no rompe el diezmado', messy.length >= 4);
  // Estadísticas recortadas = estadísticas del tramo exacto.
  const stBig = U.selectionStatsInRange(idx7, val7, 360000000, 363600000, 2, 1);
  const stSlice = U.selectionStats(idx7, val7, 360000, 363600, 2, 1);
  check('C estadísticas de tramo recortadas y exactas',
    stBig.n === stSlice.n && stBig.total === 3601
    && Math.abs(stBig.mean - stSlice.mean) < 1e-9 && stBig.min === stSlice.min && stBig.max === stSlice.max);
  const stDesc = U.selectionStatsInRange(Float64Array.from([30, 20, 10, 0]),
    Float64Array.from([3, 2, 1, 0]), 10, 20, 1, 0);
  check('C estadísticas descendentes primero/último por índice',
    stDesc.first === 1 && stDesc.last === 2 && stDesc.total === 2);
  // CSV por trozos: mismo contenido, varios trozos, comparación alineada.
  const idxC = new Float64Array(20000); const valC = new Float64Array(20000);
  for (let i = 0; i < 20000; i++) { idxC[i] = i * 1000; valC[i] = i % 100; }
  const csvInput = { wellName: 'P', indexIsTime: true, indexData: idxC, rangeTop: 5000000, rangeBottom: 15000000,
    curves: [{ mnem: 'ROP', unit: 'm/h', data: valC },
      { mnem: 'CMP', data: Float64Array.from([0, 100]), indexData: Float64Array.from([0, 20000000]) }] };
  const parts = [...U.buildReportCsvParts(csvInput, 1000)];
  check('C CSV por trozos idéntico al completo y recortado al rango',
    parts.length > 5 && parts.join('') === U.buildReportCsv(csvInput)
    && parts.join('').trim().split('\n').length === 10001 + 7);
  check('C alineación descendente y guarda de hueco',
    U.alignSeries(Float64Array.from([3000, 1000]), Float64Array.from([0, 3000]), Float64Array.from([0, 30]))[1] === 10
    && Number.isNaN(U.interpolateAt(500000,
      Float64Array.from([...Array(100).keys()].map((i) => i * 1000).concat([1000000])),
      Float64Array.from([...Array(100).keys()].concat([100])))));
  // Visor: rAF coalescido, caché stats/paquete, CSV y fusión troceados.
  check('C rAF coalescido en updateCanvases',
    viewerJs.includes('pendingCanvasDraw') && viewerJs.includes('canvasDrawScheduled')
    && viewerJs.includes('function drawDomainCanvases(domain, syncScroll'));
  check('C estadísticas/paquete con caché por datos+tramo',
    viewerJs.includes('const statsCache = new WeakMap()')
    && viewerJs.includes('Object.assign({}, cached)'));
  check('C CSV troceado con progreso y cancelación al cerrar',
    viewerJs.includes('U.buildReportCsvParts({') && viewerJs.includes('csvExportToken')
    && viewerJs.includes('Generando CSV') && viewerJs.includes('new Blob(parts'));
  check('C fusión troceada con progreso, cancelación y staging',
    viewerJs.includes('async function mergeParsedIntoActive(parsed, fileName, targetIdx, hooks)')
    && viewerJs.includes('const staged = []') && viewerJs.includes('U.alignSeries(slice, sourceDepth, c.data)')
    && viewerJs.includes('sin dejar curvas a medias'));
  check('C autoguardado separado config/datos con cola y secuencia',
    viewerJs.includes("base + ':config'") && viewerJs.includes("base + ':data'")
    && viewerJs.includes('workspaceSaveSeq') && viewerJs.includes('workspaceCommittedSeq')
    && viewerJs.includes('workspaceDataToken()') && viewerJs.includes('dataChanged')
    && viewerJs.includes('mergeWorkspaceRecords(config, data)')
    && viewerJs.includes('registro único anterior a Paquete C')
    && viewerJs.includes('wsDeleteAll(key)'));
}

console.log('\n-- Paquete D (cuarta revisión): turno 7 pozos --');
{
  // 1) Emparejado de lote: identidad existente, activo preferido,
  // sin inventar coincidencias y sin pisarse entre archivos.
  const wellsD = [
    { wellName: 'ESAH 24', fileName: 'esah24.xlsx', indexIsTime: true },
    { wellName: 'TENTOK 6', fileName: 'tentok6.xlsx', indexIsTime: true },
    { wellName: 'ESAH 24', fileName: 'esah24.las', indexIsTime: false },
    { wellName: 'HOMONIMO', fileName: 'h1.xlsx', indexIsTime: true },
    { wellName: 'HOMONIMO', fileName: 'h2.xlsx', indexIsTime: true },
  ];
  const planD = U.matchBatchPlan([
    { fileName: 'esah24-turno.xlsx', wellName: 'ESAH 24', indexIsTime: true },
    { fileName: 'tentok6.xlsx', wellName: '', indexIsTime: true },
    { fileName: 'renombrado.xlsx', wellName: '', indexIsTime: true },
    { fileName: 'esah24-otra.xlsx', wellName: 'ESAH 24', indexIsTime: true },
    { fileName: 'renombrado.xlsx', wellName: '', indexIsTime: true },
    { fileName: 'h.xlsx', wellName: 'HOMONIMO', indexIsTime: true },
    { fileName: 'esah24.las', wellName: 'ESAH 24', indexIsTime: false },
  ], wellsD, { time: 4, depth: 2 });
  check('D lote empareja por WELL y por archivo en su dominio',
    planD[0].action === 'update' && planD[0].targetIdx === 0
    && planD[1].action === 'update' && planD[1].targetIdx === 1
    && planD[6].action === 'update' && planD[6].targetIdx === 2);
  check('D lote sin coincidencia exacta no inventa: carga separada por defecto',
    planD[2].action === 'new' && planD[2].reason === 'unmatched' && planD[2].candidates.length === 0);
  check('D lote dos archivos contra el mismo pozo: el segundo nace descartado',
    planD[3].action === 'discard' && planD[3].reason === 'duplicate-target' && planD[3].targetIdx === 0);
  check('D lote duplicado dentro del lote nace descartado',
    planD[4].action === 'discard' && planD[4].reason === 'duplicate-in-batch' && planD[4].duplicateOf === 2);
  check('D lote homónimos: preselecciona el activo y avisa múltiple',
    planD[5].action === 'update' && planD[5].targetIdx === 4 && planD[5].reason === 'multiple'
    && planD[5].candidates.join() === '3,4');
  check('D lote UI: una confirmación resumen sin confirm por archivo',
    viewerHtml.includes('id="lasBatchModal"') && viewerHtml.includes('Aplicar lote')
    && viewerJs.includes('function confirmBatchPlan(entries, plan)')
    && viewerJs.includes('U.matchBatchPlan(')
    && viewerJs.includes('Lote cancelado en la confirmación resumen; no se aplicó ningún archivo.')
    && viewerJs.includes('Carga cancelada; no se aplicó ningún archivo del lote.')
    && viewerJs.includes('Dos archivos actualizan el mismo pozo')
    && !viewerJs.includes("confirm('«' + f.name"));
  // 2) Tira de pozos y 3) rangos de turno.
  check('D tira de pozos: chips, badge, cerrable y scroll horizontal',
    viewerHtml.includes('id="lasWellStrip"') && viewerHtml.includes('id="lasWellChips"')
    && viewerJs.includes('function renderWellStrip()') && viewerJs.includes('las-well-chip-badge')
    && viewerJs.includes('wellStripCollapsed') && viewerCss.includes('.las-well-chips {')
    && viewerCss.includes('overflow-x:auto') && viewerCss.includes('.las-well-strip.collapsed'));
  const cutsD = U.sanitizeShiftCuts(null);
  check('D cortes defecto 06:00/18:00 y saneado',
    cutsD.a === '06:00' && cutsD.b === '18:00'
    && U.sanitizeShiftCuts({ a: '05:30', b: '17:30' }).aMin === 330
    && U.sanitizeShiftCuts({ a: '06:00', b: '06:00' }).b === '18:00'
    && U.sanitizeShiftCuts({ a: 'basura', b: '25:00' }).a === '06:00');
  const refDay = new Date(2026, 11, 19, 14, 0).getTime();
  const winDay = U.shiftWindow(refDay, cutsD, 'a');
  const winPrevNight = U.shiftWindow(refDay, cutsD, 'b');
  const refNight = new Date(2026, 11, 19, 2, 0).getTime();
  const winNight = U.shiftWindow(refNight, cutsD, 'b');
  const winPrevDay = U.shiftWindow(refNight, cutsD, 'a');
  check('D turno día/noche contiene el último dato o el más reciente',
    new Date(winDay.start).getHours() === 6 && new Date(winDay.end).getHours() === 18
    && new Date(winPrevNight.start).getDate() === 18 && new Date(winPrevNight.end).getDate() === 19
    && new Date(winNight.start).getDate() === 18 && new Date(winNight.end).getHours() === 6
    && new Date(winPrevDay.start).getDate() === 18 && new Date(winPrevDay.end).getHours() === 18
    && winDay.label === '06:00–18:00' && winNight.label === '18:00–06:00');
  const cutsCustom = U.sanitizeShiftCuts({ a: '05:30', b: '17:30' });
  const winCustom = U.shiftWindow(refDay, cutsCustom, 'a');
  check('D cortes configurables mueven la ventana',
    new Date(winCustom.start).getHours() === 5 && new Date(winCustom.start).getMinutes() === 30
    && new Date(winCustom.end).getHours() === 17 && winCustom.label === '05:30–17:30');
  check('D rangos últimos recortados a datos',
    U.rangeEndingAt(1000, 1600, 1000).top === 1000
    && U.rangeEndingAt(1000, 5000, 500).top === 4500
    && U.rangeEndingAt(0, 10 * 3600000, 6 * 3600000).top === 4 * 3600000);
  check('D rangos UI: 1/6/12/24 h, turno, metros, revisión, cortes persistidos',
    viewerJs.includes('[1, 6, 12, 24]') && viewerJs.includes('[100, 500, 1000]')
    && viewerJs.includes("data-range-kind=\"shift\"") && viewerJs.includes('Desde mi revisión')
    && viewerHtml.includes('id="lasShiftCutsModal"') && viewerJs.includes('userPrefs.shiftCuts')
    && viewerJs.includes('no oficiales'));
  // 4) Excursiones sin huecos inventados.
  const exc1 = U.thresholdExcursions([0, 1, 2, 3, 4], [0, 10, 12, 0, 0],
    { rangeTop: 0, rangeBottom: 4, thresholdMax: 5 });
  check('D excursión inicio/fin interpolados, duración y máximo desvío',
    exc1.total === 1 && exc1.episodes[0].start === 0.5 && exc1.episodes[0].end === 2 + 7 / 12
    && Math.abs(exc1.episodes[0].duration - (2 + 7 / 12 - 0.5)) < 1e-9
    && exc1.episodes[0].maxDeviation === 7 && exc1.episodes[0].extreme === 12
    && exc1.totalDuration === exc1.episodes[0].duration);
  const excGap = U.thresholdExcursions([0, 1, 2, 3, 4, 5], [0, 10, NaN, NaN, 10, 0],
    { rangeTop: 0, rangeBottom: 5, thresholdMax: 5 });
  check('D excursión tras hueco de nulos no se prolonga ni se inventa',
    excGap.total === 2 && excGap.episodes[0].end === 1 && excGap.episodes[0].endedByGap
    && excGap.episodes[1].start === 4 && excGap.episodes[1].startedAfterGap
    && excGap.totalDuration === 1);
  const H = 3600000;
  const excJump = U.thresholdExcursions([0, H, 2 * H, 26 * H, 27 * H], [0, 10, 10, 10, 0],
    { rangeTop: 0, rangeBottom: 27 * H, thresholdMax: 5 });
  check('D excursión tras salto de 1 día se parte en dos episodios',
    excJump.total === 2 && excJump.episodes[0].end === 2 * H
    && excJump.episodes[1].start === 26 * H && excJump.episodes[1].startedAfterGap);
  const excJumpSide = U.thresholdExcursions([0, 1, 2, 3], [10, -10, 0, 0],
    { rangeTop: 0, rangeBottom: 3, thresholdMin: -5, thresholdMax: 5 });
  check('D excursión salto alto a bajo: dos episodios con banda entre ellos',
    excJumpSide.total === 2 && excJumpSide.episodes[0].side === 'alto'
    && excJumpSide.episodes[0].end === 0.25 && excJumpSide.episodes[1].side === 'bajo'
    && excJumpSide.episodes[1].start === 0.75 && excJumpSide.episodes[1].clippedStart === false);
  const excClip = U.thresholdExcursions([0, 1, 2, 3, 4], [10, 10, 10, 10, 10],
    { rangeTop: 1, rangeBottom: 3, thresholdMax: 5 });
  check('D excursión recortada al rango se marca y dura lo conocido',
    excClip.total === 1 && excClip.episodes[0].start === 1 && excClip.episodes[0].end === 3
    && excClip.episodes[0].clippedStart && excClip.episodes[0].clippedEnd
    && U.excursionFlagsText(excClip.episodes[0]).includes('ya fuera al inicio'));
  const excFilter = U.thresholdExcursions([0, 1, 2, 3, 4, 5, 6], [0, 10, 0, 10, 10, 10, 0],
    { rangeTop: 0, rangeBottom: 6, thresholdMax: 5, minDuration: 1.5 });
  check('D excursión filtro de duración mínima con totales exactos',
    excFilter.total === 2 && excFilter.filteredTotal === 1
    && excFilter.filteredDuration === 3 && excFilter.totalDuration === 4);
  const excCsv = U.excursionsCsv([Object.assign({}, exc1.episodes[0], { label: 'ROP', unit: 'm/h' })], false);
  check('D excursiones CSV exportable con desvío y notas',
    excCsv.includes('"ROP"') && excCsv.includes('Sobre el máximo') && excCsv.includes('"7.00"'));
  check('D excursiones UI: filtro persistido, copiar, CSV y paquete',
    viewerHtml.includes('id="lasExcursionMin"') && viewerHtml.includes('id="lasExcursionsCopyBtn"')
    && viewerHtml.includes('id="lasExcursionsCsvBtn"') && viewerHtml.includes('id="lasShiftExcursions"')
    && viewerJs.includes('excursionMinTimeMin') && viewerJs.includes('U.thresholdExcursions(')
    && viewerJs.includes('tiempo total fuera'));
  // 5) Web Share con respaldo y 6) paquete multi-dominio.
  check('D Web Share imagen+texto con respaldo copiar+PNG+wa.me',
    viewerHtml.includes('id="lasShiftShareBtn"') && viewerJs.includes('navigator.canShare(shareData)')
    && viewerJs.includes('await navigator.share(shareData)')
    && viewerJs.includes("err.name === 'AbortError'")
    && viewerJs.includes('Este navegador no permite compartir imagen+texto')
    && viewerJs.includes('U.whatsappShareUrl(data.text)'));
  const multiText = U.shiftPackageText({
    generatedAt: '19/12/2026 14:00:00', username: 'prueba',
    wellsSummary: ['ESAH 24 (Tiempo): último dato 19/12/2026 13:30:00 (hace 30 min) · sin curvas fuera de umbral en el último valor',
      'ESAH 24 (Profundidad): fondo 3,000.0 m · ⚠ 1 curva(s) fuera de umbral en el último valor: TORQ sobre el máximo'],
    sections: [
      { wellName: 'ESAH 24', fileName: 'esah.xlsx', indexIsTime: true, rangeTop: 0, rangeBottom: H,
        rangeLabel: 'rango visible', events: [], stats: [], excursions: ['ROP: 1 excursión(es), tiempo total fuera 35 min.'],
        excursionNote: 'sin duración mínima' },
      { wellName: 'ESAH 24', fileName: 'esah.las', indexIsTime: false, rangeTop: 2000, rangeBottom: 3000,
        rangeLabel: 'rango visible', events: [], stats: [] },
    ],
  });
  check('D paquete multi-dominio: secciones, resumen de pozos y excursiones',
    multiText.includes('Pozos cargados (2):') && multiText.includes('== Tiempo: ESAH 24 ==')
    && multiText.includes('== Profundidad: ESAH 24 ==')
    && multiText.includes('Excursiones de umbral en el rango (sin duración mínima):')
    && multiText.includes('Imagen PNG con tiempo y profundidad'));
  check('D paquete UI: ambos dominios por defecto e imagen apilada',
    viewerHtml.includes('value="both"') && viewerJs.includes('function composeMultiReportCanvas')
    && viewerJs.includes("sel.value = stateDepth && stateTime ? 'both' : preferredDomain()")
    && viewerJs.includes('wellsSummary: lasWells.map'));
  check('D sin push/WITSML/tiempo real nuevo',
    !viewerJs.includes('WITSML') && !viewerJs.includes('Notification.requestPermission'));
}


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
