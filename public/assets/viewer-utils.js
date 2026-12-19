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
      const s = safeStr(m, 200).trim();
      if (s && !out.includes(s)) out.push(s);
    });
    return out.slice(0, max || 100);
  }
  function pushRecent(list, mnem, max) {
    const clean = sanitizeMnemList(list, max || 20).filter((m) => m !== mnem);
    if (mnem) clean.unshift(String(mnem).slice(0, 200));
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
  /* ---------- Metadatos del índice (Paquete C) ----------
     Monotonía y paso mediano se calculan UNA vez por arreglo de índice
     (WeakMap por identidad; los datos cargados son inmutables y un
     arreglo nuevo recalcula). Con eso el diezmado y las estadísticas
     recortan al rango visible con búsqueda binaria en vez de recorrer
     toda la serie en cada redibujo, y sin asignar un objeto por
     muestra. Si la longitud cambia, se recalcula. */
  const indexMetaCache = new WeakMap();
  function indexMeta(indexData) {
    if (!indexData || typeof indexData !== 'object') return null;
    const n = indexData.length || 0;
    let meta = indexMetaCache.get(indexData);
    if (meta && meta.n === n) return meta;
    let dir = 0; // 1 ascendente, -1 descendente, 0 desordenado/con nulos
    {
      let seenDir = 0; let bad = false; let prev = NaN;
      for (let i = 0; i < n; i++) {
        const x = indexData[i];
        if (!isFinite(x)) { bad = true; prev = NaN; continue; }
        if (isFinite(prev)) {
          const d = x > prev ? 1 : (x < prev ? -1 : 0);
          if (d !== 0) {
            if (seenDir === 0) seenDir = d;
            else if (seenDir !== d) bad = true;
          }
        }
        prev = x;
      }
      dir = bad ? 0 : seenDir;
    }
    // Paso mediano muestreado (mismo criterio que v1.5.1) para
    // detectar huecos reales >20× paso sin cortar por zoom.
    let gapLimit = Infinity;
    const diffs = [];
    const stride = Math.max(1, Math.floor(n / 2000));
    for (let i = stride; i < n; i += stride) {
      const d = Math.abs(indexData[i] - indexData[i - stride]);
      if (isFinite(d) && d > 0) diffs.push(d / stride);
    }
    if (diffs.length) {
      diffs.sort((a, b) => a - b);
      const median = diffs[Math.floor(diffs.length / 2)];
      if (median > 0) gapLimit = median * 20;
    }
    meta = { n, dir, gapLimit };
    indexMetaCache.set(indexData, meta);
    return meta;
  }
  // Ventana de índices [i0, i1] (en orden de archivo) cuyo valor de
  // índice cae en [a, b], con búsqueda binaria si el índice es
  // monótono. Devuelve null si no es monótono (recorrer todo).
  // offset desplaza el índice (alineación de comparación).
  function indexWindow(indexData, a, b, offset) {
    const meta = indexMeta(indexData);
    if (!meta || meta.dir === 0 || !meta.n) return null;
    const off = offset || 0;
    const n = meta.n;
    // lowerBound sobre la coordenada creciente t = dir*x.
    const bound = (target, upper) => {
      let lo = 0, hi = n;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const t = meta.dir * (indexData[mid] + off);
        if (upper ? t <= target : t < target) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    let i0, i1;
    if (meta.dir > 0) { i0 = bound(a, false); i1 = bound(b, true) - 1; }
    else { i0 = bound(-b, false); i1 = bound(-a, true) - 1; }
    return { i0, i1, dir: meta.dir };
  }

  // Núcleo de estadísticas sobre iFrom..iTo paso step (orden de
  // índice creciente para primero/último coherentes). Sin arreglos
  // de objetos: valores válidos en un Float64Array reutilizable como
  // buffer de percentiles.
  function statsCore(indexData, values, iFrom, iTo, step, total, multiplier, offset) {
    const mult = isFinite(Number(multiplier)) ? Number(multiplier) : 1;
    const off = isFinite(Number(offset)) ? Number(offset) : 0;
    const count = total == null ? Math.abs(iTo - iFrom) + 1 : total;
    const buf = new Float64Array(Math.max(0, Math.abs(iTo - iFrom) + 1));
    let n = 0;
    let min = Infinity, max = -Infinity, minAt = NaN, maxAt = NaN, sum = 0;
    let first = NaN, last = NaN, firstAt = NaN, lastAt = NaN;
    let sx = 0, sy = 0, sxx = 0, sxy = 0, nReg = 0;
    let x0 = NaN;
    for (let k = iFrom; step > 0 ? k <= iTo : k >= iTo; k += step) {
      if (isFinite(indexData[k])) { x0 = indexData[k]; break; }
    }
    for (let k = iFrom; step > 0 ? k <= iTo : k >= iTo; k += step) {
      const raw = values[k];
      if (raw == null || !isFinite(raw)) continue;
      const v = raw * mult + off;
      if (!isFinite(v)) continue;
      buf[n++] = v;
      sum += v;
      if (v < min) { min = v; minAt = indexData[k]; }
      if (v > max) { max = v; maxAt = indexData[k]; }
      if (isNaN(first)) { first = v; firstAt = indexData[k]; }
      last = v; lastAt = indexData[k];
      const x = indexData[k] - x0;
      if (isFinite(x)) { sx += x; sy += v; sxx += x * x; sxy += x * v; nReg++; }
    }
    if (!n) {
      return { n: 0, total: count, nullPct: count ? 100 : 0, min: NaN, max: NaN, minAt: NaN, maxAt: NaN,
        mean: NaN, median: NaN, p10: NaN, p90: NaN, std: NaN, first: NaN, last: NaN, slope: NaN };
    }
    const sorted = buf.subarray(0, n).slice().sort();
    const mean = sum / n;
    let varSum = 0;
    for (let i = 0; i < n; i++) varSum += (buf[i] - mean) * (buf[i] - mean);
    const std = n > 1 ? Math.sqrt(varSum / (n - 1)) : 0;
    let slope = NaN;
    if (nReg > 1) {
      const den = nReg * sxx - sx * sx;
      if (den !== 0) slope = (nReg * sxy - sx * sy) / den;
    }
    return {
      n, total: count, nullPct: count ? ((count - n) / count) * 100 : 0,
      min, max, minAt, maxAt, mean, median: percentile(sorted, 50),
      p10: percentile(sorted, 10), p90: percentile(sorted, 90), std,
      first, last, firstAt, lastAt, slope,
    };
  }
  // indexData/values: arreglos alineados; i1<=i2; conversión factor/desfase.
  function selectionStats(indexData, values, i1, i2, multiplier, offset) {
    const total = Math.max(0, i2 - i1 + 1);
    if (!total) {
      return { n: 0, total: 0, nullPct: 0, min: NaN, max: NaN, minAt: NaN, maxAt: NaN,
        mean: NaN, median: NaN, p10: NaN, p90: NaN, std: NaN, first: NaN, last: NaN, slope: NaN };
    }
    return statsCore(indexData, values, i1, i2, 1, total, multiplier, offset);
  }
  // Estadísticas SOLO de muestras dentro de [lo, hi] del índice (sin
  // expandir a la muestra vecina fuera del tramo medido). total =
  // filas cuyo índice cae en el tramo; n = valores válidos.
  // Paquete C: con índice monótono se recorta por búsqueda binaria y
  // no se construyen arreglos idx/vals ni se ordena nada.
  function selectionStatsInRange(indexData, values, lo, hi, multiplier, offset) {
    const a = Math.min(lo, hi), b = Math.max(lo, hi);
    const n = Math.min((indexData || []).length, (values || []).length);
    const win = n ? indexWindow(indexData, a, b, 0) : null;
    if (win) {
      const i0 = Math.max(0, win.i0), i1 = Math.min(n - 1, win.i1);
      if (i1 < i0) {
        return { n: 0, total: 0, nullPct: 0, min: NaN, max: NaN, minAt: NaN, maxAt: NaN,
          mean: NaN, median: NaN, p10: NaN, p90: NaN, std: NaN, first: NaN, last: NaN, slope: NaN };
      }
      // Recorrer en orden creciente de índice (descendente: al revés).
      return win.dir > 0
        ? statsCore(indexData, values, i0, i1, 1, i1 - i0 + 1, multiplier, offset)
        : statsCore(indexData, values, i1, i0, -1, i1 - i0 + 1, multiplier, offset);
    }
    const idx = []; const vals = [];
    for (let i = 0; i < n; i++) {
      const x = indexData[i];
      if (!isFinite(x) || x < a || x > b) continue;
      idx.push(x); vals.push(values[i]);
    }
    if (!idx.length) {
      return { n: 0, total: 0, nullPct: 0, min: NaN, max: NaN, minAt: NaN, maxAt: NaN,
        mean: NaN, median: NaN, p10: NaN, p90: NaN, std: NaN, first: NaN, last: NaN, slope: NaN };
    }
    const order = idx.map((_, i) => i).sort((x, y) => idx[x] - idx[y]);
    return selectionStats(order.map((i) => idx[i]), order.map((i) => vals[i]),
      0, idx.length - 1, multiplier, offset);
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
        // Fila Δ (comparación − propio): no tiene n propio; «—», no 0.
        r.mnem, r.unit || '', r.delta ? '—' : s.n, r.delta ? '—' : fmtNum(s.nullPct, 1), fmtNum(s.min), at(s.minAt),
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

  // Escala efectiva en valores CONVERTIDOS (factor/desfase): Min/Max
  // personalizados ya viven en escala convertida; sin ellos, el rango
  // crudo de la curva se convierte (con factor negativo, Min/Max se
  // invierten y hay que reordenarlos). Una sola fuente para dibujo,
  // cabecera, monitor, configuración, tooltip y leyenda PNG.
  function convertedScale(curve, style) {
    const st = style && typeof style === 'object' ? style : {};
    const mult = isFinite(Number(st.multiplier)) && Number(st.multiplier) !== 0 ? Number(st.multiplier) : 1;
    const off = isFinite(Number(st.offset)) ? Number(st.offset) : 0;
    const hasMin = st.customMin !== undefined && st.customMin !== null && st.customMin !== '' && isFinite(Number(st.customMin));
    const hasMax = st.customMax !== undefined && st.customMax !== null && st.customMax !== '' && isFinite(Number(st.customMax));
    let min = hasMin ? Number(st.customMin) : (curve ? curve.min * mult + off : 0);
    let max = hasMax ? Number(st.customMax) : (curve ? curve.max * mult + off : 1);
    if (isFinite(min) && isFinite(max) && min > max) { const t = min; min = max; max = t; }
    return { min, max, customMin: hasMin, customMax: hasMax };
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
        mnem: safeStr(a.mnem, 200),
        category: ANNOTATION_CATEGORIES.includes(a.category) ? a.category : 'Evento',
        text: safeStr(a.text, 500),
        createdAt: safeStr(a.createdAt, 40),
        wellName: safeStr(a.wellName, 120),
      };
    }).filter(Boolean).sort((a, b) => a.val - b.val);
  }
  const PURE_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
  function csvCell(v) {
    let t = v == null || (typeof v === 'number' && !isFinite(v)) ? '' : String(v);
    const trimmed = t.trim();
    if (typeof v !== 'number' && !PURE_NUMBER.test(trimmed) && /^[ \t\r]*[=+\-@]/.test(t)) t = "'" + t;
    else if (/^[\t\r]/.test(t)) t = "'" + t;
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
  // Generador por trozos (Paquete C): el visor lo consume cediendo el
  // hilo entre trozos con progreso y cancelación, en vez de construir
  // un string de 17-50 MB de una vez congelando la pantalla. Las
  // comparaciones se alinean una sola vez en O(n+m) (alignSeries),
  // no con búsqueda binaria por fila.
  function* buildReportCsvParts(input, rowsPerChunk) {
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
    const smoothed = curves.filter((c) => c.smoothing);
    if (smoothed.length) {
      lines.push('# Suavizado visual activo en pantalla en: ' +
        smoothed.map((c) => (c.label || c.mnem) + (c.smoothingWindow ? ' (ventana ' + c.smoothingWindow + (input.indexIsTime ? ' s' : ' m') + ')' : '')).join(', ') +
        '. Este CSV trae los valores SIN suavizar.');
    }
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
    yield lines.join('\n') + '\n';
    const idx = input.indexData || [];
    const loR = Math.min(input.rangeTop, input.rangeBottom);
    const hiR = Math.max(input.rangeTop, input.rangeBottom);
    // Recorte por búsqueda binaria si el índice es monótono.
    let i0 = 0, i1 = idx.length - 1;
    const win = indexWindow(idx, loR, hiR, 0);
    if (win) { i0 = Math.max(0, win.i0); i1 = Math.min(idx.length - 1, win.i1); }
    const prepared = curves.map((c) => ({
      data: c.indexData && c.indexData !== idx ? alignSeries(idx, c.indexData, c.data) : c.data,
      mult: isFinite(Number(c.multiplier)) ? Number(c.multiplier) : 1,
      off: isFinite(Number(c.offset)) ? Number(c.offset) : 0,
    }));
    const chunkRows = Math.max(100, Math.floor(Number(rowsPerChunk) || 5000));
    let chunk = [];
    for (let i = i0; i <= i1; i++) {
      const d = idx[i];
      if (d == null || !isFinite(d) || d < loR || d > hiR) continue;
      const row = input.indexIsTime ? [formatDateTime(d), Math.round(d)] : [fmtNum(d, 3)];
      for (let k = 0; k < prepared.length; k++) {
        const raw = prepared[k].data[i];
        row.push(raw == null || !isFinite(raw) ? '' : fmtNum(raw * prepared[k].mult + prepared[k].off, 4));
      }
      chunk.push(row.map(csvCell).join(','));
      if (chunk.length >= chunkRows) {
        yield chunk.join('\n') + '\n';
        chunk = [];
      }
    }
    if (chunk.length) yield chunk.join('\n') + '\n';
  }
  function buildReportCsv(input) {
    let out = '';
    for (const part of buildReportCsvParts(input)) out += part;
    return out;
  }

  /* ---------- Parte de calidad al cargar ---------- */
  function qualityReport(parsed, fileName) {
    const lines = [];
    const idx = parsed && parsed.depth && parsed.depth.data ? parsed.depth.data : [];
    const curves = (parsed && parsed.curves ? parsed.curves : []).filter((c) => c !== parsed.depth);
    const n = idx.length;
    if (!n) return { lines: ['Calidad: sin filas de datos.'], warnings: 1 };
    let warnings = 0;
    let duplicates = 0, disorder = 0, nullIndex = 0, upSteps = 0, downSteps = 0;
    const steps = [];
    let idxMin = Infinity, idxMax = -Infinity;
    for (let i = 0; i < n; i++) {
      if (idx[i] == null || isNaN(idx[i]) || !isFinite(idx[i])) { nullIndex++; continue; }
      if (idx[i] < idxMin) idxMin = idx[i];
      if (idx[i] > idxMax) idxMax = idx[i];
      if (i > 0 && isFinite(idx[i - 1])) {
        const step = idx[i] - idx[i - 1];
        if (step === 0) duplicates++;
        else if (step < 0) { downSteps++; steps.push(-step); }
        else { upSteps++; steps.push(step); }
      }
    }
    const descending = downSteps > 0 && upSteps === 0;
    disorder = descending ? 0 : Math.min(upSteps, downSteps);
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
    if (descending) { warnings++; lines.push('Calidad: índice descendente (de abajo arriba); medición, monitor y suavizado lo tienen en cuenta.'); }
    else if (disorder) { warnings++; lines.push('Calidad: índice desordenado en ' + disorder + ' pasos (cambia de dirección); la navegación puede verse rara.'); }
    if (bigGaps) {
      warnings++;
      lines.push('Calidad: ' + bigGaps + ' huecos grandes (mayores a 10× el paso mediano; el mayor: ' +
        (parsed.indexIsTime ? fmtNum(maxGap / 60000, 1) + ' min' : fmtNum(maxGap, 1) + ' m') + ').');
    }
    const hints = parsed.qualityHints || {};
    if (hints.excelNumericDates) {
      warnings++;
      lines.push('Calidad: ' + hints.excelNumericDates + ' fechas venían como número de serie de Excel y se convirtieron a fecha/hora local (misma hora que en texto).');
    }
    if (hints.wrapped) lines.push('Calidad: LAS en modo wrapped (WRAP YES), leído agrupando los valores por filas completas.');
    if (hints.dateTimeCombined) lines.push('Calidad: fecha y hora venían separadas (columnas o espacio) y se combinaron en un solo índice de tiempo.');
    if (hints.sheetsWithDate > 1) {
      warnings++;
      lines.push('Calidad: ' + hints.sheetsWithDate + ' hojas traían columna de fecha; se leyó «' +
        (hints.sheetName || '') + '» (la de más filas de datos). Si no es la hoja de datos, revisa el archivo.');
    } else if (hints.sheetName) {
      lines.push('Calidad: hoja leída «' + hints.sheetName + '».');
    }
    if (hints.nullDefaulted) { warnings++; lines.push('Calidad: el LAS declara NULL no numérico (p. ej. N/A); se usó -999.25 como valor nulo.'); }
    if (hints.duplicateMnems && hints.duplicateMnems.length) {
      warnings++;
      lines.push('Calidad: mnemotécnicos duplicados desambiguados para poder usarlos todos: ' + hints.duplicateMnems.join(', ') + '.');
    }
    if (hints.emptyHeaders) { warnings++; lines.push('Calidad: ' + hints.emptyHeaders + ' columna(s) sin encabezado en Excel; se nombraron ColN.'); }
    if (hints.invalidDates) { warnings++; lines.push('Calidad: ' + hints.invalidDates + ' filas con fecha u hora inválida o no reconocida (quedan como hueco; no se desplazaron a otro día).'); }
    if (hints.commaDecimals) lines.push('Calidad: ' + hints.commaDecimals + ' valores con coma decimal (12,5) se leyeron como número.');
    if (hints.incompleteRows) { warnings++; lines.push('Calidad: ' + hints.incompleteRows + ' filas LAS con menos valores que curvas (faltantes = hueco).'); }
    if (hints.extraTokenRows) { warnings++; lines.push('Calidad: ' + hints.extraTokenRows + ' filas LAS con valores de más (se ignoró el excedente); revisa si el archivo es wrapped sin declarar WRAP YES.'); }
    if (hints.invalidIndexRows) { warnings++; lines.push('Calidad: ' + hints.invalidIndexRows + ' filas con índice inválido o no reconocido (quedan como hueco; una fecha imposible no se desplaza a otro día).'); }
    if (!parsed.indexIsTime) {
      const unit = normalizeText(parsed.depth && parsed.depth.unit);
      const maxIdx = idxMax; // calculado en bucle: aplicar max sobre 130 mil filas desbordaba la pila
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
    return { lines, warnings, rows: n, duplicates, disorder, descending, bigGaps, medianStep };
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
      mnem: safeStr(c.mnem, 200),
      color: typeof c.color === 'string' ? c.color : '#4fd6c9',
      label: safeStr(c.mnem, 200) + (c.unit ? ' (' + safeStr(c.unit, 32) + ')' : '') +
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
      const m = entry.slice(0, 200).trim();
      return m || null;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const mnem = safeStr(entry.mnem, 200).trim();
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
    // Solo posiciones con índice finito, ordenadas por valor de índice:
    // un índice nulo en medio ya no congela los punteros ni deja el
    // resto de la serie sin suavizar. Descendente también funciona.
    const order = [];
    for (let i = 0; i < n; i++) if (isFinite(indexData[i])) order.push(i);
    order.sort((a, b) => indexData[a] - indexData[b]);
    const m = order.length;
    const prefixSum = new Float64Array(m + 1);
    const prefixCnt = new Float64Array(m + 1);
    for (let k = 0; k < m; k++) {
      const v = values[order[k]];
      const ok = v != null && isFinite(v);
      prefixSum[k + 1] = prefixSum[k] + (ok ? v : 0);
      prefixCnt[k + 1] = prefixCnt[k] + (ok ? 1 : 0);
    }
    for (let i = 0; i < n; i++) if (!isFinite(indexData[i])) out[i] = NaN;
    let lo = 0, hi = 0;
    for (let k = 0; k < m; k++) {
      const x = indexData[order[k]];
      while (lo < m && indexData[order[lo]] < x - half) lo++;
      if (hi < lo) hi = lo;
      while (hi < m && indexData[order[hi]] <= x + half) hi++;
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
     aparición. Estadísticas/medición siguen sobre datos completos.

     v1.5.1 (zoom alto punteado): un píxel SIN muestra no corta la
     línea. Antes cada píxel vacío emitía {break:true}; con mucho
     zoom (muestras cada 30 s en una vista de 1 h y ~650 px de alto,
     un píxel ≈ 5,5 s) casi todos los píxeles quedaban vacíos y la
     curva se veía como puntos aislados. Ahora la línea se corta
     solo donde el dato falta de verdad: muestras nulas/inválidas
     entre válidas, o un hueco de índice grande (>20× el paso
     mediano de muestreo). Las muestras válidas consecutivas se unen
     siempre, y el borde visible se interpola entre la muestra de
     fuera y la de dentro para que la línea llegue al borde. */
  function decimateMinMax(indexData, values, rangeTop, rangeBottom, pixelCount, indexOffset) {
    const n = values ? values.length : 0;
    const pixels = Math.max(1, Math.floor(Number(pixelCount) || 1));
    const span = rangeBottom - rangeTop;
    if (!n || !indexData || !(span > 0)) return [];
    const off = isFinite(Number(indexOffset)) ? Number(indexOffset) : 0;
    const meta = indexMeta(indexData);
    const gapLimit = meta ? meta.gapLimit : Infinity;
    // Recorte al rango visible: con índice monótono, búsqueda binaria
    // y solo se recorre la ventana (+1 muestra por lado para
    // interpolar el borde y detectar el corte). Sin objetos por
    // muestra: en modo píxel los candidatos viven en arreglos
    // tipados por píxel y solo se crean objetos para los puntos
    // emitidos (≤4 por píxel + cortes por píxel).
    let i0 = 0, i1 = Math.min(n, indexData.length) - 1;
    const win = indexWindow(indexData, rangeTop, rangeBottom, off);
    if (win) {
      i0 = Math.max(0, win.i0 - 1);
      i1 = Math.min(Math.min(n, indexData.length) - 1, win.i1 + 1);
      if (i1 < i0) return [];
    }
    const windowLen = i1 - i0 + 1;
    const bucketMode = windowLen > pixels * 2;
    const out = [];
    if (!bucketMode) {
      // Zoom alto: todas las muestras visibles unidas, borde
      // interpolado, corte solo por nulos o hueco >20× paso.
      let started = false; // ya se emitió algo del segmento actual
      let emittedAny = false;
      let prevX = NaN, prevY = NaN, prevIdx = -1, prevValid = false;
      const emit = (x, y, idx, edge) => {
        if (!started && emittedAny) out.push({ break: true });
        const pt = { x, y, idx };
        if (edge) pt.edge = true;
        out.push(pt);
        started = true; emittedAny = true;
      };
      for (let i = i0; i <= i1; i++) {
        const x = indexData[i] + off;
        const y = values[i];
        const valid = isFinite(x) && y != null && isFinite(y);
        if (!valid) { started = false; prevValid = false; continue; }
        const sameSegment = prevValid && Math.abs(x - prevX) <= gapLimit;
        if (!sameSegment) started = false;
        // Borde de entrada/salida entre la muestra anterior y esta,
        // en el orden en que el segmento cruza cada borde (también
        // si atraviesa toda la vista sin muestra interior).
        if (sameSegment && prevX !== x) {
          const lo = Math.min(prevX, x), hi = Math.max(prevX, x);
          const prevInside = prevX >= rangeTop && prevX <= rangeBottom;
          const curInside = x >= rangeTop && x <= rangeBottom;
          const bounds = x > prevX ? [rangeTop, rangeBottom] : [rangeBottom, rangeTop];
          bounds.forEach((bx) => {
            if (!(lo < bx && hi > bx)) return;
            emit(bx, prevY + ((y - prevY) * (bx - prevX)) / (x - prevX), prevIdx, true);
            if (prevInside && !curInside) started = false;
          });
        }
        if (x >= rangeTop && x <= rangeBottom) emit(x, y, i, false);
        else if (prevValid && prevX >= rangeTop && prevX <= rangeBottom && !sameSegment) started = false;
        prevX = x; prevY = y; prevIdx = i; prevValid = true;
      }
      // Un break final sin puntos detrás no aporta nada.
      while (out.length && out[out.length - 1].break) out.pop();
      return out;
    }
    // Zoom bajo: min/max por píxel conservando picos. Un corte real
    // (nulo/hueco) dentro de un píxel marca break tras ese píxel: la
    // línea no se une a través del hueco a resolución de píxel, y los
    // nulos alternados ya no devuelven ~130k puntos.
    const B = pixels;
    const firstX = new Float64Array(B), firstY = new Float64Array(B), firstSeq = new Float64Array(B);
    const lastX = new Float64Array(B), lastY = new Float64Array(B), lastSeq = new Float64Array(B);
    const minX = new Float64Array(B), minY = new Float64Array(B), minSeq = new Float64Array(B);
    const maxX = new Float64Array(B), maxY = new Float64Array(B), maxSeq = new Float64Array(B);
    const has = new Uint8Array(B);
    const breakAfter = new Uint8Array(B);
    let seq = 0;
    let prevX = NaN, prevY = NaN, prevValid = false;
    let lastBucket = -1;
    const offer = (x, y) => {
      let b = Math.floor(((x - rangeTop) / span) * B);
      if (b >= B) b = B - 1;
      if (b < 0) b = 0;
      seq++;
      if (!has[b]) {
        has[b] = 1;
        firstX[b] = lastX[b] = minX[b] = maxX[b] = x;
        firstY[b] = lastY[b] = minY[b] = maxY[b] = y;
        firstSeq[b] = lastSeq[b] = minSeq[b] = maxSeq[b] = seq;
      } else {
        lastX[b] = x; lastY[b] = y; lastSeq[b] = seq;
        if (y < minY[b]) { minY[b] = y; minX[b] = x; minSeq[b] = seq; }
        if (y > maxY[b]) { maxY[b] = y; maxX[b] = x; maxSeq[b] = seq; }
      }
      lastBucket = b;
    };
    for (let i = i0; i <= i1; i++) {
      const x = indexData[i] + off;
      const y = values[i];
      const valid = isFinite(x) && y != null && isFinite(y);
      if (!valid) {
        if (prevValid && lastBucket >= 0) breakAfter[lastBucket] = 1;
        prevValid = false;
        continue;
      }
      const sameSegment = prevValid && Math.abs(x - prevX) <= gapLimit;
      if (prevValid && !sameSegment && lastBucket >= 0) breakAfter[lastBucket] = 1;
      if (sameSegment && prevX !== x) {
        const lo = Math.min(prevX, x), hi = Math.max(prevX, x);
        if (lo < rangeTop && hi > rangeTop) {
          offer(rangeTop, prevY + ((y - prevY) * (rangeTop - prevX)) / (x - prevX));
        }
        if (lo < rangeBottom && hi > rangeBottom) {
          offer(rangeBottom, prevY + ((y - prevY) * (rangeBottom - prevX)) / (x - prevX));
        }
      }
      if (x >= rangeTop && x <= rangeBottom) {
        // offer() en línea: es el camino caliente con 1 Hz.
        let b = Math.floor(((x - rangeTop) / span) * B);
        if (b >= B) b = B - 1;
        seq++;
        if (!has[b]) {
          has[b] = 1;
          firstX[b] = lastX[b] = minX[b] = maxX[b] = x;
          firstY[b] = lastY[b] = minY[b] = maxY[b] = y;
          firstSeq[b] = lastSeq[b] = minSeq[b] = maxSeq[b] = seq;
        } else {
          lastX[b] = x; lastY[b] = y; lastSeq[b] = seq;
          if (y < minY[b]) { minY[b] = y; minX[b] = x; minSeq[b] = seq; }
          if (y > maxY[b]) { maxY[b] = y; maxX[b] = x; maxSeq[b] = seq; }
        }
        lastBucket = b;
      }
      prevX = x; prevY = y; prevValid = true;
    }
    for (let b = 0; b < B; b++) {
      if (!has[b]) continue;
      // primero/mínimo/máximo/último en orden de aparición, sin
      // duplicar el mismo candidato (seq único por oferta).
      const cand = [
        [firstSeq[b], firstX[b], firstY[b]],
        [minSeq[b], minX[b], minY[b]],
        [maxSeq[b], maxX[b], maxY[b]],
        [lastSeq[b], lastX[b], lastY[b]],
      ].sort((p, q) => p[0] - q[0]);
      let prevSeq = -1;
      for (let k = 0; k < 4; k++) {
        if (cand[k][0] === prevSeq) continue;
        prevSeq = cand[k][0];
        out.push({ x: cand[k][1], y: cand[k][2], idx: -1 });
      }
      if (breakAfter[b]) out.push({ break: true });
    }
    while (out.length && out[out.length - 1].break) out.pop();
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
  // Cómo se referencia una curva en la fórmula: identificador simple
  // tal cual; mnem con espacios/guion/dígito inicial entre corchetes,
  // p. ej. [PRESION DE BOMBA (psi)] o [2-ROP]. Sin eval: el parser
  // solo acepta ese token como variable declarada.
  function formulaRef(mnem) {
    const m = String(mnem == null ? '' : mnem);
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(m) ? m : '[' + m + ']';
  }
  function tokenizeFormula(expr) {
    const s = String(expr || '');
    if (s.length > 1000) throw new Error('La fórmula es demasiado larga (máximo 1000 caracteres).');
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
      if (ch === '[') {
        const close = s.indexOf(']', i + 1);
        if (close === -1) throw new Error('Falta cerrar el corchete de una curva en la fórmula, cerca de «' + s.slice(i, i + 24) + '». Escribe el mnem exacto entre corchetes, p. ej. [PRESION DE BOMBA (psi)].');
        const name = s.slice(i + 1, close);
        if (!name.trim() || name.length > 200 || /[\[\r\n]/.test(name)) {
          throw new Error('Nombre de curva no válido entre corchetes: «[' + name.slice(0, 40) + ']».');
        }
        tokens.push({ type: 'var', value: name });
        i = close + 1;
        continue;
      }
      throw new Error('Carácter no permitido en la fórmula: «' + ch + '». Solo curvas (entre corchetes si el mnem trae espacios o guion), números, + − * / ^ y paréntesis.');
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
          throw new Error('«' + t.value + '» no es una curva elegida. Marca la curva en la lista o corrige el nombre (con espacios/guion va entre corchetes: ' + formulaRef(t.value) + ').');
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
  // Serie limpia para interpolar: pares (x,y) con x finito, ordenados
  // por x (ascendente aunque el archivo venga descendente o con
  // índices nulos). Cacheada por identidad de arreglos.
  const cleanSeriesCache = new WeakMap();
  function cleanSeries(srcX, srcY) {
    if (!srcX || !srcY) return { xs: [], ys: [], medianStep: NaN };
    let byY = cleanSeriesCache.get(srcX);
    if (!byY) { byY = new WeakMap(); cleanSeriesCache.set(srcX, byY); }
    let clean = byY.get(srcY);
    if (clean) return clean;
    const n = Math.min(srcX.length, srcY.length);
    const meta = indexMeta(srcX);
    let xs, ys;
    if (meta && meta.dir > 0 && n === srcX.length) {
      // Ascendente sin nulos: se usan los arreglos tal cual, sin
      // asignar un par-objeto por muestra (Paquete C).
      xs = srcX; ys = srcY;
    } else if (meta && meta.dir < 0 && n === srcX.length) {
      xs = new Float64Array(n); ys = new Float64Array(n);
      for (let i = 0; i < n; i++) { xs[i] = srcX[n - 1 - i]; ys[i] = srcY[n - 1 - i]; }
    } else {
      const pairs = [];
      for (let i = 0; i < n; i++) if (isFinite(srcX[i])) pairs.push([srcX[i], srcY[i]]);
      pairs.sort((a, b) => a[0] - b[0]);
      xs = new Float64Array(pairs.length);
      ys = new Float64Array(pairs.length);
      pairs.forEach((pr, i) => { xs[i] = pr[0]; ys[i] = pr[1]; });
    }
    // Paso mediano muestreado, no ordenando todos los pasos.
    let medianStep = NaN;
    const steps = [];
    const stride = Math.max(1, Math.floor(xs.length / 2000));
    for (let i = stride; i < xs.length; i += stride) {
      const st = (xs[i] - xs[i - stride]) / stride;
      if (st > 0) steps.push(st);
    }
    if (steps.length) {
      steps.sort((a, b) => a - b);
      medianStep = steps[Math.floor(steps.length / 2)];
    }
    clean = { xs, ys, medianStep };
    byY.set(srcY, clean);
    return clean;
  }
  // Hueco enorme = más de 20× el paso mediano: interpolar ahí inventaría
  // el promedio de un tramo sin datos; se devuelve hueco (NaN).
  const MAX_GAP_STEPS = 20;
  function interpolateAt(targetX, srcX, srcY) {
    if (!isFinite(targetX)) return NaN;
    const { xs, ys, medianStep } = cleanSeries(srcX, srcY);
    const n = xs.length;
    if (!n || targetX < xs[0] || targetX > xs[n - 1]) return NaN;
    let lo = 0, hi = n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] === targetX) return ys[mid];
      if (xs[mid] < targetX) lo = mid + 1;
      else hi = mid - 1;
    }
    const i1 = lo, i0 = lo - 1;
    if (i0 < 0 || i1 >= n) return NaN;
    const x0 = xs[i0], x1 = xs[i1], y0 = ys[i0], y1 = ys[i1];
    if (!isFinite(y0) || !isFinite(y1) || x1 === x0) return NaN;
    if (isFinite(medianStep) && medianStep > 0 && (x1 - x0) > medianStep * MAX_GAP_STEPS) return NaN;
    return y0 + ((targetX - x0) * (y1 - y0)) / (x1 - x0);
  }
  // Alinea una serie sobre el índice destino en O(n+m): mismo arreglo
  // de índice = copia directa sin buscar; si no, dos punteros sobre la
  // serie limpia, con la misma guarda de huecos enormes.
  function alignSeries(targetIndex, srcX, srcY) {
    const n = targetIndex ? targetIndex.length : 0;
    const out = new Float64Array(n);
    if (!n) return out;
    if (srcX === targetIndex && srcY && srcY.length === n) {
      for (let i = 0; i < n; i++) out[i] = isFinite(targetIndex[i]) ? srcY[i] : NaN;
      return out;
    }
    const { xs, ys, medianStep } = cleanSeries(srcX, srcY);
    const m = xs.length;
    if (!m) { out.fill(NaN); return out; }
    const maxGap = isFinite(medianStep) && medianStep > 0 ? medianStep * MAX_GAP_STEPS : Infinity;
    // Recorrer el destino en orden creciente de x con un solo
    // puntero sobre la fuente. Destino monótono: sin arreglo de
    // orden ni sort (Paquete C); desordenado/con nulos: ordenado.
    const tMeta = indexMeta(targetIndex);
    let order = null;
    if (!tMeta || tMeta.dir === 0) {
      order = [];
      for (let i = 0; i < n; i++) if (isFinite(targetIndex[i])) order.push(i);
      order.sort((a, b) => targetIndex[a] - targetIndex[b]);
      for (let i = 0; i < n; i++) if (!isFinite(targetIndex[i])) out[i] = NaN;
    }
    let j = 0;
    const visit = (i) => {
      const x = targetIndex[i];
      if (x < xs[0] || x > xs[m - 1]) { out[i] = NaN; return; }
      while (j < m - 1 && xs[j + 1] <= x) j++;
      if (xs[j] === x) { out[i] = ys[j]; return; }
      const x0 = xs[j], x1 = xs[j + 1], y0 = ys[j], y1 = ys[j + 1];
      if (x1 === undefined || !isFinite(y0) || !isFinite(y1) || x1 === x0 || (x1 - x0) > maxGap) { out[i] = NaN; return; }
      out[i] = y0 + ((x - x0) * (y1 - y0)) / (x1 - x0);
    };
    if (order) order.forEach(visit);
    else if (tMeta.dir > 0) { for (let i = 0; i < n; i++) visit(i); }
    else { for (let i = n - 1; i >= 0; i--) visit(i); }
    return out;
  }
  // seriesByVar: { MNEM: {index, data} }. Cada variable se alinea una
  // sola vez y la fórmula se evalúa por fila sobre arreglos ya
  // alineados (sin búsqueda binaria por punto ni pasadas repetidas).
  function computeCalculated(targetIndex, seriesByVar, compiled) {
    const n = targetIndex ? targetIndex.length : 0;
    const out = new Float64Array(n);
    const aligned = {};
    compiled.vars.forEach((name) => {
      const s = seriesByVar[name];
      aligned[name] = s ? alignSeries(targetIndex, s.index, s.data) : new Float64Array(n).fill(NaN);
    });
    let min = Infinity, max = -Infinity;
    let row = 0;
    const getVar = (name) => aligned[name][row];
    for (row = 0; row < n; row++) {
      const v = isFinite(targetIndex[row]) ? evaluateFormula(compiled.ast, getVar) : NaN;
      out[row] = v;
      if (isFinite(v)) { if (v < min) min = v; if (v > max) max = v; }
    }
    if (!isFinite(min)) { min = 0; max = 1; }
    return { data: out, min, max };
  }
  // Orden topológico de calculadas: cada una se recalcula una sola vez,
  // después de las calculadas de las que depende. Los ciclos se
  // devuelven aparte para avisar, no para girar pasadas infinitas.
  function orderCalculatedDefs(defs) {
    const list = (defs || []).filter(Boolean);
    const byMnem = new Map(list.map((d) => [d.mnem, d]));
    const state = new Map(); // 1=en curso, 2=hecho
    const order = []; const cycles = [];
    const visit = (def, stack) => {
      const st = state.get(def.mnem);
      if (st === 2) return;
      if (st === 1) { cycles.push(stack.concat([def.mnem]).join(' → ')); return; }
      state.set(def.mnem, 1);
      (def.vars || []).forEach((v) => { if (byMnem.has(v)) visit(byMnem.get(v), stack.concat([def.mnem])); });
      state.set(def.mnem, 2);
      order.push(def);
    };
    list.forEach((d) => visit(d, []));
    return { order, cycles };
  }
  // Dependientes (directos e indirectos) de una calculada, para
  // recalcular solo lo afectado y avisar al borrar/renombrar.
  function calculatedDependents(defs, mnem) {
    const list = (defs || []).filter(Boolean);
    const affected = new Set();
    let grew = true;
    while (grew) {
      grew = false;
      list.forEach((d) => {
        if (d.mnem === mnem || affected.has(d.mnem)) return;
        if ((d.vars || []).some((v) => v === mnem || affected.has(v))) { affected.add(d.mnem); grew = true; }
      });
    }
    return Array.from(affected);
  }

  function sanitizeCalculatedDef(def) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) return null;
    const mnem = safeStr(def.mnem, 64).trim();
    const formula = safeStr(def.formula, 1000).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(mnem) || !formula) return null;
    const vars = Array.isArray(def.vars)
      ? def.vars.filter((v) => typeof v === 'string' && v.trim().length >= 1 && v.length <= 200
          && !/[\[\]\r\n]/.test(v)).map((v) => v.trim()).slice(0, 20)
      : [];
    if (!vars.length || vars.includes(mnem)) return null;
    try { compileFormula(formula, vars); } catch (_) { return null; }
    return { mnem, formula, vars, unit: safeStr(def.unit, 32) };
  }

  /* ---------- Paquete 1: helpers puros de corrección ---------- */
  // Distribución inicial de pistas: hasta 8 pistas × 10 series. Con
  // 25+ curvas ya no se amontonan en la última ni desaparecen de la
  // 31ª en adelante; lo que no cabe vuelve como overflow para avisar.
  function planInitialTracks(curveCount) {
    const n = Math.max(0, Math.floor(Number(curveCount) || 0));
    if (!n) return { tracks: [[]], overflow: [] };
    const trackCount = n <= 24
      ? Math.min(6, Math.max(1, Math.ceil(n / 4)))
      : Math.min(8, Math.ceil(n / 5));
    const placed = Math.min(n, trackCount * 10);
    const tracks = Array.from({ length: trackCount }, () => []);
    const base = Math.floor(placed / trackCount);
    const rem = placed % trackCount;
    let idx = 0;
    for (let t = 0; t < trackCount; t++) {
      const size = base + (t < rem ? 1 : 0);
      for (let k = 0; k < size; k++) tracks[t].push(idx++);
    }
    const overflow = [];
    for (let i = placed; i < n; i++) overflow.push(i);
    return { tracks, overflow };
  }
  // Comparación tras restaurar: la identidad (pozo+archivo+dominio)
  // manda sobre el índice guardado. Si el índice apunta a un pozo con
  // otra identidad, se busca por identidad; si hay homónimos ambiguos
  // y el índice no desambigua, se devuelve -1 (se retira y se avisa)
  // antes que mostrar la serie de otro pozo con etiqueta ajena.
  function resolveCompareWellIndex(entry, wellsMeta, activeIdx, indexIsTime) {
    const e = sanitizeTrackEntry(entry);
    if (!e || typeof e === 'string' || !e.compare) return -1;
    const meta = wellsMeta || [];
    const sameDomain = (i) => meta[i] && !!meta[i].indexIsTime === !!indexIsTime && i !== activeIdx;
    const hasIdentity = Boolean(e.wellName || e.fileName);
    const identityMatch = (i) => {
      if (!sameDomain(i)) return false;
      if (e.wellName && meta[i].wellName !== e.wellName) return false;
      if (e.fileName && (meta[i].fileName || '') !== e.fileName) return false;
      return true;
    };
    if (hasIdentity) {
      const candidates = meta.map((_, i) => i).filter(identityMatch);
      if (Number.isInteger(e.wellIdx) && candidates.includes(e.wellIdx)) return e.wellIdx;
      if (candidates.length === 1) return candidates[0];
      return -1;
    }
    if (Number.isInteger(e.wellIdx) && sameDomain(e.wellIdx)) return e.wellIdx;
    return -1;
  }
  // Borrar un pozo: retira de los demás pozos las comparaciones que
  // apuntaban a él y reindexa las que apuntaban a pozos posteriores.
  function cleanupAfterWellDeletion(wells, deletedIdx) {
    let removedCompare = 0;
    const list = wells || [];
    const identityOf = (w) => ({
      wellName: (w && w.wellInfo && w.wellInfo.WELL) || (w && w.fileName) || '',
      fileName: (w && w.fileName) || '',
      indexIsTime: !!(w && w.indexIsTime),
    });
    const deleted = list[deletedIdx] ? identityOf(list[deletedIdx]) : null;
    const remaining = list.filter((_, i) => i !== deletedIdx).map(identityOf);
    list.forEach((w, wi) => {
      if (wi === deletedIdx || !w || !Array.isArray(w.tracks)) return;
      w.tracks = w.tracks.map((track) => (track || []).filter((entry) => {
        const e = sanitizeTrackEntry(entry);
        if (!e || typeof e === 'string' || !e.compare) return Boolean(entryMnem(entry));
        if (Number.isInteger(e.wellIdx)) {
          if (e.wellIdx === deletedIdx) { removedCompare++; return false; }
          if (e.wellIdx > deletedIdx) entry.wellIdx = e.wellIdx - 1;
          return true;
        }
        // Sin índice (plantilla): si la identidad era la del pozo
        // borrado y no queda otro pozo con esa identidad, se retira.
        if (deleted && e.wellName === deleted.wellName && (e.fileName || '') === deleted.fileName
          && !remaining.some((r) => r.wellName === e.wellName && r.fileName === (e.fileName || '')
            && r.indexIsTime === deleted.indexIsTime)) {
          removedCompare++;
          return false;
        }
        return true;
      }));
    });
    return { removedCompare };
  }
  // Validación de configuración de curva: factor 0, Min>Max y log con
  // Min<=0 se avisan en vez de aceptarse en silencio.
  function validateStyleInput(input) {
    const { min, max, factor, scale } = input || {};
    if (factor != null && (!isFinite(Number(factor)) || Number(factor) === 0)) {
      return 'El factor (A) no puede ser 0 ni vacío: la curva quedaría plana. Escribe un factor distinto de cero.';
    }
    const hasMin = min !== null && min !== undefined && min !== '' && isFinite(Number(min));
    const hasMax = max !== null && max !== undefined && max !== '' && isFinite(Number(max));
    if (hasMin && hasMax && Number(min) >= Number(max)) {
      return 'Min debe ser menor que Max (ahora Min ' + min + ' y Max ' + max + ').';
    }
    if (scale === 'log' && hasMin && Number(min) <= 0) {
      return 'En escala LOG el Min debe ser mayor que 0 (ahora ' + min + ').';
    }
    return null;
  }
  // Color de plantilla (hex o rgba) -> #rrggbb para el input de color,
  // sin que un rgba() válido se vuelva negro al abrir configuración.
  function colorToHex(v, fallback) {
    const fb = fallback || '#4fd6c9';
    if (typeof v !== 'string') return fb;
    const t = v.trim();
    let m = t.match(/^#([0-9a-fA-F]{3})$/);
    if (m) return '#' + m[1].split('').map((c) => c + c).join('').toLowerCase();
    m = t.match(/^#([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$/);
    if (m) return '#' + m[1].toLowerCase();
    m = t.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/);
    if (m) {
      return '#' + [m[1], m[2], m[3]].map((x) => Math.min(255, Number(x)).toString(16).padStart(2, '0')).join('');
    }
    return fb;
  }
  // Preset de unidades: Min/Max se transforman de la escala anterior a
  // la nueva (antes quedaban en escala cruda y la curva se aplastaba).
  function presetScaleAdjustment(preset, current) {
    if (!preset) return null;
    const cur = current || {};
    const oldFactor = isFinite(Number(cur.factor)) && Number(cur.factor) !== 0 ? Number(cur.factor) : 1;
    const oldOffset = isFinite(Number(cur.offset)) ? Number(cur.offset) : 0;
    const convert = (displayed) => {
      if (displayed === null || displayed === undefined || displayed === '' || !isFinite(Number(displayed))) return undefined;
      const raw = (Number(displayed) - oldOffset) / oldFactor;
      return raw * preset.factor + preset.offset;
    };
    let min = convert(cur.min);
    let max = convert(cur.max);
    if (min !== undefined && max !== undefined && min > max) { const t = min; min = max; max = t; }
    return { factor: preset.factor, offset: preset.offset, unit: preset.to, min, max };
  }
  // Exportar plantillas sin colapsar por nombre: misma plantilla en
  // profundidad y tiempo (o local y servidor) se exporta con clave
  // desambiguada por dominio/origen; el dominio viaja dentro del dato.
  function exportTemplateEntries(sources) {
    const out = {};
    const used = new Set();
    (sources || []).forEach((src) => {
      if (!src || !src.name || !src.data) return;
      const domainLabel = src.data.domain === 'time' ? 'Tiempo' : 'Profundidad';
      let key = src.name;
      if (used.has(key)) key = src.name + ' (' + domainLabel + ')';
      if (used.has(key) && src.origin) key = src.name + ' (' + domainLabel + ', ' + src.origin + ')';
      let i = 2;
      while (used.has(key)) { key = src.name + ' (' + domainLabel + ' ' + i + ')'; i++; }
      used.add(key);
      out[key] = src.data;
    });
    return out;
  }


  /* ---------- Paquete 3: utilidades de turno (puras) ---------- */
  // Desplazamiento de alineación de una serie comparada, en unidades
  // del índice (m en profundidad, ms en tiempo). Se guarda en el estilo
  // de la comparación (autoguardado y plantilla) y se aplica igual en
  // dibujo, tooltip, medición, CSV y PNG: el dato comparado que se ve
  // en x es el que el archivo trae en x - desplazamiento.
  function sanitizeAlignOffset(v, indexIsTime) {
    const n = Number(v);
    if (!isFinite(n)) return 0;
    const cap = indexIsTime ? 366 * 24 * 3600 * 1000 : 100000;
    return Math.min(cap, Math.max(-cap, n));
  }
  function indexRangeOf(indexData) {
    let min = Infinity, max = -Infinity, rows = 0;
    const data = indexData || [];
    for (let i = 0; i < data.length; i++) {
      const v = data[i];
      if (v == null || !isFinite(v)) continue;
      rows++;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return { rows, totalRows: data.length, min: rows ? min : NaN, max: rows ? max : NaN };
  }
  // Diferencia al actualizar un pozo con archivo nuevo: filas, rango y
  // curvas nuevas/desaparecidas. Sin inventar: solo conteos del archivo.
  function diffWellUpdate(oldWell, newParsed) {
    const oldIdx = indexRangeOf(oldWell && oldWell.indexData);
    const newIdx = indexRangeOf(newParsed && newParsed.indexData);
    const oldMnems = (oldWell && oldWell.mnems) || [];
    const newMnems = (newParsed && newParsed.mnems) || [];
    let beyond = 0;
    const data = (newParsed && newParsed.indexData) || [];
    if (isFinite(oldIdx.min) && isFinite(oldIdx.max)) {
      for (let i = 0; i < data.length; i++) {
        const v = data[i];
        if (v != null && isFinite(v) && (v < oldIdx.min || v > oldIdx.max)) beyond++;
      }
    }
    return {
      oldRows: oldIdx.totalRows, newRows: newIdx.totalRows,
      rowsDelta: newIdx.totalRows - oldIdx.totalRows,
      rowsBeyondOldRange: beyond,
      oldMin: oldIdx.min, oldMax: oldIdx.max, newMin: newIdx.min, newMax: newIdx.max,
      addedMnems: newMnems.filter((m) => !oldMnems.includes(m)),
      removedMnems: oldMnems.filter((m) => !newMnems.includes(m)),
    };
  }
  // Vista rápida del primer minuto: favoritas presentes mandan; si no,
  // curvas de la plantilla de equipo; si no, las primeras del archivo.
  function quickViewPlan(input) {
    const available = (input && input.available) || [];
    const pick = (list) => {
      const out = [];
      (list || []).forEach((m) => { if (available.includes(m) && !out.includes(m)) out.push(m); });
      return out;
    };
    const favs = pick(input && input.favorites);
    if (favs.length) return { source: 'favoritas', mnems: favs };
    const tpl = pick(input && input.templateMnems);
    if (tpl.length) return { source: 'plantilla-equipo', mnems: tpl };
    return { source: 'primeras', mnems: available.slice() };
  }
  // Cruces de umbral en un rango (coordenadas de pantalla: el índice
  // comparado se desplaza con alignOffset). Cruce = cambio de estado
  // entre dos muestras finitas consecutivas; la posición se interpola
  // linealmente entre ellas. Valores convertidos (factor/desfase).
  function thresholdCrossings(indexData, values, opts) {
    const o = opts || {};
    const lo = Math.min(o.rangeTop, o.rangeBottom);
    const hi = Math.max(o.rangeTop, o.rangeBottom);
    const thr = sanitizeThresholds(o);
    const mult = isFinite(Number(o.multiplier)) ? Number(o.multiplier) : 1;
    const off = isFinite(Number(o.offset)) ? Number(o.offset) : 0;
    const align = isFinite(Number(o.alignOffset)) ? Number(o.alignOffset) : 0;
    const limit = Math.max(1, Math.min(500, Math.floor(Number(o.limit) || 100)));
    const out = [];
    out.total = 0; // total exacto en el rango, aunque se guarden `limit`
    if (thr.thresholdMin == null && thr.thresholdMax == null) return out;
    const pairs = [];
    const n = Math.min((indexData || []).length, (values || []).length);
    for (let i = 0; i < n; i++) {
      const x = indexData[i] + align;
      const raw = values[i];
      if (!isFinite(x) || raw == null || !isFinite(raw)) continue;
      pairs.push({ x, v: raw * mult + off, i });
    }
    pairs.sort((a, b) => a.x - b.x || a.i - b.i);
    // Hueco real: muestras nulas/inválidas entre dos válidas, o salto
    // de índice >20× el paso mediano (mismo criterio que el dibujo).
    // Tras un hueco NO se inventa el cruce interpolando en el vacío.
    const steps = [];
    for (let i = 1; i < pairs.length; i++) {
      const d = pairs[i].x - pairs[i - 1].x;
      if (d > 0) steps.push(d);
    }
    steps.sort((a, b) => a - b);
    const medianStep = steps.length ? percentile(steps, 50) : NaN;
    const maxGap = isFinite(Number(o.maxGap)) && Number(o.maxGap) > 0
      ? Number(o.maxGap)
      : (isFinite(medianStep) && medianStep > 0 ? medianStep * 20 : Infinity);
    const stateOf = (v) => (thr.thresholdMax != null && v > thr.thresholdMax) ? 'alto'
      : (thr.thresholdMin != null && v < thr.thresholdMin) ? 'bajo' : 'dentro';
    // Niveles que se atraviesan entre dos estados, en orden de paso:
    // salto directo bajo→alto cruza primero el mínimo (regresa a la
    // banda) y después el máximo; alto→bajo, al revés. Etiquetar un
    // solo cruce ahí engaña sobre cuándo volvió y cuándo salió.
    const levelsBetween = (sa, sb) => {
      if (sa === sb) return [];
      if (sa === 'bajo' && sb === 'alto') {
        return [{ level: thr.thresholdMin, direction: 'vuelve sobre el mínimo' },
                { level: thr.thresholdMax, direction: 'sube sobre el máximo' }];
      }
      if (sa === 'alto' && sb === 'bajo') {
        return [{ level: thr.thresholdMax, direction: 'vuelve bajo el máximo' },
                { level: thr.thresholdMin, direction: 'baja bajo el mínimo' }];
      }
      if (sb === 'alto') return [{ level: thr.thresholdMax, direction: 'sube sobre el máximo' }];
      if (sb === 'bajo') return [{ level: thr.thresholdMin, direction: 'baja bajo el mínimo' }];
      return [sa === 'alto'
        ? { level: thr.thresholdMax, direction: 'vuelve bajo el máximo' }
        : { level: thr.thresholdMin, direction: 'vuelve sobre el mínimo' }];
    };
    for (let i = 1; i < pairs.length; i++) {
      const a = pairs[i - 1], b = pairs[i];
      if (b.x < lo || a.x > hi) continue;
      // ¿Hubo hueco entre a y b? Índices originales no consecutivos
      // (nulos en medio) o salto de índice enorme.
      if (Math.abs(b.i - a.i) > 1) continue;
      if (b.x - a.x > maxGap) continue;
      const sa = stateOf(a.v), sb = stateOf(b.v);
      levelsBetween(sa, sb).forEach(({ level, direction }) => {
        if (level == null) return;
        let x = b.x;
        if (b.v !== a.v) {
          const t = (level - a.v) / (b.v - a.v);
          if (isFinite(t) && t >= 0 && t <= 1) x = a.x + t * (b.x - a.x);
        }
        if (x < lo || x > hi) return;
        out.total++;
        if (out.length < limit) out.push({ x, level, direction, from: a.v, to: b.v });
      });
    }
    return out;
  }
  // Extremos en rango (pantalla), para «ir al máximo/mínimo».
  function extremesInRange(indexData, values, opts) {
    const o = opts || {};
    const lo = Math.min(o.rangeTop, o.rangeBottom);
    const hi = Math.max(o.rangeTop, o.rangeBottom);
    const mult = isFinite(Number(o.multiplier)) ? Number(o.multiplier) : 1;
    const off = isFinite(Number(o.offset)) ? Number(o.offset) : 0;
    const align = isFinite(Number(o.alignOffset)) ? Number(o.alignOffset) : 0;
    let min = Infinity, max = -Infinity, minAt = NaN, maxAt = NaN, n = 0;
    const total = Math.min((indexData || []).length, (values || []).length);
    for (let i = 0; i < total; i++) {
      const x = indexData[i] + align;
      const raw = values[i];
      if (!isFinite(x) || x < lo || x > hi || raw == null || !isFinite(raw)) continue;
      const v = raw * mult + off;
      n++;
      if (v < min) { min = v; minAt = x; }
      if (v > max) { max = v; maxAt = x; }
    }
    return n ? { n, min, max, minAt, maxAt } : { n: 0, min: NaN, max: NaN, minAt: NaN, maxAt: NaN };
  }
  function formatAge(ms) {
    if (!isFinite(ms)) return '';
    if (ms < 0) return 'en el futuro según este equipo';
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return 'hace ' + sec + ' s';
    const min = Math.floor(sec / 60);
    if (min < 60) return 'hace ' + min + ' min';
    const hrs = Math.floor(min / 60);
    if (hrs < 48) return 'hace ' + hrs + ' h ' + (min % 60) + ' min';
    return 'hace ' + Math.floor(hrs / 24) + ' d ' + (hrs % 24) + ' h';
  }
  /* ---------- Paquete D: turno 7 pozos ---------- */
  // Emparejado de lote: misma identidad que la actualización individual
  // (mismo dominio y nombre de pozo WELL o nombre de archivo exactos;
  // Excel no trae WELL, así que manda el archivo). No inventa
  // coincidencias: sin identidad exacta queda «sin emparejar» y el
  // visor ofrece asignarlo a mano, cargarlo separado o descartarlo.
  // Dos archivos contra el mismo pozo no se pisan en silencio: el
  // segundo nace descartado por defecto y el usuario decide.
  function matchBatchPlan(files, wells, activeIdx) {
    const claimed = new Set();
    const seen = [];
    return (files || []).map((f, fileIndex) => {
      const isTime = !!(f && f.indexIsTime);
      const candidates = [];
      (wells || []).forEach((w, wi) => {
        if (!w || !!w.indexIsTime !== isTime) return;
        const byName = f.wellName && w.wellName && f.wellName === w.wellName;
        const byFile = f.fileName && w.fileName && f.fileName === w.fileName;
        if (byName || byFile) candidates.push(wi);
      });
      const active = activeIdx ? (isTime ? activeIdx.time : activeIdx.depth) : -1;
      const duplicateOf = seen.findIndex((g) => !!g.indexIsTime === isTime &&
        ((f.wellName && g.wellName && f.wellName === g.wellName) ||
         (f.fileName && g.fileName && f.fileName === g.fileName)));
      seen.push(f || {});
      if (candidates.length) {
        const free = candidates.filter((wi) => !claimed.has(wi));
        const targetIdx = free.includes(active) ? active
          : (free.length ? free[0] : (candidates.includes(active) ? active : candidates[0]));
        if (free.length) {
          claimed.add(targetIdx);
          return { fileIndex, candidates, targetIdx, action: 'update',
            reason: candidates.length > 1 ? 'multiple' : 'match', duplicateOf };
        }
        return { fileIndex, candidates, targetIdx, action: 'discard',
          reason: 'duplicate-target', duplicateOf };
      }
      if (duplicateOf >= 0) {
        return { fileIndex, candidates, targetIdx: -1, action: 'discard',
          reason: 'duplicate-in-batch', duplicateOf };
      }
      return { fileIndex, candidates, targetIdx: -1, action: 'new',
        reason: 'unmatched', duplicateOf };
    });
  }
  // Cortes de turno configurables por usuario (defecto 06:00/18:00,
  // sin afirmar que sean los oficiales de ningún reporte).
  function parseCutMinutes(v, fallback) {
    if (typeof v === 'number' && isFinite(v)) {
      const m = Math.round(v);
      return m >= 0 && m < 1440 ? m : fallback;
    }
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(v == null ? '' : v).trim());
    if (!m) return fallback;
    const mins = Number(m[1]) * 60 + Number(m[2]);
    return Number(m[1]) <= 23 && Number(m[2]) <= 59 ? mins : fallback;
  }
  function cutLabel(mins) { return pad(Math.floor(mins / 60)) + ':' + pad(mins % 60); }
  function sanitizeShiftCuts(input) {
    const src = input && typeof input === 'object' ? input : {};
    let aMin = parseCutMinutes(src.a != null ? src.a : src.aMin, 360);
    let bMin = parseCutMinutes(src.b != null ? src.b : src.bMin, 1080);
    if (aMin === bMin) { aMin = 360; bMin = 1080; }
    return { aMin, bMin, a: cutLabel(aMin), b: cutLabel(bMin) };
  }
  // Ventana de turno (corte A→B o B→A) que contiene la referencia o,
  // si la referencia cae en el otro turno, la más reciente ya
  // iniciada de ese tipo: «turno día» de noche muestra el día que
  // acaba de cerrar, no uno futuro vacío.
  function shiftWindow(refMs, cutsInput, which) {
    const cuts = sanitizeShiftCuts(cutsInput);
    const startMin = which === 'b' ? cuts.bMin : cuts.aMin;
    const endMin = which === 'b' ? cuts.aMin : cuts.bMin;
    const durationMin = (endMin - startMin + 1440) % 1440;
    const ref = new Date(refMs);
    if (isNaN(ref.getTime())) return null;
    const start = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate(),
      Math.floor(startMin / 60), startMin % 60, 0, 0);
    if (start.getTime() > refMs) start.setDate(start.getDate() - 1);
    const end = new Date(start.getTime());
    end.setMinutes(end.getMinutes() + durationMin);
    return { start: start.getTime(), end: end.getTime(), startMin, endMin,
      label: cutLabel(startMin) + '–' + cutLabel(endMin) };
  }
  function rangeEndingAt(fullMin, fullMax, span) {
    const s = Math.max(0, Number(span) || 0);
    return { top: Math.max(fullMin, fullMax - s), bottom: fullMax };
  }
  function formatIndexDuration(value, indexIsTime) {
    if (!isFinite(value)) return '—';
    if (!indexIsTime) return fmtNum(value, 1) + ' m';
    const sec = Math.round(value / 1000);
    if (sec < 60) return sec + ' s';
    const min = Math.floor(sec / 60);
    if (min < 60) return min + ' min' + (sec % 60 ? ' ' + (sec % 60) + ' s' : '');
    const hrs = Math.floor(min / 60);
    if (hrs < 48) return hrs + ' h' + (min % 60 ? ' ' + (min % 60) + ' min' : '');
    return Math.floor(hrs / 24) + ' d' + (hrs % 24 ? ' ' + (hrs % 24) + ' h' : '');
  }
  // Excursiones de umbral: episodios fuera de banda con inicio/fin,
  // duración, máximo desvío y tiempo total fuera. Respeta el arreglo
  // de cruces (Paquete A): tras un hueco (nulos o salto >20× paso
  // mediano) el episodio se cierra en la última muestra conocida y
  // el siguiente abre en su primera muestra; nunca se interpola un
  // cruce en el vacío. Inicio/fin interpolados solo entre muestras
  // consecutivas sin hueco. Si el episodio ya venía fuera al inicio
  // del rango o sigue fuera al final, se marca y la duración es el
  // mínimo conocido, no una duración inventada.
  function thresholdExcursions(indexData, values, opts) {
    const o = opts || {};
    const lo = Math.min(o.rangeTop, o.rangeBottom);
    const hi = Math.max(o.rangeTop, o.rangeBottom);
    const thr = sanitizeThresholds(o);
    const mult = isFinite(Number(o.multiplier)) ? Number(o.multiplier) : 1;
    const off = isFinite(Number(o.offset)) ? Number(o.offset) : 0;
    const align = isFinite(Number(o.alignOffset)) ? Number(o.alignOffset) : 0;
    const minDuration = Math.max(0, Number(o.minDuration) || 0);
    const limit = Math.max(1, Math.min(500, Math.floor(Number(o.limit) || 100)));
    const empty = { episodes: [], total: 0, totalDuration: 0,
      filteredTotal: 0, filteredDuration: 0, minDuration };
    if (thr.thresholdMin == null && thr.thresholdMax == null) return empty;
    const pairs = [];
    const n = Math.min((indexData || []).length, (values || []).length);
    for (let i = 0; i < n; i++) {
      const x = indexData[i] + align;
      const raw = values[i];
      if (!isFinite(x) || raw == null || !isFinite(raw)) continue;
      pairs.push({ x, v: raw * mult + off, i });
    }
    if (!pairs.length) return empty;
    pairs.sort((a, b) => a.x - b.x || a.i - b.i);
    const steps = [];
    for (let i = 1; i < pairs.length; i++) {
      const d = pairs[i].x - pairs[i - 1].x;
      if (d > 0) steps.push(d);
    }
    steps.sort((a, b) => a - b);
    const medianStep = steps.length ? percentile(steps, 50) : NaN;
    const maxGap = isFinite(Number(o.maxGap)) && Number(o.maxGap) > 0
      ? Number(o.maxGap)
      : (isFinite(medianStep) && medianStep > 0 ? medianStep * 20 : Infinity);
    const stateOf = (v) => (thr.thresholdMax != null && v > thr.thresholdMax) ? 'alto'
      : (thr.thresholdMin != null && v < thr.thresholdMin) ? 'bajo' : 'dentro';
    const levelOf = (side) => side === 'alto' ? thr.thresholdMax : thr.thresholdMin;
    const crossX = (a, b, level) => {
      if (level == null || b.v === a.v) return b.x;
      const t = (level - a.v) / (b.v - a.v);
      return isFinite(t) && t >= 0 && t <= 1 ? a.x + t * (b.x - a.x) : b.x;
    };
    const all = [];
    let current = null;
    const open = (side, start, flags) => {
      current = Object.assign({ side, start, end: start, duration: 0,
        maxDeviation: 0, extreme: NaN, extremeAt: NaN, samples: 0,
        clippedStart: false, clippedEnd: false, startedAfterGap: false,
        endedByGap: false, openEnded: false }, flags || {});
    };
    const close = (end, flags) => {
      if (!current) return;
      current.end = Math.max(current.start, Math.min(end, hi));
      current.duration = current.end - current.start;
      Object.assign(current, flags || {});
      all.push(current);
      current = null;
    };
    const touch = (b) => {
      if (!current) return;
      current.samples++;
      const dev = current.side === 'alto' ? b.v - thr.thresholdMax : thr.thresholdMin - b.v;
      if (!isFinite(current.extreme) || dev > current.maxDeviation) {
        current.maxDeviation = dev;
        current.extreme = b.v;
        current.extremeAt = b.x;
      }
    };
    let prev = null;
    for (let k = 0; k < pairs.length; k++) {
      const b = pairs[k];
      const sb = stateOf(b.v);
      const gap = Boolean(prev && (Math.abs(b.i - prev.i) > 1 || b.x - prev.x > maxGap));
      if (b.x > hi) {
        if (current) {
          if (gap) close(Math.min(prev.x, hi), { endedByGap: true });
          else if (sb !== current.side) {
            const cx = crossX(prev, b, levelOf(current.side));
            if (cx <= hi) close(cx, {});
            else close(hi, { clippedEnd: true });
          } else close(hi, { clippedEnd: true });
        }
        prev = b;
        break;
      }
      if (b.x < lo) { prev = b; continue; }
      if (current && gap) close(prev.x, { endedByGap: true });
      if (sb === 'dentro') {
        if (current) close(crossX(prev, b, levelOf(current.side)), {});
      } else if (current && current.side !== sb) {
        // Salto directo alto↔bajo sin hueco: cierra en su nivel y
        // abre el otro en el suyo; el tramo dentro de banda no cuenta.
        close(crossX(prev, b, levelOf(current.side)), {});
        open(sb, Math.max(lo, crossX(prev, b, levelOf(sb))), {});
        touch(b);
      } else if (!current) {
        if (prev && !gap && stateOf(prev.v) !== sb) {
          const cx = crossX(prev, b, levelOf(sb));
          open(sb, Math.max(lo, cx), { clippedStart: cx < lo });
        } else if (prev && !gap && stateOf(prev.v) === sb) {
          // Ya venía fuera antes del rango: inicio recortado, marcado.
          open(sb, lo, { clippedStart: true });
        } else {
          open(sb, b.x, { startedAfterGap: gap, clippedStart: !prev });
        }
        touch(b);
      } else {
        touch(b);
      }
      prev = b;
    }
    if (current) {
      // Sigue fuera en la última muestra del rango/datos: fin mínimo
      // conocido, marcado; no se prolonga hasta el borde del rango.
      close(Math.min(prev ? prev.x : hi, hi), { openEnded: true });
    }
    const filtered = all.filter((e) => e.duration >= minDuration - 1e-9);
    return {
      episodes: filtered.slice(0, limit),
      total: all.length,
      totalDuration: all.reduce((acc, e) => acc + e.duration, 0),
      filteredTotal: filtered.length,
      filteredDuration: filtered.reduce((acc, e) => acc + e.duration, 0),
      minDuration,
    };
  }
  function excursionFlagsText(e) {
    const flags = [];
    if (e.clippedStart) flags.push('ya fuera al inicio');
    if (e.startedAfterGap) flags.push('inicio tras hueco de datos');
    if (e.endedByGap) flags.push('fin por hueco de datos');
    if (e.clippedEnd) flags.push('sigue fuera al fin del rango');
    if (e.openEnded) flags.push('sigue fuera en el último dato');
    return flags.join('; ');
  }
  function excursionsCsv(rows, indexIsTime) {
    const at = (v) => indexIsTime ? formatDateTime(v) : fmtNum(v, 2);
    const lines = [[indexIsTime ? 'Inicio' : 'Inicio (m)', indexIsTime ? 'Fin' : 'Fin (m)',
      'Curva', 'Unidad', 'Lado', indexIsTime ? 'Duración' : 'Duración (m)',
      'Máximo desvío', 'Extremo', indexIsTime ? 'Hora del extremo' : 'Prof. del extremo (m)',
      'Muestras fuera', 'Notas'].map(csvCell).join(',')];
    (rows || []).forEach((r) => {
      lines.push([at(r.start), at(r.end), r.label || '', r.unit || '',
        r.side === 'alto' ? 'Sobre el máximo' : 'Bajo el mínimo',
        indexIsTime ? formatIndexDuration(r.duration, true) : fmtNum(r.duration, 2),
        fmtNum(r.maxDeviation), fmtNum(r.extreme), at(r.extremeAt),
        r.samples, excursionFlagsText(r)].map(csvCell).join(','));
    });
    return lines.join('\n') + '\n';
  }
  // Texto del paquete de turno: solo datos ya calculados por el visor.
  // Acepta una sección (histórico) o sections[] para tiempo +
  // profundidad en un solo texto, más wellsSummary (una línea por
  // pozo cargado) y excursions por sección.
  function shiftPackageText(input) {
    const inp = input || {};
    const sections = Array.isArray(inp.sections) && inp.sections.length ? inp.sections : [inp];
    const multi = sections.length > 1;
    const lines = [];
    lines.push('PERSEUS — Paquete de turno');
    if (inp.generatedAt) lines.push('Generado: ' + inp.generatedAt + (inp.username ? ' · Usuario: ' + safeStr(inp.username, 80) : ''));
    const wellsSummary = inp.wellsSummary || [];
    if (wellsSummary.length) {
      lines.push('');
      lines.push('Pozos cargados (' + wellsSummary.length + '):');
      wellsSummary.forEach((l) => lines.push('- ' + l));
    }
    sections.forEach((sec) => {
      if (multi) {
        lines.push('');
        lines.push('== ' + (sec.indexIsTime ? 'Tiempo' : 'Profundidad') + ': ' +
          (safeStr(sec.wellName, 120) || 'Pozo') + ' ==');
      }
      lines.push('Pozo: ' + (safeStr(sec.wellName, 120) || 'Pozo') +
        (sec.fileName ? ' · Archivo: ' + safeStr(sec.fileName, 160) : ''));
      lines.push('Dominio: ' + (sec.indexIsTime ? 'Tiempo' : 'Profundidad') +
        ' · Rango: ' + (sec.indexIsTime
          ? formatDateTime(sec.rangeTop) + ' a ' + formatDateTime(sec.rangeBottom)
          : fmtNum(sec.rangeTop, 1) + ' m a ' + fmtNum(sec.rangeBottom, 1) + ' m') +
        (sec.rangeLabel ? ' (' + sec.rangeLabel + ')' : ''));
      if (!multi && inp.generatedAt && sec === inp) {
        // Histórico: «Generado» ya va arriba; no se repite.
      }
      const events = sec.events || [];
      lines.push('');
      lines.push('Eventos en el rango (' + events.length + '):');
      if (!events.length) lines.push('- Sin eventos anotados en el rango.');
      events.slice(0, 20).forEach((e) => lines.push('- ' + e));
      if (events.length > 20) lines.push('- … y ' + (events.length - 20) + ' más (ver Eventos en el visor).');
      if (Array.isArray(sec.excursions)) {
        lines.push('');
        lines.push('Excursiones de umbral en el rango' +
          (sec.excursionNote ? ' (' + sec.excursionNote + ')' : '') + ':');
        if (!sec.excursions.length) lines.push('- Sin excursiones de umbral en el rango.');
        sec.excursions.slice(0, 30).forEach((e) => lines.push('- ' + e));
        if (sec.excursions.length > 30) lines.push('- … y ' + (sec.excursions.length - 30) + ' más (ver Cruces y excursiones en el visor).');
      }
      const stats = sec.stats || [];
      lines.push('');
      lines.push('Estadísticas de curvas visibles en el rango:');
      if (!stats.length) lines.push('- Sin curvas visibles.');
      stats.forEach((s) => {
        lines.push('- ' + s.label + (s.unit ? ' (' + s.unit + ')' : '') +
          ': prom ' + fmtNum(s.mean) + ' · mín ' + fmtNum(s.min) + ' · máx ' + fmtNum(s.max) +
          ' · n ' + s.n + (s.note ? ' · ' + s.note : ''));
      });
      (sec.notes || []).forEach((note) => lines.push(note));
    });
    (inp.notes || []).forEach((note) => lines.push(note));
    lines.push('');
    lines.push(multi
      ? 'Imagen PNG con tiempo y profundidad generada en Perseus (adjúntala al mensaje si la compartes).'
      : 'Imagen PNG del tramo generada en Perseus (adjúntala al mensaje si la compartes).');
    return lines.join('\n');
  }
  function whatsappShareUrl(text) {
    return 'https://wa.me/?text=' + encodeURIComponent(String(text || ''));
  }
  // «Qué cambió desde mi última revisión»: compara dos marcas locales
  // {at, wells:{clave:{label, rows, fullMin, fullMax, indexIsTime,
  // curves:{MNEM:{last, unit}}}}}. Solo diferencias reales.
  function reviewChanges(prev, curr) {
    const lines = [];
    if (!prev || !curr) return lines;
    const prevWells = prev.wells || {};
    const currWells = curr.wells || {};
    Object.keys(currWells).forEach((key) => {
      const c = currWells[key];
      const p = prevWells[key];
      if (!p) { lines.push('Pozo nuevo desde la revisión: ' + c.label + ' (' + c.rows + ' filas).'); return; }
      const rangeTxt = (w) => w.indexIsTime
        ? formatDateTime(w.fullMin) + ' a ' + formatDateTime(w.fullMax)
        : fmtNum(w.fullMin, 1) + ' a ' + fmtNum(w.fullMax, 1) + ' m';
      if (c.rows !== p.rows || c.fullMax !== p.fullMax || c.fullMin !== p.fullMin) {
        lines.push(c.label + ': ' + p.rows + ' → ' + c.rows + ' filas; rango ' +
          rangeTxt(p) + ' → ' + rangeTxt(c) + '.');
      }
      const pCurves = p.curves || {};
      const cCurves = c.curves || {};
      const added = Object.keys(cCurves).filter((m) => !pCurves[m]);
      const removed = Object.keys(pCurves).filter((m) => !cCurves[m]);
      if (added.length) lines.push(c.label + ': curvas nuevas ' + added.slice(0, 12).join(', ') + (added.length > 12 ? '…' : '') + '.');
      if (removed.length) lines.push(c.label + ': curvas que ya no están ' + removed.slice(0, 12).join(', ') + (removed.length > 12 ? '…' : '') + '.');
      let shown = 0;
      Object.keys(cCurves).forEach((m) => {
        if (shown >= 12 || !pCurves[m]) return;
        const a = pCurves[m].last, b = cCurves[m].last;
        if (isFinite(a) && isFinite(b) && a !== b) {
          lines.push(c.label + ' · ' + m + ': último valor ' + fmtNum(a) + ' → ' + fmtNum(b) +
            ' (Δ ' + fmtNum(b - a) + (cCurves[m].unit ? ' ' + cCurves[m].unit : '') + ').');
          shown++;
        }
      });
    });
    Object.keys(prevWells).forEach((key) => {
      if (!currWells[key]) lines.push('Ya no está cargado: ' + prevWells[key].label + '.');
    });
    return lines;
  }
  // Pila de deshacer limitada (instantáneas de configuración).
  function createUndoStack(limit) {
    const cap = Math.max(1, Math.min(100, Math.floor(Number(limit) || 30)));
    const items = [];
    return {
      push(item) { items.push(item); while (items.length > cap) items.shift(); },
      pop() { return items.length ? items.pop() : null; },
      peek() { return items.length ? items[items.length - 1] : null; },
      clear() { items.length = 0; },
      get size() { return items.length; },
    };
  }


  const api = {
    normalizeText, formatDateTime, safeFilename, SYNONYMS, expandQuery, curveMatches,
    sanitizeMnemList, pushRecent, percentile, selectionStats, statsTableTSV, fmtNum,
    sanitizeThresholds, thresholdState, percentileScale, convertedScale, selectionStatsInRange, formulaRef, ANNOTATION_CATEGORIES,
    sanitizeAnnotations, annotationsCsv, buildReportCsv, buildReportCsvParts, qualityReport,
    reportHeader, legendEntries, csvCell,
    sanitizeTrackEntry, entryMnem, isCompareEntry, entryKey, entryLabel,
    UNIT_PRESETS, unitPresetById, smoothSeries, sanitizeSmoothing,
    decimateMinMax, FORMULA_PRESETS, compileFormula, evaluateFormula,
    interpolateAt, alignSeries, computeCalculated, sanitizeCalculatedDef,
    orderCalculatedDefs, calculatedDependents, planInitialTracks,
    resolveCompareWellIndex, cleanupAfterWellDeletion, validateStyleInput,
    colorToHex, presetScaleAdjustment, exportTemplateEntries,
    sanitizeAlignOffset, indexRangeOf, diffWellUpdate, quickViewPlan,
    thresholdCrossings, extremesInRange, formatAge, shiftPackageText,
    matchBatchPlan, sanitizeShiftCuts, shiftWindow, rangeEndingAt,
    formatIndexDuration, thresholdExcursions, excursionFlagsText, excursionsCsv,
    whatsappShareUrl, reviewChanges, createUndoStack,
  };
  global.PerseusUtils = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
