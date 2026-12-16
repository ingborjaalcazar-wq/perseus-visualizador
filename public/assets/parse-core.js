/**
 * Núcleo de parseo y validación de Perseus (Fase 5).
 * Se usa en tres sitios con el mismo código, sin duplicar lógica:
 *  - Web Worker (parse-worker.js, vía importScripts): parseo fuera del
 *    hilo principal.
 *  - Hilo principal del visor: solo como respaldo si el Worker no está
 *    disponible, y para validación de plantillas / CSV.
 *  - Tests de Node (require): fixtures LAS/Excel y payloads XSS.
 * No toca DOM, red ni almacenamiento. SheetJS se recibe como parámetro:
 * quien llama decide cuándo cargarlo (perezoso, solo para Excel).
 */
(function (global) {
  'use strict';

  function escapeHTML(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* ---------- Validación de plantillas (lista blanca) ---------- */
  // Las plantillas vienen de localStorage o de un JSON importado: nunca
  // se inyectan colores/escalas sin validar en innerHTML.
  function validColor(v, fallback) {
    const fb = fallback || '#4fd6c9';
    if (typeof v !== 'string') return fb;
    const t = v.trim();
    if (/^#[0-9a-fA-F]{3}$/.test(t) || /^#[0-9a-fA-F]{6}$/.test(t) || /^#[0-9a-fA-F]{8}$/.test(t)) return t;
    const m = t.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/);
    if (m && Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255) return t;
    return fb;
  }
  function validScale(v) { return v === 'log' ? 'log' : 'lin'; }
  function safeNum(v, fallback, min, max) {
    const n = Number(v);
    if (!isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }
  function safeStr(v, maxLen) { return typeof v === 'string' ? v.slice(0, maxLen || 120) : ''; }
  // Entrada de pista: string (curva propia, formato histórico) u objeto de
  // comparación {mnem, compare:true, wellName, fileName} (Fase C). En
  // plantilla no viaja wellIdx: se resuelve por identidad al aplicar.
  function sanitizeTrackEntry(entry) {
    if (typeof entry === 'string') {
      const m = entry.slice(0, 64).trim();
      return m || null;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const mnem = safeStr(entry.mnem, 64).trim();
    if (!mnem) return null;
    if (!entry.compare) return mnem;
    return { mnem, compare: true, wellName: safeStr(entry.wellName, 120), fileName: safeStr(entry.fileName, 160) };
  }
  function sanitizeCalculatedDefs(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    list.slice(0, 50).forEach((d) => {
      if (!d || typeof d !== 'object' || Array.isArray(d)) return;
      const mnem = safeStr(d.mnem, 64).trim();
      const formula = safeStr(d.formula, 500).trim();
      const vars = Array.isArray(d.vars)
        ? d.vars.filter((v) => typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v)).slice(0, 20)
        : [];
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(mnem) || !formula || !vars.length || vars.includes(mnem)) return;
      if (/[^A-Za-z0-9_+\-*/^().\s]/.test(formula)) return;
      out.push({ mnem, formula, vars, unit: safeStr(d.unit, 32) });
    });
    return out;
  }
  function sanitizeTemplate(tpl) {
    if (!tpl || typeof tpl !== 'object' || Array.isArray(tpl)) return null;
    const tracks = Array.isArray(tpl.tracks)
      ? tpl.tracks.slice(0, 24).map((tr) => (Array.isArray(tr) ? tr.map(sanitizeTrackEntry).filter(Boolean).slice(0, 40) : []))
      : [];
    const colors = {};
    if (tpl.colors && typeof tpl.colors === 'object' && !Array.isArray(tpl.colors)) {
      Object.keys(tpl.colors).slice(0, 200).forEach((k) => { colors[String(k).slice(0, 200)] = validColor(tpl.colors[k]); });
    }
    const curveScales = {};
    if (tpl.curveScales && typeof tpl.curveScales === 'object' && !Array.isArray(tpl.curveScales)) {
      Object.keys(tpl.curveScales).slice(0, 200).forEach((k) => { curveScales[String(k).slice(0, 200)] = validScale(tpl.curveScales[k]); });
    }
    const curveStyles = {};
    if (tpl.curveStyles && typeof tpl.curveStyles === 'object' && !Array.isArray(tpl.curveStyles)) {
      Object.keys(tpl.curveStyles).slice(0, 200).forEach((k) => {
        const s = tpl.curveStyles[k];
        if (!s || typeof s !== 'object' || Array.isArray(s)) return;
        curveStyles[String(k).slice(0, 200)] = {
          visible: s.visible !== false,
          lineType: s.lineType === 'dashed' ? 'dashed' : 'solid',
          lineWidth: safeNum(s.lineWidth, 1.5, 0.5, 5),
          customMin: isFinite(Number(s.customMin)) && s.customMin !== null && s.customMin !== '' ? Number(s.customMin) : undefined,
          customMax: isFinite(Number(s.customMax)) && s.customMax !== null && s.customMax !== '' ? Number(s.customMax) : undefined,
          customUnit: safeStr(s.customUnit, 32),
          multiplier: isFinite(Number(s.multiplier)) ? Number(s.multiplier) : 1,
          offset: isFinite(Number(s.offset)) ? Number(s.offset) : 0,
          thresholdMin: s.thresholdMin !== null && s.thresholdMin !== '' && isFinite(Number(s.thresholdMin)) ? Number(s.thresholdMin) : null,
          thresholdMax: s.thresholdMax !== null && s.thresholdMax !== '' && isFinite(Number(s.thresholdMax)) ? Number(s.thresholdMax) : null,
          smoothing: s.smoothing === true,
          smoothingWindow: isFinite(Number(s.smoothingWindow)) && Number(s.smoothingWindow) > 0
            ? Math.min(3600, Math.max(0.1, Number(s.smoothingWindow))) : undefined,
        };
      });
    }
    return {
      domain: tpl.domain === 'time' ? 'time' : 'depth',
      tracks,
      trackWidths: Array.isArray(tpl.trackWidths) ? tpl.trackWidths.slice(0, 24).map((w) => safeNum(w, 240, 60, 800)) : [],
      trackNames: Array.isArray(tpl.trackNames) ? tpl.trackNames.slice(0, 24).map((n) => safeStr(n, 120)) : [],
      colors,
      curveScales,
      curveStyles,
      monitorCurves: Array.isArray(tpl.monitorCurves) ? tpl.monitorCurves.filter((x) => typeof x === 'string').map((x) => x.slice(0, 64)).slice(0, 100) : [],
      calculatedDefs: sanitizeCalculatedDefs(tpl.calculatedDefs),
    };
  }
  function sanitizeTemplates(obj) {
    const out = {};
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
    Object.keys(obj).slice(0, 200).forEach((name) => {
      const cleanName = String(name).trim().slice(0, 80);
      if (!cleanName || cleanName === '__proto__' || cleanName === 'constructor' || cleanName === 'prototype') return;
      const tpl = sanitizeTemplate(obj[name]);
      if (tpl) out[cleanName] = tpl;
    });
    return out;
  }

  /* ---------- CSV seguro (anti inyección de fórmulas) ---------- */
  function csvCell(v) {
    let t = v == null || (typeof v === 'number' && !isFinite(v)) ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
    return '"' + t.replace(/"/g, '""') + '"';
  }

  /* ---------- LAS ---------- */
  function parseLAS(text, onProgress) {
    const lines = String(text).split(/\r\n|\r|\n/);
    const sections = {};
    let current = null;
    for (const raw of lines) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('~')) {
        current = trimmed[1] ? trimmed[1].toUpperCase() : null;
        if (current && !sections[current]) sections[current] = [];
        continue;
      }
      if (current) sections[current].push(raw);
    }
    function parseInfoLine(line) {
      const m = line.match(/^\s*([^.\s]+)\s*\.(\S*)\s+([^:]*?)\s*:\s*(.*)$/);
      if (!m) return null;
      return { mnem: m[1], unit: m[2], value: m[3].trim(), desc: m[4].trim() };
    }
    const wellInfo = {};
    (sections.W || []).forEach((l) => { const p = parseInfoLine(l); if (p) wellInfo[p.mnem] = p.value || p.desc; });
    const nullParsed = (sections.W || []).map(parseInfoLine).find((p) => p && p.mnem.toUpperCase() === 'NULL');
    const nullValue = nullParsed ? parseFloat(nullParsed.value) : -999.25;
    const curveDefs = (sections.C || []).map(parseInfoLine).filter(Boolean);
    if (curveDefs.length === 0) throw new Error('no se encontró la sección ~CURVE. Un LAS válido trae ~WELL, ~CURVE y ~ASCII (ver Ayuda).');
    const dataLines = (sections.A || []).filter((l) => l.trim().length);
    const nCurves = curveDefs.length;
    const columns = curveDefs.map(() => []);
    let isTimeIndex = false;
    for (let li = 0; li < dataLines.length; li++) {
      if (onProgress && li > 0 && li % 20000 === 0) onProgress({ phase: 'parseando', rows: li, totalRows: dataLines.length });
      const parts = dataLines[li].trim().split(/\s+/);
      for (let i = 0; i < nCurves; i++) {
        const str = parts[i];
        let v;
        if (i === 0 && str && (str.includes('T') || str.includes(':') || str.includes('-') || str.includes('/'))) {
          const cleanStr = str.replace(/(\.\d{3})\d+/, '$1');
          let d = new Date(cleanStr).getTime();
          if (isNaN(d) && /^\d{1,2}:\d{2}:\d{2}/.test(cleanStr)) d = new Date('1970-01-01T' + cleanStr).getTime();
          if (!isNaN(d)) { v = d; isTimeIndex = true; } else { v = Number(str); }
        } else { v = Number(str); }
        if (v === undefined || isNaN(v) || Math.abs(v - nullValue) < 1e-6) v = NaN;
        columns[i].push(v);
      }
    }
    const curves = curveDefs.map((c, i) => {
      const arr = Float64Array.from(columns[i]);
      let min = Infinity; let max = -Infinity;
      for (let j = 0; j < arr.length; j++) {
        const val = arr[j];
        if (!isNaN(val) && isFinite(val)) { if (val < min) min = val; if (val > max) max = val; }
      }
      if (!isFinite(min)) { min = 0; max = 1; }
      return { mnem: c.mnem, unit: c.unit, desc: c.desc || c.mnem, min, max, data: arr };
    });
    return { curves, depth: curves[0], depthIndex: 0, wellInfo, indexIsTime: isTimeIndex };
  }

  /* ---------- Excel (reporte de tiempo) ---------- */
  function parseDMYDateTime(str) {
    const m = String(str).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!m) return NaN;
    return new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], m[6] ? +m[6] : 0).getTime();
  }
  function parseTimeReportXLSX(arrayBuffer, XLSX, onProgress) {
    if (!XLSX) throw new Error('la librería de Excel aún no cargó; espera unos segundos y reintenta.');
    if (onProgress) onProgress({ phase: 'leyendo-excel' });
    const wb = XLSX.read(arrayBuffer instanceof ArrayBuffer ? new Uint8Array(arrayBuffer) : arrayBuffer, { type: 'array', cellDates: false });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });
    const headerRowIdx = rows.findIndex((r) => r[0] && String(r[0]).trim().toUpperCase() === 'DATE');
    if (headerRowIdx === -1) throw new Error('falta la columna DATE en la primera columna. Excel esperado: DATE con dd/mm/aaaa hh:mm y una columna por curva (ver Ayuda).');
    const headerRow = rows[headerRowIdx];
    const colDefs = headerRow.map((cell, i) => {
      if (i === 0) return { mnem: 'DATE', unit: '', desc: 'Fecha y hora' };
      const s = String(cell == null ? '' : cell).trim();
      const m = s.match(/^(.*)\(([^()]*)\)\s*$/);
      let mnem = s; let unit = '';
      if (m) { mnem = m[1].trim(); unit = m[2].trim(); }
      return { mnem: mnem || ('Col' + i), unit, desc: mnem || ('Col' + i) };
    });
    const dataRows = rows.slice(headerRowIdx + 1).filter((r) => r && r[0] != null && String(r[0]).trim().length);
    let excelNumericDates = 0;
    const n = dataRows.length; const nCols = colDefs.length;
    const timeArr = new Float64Array(n); const columns = [];
    for (let c = 1; c < nCols; c++) columns.push(new Float64Array(n));
    for (let r = 0; r < n; r++) {
      if (onProgress && r > 0 && r % 20000 === 0) onProgress({ phase: 'parseando', rows: r, totalRows: n });
      const row = dataRows[r];
      if (row[0] instanceof Date) timeArr[r] = row[0].getTime();
      else if (typeof row[0] === 'number' && row[0] > 20000 && row[0] < 90000) {
        // Fecha como número de serie de Excel (días desde 1899-12-30).
        excelNumericDates++;
        timeArr[r] = Math.round((row[0] - 25569) * 86400000);
      } else timeArr[r] = parseDMYDateTime(row[0]);
      for (let c = 1; c < nCols; c++) {
        let v = row[c];
        v = (v === null || v === undefined || v === '') ? NaN : Number(v);
        // Centinelas de «sin dato» de los reportes de campo: -999.25
        // (nulo LAS clasico) y -9999. Solo el valor exacto, para no
        // ocultar negativos reales pequeños.
        if (!isFinite(v) || Math.abs(v + 9999) < 1e-6 || Math.abs(v + 999.25) < 1e-6) v = NaN;
        columns[c - 1][r] = v;
      }
    }
    const curves = [];
    for (let c = 1; c < nCols; c++) {
      const arr = columns[c - 1];
      let min = Infinity; let max = -Infinity;
      for (let j = 0; j < arr.length; j++) {
        const val = arr[j];
        if (!isNaN(val) && isFinite(val)) { if (val < min) min = val; if (val > max) max = val; }
      }
      if (!isFinite(min)) { min = 0; max = 1; }
      curves.push({ mnem: colDefs[c].mnem, unit: colDefs[c].unit, desc: colDefs[c].desc, min, max, data: arr });
    }
    return {
      curves,
      depth: { mnem: 'DATE', unit: '', desc: 'Fecha y hora', min: timeArr[0], max: timeArr[n - 1], data: timeArr },
      depthIndex: -1,
      wellInfo: {},
      indexIsTime: true,
      qualityHints: { excelNumericDates },
    };
  }

  const api = { escapeHTML, validColor, validScale, sanitizeTemplate, sanitizeTemplates, sanitizeTrackEntry, sanitizeCalculatedDefs, csvCell, parseLAS, parseDMYDateTime, parseTimeReportXLSX };
  global.PerseusParse = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
