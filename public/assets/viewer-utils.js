/**
 * Utilidades puras del visor Perseus (Fases A/B de utilidades, v1.2.0).
 * Sin DOM ni red: estadísticas de tramo, CSV de reporte, anotaciones,
 * sinónimos de búsqueda, umbrales, autoescala y parte de calidad.
 * Se usa en el visor y en tests de Node con el mismo código.
 */
(function (global) {
  'use strict';

  function normalizeText(s) {
    return String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  }
  function safeStr(v, max) { return typeof v === 'string' ? v.slice(0, max || 200) : ''; }
  function finiteOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return isFinite(n) ? n : null;
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function formatDateTime(ms) {
    const d = new Date(ms);
    if (isNaN(d.getTime())) return '';
    return pad(d.getDate()) + '/' + pad(d.getMonth() + 1) + '/' + d.getFullYear() + ' ' +
      pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function safeFilename(s, fallback) {
    const clean = normalizeText(s).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
    return clean || fallback || 'perseus';
  }

  /* ---------- Sinónimos de campo (editables/ampliables) ----------
     Diccionario inicial prudente de mnemotécnicos comunes de perforación.
     No afirma que sean los de los archivos del usuario: si su fuente usa
     otros nombres, se amplía aquí y la búsqueda los entiende. */
  const SYNONYMS = {
    rop: ['rop', 'ritmo', 'velocidad de perforacion', 'penetracion', 'rate of penetration'],
    wob: ['wob', 'peso sobre barrena', 'peso sobre la barrena', 'weight on bit'],
    rpm: ['rpm', 'rotacion', 'rotaria', 'revoluciones'],
    torq: ['torq', 'tqx', 'torque', 'par', 'torque de rotaria'],
    spp: ['spp', 'presion de bomba', 'standpipe', 'presion standpipe', 'presion de standpipe'],
    gpm: ['gpm', 'flujo', 'caudal', 'flow', 'gasto', 'flujo de bomba'],
    ecd: ['ecd', 'densidad circulante', 'densidad equivalente'],
    mw: ['mw', 'densidad', 'densidad de lodo', 'mud weight', 'peso de lodo'],
    hkld: ['hkld', 'hookload', 'carga de gancho', 'peso de sarta', 'hook load'],
    temp: ['temp', 'temperatura', 'temperature'],
    pres: ['pres', 'presion', 'pressure'],
    flow: ['flow', 'flujo', 'caudal', 'gpm'],
    depth: ['dept', 'depth', 'profundidad', 'md', 'tvd'],
    bpos: ['bpos', 'posicion de bloque', 'block position'],
    spm: ['spm', 'emboladas', 'strokes', 'bombas'],
    totalgas: ['totalgas', 'gas total', 'gas'],
  };
  // Alias inverso: cada alias apunta a su grupo completo.
  const ALIAS_TO_GROUP = {};
  Object.keys(SYNONYMS).forEach((key) => {
    SYNONYMS[key].forEach((alias) => { ALIAS_TO_GROUP[normalizeText(alias)] = SYNONYMS[key]; });
  });
  function expandQuery(query) {
    const q = normalizeText(query);
    if (!q) return [];
    const terms = new Set([q]);
    // Coincidencia de grupo completo si la consulta es un alias conocido
    // o contiene un alias como palabra.
    Object.keys(ALIAS_TO_GROUP).forEach((alias) => {
      if (alias === q || q.split(/\s+/).includes(alias) || alias.split(/\s+/).includes(q)) {
        ALIAS_TO_GROUP[alias].forEach((t) => terms.add(normalizeText(t)));
      }
    });
    return Array.from(terms);
  }
  function curveMatches(mnem, desc, query) {
    const q = normalizeText(query);
    if (!q) return true;
    const hayMnem = normalizeText(mnem);
    const hayDesc = normalizeText(desc);
    if (hayMnem.includes(q) || hayDesc.includes(q)) return true;
    return expandQuery(q).some((t) => t.length >= 2 && (hayMnem === t || hayMnem.includes(t) || hayDesc.includes(t)));
  }

  /* ---------- Favoritos y recientes (por usuario) ---------- */
  function sanitizeMnemList(list, max) {
    if (!Array.isArray(list)) return [];
    const out = [];
    list.forEach((m) => {
      const s = safeStr(m, 64).trim();
      if (s && !out.includes(s)) out.push(s);
    });
    return out.slice(0, max || 100);
  }
  function pushRecent(list, mnem, max) {
    const clean = sanitizeMnemList(list, max || 20).filter((m) => m !== mnem);
    if (mnem) clean.unshift(String(mnem).slice(0, 64));
    return clean.slice(0, max || 20);
  }

  /* ---------- Estadísticas de tramo ---------- */
  function percentile(sorted, p) {
    if (!sorted.length) return NaN;
    if (sorted.length === 1) return sorted[0];
    const rank = (p / 100) * (sorted.length - 1);
    const lo = Math.floor(rank);
    const hi = Math.ceil(rank);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
  }
  // indexData/values: arreglos alineados; i1<=i2; conversión factor/desfase.
  function selectionStats(indexData, values, i1, i2, multiplier, offset) {
    const mult = isFinite(Number(multiplier)) ? Number(multiplier) : 1;
    const off = isFinite(Number(offset)) ? Number(offset) : 0;
    const total = Math.max(0, i2 - i1 + 1);
    const vals = [];
    let min = Infinity, max = -Infinity, minAt = NaN, maxAt = NaN, sum = 0;
    let first = NaN, last = NaN, firstAt = NaN, lastAt = NaN;
    // Regresión lineal valor vs índice para la pendiente.
    let sx = 0, sy = 0, sxx = 0, sxy = 0, nReg = 0;
    const x0 = indexData[i1];
    for (let k = i1; k <= i2; k++) {
      const raw = values[k];
      if (raw == null || isNaN(raw) || !isFinite(raw)) continue;
      const v = raw * mult + off;
      if (!isFinite(v)) continue;
      vals.push(v);
      sum += v;
      if (v < min) { min = v; minAt = indexData[k]; }
      if (v > max) { max = v; maxAt = indexData[k]; }
      if (isNaN(first)) { first = v; firstAt = indexData[k]; }
      last = v; lastAt = indexData[k];
      const x = indexData[k] - x0;
      if (isFinite(x)) { sx += x; sy += v; sxx += x * x; sxy += x * v; nReg++; }
    }
    const n = vals.length;
    if (!n) {
      return { n: 0, total, nullPct: total ? 100 : 0, min: NaN, max: NaN, minAt: NaN, maxAt: NaN,
        mean: NaN, median: NaN, p10: NaN, p90: NaN, std: NaN, first: NaN, last: NaN, slope: NaN };
    }
    const sorted = vals.slice().sort((a, b) => a - b);
    const mean = sum / n;
    let varSum = 0;
    vals.forEach((v) => { varSum += (v - mean) * (v - mean); });
    const std = n > 1 ? Math.sqrt(varSum / (n - 1)) : 0;
    let slope = NaN;
    if (nReg > 1) {
      const den = nReg * sxx - sx * sx;
      if (den !== 0) slope = (nReg * sxy - sx * sy) / den;
    }
    return {
      n, total, nullPct: total ? ((total - n) / total) * 100 : 0,
      min, max, minAt, maxAt, mean, median: percentile(sorted, 50),
      p10: percentile(sorted, 10), p90: percentile(sorted, 90), std,
      first, last, firstAt, lastAt, slope,
    };
  }
  function fmtNum(v, digits) {
    if (v == null || isNaN(v) || !isFinite(v)) return '—';
    const d = digits == null ? 2 : digits;
    return Number(v).toFixed(d);
  }
  // Tabla TSV lista para pegar en reporte/Excel.
  function statsTableTSV(rows, indexIsTime) {
    const head = ['Curva', 'Unidad', 'n', '% nulos', 'Min', indexIsTime ? 'Hora min' : 'Prof. min',
      'Max', indexIsTime ? 'Hora max' : 'Prof. max', 'Promedio', 'Mediana', 'P10', 'P90',
      'Desv. est.', 'Inicia', 'Finaliza', indexIsTime ? 'Pendiente/hora' : 'Pendiente/m'];
    const lines = [head.join('\t')];
    (rows || []).forEach((r) => {
      const s = r.stats;
      const at = (v) => indexIsTime ? formatDateTime(v) : fmtNum(v);
      const slope = indexIsTime && isFinite(s.slope) ? s.slope * 3600000 : s.slope;
      lines.push([
        r.mnem, r.unit || '', s.n, fmtNum(s.nullPct, 1), fmtNum(s.min), at(s.minAt),
        fmtNum(s.max), at(s.maxAt), fmtNum(s.mean), fmtNum(s.median), fmtNum(s.p10),
        fmtNum(s.p90), fmtNum(s.std), fmtNum(s.first), fmtNum(s.last),
        isFinite(slope) ? fmtNum(slope, 4) : '—',
      ].join('\t'));
    });
    return lines.join('\n');
  }

  /* ---------- Umbrales visuales (referencia, no alarma certificada) ---------- */
  function sanitizeThresholds(style) {
    const s = style && typeof style === 'object' ? style : {};
    let lo = finiteOrNull(s.thresholdMin);
    let hi = finiteOrNull(s.thresholdMax);
    if (lo != null && hi != null && lo > hi) { const t = lo; lo = hi; hi = t; }
    return { thresholdMin: lo, thresholdMax: hi };
  }
  function thresholdState(value, style) {
    if (value == null || isNaN(value) || !isFinite(value)) return null;
    const t = sanitizeThresholds(style);
    if (t.thresholdMax != null && value > t.thresholdMax) return 'alto';
    if (t.thresholdMin != null && value < t.thresholdMin) return 'bajo';
    return null;
  }

  /* ---------- Autoescala por percentiles ---------- */
  function percentileScale(values, i1, i2, multiplier, offset, pLo, pHi) {
    const mult = isFinite(Number(multiplier)) ? Number(multiplier) : 1;
    const off = isFinite(Number(offset)) ? Number(offset) : 0;
    const vals = [];
    const from = Math.max(0, i1 == null ? 0 : i1);
    const to = Math.min(values.length - 1, i2 == null ? values.length - 1 : i2);
    for (let k = from; k <= to; k++) {
      const raw = values[k];
      if (raw == null || isNaN(raw) || !isFinite(raw)) continue;
      const v = raw * mult + off;
      if (isFinite(v)) vals.push(v);
    }
    if (!vals.length) return null;
    vals.sort((a, b) => a - b);
    let lo = percentile(vals, pLo == null ? 1 : pLo);
    let hi = percentile(vals, pHi == null ? 99 : pHi);
    if (!(hi > lo)) { lo = vals[0]; hi = vals[vals.length - 1]; }
    if (!(hi > lo)) { hi = lo + 1; }
    return { min: lo, max: hi, n: vals.length };
  }

  /* ---------- Anotaciones de evento ---------- */
  const ANNOTATION_CATEGORIES = ['Evento', 'Conexión', 'Pérdida', 'Torque', 'Otro'];
  function sanitizeAnnotations(list) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, 500).map((a, i) => {
      if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
      const val = finiteOrNull(a.val);
      if (val == null) return null;
      return {
        id: safeStr(a.id, 64) || ('ev-' + i + '-' + Math.round(val)),
        val,
        domain: a.domain === 'time' ? 'time' : 'depth',
        mnem: safeStr(a.mnem, 64),
        category: ANNOTATION_CATEGORIES.includes(a.category) ? a.category : 'Evento',
        text: safeStr(a.text, 500),
        createdAt: safeStr(a.createdAt, 40),
        wellName: safeStr(a.wellName, 120),
      };
    }).filter(Boolean).sort((a, b) => a.val - b.val);
  }
  function csvCell(v) {
    let t = v == null || (typeof v === 'number' && !isFinite(v)) ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
    return '"' + t.replace(/"/g, '""') + '"';
  }
  function annotationsCsv(annotations, indexIsTime) {
    const lines = [[indexIsTime ? 'Fecha y hora' : 'Profundidad (m)', 'Dominio', 'Categoría', 'Curva', 'Nota', 'Pozo', 'Creada'].map(csvCell).join(',')];
    sanitizeAnnotations(annotations).forEach((a) => {
      lines.push([
        a.domain === 'time' ? formatDateTime(a.val) : fmtNum(a.val),
        a.domain === 'time' ? 'Tiempo' : 'Profundidad',
        a.category, a.mnem, a.text, a.wellName, a.createdAt,
      ].map(csvCell).join(','));
    });
    return lines.join('\n') + '\n';
  }

  /* ---------- CSV de reporte (valores convertidos) ---------- */
  // input: { wellName, fileName, indexIsTime, indexData, curves:[{mnem,unit,desc,data,multiplier,offset}],
  //          rangeTop, rangeBottom, exportedAt, username }
  function buildReportCsv(input) {
    const curves = (input.curves || []).filter((c) => c && c.data);
    const lines = [];
    lines.push('# Perseus — CSV de reporte');
    lines.push('# Pozo: ' + safeStr(input.wellName, 120));
    if (input.fileName) lines.push('# Archivo: ' + safeStr(input.fileName, 160));
    lines.push('# Dominio: ' + (input.indexIsTime ? 'Tiempo' : 'Profundidad'));
    lines.push('# Rango: ' + (input.indexIsTime
      ? formatDateTime(input.rangeTop) + ' a ' + formatDateTime(input.rangeBottom)
      : fmtNum(input.rangeTop) + ' m a ' + fmtNum(input.rangeBottom) + ' m'));
    lines.push('# Valores convertidos con factor/desfase de pantalla (no crudos).');
    if (input.exportedAt) lines.push('# Exportado: ' + input.exportedAt);
    if (input.username) lines.push('# Usuario: ' + safeStr(input.username, 80));
    const head = input.indexIsTime
      ? ['Fecha y hora', 'Epoch (ms)']
      : ['Profundidad (m)'];
    curves.forEach((c) => head.push(c.mnem + (c.unit ? ' (' + c.unit + ')' : '')));
    lines.push(head.map(csvCell).join(','));
    const idx = input.indexData || [];
    for (let i = 0; i < idx.length; i++) {
      const d = idx[i];
      if (d == null || isNaN(d) || d < input.rangeTop || d > input.rangeBottom) continue;
      const row = input.indexIsTime ? [formatDateTime(d), Math.round(d)] : [fmtNum(d, 3)];
      curves.forEach((c) => {
        const raw = c.data[i];
        if (raw == null || isNaN(raw) || !isFinite(raw)) { row.push(''); return; }
        const mult = isFinite(Number(c.multiplier)) ? Number(c.multiplier) : 1;
        const off = isFinite(Number(c.offset)) ? Number(c.offset) : 0;
        row.push(fmtNum(raw * mult + off, 4));
      });
      lines.push(row.map(csvCell).join(','));
    }
    return lines.join('\n') + '\n';
  }

  /* ---------- Parte de calidad al cargar ---------- */
  function qualityReport(parsed, fileName) {
    const lines = [];
    const idx = parsed && parsed.depth && parsed.depth.data ? parsed.depth.data : [];
    const curves = (parsed && parsed.curves ? parsed.curves : []).filter((c) => c !== parsed.depth);
    const n = idx.length;
    if (!n) return { lines: ['Calidad: sin filas de datos.'], warnings: 1 };
    let warnings = 0;
    let duplicates = 0, disorder = 0, nullIndex = 0;
    const steps = [];
    for (let i = 0; i < n; i++) {
      if (idx[i] == null || isNaN(idx[i]) || !isFinite(idx[i])) { nullIndex++; continue; }
      if (i > 0 && isFinite(idx[i - 1])) {
        const step = idx[i] - idx[i - 1];
        if (step === 0) duplicates++;
        else if (step < 0) disorder++;
        else steps.push(step);
      }
    }
    steps.sort((a, b) => a - b);
    const medianStep = steps.length ? percentile(steps, 50) : NaN;
    let bigGaps = 0, maxGap = 0;
    if (isFinite(medianStep) && medianStep > 0) {
      steps.forEach((s) => { if (s > medianStep * 10) bigGaps++; if (s > maxGap) maxGap = s; });
    }
    const rangeTxt = parsed.indexIsTime
      ? formatDateTime(idx[0]) + ' a ' + formatDateTime(idx[n - 1])
      : fmtNum(idx[0], 1) + ' a ' + fmtNum(idx[n - 1], 1) + ' ' + ((parsed.depth && parsed.depth.unit) || 'm');
    lines.push('Calidad ' + (fileName ? '(' + fileName + ') ' : '') + ': ' + n.toLocaleString('es-MX') +
      ' filas, ' + curves.length + ' curvas, rango ' + rangeTxt +
      (isFinite(medianStep) ? ', paso mediano ' + (parsed.indexIsTime ? fmtNum(medianStep / 1000, 1) + ' s' : fmtNum(medianStep, 3) + ' m') : '') + '.');
    if (nullIndex) { warnings++; lines.push('Calidad: ' + nullIndex + ' filas con índice nulo.'); }
    if (duplicates) { warnings++; lines.push('Calidad: ' + duplicates + ' índices duplicados (misma ' + (parsed.indexIsTime ? 'hora' : 'profundidad') + ').'); }
    if (disorder) { warnings++; lines.push('Calidad: índice desordenado en ' + disorder + ' pasos (no crece siempre); la navegación puede verse rara.'); }
    if (bigGaps) {
      warnings++;
      lines.push('Calidad: ' + bigGaps + ' huecos grandes (mayores a 10× el paso mediano; el mayor: ' +
        (parsed.indexIsTime ? fmtNum(maxGap / 60000, 1) + ' min' : fmtNum(maxGap, 1) + ' m') + ').');
    }
    const hints = parsed.qualityHints || {};
    if (hints.excelNumericDates) {
      warnings++;
      lines.push('Calidad: ' + hints.excelNumericDates + ' fechas venían como número de serie de Excel y se convirtieron a fecha/hora.');
    }
    if (!parsed.indexIsTime) {
      const unit = normalizeText(parsed.depth && parsed.depth.unit);
      const maxIdx = Math.max.apply(null, Array.from(idx).filter(isFinite));
      if (['ft', 'feet', 'foot', 'pies', 'pie'].includes(unit)) {
        warnings++;
        lines.push('Calidad: la unidad del índice dice «' + parsed.depth.unit + '» (pies), no metros. Deducción: revisa si debes convertir con factor 0.3048.');
      } else if (isFinite(maxIdx) && maxIdx > 15000) {
        warnings++;
        lines.push('Calidad: profundidad máxima ' + fmtNum(maxIdx, 0) + ' muy alta para metros. Deducción: podría venir en pies; verifícalo antes de interpretar.');
      }
    }
    const badCurves = [];
    curves.forEach((c) => {
      let nulls = 0, first = NaN, constant = true;
      for (let i = 0; i < c.data.length; i++) {
        const v = c.data[i];
        if (v == null || isNaN(v) || !isFinite(v)) nulls++;
        else if (isNaN(first)) first = v;
        else if (v !== first) constant = false;
      }
      const pct = c.data.length ? (nulls / c.data.length) * 100 : 100;
      if (pct >= 99.5) badCurves.push(c.mnem + ' todo nulos');
      else if (constant && nulls < c.data.length) badCurves.push(c.mnem + ' constante');
      else if (pct >= 50) badCurves.push(c.mnem + ' ' + fmtNum(pct, 0) + '% nulos');
    });
    if (badCurves.length) {
      warnings++;
      lines.push('Calidad: curvas a revisar: ' + badCurves.slice(0, 12).join(', ') + (badCurves.length > 12 ? ' y ' + (badCurves.length - 12) + ' más' : '') + '.');
    }
    if (!warnings) lines.push('Calidad: sin avisos (índice ordenado, sin duplicados ni huecos grandes).');
    return { lines, warnings, rows: n, duplicates, disorder, bigGaps, medianStep };
  }

  /* ---------- Encabezado/leyenda de imagen de reporte ---------- */
  function reportHeader(input) {
    const lines = [];
    lines.push('PERSEUS — ' + (safeStr(input.wellName, 120) || 'Pozo'));
    const meta = [];
    if (input.fileName) meta.push('Archivo: ' + safeStr(input.fileName, 160));
    meta.push(input.indexIsTime ? 'Dominio: Tiempo' : 'Dominio: Profundidad');
    meta.push('Rango: ' + (input.indexIsTime
      ? formatDateTime(input.rangeTop) + ' a ' + formatDateTime(input.rangeBottom)
      : fmtNum(input.rangeTop, 1) + ' m a ' + fmtNum(input.rangeBottom, 1) + ' m'));
    if (input.selectionTop != null && input.selectionBottom != null) {
      meta.push('Selección: ' + (input.indexIsTime
        ? formatDateTime(input.selectionTop) + ' a ' + formatDateTime(input.selectionBottom)
        : fmtNum(input.selectionTop, 1) + ' m a ' + fmtNum(input.selectionBottom, 1) + ' m'));
    }
    if (input.exportedAt) meta.push('Exportado: ' + input.exportedAt);
    if (input.username) meta.push('Usuario: ' + safeStr(input.username, 80));
    lines.push(meta.join('  ·  '));
    return lines;
  }
  function legendEntries(curves) {
    return (curves || []).map((c) => ({
      mnem: safeStr(c.mnem, 64),
      color: typeof c.color === 'string' ? c.color : '#4fd6c9',
      label: safeStr(c.mnem, 64) + (c.unit ? ' (' + safeStr(c.unit, 32) + ')' : '') +
        '  ' + fmtNum(c.min) + ' a ' + fmtNum(c.max) + '  ' + String(c.scale || 'lin').toUpperCase(),
    }));
  }

  const api = {
    normalizeText, formatDateTime, safeFilename, SYNONYMS, expandQuery, curveMatches,
    sanitizeMnemList, pushRecent, percentile, selectionStats, statsTableTSV, fmtNum,
    sanitizeThresholds, thresholdState, percentileScale, ANNOTATION_CATEGORIES,
    sanitizeAnnotations, annotationsCsv, buildReportCsv, qualityReport,
    reportHeader, legendEntries, csvCell,
  };
  global.PerseusUtils = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
