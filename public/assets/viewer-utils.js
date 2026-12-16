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
    if (curves.some((c) => c.indexData && c.indexData !== input.indexData)) {
      lines.push('# Las series de comparación se interpolan sobre el índice principal; su identidad va en el encabezado.');
    }
    if (input.exportedAt) lines.push('# Exportado: ' + input.exportedAt);
    if (input.username) lines.push('# Usuario: ' + safeStr(input.username, 80));
    const head = input.indexIsTime
      ? ['Fecha y hora', 'Epoch (ms)']
      : ['Profundidad (m)'];
    curves.forEach((c) => head.push((c.label || c.mnem) + (c.unit ? ' (' + c.unit + ')' : '')));
    lines.push(head.map(csvCell).join(','));
    const idx = input.indexData || [];
    for (let i = 0; i < idx.length; i++) {
      const d = idx[i];
      if (d == null || isNaN(d) || d < input.rangeTop || d > input.rangeBottom) continue;
      const row = input.indexIsTime ? [formatDateTime(d), Math.round(d)] : [fmtNum(d, 3)];
      curves.forEach((c) => {
        const raw = c.indexData && c.indexData !== idx ? interpolateAt(d, c.indexData, c.data) : c.data[i];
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

  /* ---------- Fase C: series por pista con origen (comparación) ----------
     Una entrada de pista es un string (curva del pozo activo, formato
     histórico de plantillas/autoguardados) o un objeto de comparación
     { mnem, compare:true, wellIdx, wellName, fileName } que apunta a la
     misma curva en otro pozo/archivo del mismo dominio, sin fusionar. */
  function sanitizeTrackEntry(entry) {
    if (typeof entry === 'string') {
      const m = entry.slice(0, 64).trim();
      return m || null;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const mnem = safeStr(entry.mnem, 64).trim();
    if (!mnem) return null;
    if (!entry.compare) return mnem;
    const out = {
      mnem, compare: true,
      wellName: safeStr(entry.wellName, 120),
      fileName: safeStr(entry.fileName, 160),
    };
    const wi = Number(entry.wellIdx);
    if (Number.isInteger(wi) && wi >= 0 && wi < 1000) out.wellIdx = wi;
    return out;
  }
  function entryMnem(entry) {
    const e = sanitizeTrackEntry(entry);
    return e == null ? '' : (typeof e === 'string' ? e : e.mnem);
  }
  function isCompareEntry(entry) {
    return Boolean(entry && typeof entry === 'object' && entry.compare && entryMnem(entry));
  }
  // Clave de estilo/color/escala: la propia es el mnem (compatibilidad);
  // la de comparación lleva identidad pozo|archivo para no chocar.
  function entryKey(entry) {
    const e = sanitizeTrackEntry(entry);
    if (e == null) return '';
    if (typeof e === 'string') return e;
    return '@cmp:' + (e.wellName || '') + '|' + (e.fileName || '') + '|' + e.mnem;
  }
  function entryLabel(entry, fallbackWellName) {
    const e = sanitizeTrackEntry(entry);
    if (e == null) return '';
    if (typeof e === 'string') return e;
    const who = e.wellName || fallbackWellName || e.fileName || 'Comparación';
    return who + ' — ' + e.mnem;
  }

  /* ---------- Fase C: conversión de unidades con presets ----------
     Factores exactos documentados; al aplicar se rellenan factor/desfase
     y unidad destino, y el usuario puede ajustarlos. Nunca se convierte
     automáticamente al cargar. */
  const UNIT_PRESETS = [
    { id: 'ft-m', label: 'ft → m', from: 'ft', to: 'm', factor: 0.3048, offset: 0, note: '1 ft = 0.3048 m exacto' },
    { id: 'm-ft', label: 'm → ft', from: 'm', to: 'ft', factor: 1 / 0.3048, offset: 0, note: '1 m = 3.280839895 ft' },
    { id: 'in-mm', label: 'in → mm', from: 'in', to: 'mm', factor: 25.4, offset: 0, note: '1 in = 25.4 mm exacto' },
    { id: 'in-cm', label: 'in → cm', from: 'in', to: 'cm', factor: 2.54, offset: 0, note: '1 in = 2.54 cm exacto' },
    { id: 'mm-in', label: 'mm → in', from: 'mm', to: 'in', factor: 1 / 25.4, offset: 0, note: '1 mm = 0.03937008 in' },
    { id: 'ppg-gcm3', label: 'ppg → g/cm³', from: 'ppg', to: 'g/cm³', factor: 0.45359237 / 3.785411784, offset: 0, note: '1 ppg = 0.1198264 g/cm³' },
    { id: 'gcm3-ppg', label: 'g/cm³ → ppg', from: 'g/cm³', to: 'ppg', factor: 3.785411784 / 0.45359237, offset: 0, note: '1 g/cm³ = 8.345404 ppg' },
    { id: 'psi-kgcm2', label: 'psi → kg/cm²', from: 'psi', to: 'kg/cm²', factor: 6894.757293168 / 98066.5, offset: 0, note: '1 psi = 0.0703070 kg/cm²' },
    { id: 'kgcm2-psi', label: 'kg/cm² → psi', from: 'kg/cm²', to: 'psi', factor: 98066.5 / 6894.757293168, offset: 0, note: '1 kg/cm² = 14.223343 psi' },
    { id: 'psi-bar', label: 'psi → bar', from: 'psi', to: 'bar', factor: 0.06894757293168, offset: 0, note: '1 psi = 0.0689476 bar' },
    { id: 'bar-psi', label: 'bar → psi', from: 'bar', to: 'psi', factor: 1 / 0.06894757293168, offset: 0, note: '1 bar = 14.503774 psi' },
    { id: 'bbl-m3', label: 'bbl → m³', from: 'bbl', to: 'm³', factor: 0.158987294928, offset: 0, note: '1 bbl = 0.1589873 m³' },
    { id: 'm3-bbl', label: 'm³ → bbl', from: 'm³', to: 'bbl', factor: 1 / 0.158987294928, offset: 0, note: '1 m³ = 6.289811 bbl' },
    { id: 'gpm-lpm', label: 'gal/min → L/min', from: 'gal/min', to: 'L/min', factor: 3.785411784, offset: 0, note: '1 gal/min = 3.785412 L/min' },
    { id: 'lpm-gpm', label: 'L/min → gal/min', from: 'L/min', to: 'gal/min', factor: 1 / 3.785411784, offset: 0, note: '1 L/min = 0.264172 gal/min' },
    { id: 'klbf-t', label: 'klbf → t', from: 'klbf', to: 't', factor: 0.45359237, offset: 0, note: '1 klbf = 0.453592 t (tonelada-fuerza)' },
    { id: 't-klbf', label: 't → klbf', from: 't', to: 'klbf', factor: 1 / 0.45359237, offset: 0, note: '1 t = 2.204623 klbf' },
    { id: 'f-c', label: '°F → °C', from: '°F', to: '°C', factor: 5 / 9, offset: -160 / 9, note: '°C = (°F − 32) × 5/9' },
    { id: 'c-f', label: '°C → °F', from: '°C', to: '°F', factor: 9 / 5, offset: 32, note: '°F = °C × 9/5 + 32' },
  ];
  function unitPresetById(id) { return UNIT_PRESETS.find((p) => p.id === id) || null; }

  /* ---------- Fase C: suavizado visual (promedio móvil centrado) ----------
     Solo vista: no altera datos, estadísticas ni exportación. Ventana en
     unidades del índice (m en profundidad, ms en tiempo; la UI convierte
     segundos a ms). Promedio centrado: [x−ventana/2, x+ventana/2].
     O(n) con dos punteros y sumas prefijas; los nulos no cuentan ni se
     inventan: si la ventana no tiene datos válidos, el resultado es NaN. */
  function smoothSeries(indexData, values, windowSize) {
    const n = values ? values.length : 0;
    const out = new Float64Array(n);
    const win = Number(windowSize);
    if (!n || !isFinite(win) || win <= 0) {
      for (let i = 0; i < n; i++) out[i] = values[i];
      return out;
    }
    const half = win / 2;
    // Sumas prefijas de válidos y conteos (índice monótono creciente o
    // decreciente: se trabaja con la posición ordenada por valor).
    const asc = n < 2 || indexData[n - 1] >= indexData[0];
    const order = [];
    for (let i = 0; i < n; i++) order.push(asc ? i : n - 1 - i);
    const prefixSum = new Float64Array(n + 1);
    const prefixCnt = new Float64Array(n + 1);
    for (let k = 0; k < n; k++) {
      const v = values[order[k]];
      const ok = v != null && isFinite(v);
      prefixSum[k + 1] = prefixSum[k] + (ok ? v : 0);
      prefixCnt[k + 1] = prefixCnt[k] + (ok ? 1 : 0);
    }
    let lo = 0, hi = 0;
    for (let k = 0; k < n; k++) {
      const x = indexData[order[k]];
      if (!isFinite(x)) { out[order[k]] = NaN; continue; }
      while (lo < n && indexData[order[lo]] < x - half) lo++;
      if (hi < lo) hi = lo;
      while (hi < n && indexData[order[hi]] <= x + half) hi++;
      const cnt = prefixCnt[hi] - prefixCnt[lo];
      out[order[k]] = cnt > 0 ? (prefixSum[hi] - prefixSum[lo]) / cnt : NaN;
    }
    return out;
  }
  function sanitizeSmoothing(style, indexIsTime) {
    const s = style && typeof style === 'object' ? style : {};
    const enabled = s.smoothing === true;
    let win = Number(s.smoothingWindow);
    if (!isFinite(win) || win <= 0) win = indexIsTime ? 30 : 10;
    // Ventana guardada en segundos (tiempo) o metros (profundidad).
    win = indexIsTime ? Math.min(3600, Math.max(1, win)) : Math.min(500, Math.max(0.1, win));
    return { smoothing: enabled, smoothingWindow: win };
  }

  /* ---------- Fase C: diezmado min/max por píxel ----------
     Reduce los puntos a dibujar conservando picos: por cada píxel del
     eje del índice emite primero/último/mínimo/máximo en orden de
     aparición. Un píxel todo nulo emite {break:true} para cortar la
     línea. Estadísticas/medición siguen sobre datos completos. */
  function decimateMinMax(indexData, values, rangeTop, rangeBottom, pixelCount) {
    const n = values ? values.length : 0;
    const pixels = Math.max(1, Math.floor(Number(pixelCount) || 1));
    const span = rangeBottom - rangeTop;
    if (!n || !(span > 0)) return [];
    const buckets = new Array(pixels);
    for (let i = 0; i < n; i++) {
      const x = indexData[i];
      if (!isFinite(x) || x < rangeTop || x > rangeBottom) continue;
      let b = Math.floor(((x - rangeTop) / span) * pixels);
      if (b >= pixels) b = pixels - 1;
      if (b < 0) b = 0;
      let bucket = buckets[b];
      if (!bucket) bucket = buckets[b] = { first: null, last: null, min: null, max: null, any: false };
      bucket.any = true;
      const y = values[i];
      if (y == null || !isFinite(y)) continue;
      const pt = { x, y, idx: i };
      if (!bucket.first) bucket.first = pt;
      bucket.last = pt;
      if (!bucket.min || y < bucket.min.y) bucket.min = pt;
      if (!bucket.max || y > bucket.max.y) bucket.max = pt;
    }
    const out = [];
    for (let b = 0; b < pixels; b++) {
      const bucket = buckets[b];
      if (!bucket) continue;
      if (!bucket.first) { out.push({ break: true }); continue; }
      const pts = [bucket.first, bucket.min, bucket.max, bucket.last]
        .filter(Boolean)
        .sort((a, c) => a.idx - c.idx);
      let prevIdx = -1;
      pts.forEach((p) => { if (p.idx !== prevIdx) { out.push(p); prevIdx = p.idx; } });
    }
    return out;
  }

  /* ---------- Fase C: curvas calculadas (parser seguro, sin eval) ----------
     Gramática: números, variables (mnemotécnicos), + − * / ^ y paréntesis,
     menos unario. Nada más: cualquier otro carácter o identificador no
     declarado es error claro. División por cero y potencias inválidas
     dan NaN (hueco), no Infinity. */
  const FORMULA_PRESETS = [
    { id: 'diff', label: 'Diferencia (A − B)', formula: 'A - B', note: 'Sustituye A y B por tus curvas.' },
    { id: 'sum', label: 'Suma (A + B)', formula: 'A + B', note: 'Sustituye A y B por tus curvas.' },
    { id: 'prod', label: 'Producto (A × B)', formula: 'A * B', note: 'Sustituye A y B por tus curvas.' },
    { id: 'ratio', label: 'Cociente (A / B)', formula: 'A / B', note: 'División por cero = hueco. Sustituye A y B.' },
    { id: 'avg', label: 'Promedio de dos ((A + B) / 2)', formula: '(A + B) / 2', note: 'Sustituye A y B por tus curvas.' },
    { id: 'mse', label: 'MSE aprox. (validar fórmula y unidades)',
      formula: '(WOB*1000)/(3.14159*8.5*8.5/4) + (120*3.14159*RPM*TORQ)/((3.14159*8.5*8.5/4)*ROP)',
      note: 'Preset EDITABLE para validar por ti: supone WOB en klb, TORQ en ft·lbf, RPM en rev/min, ROP en ft/h y barrena de 8.5 in; resultado en psi aprox. Cambia el diámetro y las curvas a los tuyos antes de usarlo.' },
  ];
  function tokenizeFormula(expr) {
    const s = String(expr || '');
    if (s.length > 500) throw new Error('La fórmula es demasiado larga (máximo 500 caracteres).');
    const tokens = [];
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (/\s/.test(ch)) { i++; continue; }
      if ('+-*/^()'.includes(ch)) { tokens.push({ type: ch }); i++; continue; }
      if (/[0-9.]/.test(ch)) {
        const m = s.slice(i).match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/);
        if (!m) throw new Error('Número no válido en la fórmula, cerca de «' + s.slice(i, i + 12) + '».');
        tokens.push({ type: 'num', value: Number(m[0]) });
        i += m[0].length;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        const m = s.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/);
        tokens.push({ type: 'var', value: m[0] });
        i += m[0].length;
        continue;
      }
      throw new Error('Carácter no permitido en la fórmula: «' + ch + '». Solo curvas, números, + − * / ^ y paréntesis.');
    }
    return tokens;
  }
  function compileFormula(expr, allowedVars) {
    const allowed = new Set(allowedVars || []);
    const tokens = tokenizeFormula(expr);
    if (!tokens.length) throw new Error('Escribe una fórmula, por ejemplo ROP / WOB.');
    let pos = 0;
    const vars = new Set();
    const peek = () => tokens[pos];
    function parseExpr() {
      let node = parseTerm();
      while (peek() && (peek().type === '+' || peek().type === '-')) {
        const op = tokens[pos++].type;
        node = { type: 'bin', op, left: node, right: parseTerm() };
      }
      return node;
    }
    function parseTerm() {
      let node = parseUnary();
      while (peek() && (peek().type === '*' || peek().type === '/')) {
        const op = tokens[pos++].type;
        node = { type: 'bin', op, left: node, right: parseUnary() };
      }
      return node;
    }
    // La potencia liga más que el menos unario: -2^2 = -(2^2) = -4.
    function parsePower() {
      const base = parseAtom();
      if (peek() && peek().type === '^') {
        pos++;
        return { type: 'bin', op: '^', left: base, right: parseUnary() };
      }
      return base;
    }
    function parseUnary() {
      if (peek() && peek().type === '-') { pos++; return { type: 'neg', arg: parseUnary() }; }
      if (peek() && peek().type === '+') { pos++; return parseUnary(); }
      return parsePower();
    }
    function parseAtom() {
      const t = peek();
      if (!t) throw new Error('La fórmula termina incompleta: falta un número o una curva.');
      if (t.type === 'num') { pos++; return { type: 'num', value: t.value }; }
      if (t.type === 'var') {
        pos++;
        if (!allowed.has(t.value)) {
          throw new Error('«' + t.value + '» no es una curva elegida. Elige las curvas de la fórmula o corrige el nombre.');
        }
        vars.add(t.value);
        return { type: 'var', value: t.value };
      }
      if (t.type === '(') {
        pos++;
        const node = parseExpr();
        if (!peek() || peek().type !== ')') throw new Error('Falta cerrar un paréntesis en la fórmula.');
        pos++;
        return node;
      }
      throw new Error('Se esperaba un número, una curva o «(» y llegó «' + t.type + '».');
    }
    const ast = parseExpr();
    if (pos < tokens.length) throw new Error('Sobran símbolos al final de la fórmula: «' + tokens.slice(pos).map((t) => t.value || t.type).join(' ') + '».');
    if (!vars.size) throw new Error('La fórmula debe usar al menos una curva.');
    return { ast, vars: Array.from(vars) };
  }
  function evaluateFormula(ast, getVar) {
    if (!ast) return NaN;
    if (ast.type === 'num') return ast.value;
    if (ast.type === 'var') {
      const v = getVar(ast.value);
      return v == null || !isFinite(v) ? NaN : v;
    }
    if (ast.type === 'neg') {
      const v = evaluateFormula(ast.arg, getVar);
      return isFinite(v) ? -v : NaN;
    }
    const a = evaluateFormula(ast.left, getVar);
    const b = evaluateFormula(ast.right, getVar);
    if (!isFinite(a) || !isFinite(b)) return NaN;
    let r;
    if (ast.op === '+') r = a + b;
    else if (ast.op === '-') r = a - b;
    else if (ast.op === '*') r = a * b;
    else if (ast.op === '/') r = b === 0 ? NaN : a / b;
    else if (ast.op === '^') r = Math.pow(a, b);
    else return NaN;
    return isFinite(r) ? r : NaN;
  }
  function interpolateAt(targetX, srcX, srcY) {
    const n = srcX ? srcX.length : 0;
    if (!n || !isFinite(targetX)) return NaN;
    const asc = srcX[n - 1] >= srcX[0];
    if (asc ? (targetX < srcX[0] || targetX > srcX[n - 1]) : (targetX > srcX[0] || targetX < srcX[n - 1])) return NaN;
    let lo = 0, hi = n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (srcX[mid] === targetX) return srcY[mid];
      if (asc ? srcX[mid] < targetX : srcX[mid] > targetX) lo = mid + 1;
      else hi = mid - 1;
    }
    const i1 = lo, i0 = lo - 1;
    if (i0 < 0 || i1 >= n) return NaN;
    const x0 = srcX[i0], x1 = srcX[i1], y0 = srcY[i0], y1 = srcY[i1];
    if (!isFinite(y0) || !isFinite(y1) || x1 === x0) return NaN;
    return y0 + ((targetX - x0) * (y1 - y0)) / (x1 - x0);
  }
  // seriesByVar: { MNEM: {index, data} }. Alinea sobre targetIndex por
  // interpolación; donde una variable no tiene dato, el resultado es NaN.
  function computeCalculated(targetIndex, seriesByVar, compiled) {
    const n = targetIndex ? targetIndex.length : 0;
    const out = new Float64Array(n);
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < n; i++) {
      const x = targetIndex[i];
      const v = evaluateFormula(compiled.ast, (name) => {
        const s = seriesByVar[name];
        return s ? interpolateAt(x, s.index, s.data) : NaN;
      });
      out[i] = v;
      if (isFinite(v)) { if (v < min) min = v; if (v > max) max = v; }
    }
    if (!isFinite(min)) { min = 0; max = 1; }
    return { data: out, min, max };
  }
  function sanitizeCalculatedDef(def) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) return null;
    const mnem = safeStr(def.mnem, 64).trim();
    const formula = safeStr(def.formula, 500).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(mnem) || !formula) return null;
    const vars = Array.isArray(def.vars)
      ? def.vars.filter((v) => typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v)).slice(0, 20)
      : [];
    if (!vars.length || vars.includes(mnem)) return null;
    try { compileFormula(formula, vars); } catch (_) { return null; }
    return { mnem, formula, vars, unit: safeStr(def.unit, 32) };
  }

  const api = {
    normalizeText, formatDateTime, safeFilename, SYNONYMS, expandQuery, curveMatches,
    sanitizeMnemList, pushRecent, percentile, selectionStats, statsTableTSV, fmtNum,
    sanitizeThresholds, thresholdState, percentileScale, ANNOTATION_CATEGORIES,
    sanitizeAnnotations, annotationsCsv, buildReportCsv, qualityReport,
    reportHeader, legendEntries, csvCell,
    sanitizeTrackEntry, entryMnem, isCompareEntry, entryKey, entryLabel,
    UNIT_PRESETS, unitPresetById, smoothSeries, sanitizeSmoothing,
    decimateMinMax, FORMULA_PRESETS, compileFormula, evaluateFormula,
    interpolateAt, computeCalculated, sanitizeCalculatedDef,
  };
  global.PerseusUtils = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
