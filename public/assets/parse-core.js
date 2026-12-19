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

  /* ---------- Topes de parseo (Paquete E, v1.7.0) ---------- */
  // Además del tope de 50 MB por archivo del visor: un Excel/LAS
  // comprimido puede expandir a millones de celdas y colgar la
  // pestaña. Topes holgados frente a lo ya soportado (Excel de turno
  // ~130 000 filas × 29 curvas ≈ 3,9 M de celdas; LAS de 200 000
  // filas en tests): 500 000 filas, 256 columnas/curvas y
  // 10 000 000 de celdas por archivo (15 M sumando hojas de Excel).
  // Superarlos es error claro antes de construir los arreglos, nunca
  // un corte silencioso de datos.
  const PARSE_LIMITS = {
    maxRows: 500000,
    maxColumns: 256,
    maxCells: 10000000,
    maxWorkbookCells: 15000000,
    maxTextChars: 64 * 1024 * 1024,
  };
  function fmtNum(n) { return Number(n).toLocaleString('es-MX'); }
  function checkParseLimits(rows, columns, kind) {
    const cells = rows * columns;
    if (columns > PARSE_LIMITS.maxColumns) {
      throw new Error(kind + ' con ' + fmtNum(columns) + ' columnas/curvas supera el máximo de ' +
        fmtNum(PARSE_LIMITS.maxColumns) + '. Reduce las curvas del archivo o divídelo; no se cargó.');
    }
    if (rows > PARSE_LIMITS.maxRows) {
      throw new Error(kind + ' con ' + fmtNum(rows) + ' filas supera el máximo de ' +
        fmtNum(PARSE_LIMITS.maxRows) + ' filas. Divide el archivo por periodos; no se cargó.');
    }
    if (cells > PARSE_LIMITS.maxCells) {
      throw new Error(kind + ' de ' + fmtNum(rows) + ' filas × ' + fmtNum(columns) +
        ' columnas (' + fmtNum(cells) + ' celdas) supera el máximo de ' +
        fmtNum(PARSE_LIMITS.maxCells) + ' celdas. Divide el archivo por periodos o curvas; no se cargó.');
    }
  }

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
      const m = entry.slice(0, 200).trim();
      return m || null;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const mnem = safeStr(entry.mnem, 200).trim();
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
      const formula = safeStr(d.formula, 1000).trim();
      // Variables: mnem reales de Excel/LAS pueden traer espacios, guion
      // o dígito inicial; en la fórmula se referencian entre corchetes
      // ([PRESION DE BOMBA (psi)]). El nombre de la calculada sigue
      // siendo identificador simple.
      const vars = Array.isArray(d.vars)
        ? d.vars.filter((v) => typeof v === 'string' && v.trim().length >= 1 && v.length <= 200
            && !/[\[\]\r\n]/.test(v)).map((v) => v.trim()).slice(0, 20)
        : [];
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(mnem) || !formula || !vars.length || vars.includes(mnem)) return;
      // Fuera de los corchetes solo aritmética; dentro va el mnem exacto.
      const fueraCorchetes = formula.replace(/\[[^\[\]]+\]/g, ' VAR ');
      if (/[\[\]]/.test(fueraCorchetes) || /[^A-Za-z0-9_+\-*/^().\s]/.test(fueraCorchetes)) return;
      out.push({ mnem, formula, vars, unit: safeStr(d.unit, 32) });
    });
    return out;
  }
  function sanitizeTemplate(tpl) {
    if (!tpl || typeof tpl !== 'object' || Array.isArray(tpl)) return null;
    const tracks = Array.isArray(tpl.tracks)
      ? tpl.tracks.slice(0, 8).map((tr) => (Array.isArray(tr) ? tr.map(sanitizeTrackEntry).filter(Boolean).slice(0, 10) : []))
      : [];
    const colors = {};
    if (tpl.colors && typeof tpl.colors === 'object' && !Array.isArray(tpl.colors)) {
      Object.keys(tpl.colors).slice(0, 200).forEach((k) => { colors[String(k).slice(0, 400)] = validColor(tpl.colors[k]); });
    }
    const curveScales = {};
    if (tpl.curveScales && typeof tpl.curveScales === 'object' && !Array.isArray(tpl.curveScales)) {
      Object.keys(tpl.curveScales).slice(0, 200).forEach((k) => { curveScales[String(k).slice(0, 400)] = validScale(tpl.curveScales[k]); });
    }
    const curveStyles = {};
    if (tpl.curveStyles && typeof tpl.curveStyles === 'object' && !Array.isArray(tpl.curveStyles)) {
      Object.keys(tpl.curveStyles).slice(0, 200).forEach((k) => {
        const s = tpl.curveStyles[k];
        if (!s || typeof s !== 'object' || Array.isArray(s)) return;
        curveStyles[String(k).slice(0, 400)] = {
          visible: s.visible !== false,
          lineType: s.lineType === 'dashed' ? 'dashed' : 'solid',
          lineWidth: safeNum(s.lineWidth, 1.5, 0.5, 5),
          customMin: (() => { const a = s.customMin !== null && s.customMin !== '' && isFinite(Number(s.customMin)) ? Number(s.customMin) : undefined; const b = s.customMax !== null && s.customMax !== '' && isFinite(Number(s.customMax)) ? Number(s.customMax) : undefined; return a !== undefined && b !== undefined && a > b ? b : a; })(),
          customMax: (() => { const a = s.customMin !== null && s.customMin !== '' && isFinite(Number(s.customMin)) ? Number(s.customMin) : undefined; const b = s.customMax !== null && s.customMax !== '' && isFinite(Number(s.customMax)) ? Number(s.customMax) : undefined; return a !== undefined && b !== undefined && a > b ? a : b; })(),
          customUnit: safeStr(s.customUnit, 32),
          multiplier: isFinite(Number(s.multiplier)) && Number(s.multiplier) !== 0 ? Number(s.multiplier) : 1,
          offset: isFinite(Number(s.offset)) ? Number(s.offset) : 0,
          thresholdMin: s.thresholdMin !== null && s.thresholdMin !== '' && isFinite(Number(s.thresholdMin)) ? Number(s.thresholdMin) : null,
          thresholdMax: s.thresholdMax !== null && s.thresholdMax !== '' && isFinite(Number(s.thresholdMax)) ? Number(s.thresholdMax) : null,
          smoothing: s.smoothing === true,
          alignOffset: isFinite(Number(s.alignOffset))
            ? Math.min(366 * 24 * 3600 * 1000, Math.max(-366 * 24 * 3600 * 1000, Number(s.alignOffset))) : 0,
          smoothingWindow: isFinite(Number(s.smoothingWindow)) && Number(s.smoothingWindow) > 0
            ? Math.min(3600, Math.max(0.1, Number(s.smoothingWindow))) : undefined,
        };
      });
    }
    return {
      domain: tpl.domain === 'time' ? 'time' : 'depth',
      tracks,
      trackWidths: Array.isArray(tpl.trackWidths) ? tpl.trackWidths.slice(0, 8).map((w) => safeNum(w, 240, 60, 800)) : [],
      trackNames: Array.isArray(tpl.trackNames) ? tpl.trackNames.slice(0, 8).map((n) => safeStr(n, 120)) : [],
      colors,
      curveScales,
      curveStyles,
      monitorCurves: Array.isArray(tpl.monitorCurves) ? tpl.monitorCurves.filter((x) => typeof x === 'string').map((x) => x.slice(0, 200)).slice(0, 24) : [],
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
  // Anti-fórmulas sin corromper números: un negativo numérico puro
  // (-0.3700) llega a Excel como número; solo el texto que Excel podría
  // ejecutar como fórmula (=, +, -, @ seguidos de algo no numérico, o
  // tras espacios/tabs) se neutraliza con apóstrofo.
  const PURE_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
  function csvCell(v) {
    let t = v == null || (typeof v === 'number' && !isFinite(v)) ? '' : String(v);
    const trimmed = t.trim();
    if (typeof v !== 'number' && !PURE_NUMBER.test(trimmed) && /^[ \t\r]*[=+\-@]/.test(t)) t = "'" + t;
    else if (/^[\t\r]/.test(t)) t = "'" + t;
    return '"' + t.replace(/"/g, '""') + '"';
  }
  // Fecha/hora ingenua (sin zona) = hora local, igual venga en texto
  // (dd/mm/aaaa hh:mm, ISO) o como serie de Excel. Con zona explícita
  // (Z o ±hh:mm) se respeta la zona indicada.
  // Componentes de calendario válidos de verdad: 31/02 o 25:00 NO se
  // desplazan en silencio al día/mes siguiente; devuelven NaN y el
  // llamador los cuenta como fecha inválida (hueco avisado).
  function validDateParts(y, mo, d, h, mi, sec) {
    if (!(mo >= 1 && mo <= 12 && h >= 0 && h <= 23 && mi >= 0 && mi <= 59 && sec >= 0 && sec <= 59)) return false;
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
    return d >= 1 && d <= days;
  }
  function parseNaiveDateTime(str) {
    const t = String(str == null ? '' : str).trim();
    if (!t) return NaN;
    let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?)?(Z|[+-]\d{2}:?\d{2})?$/);
    if (m) {
      if (!validDateParts(+m[1], +m[2], +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0))) return NaN;
      if (m[8]) { const d = Date.parse(t.replace(' ', 'T')); return isNaN(d) ? NaN : d; }
      return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), m[7] ? +m[7].padEnd(3, '0') : 0).getTime();
    }
    m = t.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?)?$/);
    if (m) {
      if (!validDateParts(+m[3], +m[2], +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0))) return NaN;
      return new Date(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), m[7] ? +m[7].padEnd(3, '0') : 0).getTime();
    }
    m = t.match(/^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?$/);
    if (m) {
      if (!validDateParts(1970, 1, 1, +m[1], +m[2], +(m[3] || 0))) return NaN;
      return new Date(1970, 0, 1, +m[1], +m[2], +(m[3] || 0), m[4] ? +m[4].padEnd(3, '0') : 0).getTime();
    }
    return NaN;
  }
  // Serie de Excel (días desde 1899-12-30, hora ingenua) -> ms locales:
  // se toman los componentes de calendario de la serie y se construyen
  // en hora local, sin desplazar por la zona del navegador.
  function excelSerialToLocalMs(serial) {
    const utcMs = Math.round((Number(serial) - 25569) * 86400000);
    const d = new Date(utcMs);
    return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(),
      d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()).getTime();
  }
  // Mnemotécnicos duplicados: la primera conserva el nombre (plantillas
  // existentes siguen apuntando a ella) y las siguientes se desambiguan
  // con _2, _3… para que sean alcanzables en pistas/monitor/estilos.
  function dedupeMnems(defs) {
    const seen = new Map(); const duplicates = [];
    defs.forEach((d) => {
      const base = d.mnem;
      const count = (seen.get(base) || 0) + 1;
      seen.set(base, count);
      if (count > 1) {
        let candidate = base + '_' + count; let extra = count;
        while (seen.has(candidate)) { extra++; candidate = base + '_' + extra; }
        seen.set(candidate, 1);
        duplicates.push(base + ' → ' + candidate);
        d.originalMnem = base;
        d.mnem = candidate;
        if (!d.desc || d.desc === base) d.desc = candidate;
        else d.desc = d.desc + ' (' + candidate + ')';
      }
    });
    return duplicates;
  }

  /* ---------- LAS ---------- */
  function parseLAS(text, onProgress) {
    if (String(text).length > PARSE_LIMITS.maxTextChars) {
      throw new Error('LAS de más de 64 MB de texto supera el máximo de parseo. Divide el archivo por periodos; no se cargó.');
    }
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
    const versionInfo = {};
    (sections.V || []).forEach((l) => { const p = parseInfoLine(l); if (p) versionInfo[p.mnem.toUpperCase()] = p.value || p.desc; });
    const wrapRaw = String(versionInfo.WRAP || wellInfo.WRAP || '').trim().toUpperCase();
    const wrapped = /^(YES|Y|TRUE|SI|SÍ|1)\b/.test(wrapRaw);
    // NULL. N/A (o vacío/no numérico): se usa el centinela clásico
    // -999.25 en vez de dejarlo como dato real, y se avisa en calidad.
    const nullParsed = (sections.W || []).map(parseInfoLine).find((p) => p && p.mnem.toUpperCase() === 'NULL');
    const nullDeclared = nullParsed ? parseFloat(String(nullParsed.value).replace(',', '.')) : NaN;
    const nullValue = isFinite(nullDeclared) ? nullDeclared : -999.25;
    const nullDefaulted = Boolean(nullParsed) && !isFinite(nullDeclared);
    const isNullSentinel = (v) => isFinite(v)
      && (Math.abs(v - nullValue) < 1e-6 || Math.abs(v + 999.25) < 1e-6 || Math.abs(v + 9999) < 1e-6);
    let curveDefs = (sections.C || []).map(parseInfoLine).filter(Boolean);
    if (curveDefs.length === 0) throw new Error('no se encontró la sección ~CURVE. Un LAS válido trae ~WELL, ~CURVE y ~ASCII (ver Ayuda).');
    const dataLines = (sections.A || []).filter((l) => l.trim().length);
    if (!dataLines.length) throw new Error('la sección ~ASCII no trae filas de datos. Revisa el formato en Ayuda.');
    checkParseLimits(0, curveDefs.length, 'LAS');

    // Fecha y hora en columnas separadas (DATE + TIME o TIME + DATE):
    // se combinan en un solo índice de tiempo y la columna de hora no
    // queda como curva fantasma ni el índice en medianoche duplicada.
    const mnemUp = (i) => String((curveDefs[i] || {}).mnem || '').trim().toUpperCase();
    const isDateMnem = (m) => ['DATE', 'FECHA', 'DATETIME', 'FECHA_HORA'].includes(m);
    const isTimeMnem = (m) => ['TIME', 'HORA', 'HOUR'].includes(m);
    let dateTimePair = null; // {dateIdx, timeIdx}
    if (curveDefs.length >= 2 && isDateMnem(mnemUp(0)) && isTimeMnem(mnemUp(1))) dateTimePair = { dateIdx: 0, timeIdx: 1 };
    else if (curveDefs.length >= 2 && isTimeMnem(mnemUp(0)) && isDateMnem(mnemUp(1))) dateTimePair = { dateIdx: 1, timeIdx: 0 };
    const nCurves = curveDefs.length;
    const qualityHints = { wrapped, nullDefaulted, dateTimeCombined: Boolean(dateTimePair) };

    // Filas de tokens: en modo wrapped (WRAP YES) los valores continúan
    // en las líneas siguientes, así que se agrupa el flujo completo de
    // tokens de nCurves en nCurves; si sobran tokens, es error claro,
    // nunca curvas mezcladas en silencio.
    const DATE_TOKEN = /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{4})$/;
    const TIME_TOKEN = /^\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
    let rowsTokens;
    if (wrapped) {
      let tokens = [];
      dataLines.forEach((l) => { l.trim().split(/\s+/).forEach((t) => { if (t) tokens.push(t); }); });
      // Índice fecha con hora separada por espacio (dd/mm/aaaa hh:mm:ss):
      // en wrapped cada fila trae un token de más; se unen fecha+hora
      // antes de agrupar para no desplazar todas las curvas.
      if (!dateTimePair && isDateMnem(mnemUp(0))) {
        const merged = [];
        for (let i = 0; i < tokens.length; i++) {
          if (DATE_TOKEN.test(tokens[i]) && TIME_TOKEN.test(tokens[i + 1] || '')) {
            merged.push(tokens[i] + ' ' + tokens[i + 1]); i++;
            qualityHints.dateTimeCombined = true;
          } else merged.push(tokens[i]);
        }
        tokens = merged;
      }
      if (tokens.length % nCurves !== 0) {
        throw new Error('LAS en modo wrapped (WRAP YES) incompleto: ' + tokens.length +
          ' valores no forman filas completas de ' + nCurves + ' curvas. Revisa el archivo; no se cargó para no mezclar curvas.');
      }
      checkParseLimits(tokens.length / nCurves, nCurves, 'LAS');
      rowsTokens = [];
      for (let i = 0; i < tokens.length; i += nCurves) rowsTokens.push(tokens.slice(i, i + nCurves));
    } else {
      checkParseLimits(dataLines.length, nCurves, 'LAS');
      rowsTokens = dataLines.map((l) => l.trim().split(/\s+/));
    }

    const columns = curveDefs.map(() => []);
    let isTimeIndex = false;
    let incompleteRows = 0; let extraTokenRows = 0; let invalidIndexRows = 0;
    for (let li = 0; li < rowsTokens.length; li++) {
      if (onProgress && li > 0 && li % 20000 === 0) onProgress({ phase: 'parseando', rows: li, totalRows: rowsTokens.length });
      let parts = rowsTokens[li].slice();
      // Fecha y hora con espacio en una sola columna de índice
      // («2026-12-01 06:00:00 10 …»): los dos primeros tokens son un
      // solo instante, no índice + primera curva.
      if (!wrapped && !dateTimePair && parts.length === nCurves + 1
        && DATE_TOKEN.test(parts[0]) && TIME_TOKEN.test(parts[1])) {
        parts = [parts[0] + ' ' + parts[1]].concat(parts.slice(2));
        qualityHints.dateTimeCombined = true;
      }
      if (parts.length < nCurves) incompleteRows++;
      else if (parts.length > nCurves) extraTokenRows++;
      for (let i = 0; i < nCurves; i++) {
        const str = parts[i];
        let v;
        const isIndexCol = dateTimePair ? i === dateTimePair.dateIdx : i === 0;
        if (dateTimePair && i === dateTimePair.timeIdx) {
          v = NaN; // se combina abajo; la columna se retira al final
        } else if (isIndexCol && str && (/[T:\/-]/.test(str) || isDateMnem(mnemUp(i)) || isTimeMnem(mnemUp(i)))) {
          let combined = str;
          if (dateTimePair) {
            const timeStr = parts[dateTimePair.timeIdx] || '';
            combined = DATE_TOKEN.test(str) && TIME_TOKEN.test(timeStr)
              ? str + ' ' + timeStr : str;
          }
          const d = parseNaiveDateTime(combined);
          if (!isNaN(d)) { v = d; isTimeIndex = true; }
          else { v = Number(String(str).replace(',', '.')); if (isNaN(v)) invalidIndexRows++; }
        } else {
          v = str == null ? NaN : Number(String(str).replace(',', '.'));
        }
        if (v === undefined || isNaN(v) || (!isIndexCol && isNullSentinel(v)) || (isIndexCol && !isTimeIndex && isNullSentinel(v))) v = NaN;
        columns[i].push(v);
      }
    }
    if (incompleteRows) qualityHints.incompleteRows = incompleteRows;
    if (extraTokenRows) qualityHints.extraTokenRows = extraTokenRows;
    if (invalidIndexRows) qualityHints.invalidIndexRows = invalidIndexRows;
    if (dateTimePair) {
      // Retirar la columna de hora ya combinada; el índice queda primero.
      const drop = dateTimePair.timeIdx;
      curveDefs = curveDefs.filter((_, i) => i !== drop);
      columns.splice(drop, 1);
      if (dateTimePair.dateIdx !== 0) {
        const def = curveDefs.splice(0, 1)[0]; const col = columns.splice(0, 1)[0];
        // dateIdx era 1 y timeIdx 0: tras retirar, la fecha ya es la 0.
        curveDefs.unshift(def); columns.unshift(col);
      }
      curveDefs[0] = Object.assign({}, curveDefs[0], { mnem: 'DATE', desc: curveDefs[0].desc || 'Fecha y hora' });
      isTimeIndex = true;
    }
    qualityHints.duplicateMnems = dedupeMnems(curveDefs);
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
    return { curves, depth: curves[0], depthIndex: 0, wellInfo, indexIsTime: isTimeIndex, qualityHints };
  }

  /* ---------- Excel (reporte de tiempo) ---------- */
  function parseDMYDateTime(str) {
    // Compatibilidad: dd/mm/aaaa hh:mm en hora local (ver también
    // parseNaiveDateTime para ISO y solo fecha).
    const v = parseNaiveDateTime(str);
    return v;
  }
  // Encabezado de fecha/hora tolerante: DATE, FECHA, Fecha/Hora,
  // DATETIME (local), Fecha y hora, Timestamp… y TIME/HORA separados.
  function normalizeHeader(cell) {
    return String(cell == null ? '' : cell)
      .replace(/\([^()]*\)\s*$/, '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
  }
  const DATE_HEADERS = ['DATE', 'FECHA', 'DATETIME', 'DATE TIME', 'FECHA HORA',
    'FECHA Y HORA', 'FECHA HORA LOCAL', 'DATETIME LOCAL', 'TIMESTAMP',
    'MARCA DE TIEMPO', 'DIA HORA'];
  const TIME_HEADERS = ['TIME', 'HORA', 'HOUR', 'HORA LOCAL', 'TIME LOCAL'];
  function isDateHeader(cell) { return DATE_HEADERS.includes(normalizeHeader(cell)); }
  function isTimeHeader(cell) { return TIME_HEADERS.includes(normalizeHeader(cell)); }
  // Hora del día en ms desde celda TIME: serie de Excel (fracción del
  // día), Date, o texto hh:mm[:ss]. Inválida -> NaN (avisada, no
  // desplazada a medianoche ni al día siguiente).
  function excelTimeOfDayMs(cell) {
    if (cell instanceof Date) {
      return ((cell.getUTCHours() * 60 + cell.getUTCMinutes()) * 60 + cell.getUTCSeconds()) * 1000
        + cell.getUTCMilliseconds();
    }
    if (typeof cell === 'number' && isFinite(cell)) {
      const frac = cell - Math.floor(cell);
      return Math.round(frac * 86400000) % 86400000;
    }
    const t = String(cell == null ? '' : cell).trim();
    const ms = parseNaiveDateTime(t);
    if (!isFinite(ms)) return NaN;
    const d = new Date(ms);
    return ((d.getHours() * 60 + d.getMinutes()) * 60 + d.getSeconds()) * 1000 + d.getMilliseconds();
  }
  function parseTimeReportXLSX(arrayBuffer, XLSX, onProgress) {
    if (!XLSX) throw new Error('la librería de Excel aún no cargó; espera unos segundos y reintenta.');
    if (onProgress) onProgress({ phase: 'leyendo-excel' });
    const wb = XLSX.read(arrayBuffer instanceof ArrayBuffer ? new Uint8Array(arrayBuffer) : arrayBuffer, { type: 'array', cellDates: false });
    // DATE puede venir en otra hoja o no ser la primera columna. Si
    // varias hojas traen DATE (p. ej. una hoja resumen delante de los
    // datos), manda la de más filas de datos, no la primera en silencio.
    let best = null;
    let sheetsWithDate = 0;
    let workbookCells = 0;
    for (const name of wb.SheetNames) {
      // Topes ANTES de expandir la hoja a arreglos: el rango declarado
      // (!ref) dice filas/columnas sin materializar millones de celdas.
      const sheet = wb.Sheets[name];
      if (sheet && sheet['!ref'] && XLSX.utils.decode_range) {
        const range = XLSX.utils.decode_range(sheet['!ref']);
        const sheetRows = range.e.r - range.s.r + 1;
        const sheetCols = range.e.c - range.s.c + 1;
        checkParseLimits(sheetRows, sheetCols, 'Excel (hoja «' + name + '»)');
        workbookCells += sheetRows * sheetCols;
        if (workbookCells > PARSE_LIMITS.maxWorkbookCells) {
          throw new Error('Excel con ' + fmtNum(workbookCells) + ' celdas sumando hojas supera el máximo de ' +
            fmtNum(PARSE_LIMITS.maxWorkbookCells) + '. Deja solo la hoja de datos o divide el archivo; no se cargó.');
        }
      }
      const candidate = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });
      let headerRowIdx = -1; let dateCol = -1;
      for (let r = 0; r < candidate.length && headerRowIdx === -1; r++) {
        const row = candidate[r] || [];
        for (let c = 0; c < row.length; c++) {
          if (row[c] != null && isDateHeader(row[c])) { headerRowIdx = r; dateCol = c; break; }
        }
      }
      if (headerRowIdx === -1) continue;
      sheetsWithDate++;
      let dataCount = 0;
      for (let r = headerRowIdx + 1; r < candidate.length; r++) {
        const row = candidate[r];
        if (row && row[dateCol] != null && String(row[dateCol]).trim().length) dataCount++;
      }
      const curveCols = (candidate[headerRowIdx] || []).length - 1;
      if (!best || dataCount > best.dataCount
        || (dataCount === best.dataCount && curveCols > best.curveCols)) {
        best = { rows: candidate, headerRowIdx, dateCol, sheetName: name, dataCount, curveCols };
      }
    }
    if (!best) throw new Error('falta la columna DATE. Excel esperado: una columna DATE (o Fecha/Hora) con dd/mm/aaaa hh:mm (o serie de Excel), o DATE y TIME separados, y una columna por curva (ver Ayuda).');
    const { rows, headerRowIdx, dateCol, sheetName } = best;
    const headerRow = rows[headerRowIdx];
    // DATE y TIME en columnas separadas: se combinan en un solo índice
    // y TIME no queda como curva fantasma todo-nulos.
    let timeCol = -1;
    headerRow.forEach((cell, i) => {
      if (i !== dateCol && timeCol === -1 && cell != null && isTimeHeader(cell)) timeCol = i;
    });
    if (timeCol >= 0) {
      // Si DATE ya trae hora (no medianoche), una columna HORA/TIME es
      // una curva más, no la hora del índice: no se consume.
      const dateHasTime = rows.slice(headerRowIdx + 1).some((row) => {
        const v = row && row[dateCol];
        if (v instanceof Date) return v.getUTCHours() || v.getUTCMinutes() || v.getUTCSeconds();
        if (typeof v === 'number') return Math.abs(v - Math.floor(v)) > 1e-9;
        const m = String(v == null ? '' : v).match(/[T ](\d{1,2}):(\d{2})(?::(\d{2}))?/);
        return Boolean(m && (+m[1] || +m[2] || +(m[3] || 0)));
      });
      if (dateHasTime) timeCol = -1;
    }
    let emptyHeaders = 0;
    const colDefs = [];
    headerRow.forEach((cell, i) => {
      if (i === dateCol || i === timeCol) return;
      const s = String(cell == null ? '' : cell).trim();
      if (!s) emptyHeaders++;
      const m = s.match(/^(.*)\(([^()]*)\)\s*$/);
      let mnem = s; let unit = '';
      if (m) { mnem = m[1].trim(); unit = m[2].trim(); }
      colDefs.push({ col: i, mnem: mnem || ('Col' + (i + 1)), unit, desc: mnem || ('Col' + (i + 1)) });
    });
    const duplicateMnems = dedupeMnems(colDefs);
    const dataRows = rows.slice(headerRowIdx + 1).filter((r) => r && r[dateCol] != null && String(r[dateCol]).trim().length);
    let excelNumericDates = 0; let invalidDates = 0; let commaDecimals = 0;
    const n = dataRows.length;
    const timeArr = new Float64Array(n);
    const columns = colDefs.map(() => new Float64Array(n));
    for (let r = 0; r < n; r++) {
      if (onProgress && r > 0 && r % 20000 === 0) onProgress({ phase: 'parseando', rows: r, totalRows: n });
      const row = dataRows[r];
      const rawDate = row[dateCol];
      let baseMs;
      if (rawDate instanceof Date) {
        // Componentes ingenuos de la celda, en hora local.
        baseMs = new Date(rawDate.getUTCFullYear(), rawDate.getUTCMonth(), rawDate.getUTCDate(),
          rawDate.getUTCHours(), rawDate.getUTCMinutes(), rawDate.getUTCSeconds()).getTime();
      } else if (typeof rawDate === 'number' && rawDate > 20000 && rawDate < 90000) {
        // Serie de Excel = hora ingenua: misma hora local que si
        // viniera en texto, sin desplazamiento por zona horaria.
        excelNumericDates++;
        baseMs = excelSerialToLocalMs(rawDate);
      } else {
        baseMs = parseNaiveDateTime(rawDate);
      }
      if (timeCol >= 0 && isFinite(baseMs)) {
        // La fecha manda en el día; la hora sale de la columna TIME.
        const tod = excelTimeOfDayMs(row[timeCol]);
        if (isFinite(tod)) {
          const d = new Date(baseMs);
          baseMs = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() + tod;
        } else {
          baseMs = NaN; // hora inválida: hueco avisado, no medianoche
        }
      }
      timeArr[r] = baseMs;
      if (!isFinite(timeArr[r])) invalidDates++;
      colDefs.forEach((def, ci) => {
        let v = row[def.col];
        if (typeof v === 'string' && /^-?\d+,\d+$/.test(v.trim())) { commaDecimals++; v = v.trim().replace(',', '.'); }
        v = (v === null || v === undefined || v === '') ? NaN : Number(v);
        // Centinelas de «sin dato» de los reportes de campo: -999.25
        // (nulo LAS clasico) y -9999. Solo el valor exacto, para no
        // ocultar negativos reales pequeños.
        if (!isFinite(v) || Math.abs(v + 9999) < 1e-6 || Math.abs(v + 999.25) < 1e-6) v = NaN;
        columns[ci][r] = v;
      });
    }
    const curves = colDefs.map((def, ci) => {
      const arr = columns[ci];
      let min = Infinity; let max = -Infinity;
      for (let j = 0; j < arr.length; j++) {
        const val = arr[j];
        if (!isNaN(val) && isFinite(val)) { if (val < min) min = val; if (val > max) max = val; }
      }
      if (!isFinite(min)) { min = 0; max = 1; }
      return { mnem: def.mnem, unit: def.unit, desc: def.desc, min, max, data: arr };
    });
    let tMin = Infinity; let tMax = -Infinity;
    for (let j = 0; j < n; j++) { const v = timeArr[j]; if (isFinite(v)) { if (v < tMin) tMin = v; if (v > tMax) tMax = v; } }
    return {
      curves,
      depth: { mnem: 'DATE', unit: '', desc: 'Fecha y hora', min: isFinite(tMin) ? tMin : 0, max: isFinite(tMax) ? tMax : 1, data: timeArr },
      depthIndex: -1,
      wellInfo: {},
      indexIsTime: true,
      qualityHints: {
        excelNumericDates, invalidDates, emptyHeaders, duplicateMnems, commaDecimals, sheetName,
        dateTimeCombined: timeCol >= 0,
        sheetsWithDate,
      },
    };
  }

  const api = { escapeHTML, validColor, validScale, sanitizeTemplate, sanitizeTemplates, sanitizeTrackEntry, sanitizeCalculatedDefs, csvCell, parseLAS, parseDMYDateTime, parseNaiveDateTime, excelSerialToLocalMs, dedupeMnems, parseTimeReportXLSX, isDateHeader, isTimeHeader, PARSE_LIMITS, checkParseLimits };
  global.PerseusParse = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
