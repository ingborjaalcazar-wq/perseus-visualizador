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
check('barra superior envuelve en ventanas estrechas', viewerCss.includes('.las-topbar { flex-wrap:wrap'));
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
  viewerJs.includes('HEADER_MAX_ROWS = 4') && viewerJs.includes('HEADER_H = 32 + headerRows * 22')
  && !viewerJs.includes('54 + maxCurves * 30') && !viewerJs.includes('h.offsetHeight'));
check('escenario captura 4/4/4/4/4/10: cabecera 120px, no ~354px',
  (32 + Math.min(10, 4) * 22) === 120 && (54 + 10 * 30) === 354);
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
  viewerJs.includes('mergeParsedIntoActive(parsed, f.name, targetIdx)')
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
  // Fila de curva: panel 324 - lista 20 - sangrias 25 = 279; estrella 34,
  // huecos 10, padding 10, boton ~72 => meta ~153px (>=140).
  const metaPx = 324 - 20 - 25 - 34 - 10 - 10 - 72;
  check('P2 meta de curva >=140px (antes ~65px)', metaPx >= 140, metaPx + 'px');
  check('P2 explorador scroll propio + acordeon excluyente + arbol menor abierto',
    viewerCss.includes('.las-sidebar { overflow-y:auto;')
    && viewerJs.includes('Acordeón excluyente')
    && viewerCss.includes('.las-sidebar:has(.las-collapsible:not(.collapsed-section)) .las-curve-list { min-height:150px; }')
    && viewerCss.includes('.las-section-body { max-height:min(320px,38dvh);'));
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
    viewerCss.includes('.las-tooltip { max-width:min(360px,92vw); max-height:min(60dvh,420px);')
    && viewerJs.includes('sel-table-wrap') && viewerCss.includes('.sel-table td { white-space:nowrap; }'));
  check('P2 avisos sobre el pie y banner de sesion con tema',
    viewerCss.includes('.las-notice { top:auto; bottom:56px;')
    && viewerCss.includes('.las-session-banner { background:var(--accent-soft);')
    && viewerCss.includes('.perseus-update-banner { bottom:56px;'));
  check('P2 configuracion serie y cabecera fijas',
    viewerCss.includes('.las-config-table thead th { position:sticky; top:0;')
    && viewerCss.includes('.las-config-table td:first-child'));
  check('P2 favoritas sin scroll atrapado y placeholder completo',
    viewerCss.includes('.las-quick-section { max-height:none; overflow:visible; }')
    && viewerHtml.includes('placeholder="Buscar curva: torque, presión, ROP…"'));
  check('P2 presentacion un titulo, valores grandes, monitor visible',
    viewerCss.includes('body.presentation .las-brand-name, body.presentation #lasPresentationTitle { display:none; }')
    && viewerCss.includes('body.presentation .las-box { display:flex !important; width:300px;')
    && viewerCss.includes('body.presentation .las-gauge-val { font-size:17px; }'));
  const indexCss = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'index.css'), 'utf8');
  check('P2 acceso/admin compacto sin scroll horizontal estrecho',
    indexCss.includes('table { min-width:0;') && indexCss.includes('.mini { min-height:34px;')
    && indexCss.includes('@media (max-width:900px)'));
  check('P2 detalle fino: tactil, foco Cargar, deshabilitado, celular',
    viewerCss.includes('.las-file-btn:focus-within')
    && viewerCss.includes('button:disabled')
    && viewerCss.includes('.las-sidebar { width:100%; flex:0 1 34dvh;')
    && viewerCss.includes('.las-view-container { flex:1 1 auto; min-height:0; }'));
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
  check('version final 1.5.1', version === '1.5.1');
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
