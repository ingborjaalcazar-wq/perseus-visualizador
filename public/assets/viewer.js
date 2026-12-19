
    (function(){
      // Fase 5: parseo/validación compartidos (parse-core.js), también en Worker y tests.
      const PERSEUS_VERSION = '1.7.1';
      const { escapeHTML, validColor, validScale, sanitizeTemplate, sanitizeTemplates, csvCell } = window.PerseusParse;
      const U = window.PerseusUtils;
      // Colores dinámicos por elemento sin style= (CSP sin unsafe-inline):
      // viajan en data-px-* ya validados y se aplican por CSSOM al insertar.
      function applyPxColors(rootEl) {
         if (!rootEl) return;
         rootEl.querySelectorAll('[data-px-color]').forEach(n => { n.style.color = validColor(n.dataset.pxColor); });
         rootEl.querySelectorAll('[data-px-bg]').forEach(n => { n.style.background = validColor(n.dataset.pxBg); });
         rootEl.querySelectorAll('[data-px-gcolor]').forEach(n => { n.style.setProperty('--gcolor', validColor(n.dataset.pxGcolor)); });
      }
      // Web Audio API: Sonido de inicio (Acorde futurista Cmaj9)
      function playStartupSound() {
          try {
              const AudioContext = window.AudioContext || window.webkitAudioContext;
              if(!AudioContext) return;
              const ctx = new AudioContext();
              const freqs = [261.63, 329.63, 392.00, 493.88, 587.33];
              
              freqs.forEach((f, i) => {
                  const osc = ctx.createOscillator();
                  const gain = ctx.createGain();
                  const filter = ctx.createBiquadFilter();
                  
                  filter.type = 'lowpass'; filter.frequency.value = 1200;
                  osc.type = 'sine'; osc.frequency.value = f;
                  
                  gain.gain.setValueAtTime(0, ctx.currentTime);
                  gain.gain.linearRampToValueAtTime(0.12, ctx.currentTime + 0.1 + (i * 0.1));
                  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 3);
                  
                  osc.connect(filter);
                  filter.connect(gain);
                  gain.connect(ctx.destination);
                  
                  osc.start(ctx.currentTime + (i * 0.05));
                  osc.stop(ctx.currentTime + 3.5);
              });
          } catch(e) { console.log('Audio no soportado o bloqueado.'); }
      }

      // Splash: desaparece solo (máx. ~1.2 s), o antes con clic/tecla.
      // El sonido solo suena si hubo gesto del usuario; nunca bloquea.
      (function initSplash() {
         const splash = document.getElementById('lasSplash');
         if (!splash) return;
         const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
         let done = false;
         function dismiss(withSound) {
            if (done) return;
            done = true;
            if (withSound && !reduced) playStartupSound();
            splash.style.opacity = '0';
            setTimeout(() => { splash.style.display = 'none'; }, reduced ? 0 : 300);
         }
         splash.addEventListener('click', () => dismiss(true));
         splash.addEventListener('keydown', (e) => { if (['Enter',' ','Escape'].includes(e.key)) { e.preventDefault(); dismiss(true); } });
         document.addEventListener('keydown', function onKey() {
            document.removeEventListener('keydown', onKey);
            dismiss(false);
         });
         setTimeout(() => dismiss(false), reduced ? 0 : 1100);
      })();

      function updateFooterClock() {
         const clockEl = document.getElementById('lasCurrentTime');
         if (clockEl) clockEl.textContent = new Date().toLocaleString('es-MX',
           { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
      }
      updateFooterClock(); setInterval(updateFooterClock, 20000);

      // ESTADO GLOBAL
      const PALETTE_DARK = ['#4fd6c9','#e0b23e','#e05a5a','#5a9ee0','#8ce05a','#c07de0','#e08a4f','#5ae0a8','#e0d75a','#7d9de0'];
      // Paleta clara oscurecida: contraste >= 4.5:1 sobre blanco (verificado por cálculo).
      const PALETTE_LIGHT = ['#0f766e','#92400e','#b91c1c','#1d4ed8','#15803d','#7e22ce','#c2410c','#047857','#854d0e','#4338ca'];
      function currentPalette() { return document.documentElement.dataset.theme === 'light' ? PALETTE_LIGHT : PALETTE_DARK; }
      let PALETTE = currentPalette();
      
      let lasWells = [];
      let stateDepth = null;
      let stateTime = null;
      let activeDepthIdx = -1;
      let activeTimeIdx = -1;
      // Dominio activo para zoom/Añadir pista: el último pozo activado
      // o panel tocado, no ambos dominios a la vez.
      let activeDomain = 'depth';
      let globalSearchQuery = '';
      const habitualAppliedDomains = new Set();
      let pendingConfigTemplate = null; // plantilla de restauración solo-configuración
      let editingCalcMnem = null;
      let loadingFiles = false;
      let targetConfigDomain = null;
      let pendingUpdateIdx = -1; // pozo a actualizar con el próximo archivo
      let longPressFiredAt = 0;

      /* Paquete 3: deshacer cambios de vista/configuración.
         Instantánea de configuración de todos los pozos (pistas,
         estilos/umbrales, anotaciones, marcas, rangos), pila de 30.
         NO deshace cargas, fusiones, actualizaciones ni borrados de
         pozo: esas acciones piden confirmación y se avisan. */
      const undoStack = U.createUndoStack(30);
      function refreshUndoBtn() {
        const b = el('lasUndoBtn');
        if (!b) return;
        const top = undoStack.peek();
        b.disabled = !top;
        b.textContent = top ? 'Deshacer: ' + top.label : 'Deshacer';
        b.title = top ? 'Deshacer: ' + top.label + ' (Ctrl+Z)' : 'Deshacer el último cambio de vista/configuración (Ctrl+Z)';
      }
      function pushUndo(label) {
        if (!lasWells.length) return;
        try {
          undoStack.push({
            label,
            activeDepthIdx, activeTimeIdx, activeDomain,
            currentTemplateName, currentTemplateRef: currentTemplateRef ? Object.assign({}, currentTemplateRef) : null,
            wells: lasWells.map((w) => JSON.parse(JSON.stringify({
              tracks: w.tracks || [], trackWidths: w.trackWidths || [], trackNames: w.trackNames || [],
              colors: w.colors || {}, curveScales: w.curveScales || {}, curveStyles: w.curveStyles || {},
              monitorCurves: w.monitorCurves || [], markers: w.markers || [],
              annotations: w.annotations || [], selection: w.selection || null,
              rangeTop: w.rangeTop, rangeBottom: w.rangeBottom,
              calculatedDefs: w.curves.filter((c) => c.calculated).map((c) => c.calculated),
            }))),
          });
        } catch (_) { /* instantánea imposible: no bloquear la acción */ }
        refreshUndoBtn();
      }
      function clearUndo() { undoStack.clear(); refreshUndoBtn(); }
      function doUndo() {
        const snap = undoStack.peek();
        if (!snap) { showNotice('Nada que deshacer.'); return; }
        if (snap.wells.length !== lasWells.length) {
          // No consumir un Ctrl+Z por instantánea vieja: la pila entera
          // quedó obsoleta al cargar/borrar pozos y se limpia de una vez.
          clearUndo();
          showNotice('No se puede deshacer «' + snap.label + '»: desde entonces se cargó o borró un pozo. Historial de deshacer limpio.');
          return;
        }
        undoStack.pop();
        refreshUndoBtn();
        snap.wells.forEach((cfg, i) => {
          const well = lasWells[i];
          const savedStyles = JSON.parse(JSON.stringify({
            colors: cfg.colors || {}, curveScales: cfg.curveScales || {}, curveStyles: cfg.curveStyles || {},
          }));
          Object.assign(well, cfg);
          // Calculadas: deshacer también retira las creadas después de
          // la instantánea (p. ej. por una plantilla) y restaura las
          // que hubiera, recalculadas sobre los datos actuales.
          const desired = (cfg.calculatedDefs || []).map((d) => U.sanitizeCalculatedDef(d)).filter(Boolean);
          const desiredMnems = new Set(desired.map((d) => d.mnem));
          well.curves.filter((c) => c.calculated && !desiredMnems.has(c.mnem))
            .map((c) => c.mnem).forEach((m) => deleteCalculatedCurve(well, m));
          well.pendingCalculatedDefs = [];
          desired.forEach((def) => {
            try { upsertCalculatedCurve(well, def); }
            catch (_) { well.pendingCalculatedDefs.push(def); }
          });
          recalcCalculatedCurves(well);
          // upsert/delete de calculadas toca estilos: manda la instantánea.
          well.colors = savedStyles.colors;
          well.curveScales = savedStyles.curveScales;
          well.curveStyles = savedStyles.curveStyles;
        });
        currentTemplateName = snap.currentTemplateName;
        currentTemplateRef = snap.currentTemplateRef;
        if (templateSelect) templateSelect.value = templateValue(currentTemplateRef);
        activeDomain = snap.activeDomain || activeDomain;
        if (snap.activeTimeIdx >= 0) switchWell(snap.activeTimeIdx);
        if (snap.activeDepthIdx >= 0) switchWell(snap.activeDepthIdx);
        if (snap.activeDepthIdx < 0 && snap.activeTimeIdx < 0) {
          renderCurveList(); renderBoxCards();
          if (stateDepth) renderTracks('depth');
          if (stateTime) renderTracks('time');
        }
        updateEventsCount(); updateFooterStatus(); scheduleWorkspaceSave();
        showNotice('Deshecho: ' + snap.label + '.');
      }
      // Desplazamiento de alineación de una comparación (m o ms).
      function alignOffsetOf(r) {
        if (!r || !r.isCompare) return 0;
        return U.sanitizeAlignOffset(r.style && r.style.alignOffset, r.sourceWell && r.sourceWell.indexIsTime);
      }
      function alignNote(r, state) {
        const off = alignOffsetOf(r);
        if (!off) return '';
        return state && state.indexIsTime
          ? 'desplaz. ' + (off >= 0 ? '+' : '') + U.fmtNum(off / 60000, 1) + ' min'
          : 'desplaz. ' + (off >= 0 ? '+' : '') + U.fmtNum(off, 1) + ' m';
      }
      // Valor comparado que se ve en la coordenada x de pantalla.
      function compareValueAt(r, x) {
        return U.interpolateAt(x - alignOffsetOf(r), r.indexData, r.curve.data);
      }
      // Estadísticas de una serie en un tramo de pantalla, con
      // alineación: la comparación se mide en su índice desplazado y
      // min/max se reportan en coordenadas de pantalla.
      // Caché de estadísticas (Paquete C): abrir/copiar el paquete de
      // turno o remedir el mismo tramo no recalcula sobre la serie
      // completa. Clave por identidad de datos+índice (una calculada
      // recalculada trae arreglo nuevo y no sirve la vieja) y por
      // tramo/factor/desfase. Se devuelve copia: el ajuste por
      // alineación de abajo no debe mutar lo cacheado.
      const statsCache = new WeakMap();
      function entryStatsInRange(r, v1, v2) {
        const off = alignOffsetOf(r);
        const mult = r.style.multiplier || 1;
        const styleOff = r.style.offset || 0;
        let byIndex = statsCache.get(r.curve.data);
        if (!byIndex) { byIndex = new WeakMap(); statsCache.set(r.curve.data, byIndex); }
        let byKey = byIndex.get(r.indexData);
        if (!byKey) { byKey = new Map(); byIndex.set(r.indexData, byKey); }
        const cacheKey = (v1 - off) + '|' + (v2 - off) + '|' + mult + '|' + styleOff;
        let cached = byKey.get(cacheKey);
        if (!cached) {
          // Solo muestras dentro del tramo: la vecina fuera del borde no entra.
          cached = U.selectionStatsInRange(r.indexData, r.curve.data,
            v1 - off, v2 - off, mult, styleOff);
          if (byKey.size >= 64) byKey.clear();
          byKey.set(cacheKey, cached);
        }
        const stats = Object.assign({}, cached);
        if (off) {
          if (isFinite(stats.minAt)) stats.minAt += off;
          if (isFinite(stats.maxAt)) stats.maxAt += off;
          if (isFinite(stats.firstAt)) stats.firstAt += off;
          if (isFinite(stats.lastAt)) stats.lastAt += off;
        }
        return stats;
      }
      function goToIndexValue(domain, val) {
        const state = getState(domain);
        if (!state || !isFinite(val)) return;
        const span = state.rangeBottom - state.rangeTop;
        let top = val - span / 2;
        top = Math.max(state.fullMin, Math.min(top, state.fullMax - span));
        state.rangeTop = top; state.rangeBottom = top + span;
        const tInput = el(domain === 'depth' ? 'lasTopInputDepth' : 'lasTopInputTime');
        const bInput = el(domain === 'depth' ? 'lasBottomInputDepth' : 'lasBottomInputTime');
        if (tInput) tInput.value = indexInputValue(state.rangeTop, state);
        if (bInput) bInput.value = indexInputValue(state.rangeBottom, state);
        activeDomain = domain;
        updateCanvases(domain); updateFooterStatus();
        if (document.body.classList.contains('presentation')) updatePresentationBar();
      }
      // Antigüedad del dato y seguir el último dato (sala/monitor).
      function dataAgeText() {
        const parts = [];
        if (stateTime) {
          parts.push('Último dato: ' + fullIndexLabel(stateTime.fullMax, stateTime) +
            ' (' + U.formatAge(Date.now() - stateTime.fullMax) + ')');
        }
        if (stateDepth) {
          parts.push('Fondo: ' + U.fmtNum(stateDepth.fullMax, 1) + ' m' +
            (stateDepth.loadedAt ? ' · archivo cargado ' + U.formatAge(Date.now() - stateDepth.loadedAt) : ''));
        }
        return parts.join(' · ');
      }
      function refreshDataAge() {
        const txt = dataAgeText();
        const a = el('lasDataAge'); if (a) a.textContent = txt;
        const b = el('lasBoxDataAge'); if (b) b.textContent = txt;
      }
      function followLatestIfEnabled() {
        const chk = el('lasFollowLatest');
        if (!document.body.classList.contains('presentation') || (chk && !chk.checked)) return;
        ['depth', 'time'].forEach((domain) => {
          const state = getState(domain);
          if (!state) return;
          const span = state.rangeBottom - state.rangeTop;
          state.rangeBottom = state.fullMax;
          state.rangeTop = Math.max(state.fullMin, state.fullMax - span);
          updateCanvases(domain);
        });
        updatePresentationBar(); refreshDataAge();
      }
      
      // Validación de plantillas: en parse-core.js (lista blanca).
      // Plantillas locales POR USUARIO (PC de sala compartida: otro
      // monitorista no las ve ni las borra). Migración: las viejas
      // globales 'las_templates' pasan al primer usuario que entra
      // tras la actualización y la clave global se borra.
      let customTemplatesOwner = '';
      function customTemplatesKey(user) {
        return user ? 'las_templates:' + String(user).toLowerCase() : null;
      }
      function loadCustomTemplatesFor(user) {
        const key = customTemplatesKey(user);
        if (!key || customTemplatesOwner === String(user).toLowerCase()) return;
        customTemplatesOwner = String(user).toLowerCase();
        try {
          const own = localStorage.getItem(key);
          if (own != null) {
            customTemplates = sanitizeTemplates(JSON.parse(own || '{}'));
          } else {
            const legacy = localStorage.getItem('las_templates');
            customTemplates = legacy ? sanitizeTemplates(JSON.parse(legacy || '{}')) : {};
            if (legacy) {
              localStorage.setItem(key, JSON.stringify(customTemplates));
              localStorage.removeItem('las_templates');
            }
          }
        } catch (_) {
          customTemplates = {};
        }
        if (typeof renderTemplateOptions === 'function') renderTemplateOptions();
      }
      function saveCustomTemplates() {
        const key = customTemplatesKey(currentUsername);
        if (!key) {
          showNotice('Espera a que cargue tu sesión para guardar plantillas locales.');
          return false;
        }
        try {
          localStorage.setItem(key, JSON.stringify(customTemplates));
          return true;
        } catch (_) {
          showNotice('No se pudieron guardar las plantillas en este navegador.');
          return false;
        }
      }
      let noticeTimer = null;
      function showNotice(text) {
         const n = document.getElementById('lasNotice');
         if (!n) return;
         n.textContent = text;
         n.style.display = 'block';
         clearTimeout(noticeTimer);
         noticeTimer = setTimeout(() => { n.style.display = 'none'; }, 5000);
      }

      let customTemplates = {}; // se cargan por usuario al conocer la sesión
      let currentTemplateName = null;
      // Fase D: plantillas en servidor (personales/compartidas), recientes
      // y plantilla habitual. Si el servidor no responde, las locales
      // siguen funcionando y se avisa.
      let serverTemplates = { personal: [], shared: [] };
      let currentTemplateRef = null; // {kind:'personal'|'shared'|'local'|'preset', id, name, domain}
      let currentUserRole = '';
      let templatePrefs = { autoApplyTemplate: false, habitualKind: null, habitualId: null, habitualName: null };
      let serverTemplatesLoaded = false;

      // GESTOR DE ESTADO PARA EL ÁRBOL DE NAVEGACIÓN
      let navState = { wells: {}, domains: {}, jobs: {} };
      let isHorizontal = false;
      // Fases A/B: favoritos/recientes por usuario, medición y anotaciones.
      let favoriteCurves = [];
      let recentCurves = [];
      let measureMode = false;
      let lastCursorVal = { depth: null, time: null };
      let annotationDraft = null;
      let lastStatsRows = [];
      let lastStatsDomain = 'depth';
      function prefsKey() { return currentUsername ? 'perseus_prefs:' + currentUsername.toLowerCase() : null; }
      // Paquete D: preferencias de turno por usuario en este navegador.
      // Cortes defecto 06:00/18:00 configurables (no oficiales),
      // duración mínima de excursión y tira de pozos cerrable.
      const defaultUserPrefs = () => ({
        shiftCuts: U.sanitizeShiftCuts(null),
        excursionMinTimeMin: 0, excursionMinDepthM: 0,
        wellStripCollapsed: false, includeExcursions: true,
      });
      let userPrefs = defaultUserPrefs();
      function sanitizeUserPrefs(raw) {
        const src = raw && typeof raw === 'object' ? raw : {};
        const num = (v, cap) => {
          const n = Number(v);
          return isFinite(n) && n > 0 ? Math.min(n, cap) : 0;
        };
        return {
          shiftCuts: U.sanitizeShiftCuts(src.shiftCuts),
          excursionMinTimeMin: num(src.excursionMinTimeMin, 10080),
          excursionMinDepthM: num(src.excursionMinDepthM, 100000),
          wellStripCollapsed: Boolean(src.wellStripCollapsed),
          includeExcursions: src.includeExcursions !== false,
        };
      }
      function loadUserPrefs() {
        const key = prefsKey(); if (!key) return;
        try {
          const raw = JSON.parse(localStorage.getItem(key) || '{}');
          favoriteCurves = U.sanitizeMnemList(raw.favorites, 100);
          recentCurves = U.sanitizeMnemList(raw.recents, 20);
          userPrefs = sanitizeUserPrefs(raw);
        } catch (_) { favoriteCurves = []; recentCurves = []; userPrefs = defaultUserPrefs(); }
        renderWellStrip();
      }
      function saveUserPrefs() {
        const key = prefsKey(); if (!key) return;
        try {
          localStorage.setItem(key, JSON.stringify(Object.assign(
            { favorites: favoriteCurves, recents: recentCurves }, userPrefs)));
        } catch (_) {}
        if (typeof scheduleWorkspaceSave === 'function') scheduleWorkspaceSave();
      }
      function recordRecent(mnem) {
        if (!mnem) return;
        recentCurves = U.pushRecent(recentCurves, mnem, 20);
        saveUserPrefs();
      }
      function wellDisplayName(w, idx) { return (w && w.wellInfo && w.wellInfo.WELL) || (w && w.fileName) || ('Pozo ' + ((idx || 0) + 1)); }
      function allAnnotations() {
        const out = [];
        lasWells.forEach((w, idx) => {
          U.sanitizeAnnotations(w.annotations || []).forEach((a) => out.push(Object.assign({}, a, { wellIdx: idx, wellName: a.wellName || wellDisplayName(w, idx) })));
        });
        return out.sort((a, b) => a.val - b.val);
      }
      function updateEventsCount() {
        const c = el('lasEventsCount');
        if (c) { const n = allAnnotations().length; c.textContent = n ? '(' + n + ')' : ''; }
      }

      /* ---------- Paquete D: tira de pozos y rangos de turno ----------
         Chips sobre la gráfica (una fila desplazable, cerrable): pozo,
         último dato/antigüedad y badge de curvas fuera de umbral en su
         último valor. Clic activa el pozo sin abrir el árbol. Debajo,
         rangos de turno en un clic por dominio cargado; cada atajo
         mueve solo su dominio. */
      const wellStatusCache = new WeakMap();
      function wellStatus(w, idx) {
        const curves = (w.curves || []).filter((c) => c !== w.depth);
        const sig = curves.map((c) => {
          const st = (w.curveStyles || {})[c.mnem] || {};
          return c.mnem + ':' + st.thresholdMin + ':' + st.thresholdMax + ':' +
            (st.multiplier || 1) + ':' + (st.offset || 0);
        }).join('|');
        const cached = wellStatusCache.get(w);
        if (cached && cached.sig === sig && cached.depthData === (w.depth && w.depth.data) &&
            cached.refs.length === curves.length &&
            cached.refs.every((d, i) => d === curves[i].data)) {
          return cached.status;
        }
        const out = [];
        let thresholdCount = 0;
        curves.forEach((c) => {
          const st = (w.curveStyles || {})[c.mnem] || {};
          const thr = U.sanitizeThresholds(st);
          if (thr.thresholdMin == null && thr.thresholdMax == null) return;
          thresholdCount++;
          const v = lastFiniteValue(w, c);
          const side = U.thresholdState(v, st);
          if (side) out.push({ mnem: c.mnem, side, value: v, unit: st.customUnit || c.unit || '' });
        });
        let lastIndex = w.fullMax;
        if (!isFinite(lastIndex) && w.depth && w.depth.data) {
          const pos = finitePositions(w.depth.data);
          lastIndex = pos.length ? w.depth.data[pos[pos.length - 1]] : NaN;
        }
        const status = {
          name: wellDisplayName(w, idx), indexIsTime: !!w.indexIsTime,
          fileName: w.fileName || '', lastIndex, loadedAt: w.loadedAt || null,
          out, thresholdCount,
        };
        wellStatusCache.set(w, { sig, depthData: w.depth && w.depth.data,
          refs: curves.map((c) => c.data), status });
        return status;
      }
      function wellStatusMeta(st, now) {
        if (st.indexIsTime) {
          return isFinite(st.lastIndex)
            ? indexTickLabel(st.lastIndex, { indexIsTime: true }) + ' · ' + U.formatAge(now - st.lastIndex)
            : 'sin dato';
        }
        return (isFinite(st.lastIndex) ? U.fmtNum(st.lastIndex, 0) + ' m' : 'sin dato') +
          (st.loadedAt ? ' · cargado ' + U.formatAge(now - st.loadedAt) : '');
      }
      function wellSummaryLine(w, idx, now) {
        const st = wellStatus(w, idx);
        const last = st.indexIsTime
          ? 'último dato ' + (isFinite(st.lastIndex)
              ? U.formatDateTime(st.lastIndex) + ' (' + U.formatAge(now - st.lastIndex) + ')' : '—')
          : 'fondo ' + (isFinite(st.lastIndex) ? U.fmtNum(st.lastIndex, 1) + ' m' : '—') +
            (st.loadedAt ? ' · archivo cargado ' + U.formatAge(now - st.loadedAt) : '');
        const thr = st.out.length
          ? '⚠ ' + st.out.length + ' curva(s) fuera de umbral en el último valor: ' +
            st.out.map((o) => o.mnem + ' ' + (o.side === 'alto' ? 'sobre el máximo' : 'bajo el mínimo')).join(', ')
          : (st.thresholdCount ? 'sin curvas fuera de umbral en el último valor' : 'sin umbrales configurados');
        return st.name + ' (' + (st.indexIsTime ? 'Tiempo' : 'Profundidad') + '): ' + last + ' · ' + thr;
      }
      let wellStripSignature = '';
      function renderWellStrip() {
        const strip = el('lasWellStrip');
        if (!strip) return;
        if (!lasWells.length) {
          strip.hidden = true;
          wellStripSignature = '';
          return;
        }
        strip.hidden = false;
        const collapsed = Boolean(userPrefs.wellStripCollapsed);
        strip.classList.toggle('collapsed', collapsed);
        const label = el('lasWellStripLabel');
        if (label) label.textContent = collapsed ? 'Pozos (' + lasWells.length + ')' : 'Pozos';
        const toggle = el('lasWellStripToggle');
        if (toggle) {
          toggle.textContent = collapsed ? '▸' : '▾';
          toggle.setAttribute('aria-expanded', String(!collapsed));
          toggle.title = collapsed ? 'Mostrar la tira de pozos y los rangos de turno'
            : 'Ocultar la tira de pozos y los rangos de turno';
          toggle.setAttribute('aria-label', toggle.title);
        }
        if (collapsed) { wellStripSignature = 'collapsed:' + lasWells.length; return; }
        const now = Date.now();
        const statuses = lasWells.map((w, i) => wellStatus(w, i));
        const sig = statuses.map((st, i) => [i, st.name, st.indexIsTime, st.fileName,
          wellStatusMeta(st, now), st.out.map((o) => o.mnem + o.side).join(','),
          i === activeDepthIdx, i === activeTimeIdx].join(':')).join('|') +
          '#' + userPrefs.shiftCuts.a + userPrefs.shiftCuts.b +
          '#' + (stateTime ? stateTime.fullMax : '') + '#' + (stateDepth ? stateDepth.fullMax : '') +
          '#' + reviewMarkSignature();
        if (sig === wellStripSignature) return;
        wellStripSignature = sig;
        const chips = el('lasWellChips');
        if (chips) {
          const scrollLeft = chips.scrollLeft;
          chips.innerHTML = statuses.map((st, i) => {
            const active = st.indexIsTime ? i === activeTimeIdx : i === activeDepthIdx;
            const badge = st.out.length
              ? '<span class="las-well-chip-badge">⚠ ' + st.out.length + ' fuera</span>' : '';
            const title = st.name + ' · ' + (st.indexIsTime ? 'Tiempo' : 'Profundidad') +
              (st.fileName ? ' · ' + st.fileName : '') + ' · ' + wellStatusMeta(st, now) +
              (st.out.length ? ' · Fuera de umbral: ' + st.out.map((o) =>
                o.mnem + ' ' + (o.side === 'alto' ? 'sobre el máximo' : 'bajo el mínimo')).join(', ')
                : (st.thresholdCount ? ' · Sin curvas fuera de umbral' : ' · Sin umbrales configurados')) +
              (active ? ' · Pozo activo' : ' · Pulsa para activarlo');
            return '<button type="button" class="las-well-chip' + (active ? ' is-active' : '') +
              '" data-well-idx="' + i + '" aria-pressed="' + active + '" title="' + escapeHTML(title) + '">' +
              '<span class="las-well-chip-name">' + escapeHTML(st.name) + '</span>' +
              '<span class="las-well-chip-domain">' + (st.indexIsTime ? 'Tiempo' : 'Prof.') + '</span>' +
              '<span class="las-well-chip-meta">' + escapeHTML(wellStatusMeta(st, now)) + '</span>' +
              badge + '</button>';
          }).join('');
          chips.scrollLeft = scrollLeft;
          chips.querySelectorAll('[data-well-idx]').forEach((btn) =>
            btn.addEventListener('click', () => switchWell(Number(btn.dataset.wellIdx))));
        }
        renderRangeShortcuts();
      }
      // Clave de marca de revisión de un pozo (homónimos con sufijo de
      // orden, igual que buildReviewSnapshot).
      function wellReviewKey(w, idx) {
        const base = (w.indexIsTime ? 'time' : 'depth') + '|' + wellDisplayName(w, idx) + '|' + (w.fileName || '');
        let occurrence = 0;
        for (let i = 0; i <= idx && i < lasWells.length; i++) {
          const o = lasWells[i];
          const ob = (o.indexIsTime ? 'time' : 'depth') + '|' + wellDisplayName(o, i) + '|' + (o.fileName || '');
          if (ob === base) occurrence++;
        }
        return occurrence > 1 ? base + '|' + occurrence : base;
      }
      function reviewMarkForWell(idx) {
        const mark = loadReviewMark();
        if (!mark || !lasWells[idx]) return null;
        const entry = mark.wells[wellReviewKey(lasWells[idx], idx)];
        return entry ? { at: mark.at, entry } : null;
      }
      function reviewMarkSignature() {
        const t = activeTimeIdx >= 0 ? reviewMarkForWell(activeTimeIdx) : null;
        const d = activeDepthIdx >= 0 ? reviewMarkForWell(activeDepthIdx) : null;
        return (t ? t.entry.fullMax : '') + '/' + (d ? d.entry.fullMax : '');
      }
      function setQuickRange(domain, top, bottom) {
        const state = getState(domain);
        if (!state) return;
        const lo = Math.max(state.fullMin, Math.min(top, bottom));
        const hi = Math.min(state.fullMax, Math.max(top, bottom));
        if (!(hi > lo)) {
          showNotice('Ese rango no tiene datos en ' + (domain === 'time' ? 'Tiempo' : 'Profundidad') +
            ' (datos: ' + fullIndexLabel(state.fullMin, state) + ' a ' + fullIndexLabel(state.fullMax, state) + ').');
          return;
        }
        state.rangeTop = lo;
        state.rangeBottom = hi;
        activeDomain = domain;
        const tInput = el(domain === 'depth' ? 'lasTopInputDepth' : 'lasTopInputTime');
        const bInput = el(domain === 'depth' ? 'lasBottomInputDepth' : 'lasBottomInputTime');
        if (tInput) tInput.value = indexInputValue(lo, state);
        if (bInput) bInput.value = indexInputValue(hi, state);
        updateCanvases(domain);
        updateFooterStatus();
        scheduleWorkspaceSave();
      }
      function renderRangeShortcuts() {
        const box = el('lasRangeShortcuts');
        if (!box) return;
        const cuts = userPrefs.shiftCuts;
        const parts = [];
        if (stateTime) {
          parts.push('<span class="las-range-group-label">Tiempo</span>');
          [1, 6, 12, 24].forEach((h) => parts.push(
            '<button type="button" class="las-range-shortcut" data-range-kind="hours" data-hours="' + h +
            '" title="Últimas ' + h + ' h hasta el último dato (' + escapeHTML(fullIndexLabel(stateTime.fullMax, stateTime)) + ')">' + h + ' h</button>'));
          parts.push('<span class="las-range-sep" aria-hidden="true"></span>');
          ['a', 'b'].forEach((which) => {
            const win = U.shiftWindow(stateTime.fullMax, cuts, which);
            parts.push('<button type="button" class="las-range-shortcut" data-range-kind="shift" data-shift="' + which +
              '" title="Turno ' + win.label + ' según tus cortes (recortado a los datos; el turno que contiene el último dato o el más reciente de ese tipo)">Turno ' + win.label + '</button>');
          });
          parts.push('<button type="button" class="las-range-shortcut" data-range-kind="cuts" ' +
            'title="Configurar tus cortes de turno (defecto 06:00/18:00, no oficiales)">Cortes…</button>');
          if (activeTimeIdx >= 0 && reviewMarkForWell(activeTimeIdx)) {
            parts.push('<button type="button" class="las-range-shortcut" data-range-kind="review" data-domain="time" ' +
              'title="Desde el último dato de tu marca de revisión hasta el último dato actual">Desde mi revisión</button>');
          }
        }
        if (stateDepth) {
          if (parts.length) parts.push('<span class="las-range-sep" aria-hidden="true"></span>');
          parts.push('<span class="las-range-group-label">Profundidad</span>');
          [100, 500, 1000].forEach((m) => parts.push(
            '<button type="button" class="las-range-shortcut" data-range-kind="meters" data-meters="' + m +
            '" title="Últimos ' + m + ' m hasta el fondo (' + escapeHTML(U.fmtNum(stateDepth.fullMax, 1)) + ' m)">Últimos ' + m + ' m</button>'));
          if (activeDepthIdx >= 0 && reviewMarkForWell(activeDepthIdx)) {
            parts.push('<button type="button" class="las-range-shortcut" data-range-kind="review" data-domain="depth" ' +
              'title="Desde el fondo de tu marca de revisión hasta el fondo actual">Desde mi revisión</button>');
          }
        }
        box.innerHTML = parts.join('');
      }
      if (el('lasWellStripToggle')) el('lasWellStripToggle').addEventListener('click', () => {
        userPrefs.wellStripCollapsed = !userPrefs.wellStripCollapsed;
        saveUserPrefs();
        wellStripSignature = '';
        renderWellStrip();
        redrawAfterPanelChange();
      });
      if (el('lasRangeShortcuts')) el('lasRangeShortcuts').addEventListener('click', (e) => {
        const btn = e.target.closest ? e.target.closest('[data-range-kind]') : null;
        if (!btn) return;
        const kind = btn.dataset.rangeKind;
        if (kind === 'hours' && stateTime) {
          const r = U.rangeEndingAt(stateTime.fullMin, stateTime.fullMax, Number(btn.dataset.hours) * 3600000);
          setQuickRange('time', r.top, r.bottom);
        } else if (kind === 'meters' && stateDepth) {
          const r = U.rangeEndingAt(stateDepth.fullMin, stateDepth.fullMax, Number(btn.dataset.meters));
          setQuickRange('depth', r.top, r.bottom);
        } else if (kind === 'shift' && stateTime) {
          const win = U.shiftWindow(stateTime.fullMax, userPrefs.shiftCuts, btn.dataset.shift);
          if (win) setQuickRange('time', win.start, win.end);
        } else if (kind === 'cuts') {
          el('lasCutA').value = userPrefs.shiftCuts.a;
          el('lasCutB').value = userPrefs.shiftCuts.b;
          el('lasShiftCutsMsg').textContent = '';
          openModal('lasShiftCutsModal');
        } else if (kind === 'review') {
          const domain = btn.dataset.domain;
          const state = getState(domain);
          const idx = domain === 'time' ? activeTimeIdx : activeDepthIdx;
          const mark = reviewMarkForWell(idx);
          if (!state || !mark) return;
          if (!(mark.entry.fullMax < state.fullMax)) {
            showNotice('Sin datos nuevos desde tu revisión en «' + wellDisplayName(state, idx) +
              '»: el último dato sigue en ' + fullIndexLabel(state.fullMax, state) + '.');
            return;
          }
          setQuickRange(domain, mark.entry.fullMax, state.fullMax);
        }
      });
      if (el('lasShiftCutsSaveBtn')) el('lasShiftCutsSaveBtn').addEventListener('click', () => {
        const a = el('lasCutA').value;
        const b = el('lasCutB').value;
        if (!a || !b || a === b) {
          el('lasShiftCutsMsg').textContent = 'Elige dos cortes distintos (p. ej. 06:00 y 18:00).';
          return;
        }
        userPrefs.shiftCuts = U.sanitizeShiftCuts({ a, b });
        saveUserPrefs();
        closeModal('lasShiftCutsModal');
        wellStripSignature = '';
        renderWellStrip();
        showNotice('Cortes de turno guardados: ' + userPrefs.shiftCuts.a + ' y ' + userPrefs.shiftCuts.b +
          ' (tus cortes, no oficiales).');
      });
      // Antigüedad de chips sin tocar la gráfica.
      setInterval(() => { if (lasWells.length) renderWellStrip(); }, 30000);

      let hoverWrapRef = { depth: null, time: null };
      let trackWraps = { depth: [], time: [] };
      let trackElsGlobal = { depth: [], time: [] };
      let boxCardRefs = [];    
      let lastRenderIdx = { depth: 0, time: 0 };
      let HEADER_H = 72; 
      let isSelectingArea = false; 

      let isDraggingTooltip = false;
      let tOffsetX = 0, tOffsetY = 0;

      function el(id) { return document.getElementById(id); }

      const root = el('las-app');
      const fileInput = el('lasFileInput');
      const exportBtn = el('lasExportBtn');
      const curveList = el('lasCurveList');
      
      const searchInput = el('lasSearchInput');
      const templateSelect = el('lasTemplateSelect');
      const themeBtn = el('lasThemeBtn');
      const toggleOriBtn = el('lasToggleOriBtn');
      const boxBody = el('lasBoxBody');
      const centralWellName = el('lasCentralWellName');
      const sidebarToggleBtn = el('lasToggleSidebar');
      const sidebar = el('lasSidebar');
      const toggleBoxBtn = el('lasToggleBoxBtn');
      const lasBox = el('lasBox');
      const rangePanel = el('lasRangePanel');
      
      const crosshairDepth = el('lasCrosshairDepth');
      const crosshairTime = el('lasCrosshairTime');
      const tooltipEl = el('lasTooltip');
      const selectionTooltipEl = el('lasSelectionTooltip');
      
      const paneDepth = el('lasMainDepth');
      const paneTime = el('lasMainTime');
      const splitter = el('lasMainSplitter');
      const viewContainer = el('lasViewContainer');

      // Función para cerrar paneles
      function closeDomain(domain) {
          if (domain === 'depth') { stateDepth = null; activeDepthIdx = -1; } 
          else { stateTime = null; activeTimeIdx = -1; }
          
          paneDepth.style.display = stateDepth ? 'flex' : 'none';
          paneTime.style.display = stateTime ? 'flex' : 'none';
          splitter.style.display = (stateDepth && stateTime) ? 'block' : 'none';
          el('lasGlobalEmpty').style.display = (stateDepth || stateTime) ? 'none' : 'flex';
          rangePanel.style.display = (stateDepth || stateTime) ? 'block' : 'none';
          el('lasRangeDepth').style.display = stateDepth ? 'block' : 'none';
          el('lasRangeTime').style.display = stateTime ? 'block' : 'none';

          renderWellInfo();
          renderBoxCards();
          renderCurveList();
          if (typeof updateFooterStatus === 'function') updateFooterStatus();
      }
      
      if(el('lasCloseDepthBtn')) el('lasCloseDepthBtn').addEventListener('click', () => closeDomain('depth'));
      if(el('lasCloseTimeBtn')) el('lasCloseTimeBtn').addEventListener('click', () => closeDomain('time'));

      // DIVISOR REDIMENSIONABLE
      let isDraggingSplitter = false;
      if(splitter) {
        splitter.addEventListener('pointerdown', e => {
            e.preventDefault(); isDraggingSplitter = true; splitter.setPointerCapture(e.pointerId);
        });
        splitter.addEventListener('pointermove', e => {
            if (!isDraggingSplitter) return;
            const containerRect = viewContainer.getBoundingClientRect();
            if (isHorizontal) {
                const percentage = ((e.clientY - containerRect.top) / containerRect.height) * 100;
                paneDepth.style.flex = `0 0 ${Math.max(10, Math.min(90, percentage))}%`;
                paneTime.style.flex = '1';
            } else {
                const percentage = ((e.clientX - containerRect.left) / containerRect.width) * 100;
                paneDepth.style.flex = `0 0 ${Math.max(10, Math.min(90, percentage))}%`;
                paneTime.style.flex = '1';
            }
            if (stateDepth) updateCanvases('depth');
            if (stateTime) updateCanvases('time');
        });
        splitter.addEventListener('pointerup', e => {
            if (isDraggingSplitter) { isDraggingSplitter = false; splitter.releasePointerCapture(e.pointerId); }
        });
      }

      function getState(domain) { return domain === 'depth' ? stateDepth : stateTime; }

      // FUNCIONES MATEMÁTICAS / FORMATO
      // Centinelas de «sin dato» de los archivos de campo (LAS/Excel):
      // se muestran como —, nunca como -999.25 gpm. Solo el valor exacto,
      // para no ocultar negativos reales pequeños.
      function isNullSentinel(v) { return typeof v === 'number' && (Math.abs(v + 999.25) < 1e-6 || Math.abs(v + 9999) < 1e-6); }
      function fmt(v) { if (v == null || isNaN(v) || !isFinite(v) || isNullSentinel(v)) return '—'; if (Math.abs(v) >= 10000) return Number(v).toFixed(0); if (Math.abs(v) >= 1000) return (v / 1000).toFixed(1) + 'K'; return Number.isInteger(v) ? String(v) : Number(v).toFixed(1); }
      function fmtValue(v) { if (v == null || isNaN(v) || !isFinite(v) || isNullSentinel(v)) return '—'; if (Math.abs(v) >= 10000) return Number(v).toFixed(0); return Number.isInteger(v) ? String(v) : Number(v).toFixed(2); }
      
      function formatTimeDelta(ms) {
          if(isNaN(ms)) return '--';
          let sec = Math.floor(ms / 1000); let hrs = Math.floor(sec / 3600); sec %= 3600; let mins = Math.floor(sec / 60); sec %= 60;
          if(hrs > 0) return `${hrs}h ${mins}m ${sec}s`; if(mins > 0) return `${mins}m ${sec}s`; return `${sec}s`;
      }

      function indexTickLabel(v, state) {
        if (v == null || isNaN(v) || !isFinite(v)) return '';
        if (state && state.indexIsTime) { const d = new Date(v); const pad = n => String(n).padStart(2, '0'); return `${pad(d.getDate())}/${pad(d.getMonth()+1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`; }
        return v.toFixed(0);
      }
      function fullIndexLabel(v, state) {
        if (v == null || isNaN(v) || !isFinite(v)) return '—';
        if (state && state.indexIsTime) { const d = new Date(v); const pad = n => String(n).padStart(2, '0'); return `${pad(d.getDate())}/${pad(d.getMonth()+1)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; }
        return v.toFixed(2) + ' m';
      }
      function indexInputValue(v, state) {
        if (v == null || isNaN(v) || !isFinite(v)) return '';
        if (state && state.indexIsTime) { const d = new Date(v); const pad = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; }
        return Number(v).toFixed(2);
      }
      function parseIndexInputValue(str, state) { if (!str) return NaN; if (state && state.indexIsTime) return new Date(str).getTime(); return parseFloat(str); }

      const finitePosCache = new WeakMap();
      function finitePositions(indexData) {
        let pos = finitePosCache.get(indexData);
        if (pos) return pos;
        pos = [];
        for (let i = 0; i < indexData.length; i++) if (isFinite(indexData[i])) pos.push(i);
        // Ordenar por valor: sirve ascendente, descendente y con nulos.
        pos.sort((a, b) => indexData[a] - indexData[b]);
        finitePosCache.set(indexData, pos);
        return pos;
      }
      function findNearestIndexIn(target, indexData) {
        if (!indexData || !indexData.length || !isFinite(target)) return 0;
        const pos = finitePositions(indexData);
        if (!pos.length) return 0;
        let lo = 0, hi = pos.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const v = indexData[pos[mid]];
          if (v === target) return pos[mid];
          if (v < target) lo = mid + 1;
          else hi = mid - 1;
        }
        const cands = [lo, lo - 1].filter((k) => k >= 0 && k < pos.length).map((k) => pos[k]);
        return cands.reduce((best, i) => Math.abs(indexData[i] - target) < Math.abs(indexData[best] - target) ? i : best, cands[0]);
      }
      function findNearestIndex(target, state) {
        if (!state || !state.depth) return 0;
        return findNearestIndexIn(target, state.depth.data);
      }
      // Último dato real (mayor profundidad/hora), también si el índice
      // viene descendente: no siempre es la última fila.
      function lastDataIndex(state) {
        if (!state || !state.depth) return 0;
        const pos = finitePositions(state.depth.data);
        return pos.length ? pos[pos.length - 1] : 0;
      }

      function curveByMnem(m, state) { return (state && state.curves) ? state.curves.find(c => c.mnem === m) : null; }

      /* Fase C: series por pista con origen. Entrada string = curva del
         pozo activo (histórico); objeto {mnem, compare, wellIdx, wellName,
         fileName} = misma curva en otro pozo/archivo del mismo dominio,
         superpuesta sin fusionar ni renombrar. Estilo/color/escala de la
         comparación viven en el pozo activo bajo su clave de identidad. */
      function activeIdxFor(domain) { return domain === 'time' ? activeTimeIdx : activeDepthIdx; }
      function resolveEntry(entry, state, domain) {
        const e = U.sanitizeTrackEntry(entry);
        if (e == null || !state) return null;
        const mnem = U.entryMnem(e);
        const key = U.entryKey(e);
        let sourceWell = state;
        let sourceIdx = activeIdxFor(domain || (state.indexIsTime ? 'time' : 'depth'));
        if (U.isCompareEntry(e)) {
          // Identidad manda sobre el índice guardado (restauración).
          const wellsMeta = lasWells.map((w, i) => ({
            wellName: wellDisplayName(w, i), fileName: w.fileName || '', indexIsTime: !!w.indexIsTime,
          }));
          sourceIdx = U.resolveCompareWellIndex(e, wellsMeta,
            activeIdxFor(domain || (state.indexIsTime ? 'time' : 'depth')), !!state.indexIsTime);
          sourceWell = sourceIdx >= 0 ? lasWells[sourceIdx] : null;
          if (!sourceWell) return null;
        }
        const curve = curveByMnem(mnem, sourceWell);
        if (!curve) return null;
        if (!state.curveStyles) state.curveStyles = {};
        if (!state.colors) state.colors = {};
        if (!state.curveScales) state.curveScales = {};
        if (!state.curveStyles[key]) {
          const base = U.isCompareEntry(e) ? (sourceWell.curveStyles[mnem] || {}) : {};
          state.curveStyles[key] = {
            visible: true,
            lineType: U.isCompareEntry(e) ? 'dashed' : (base.lineType || 'solid'),
            lineWidth: base.lineWidth || 1.5,
            customMin: base.customMin, customMax: base.customMax,
            customUnit: base.customUnit || curve.unit || '',
            multiplier: base.multiplier || 1, offset: base.offset || 0,
            thresholdMin: base.thresholdMin != null ? base.thresholdMin : null,
            thresholdMax: base.thresholdMax != null ? base.thresholdMax : null,
            smoothing: false, smoothingWindow: undefined,
            alignOffset: U.sanitizeAlignOffset(base.alignOffset, state.indexIsTime),
          };
        }
        if (!state.colors[key]) {
          state.colors[key] = U.isCompareEntry(e)
            ? PALETTE[(Math.abs(sourceIdx) + 3) % PALETTE.length]
            : (sourceWell.colors[mnem] || PALETTE[0]);
        }
        if (!state.curveScales[key]) state.curveScales[key] = sourceWell.curveScales[mnem] || 'lin';
        return {
          entry: e, mnem, key,
          label: U.isCompareEntry(e) ? U.entryLabel(e, wellDisplayName(sourceWell, sourceIdx)) : mnem,
          isCompare: U.isCompareEntry(e),
          curve, sourceWell, sourceIdx,
          indexData: sourceWell.depth.data,
          style: state.curveStyles[key],
          color: state.colors[key],
          scale: state.curveScales[key] || 'lin',
        };
      }
      function trackEntries(state, domain) {
        const out = [];
        (state.tracks || []).forEach((t, ti) => (t || []).forEach((entry) => {
          const r = resolveEntry(entry, state, domain);
          if (r && r.style.visible !== false) out.push(Object.assign({}, r, { trackIndex: ti }));
        }));
        return out;
      }
      function entryInTracks(state, entry) {
        const key = U.entryKey(entry);
        return (state.tracks || []).some((t) => (t || []).some((e) => U.entryKey(e) === key));
      }
      function removeEntryFromTracks(state, entry) {
        const key = U.entryKey(entry);
        (state.tracks || []).forEach((t) => {
          for (let i = t.length - 1; i >= 0; i--) if (U.entryKey(t[i]) === key) t.splice(i, 1);
        });
      }
      function addEntryToTrack(state, entry, preferredTrack) {
        if (entryInTracks(state, entry)) return -2;
        let ti = -1;
        if (preferredTrack != null && state.tracks[preferredTrack] && state.tracks[preferredTrack].length < 10) ti = preferredTrack;
        if (ti < 0) ti = state.tracks.findIndex((t) => t.length < 10);
        if (ti < 0) {
          if (state.tracks.length >= 8) return -1;
          state.tracks.push([]); state.trackWidths.push(240); state.trackNames.push('');
          ti = state.tracks.length - 1;
        }
        state.tracks[ti].push(entry);
        return ti;
      }
      // Suavizado visual cacheado por curva+ventana (datos inmutables tras cargar).
      const smoothCache = new WeakMap();
      function smoothedData(curve, indexData, style, indexIsTime) {
        const sm = U.sanitizeSmoothing(style, indexIsTime);
        if (!sm.smoothing) return null;
        const winMs = indexIsTime ? sm.smoothingWindow * 1000 : sm.smoothingWindow;
        let byWin = smoothCache.get(curve);
        if (!byWin) { byWin = new Map(); smoothCache.set(curve, byWin); }
        if (!byWin.has(winMs)) byWin.set(winMs, U.smoothSeries(indexData, curve.data, winMs));
        return byWin.get(winMs);
      }
      function themeColor(name) { return getComputedStyle(root).getPropertyValue(name).trim() || '#232c3d'; }
      function niceStep(rough) { const pow = Math.pow(10, Math.floor(Math.log10(rough || 1))); const n = rough / pow; let f; if (n < 1.5) f = 1; else if (n < 3.5) f = 2; else if (n < 7.5) f = 5; else f = 10; return f * pow; }

      // CAMBIO DE POZO / DOMINIO (Permite tener Depth y Time simultáneos)
      function switchWell(idx) {
         if (idx < 0 || idx >= lasWells.length) return;
         const w = lasWells[idx];
         if(!w.trackNames) w.trackNames = Array(w.tracks.length).fill('');
         if(!w.curveStyles) w.curveStyles = {};
         if(!w.selection) w.selection = null;
         if(!Array.isArray(w.annotations)) w.annotations = [];

         const wName = (w.wellInfo && w.wellInfo.WELL) || w.fileName || `Pozo ${idx + 1}`;
         navState.wells[wName] = true;

         if (w.indexIsTime) {
             activeTimeIdx = idx;
             stateTime = w;
             activeDomain = 'time';
         } else {
             activeDepthIdx = idx;
             stateDepth = w;
             activeDomain = 'depth';
         }
         
         exportBtn.style.display = 'inline-block';
         
         paneDepth.style.display = stateDepth ? 'flex' : 'none';
         paneTime.style.display = stateTime ? 'flex' : 'none';
         splitter.style.display = (stateDepth && stateTime) ? 'block' : 'none';
         el('lasGlobalEmpty').style.display = (stateDepth || stateTime) ? 'none' : 'flex';
         rangePanel.style.display = (stateDepth || stateTime) ? 'block' : 'none';
         
         el('lasRangeDepth').style.display = stateDepth ? 'block' : 'none';
         el('lasRangeTime').style.display = stateTime ? 'block' : 'none';

         if(stateDepth) {
             el('lasTopInputDepth').value = indexInputValue(stateDepth.rangeTop, stateDepth);
             el('lasBottomInputDepth').value = indexInputValue(stateDepth.rangeBottom, stateDepth);
         }
         if(stateTime) {
             el('lasTopInputTime').value = indexInputValue(stateTime.rangeTop, stateTime);
             el('lasBottomInputTime').value = indexInputValue(stateTime.rangeBottom, stateTime);
         }

         if(selectionTooltipEl) selectionTooltipEl.style.display = 'none';

         renderWellInfo(); renderCurveList();
         if (stateDepth) renderTracks('depth');
         if (stateTime) renderTracks('time');
         renderBoxCards();
         if (document.body.classList.contains('presentation')) updatePresentationBar();
         updateFooterStatus();
      }

      // EVENTOS UI GLOBALES
      // Tema: defecto oscuro coherente con acceso; preferencia guardada manda.
      function applyTheme(theme, remap) {
          const light = theme === 'light';
          document.documentElement.dataset.theme = light ? 'light' : 'dark';
          root.setAttribute('data-theme', light ? 'light' : '');
          const nextPalette = light ? PALETTE_LIGHT : PALETTE_DARK;
          if (remap && PALETTE !== nextPalette) {
              const from = PALETTE;
              lasWells.forEach(w => {
                  Object.keys(w.colors || {}).forEach(m => {
                      const i = from.indexOf(String(w.colors[m]).toLowerCase());
                      if (i >= 0) w.colors[m] = nextPalette[i];
                  });
              });
          }
          PALETTE = nextPalette;
          if (themeBtn) {
              themeBtn.setAttribute('aria-label', light ? 'Cambiar a tema oscuro' : 'Cambiar a tema claro');
              themeBtn.title = light ? 'Cambiar a tema oscuro' : 'Cambiar a tema claro';
              themeBtn.innerHTML = light
                ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/></svg>'
                : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/></svg>';
          }
          if (stateDepth) { renderCurveList(); renderTracks('depth'); }
          if (stateTime) { renderCurveList(); renderTracks('time'); }
      }
      applyTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark', false);
      if(themeBtn) themeBtn.addEventListener('click', () => {
          const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
          try { localStorage.setItem('perseus_theme', next); } catch (_) {}
          applyTheme(next, true);
      });

      // Modales accesibles: Esc, foco atrapado y retorno de foco.
      let modalReturnFocus = null;
      function openModal(id) {
          const m = el(id); if (!m) return;
          modalReturnFocus = document.activeElement;
          m.style.display = 'flex';
          const first = m.querySelector('input, select, button:not(.las-modal-close), button');
          if (first) first.focus();
      }
      function closeModal(id) {
          const m = el(id); if (!m) return;
          // Cerrar el lote (×, Esc o fuera) cancela sin aplicar nada.
          if (id === 'lasBatchModal' && batchModalResolve) {
            const resolve = batchModalResolve; batchModalResolve = null; resolve(null);
          }
          m.style.display = 'none';
          if (modalReturnFocus && modalReturnFocus.focus) modalReturnFocus.focus();
      }
      document.querySelectorAll('.las-modal-close').forEach(b => b.addEventListener('click', () => closeModal(b.dataset.close)));
      document.querySelectorAll('.las-modal-overlay').forEach(m => {
          m.addEventListener('click', (e) => { if (e.target === m && m.id !== 'lasLoadingModal') closeModal(m.id); });
          m.addEventListener('keydown', (e) => {
              if (e.key === 'Escape' && m.id !== 'lasLoadingModal') { e.preventDefault(); closeModal(m.id); return; }
              if (e.key !== 'Tab') return;
              const items = Array.from(m.querySelectorAll('input, select, button, a[href]')).filter(x => !x.disabled && x.offsetParent !== null);
              if (!items.length) return;
              const first = items[0], last = items[items.length - 1];
              if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
              else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
          });
      });
      if (el('lasHelpBtn')) el('lasHelpBtn').addEventListener('click', () => openModal('lasHelpModal'));
      document.addEventListener('click', async (e) => {
          if (e.target.closest && e.target.closest('.las-copy-stats')) {
              const state = getState(lastStatsDomain);
              const tsv = U.statsTableTSV(lastStatsRows, !!(state && state.indexIsTime));
              try { await navigator.clipboard.writeText(tsv); showNotice('Tabla de estadísticas copiada para pegar en reporte/Excel.'); }
              catch (_) { showNotice('No se pudo copiar automáticamente; selecciona la tabla y cópiala a mano.'); }
              return;
          }
          if (e.target.closest && e.target.closest('.las-annotate-selection')) {
              const domain = lastStatsDomain; const state = getState(domain);
              if (state && state.selection) openAnnotation(domain, Math.min(state.selection.start, state.selection.end), (lastStatsRows[0] || {}).curveMnem || (lastStatsRows[0] || {}).mnem || '', state.selection.trackIndex, null);
              return;
          }
          if (e.target.closest && e.target.closest('.las-zoom-selection')) {
              const b = el('lasZoomSelectionBtn'); if (b) b.click();
              return;
          }
          if (!e.target.closest || !e.target.closest('.las-selection-close')) return;
          selectionTooltipEl.style.display = 'none';
          const sd = getState('depth'); if (sd) sd.selection = null;
          const st = getState('time'); if (st) st.selection = null;
          if (sd) updateCanvases('depth');
          if (st) updateCanvases('time');
      });
      window.addEventListener('beforeunload', (e) => {
          if (lasWells.length && !workspaceSavedOk) { e.preventDefault(); e.returnValue = ''; }
      });
      const accountLink = document.querySelector('.las-user-link');
      if (accountLink) accountLink.addEventListener('click', (e) => {
          if (lasWells.length && !workspaceSavedOk && !confirm('Ir a Mi cuenta saldrá del visor y se perderán los pozos cargados en esta pestaña. ¿Continuar?')) e.preventDefault();
      });

      if(toggleOriBtn) toggleOriBtn.addEventListener('click', () => {
          isHorizontal = !isHorizontal;
          if(isHorizontal) root.classList.add('is-horizontal');
          else root.classList.remove('is-horizontal');
          paneDepth.style.flex = '1';
          paneTime.style.flex = '1';
          if(stateDepth) renderTracks('depth');
          if(stateTime) renderTracks('time');
      });

      // Paneles laterales (v1.4.1): cerrar desde la cabecera de cada
      // panel, reabrir desde el menu Vista o la hamburguesa, con la
      // preferencia guardada en este navegador. Al cambiar el ancho
      // disponible se redibuja para que el canvas no quede estirado.
      function redrawAfterPanelChange() {
        const draw = () => { if (stateDepth) updateCanvases('depth'); if (stateTime) updateCanvases('time'); };
        requestAnimationFrame(draw);
        setTimeout(draw, 340); // tras la transicion de ancho (0.3s)
      }
      function setPanelHidden(panel, hidden, storageKey) {
        if (!panel) return;
        panel.classList.toggle('collapsed', hidden);
        panel.setAttribute('aria-hidden', hidden ? 'true' : 'false');
        try { localStorage.setItem(storageKey, hidden ? '1' : '0'); } catch (_) { /* sin almacenamiento */ }
        syncPanelToggles();
        redrawAfterPanelChange();
      }
      function syncPanelToggles() {
        const sideHidden = !!(sidebar && sidebar.classList.contains('collapsed'));
        const boxHidden = !!(lasBox && lasBox.classList.contains('collapsed'));
        if (sidebarToggleBtn) {
          sidebarToggleBtn.setAttribute('aria-expanded', sideHidden ? 'false' : 'true');
          sidebarToggleBtn.title = sideHidden ? 'Mostrar explorador de pozos' : 'Ocultar explorador de pozos';
          sidebarToggleBtn.setAttribute('aria-label', sidebarToggleBtn.title);
        }
        const sideMenu = el('lasToggleSidebarMenuBtn');
        if (sideMenu) { sideMenu.textContent = sideHidden ? 'Mostrar explorador' : 'Ocultar explorador'; sideMenu.setAttribute('aria-pressed', sideHidden ? 'true' : 'false'); }
        if (toggleBoxBtn) { toggleBoxBtn.textContent = boxHidden ? 'Mostrar monitor' : 'Ocultar monitor'; toggleBoxBtn.setAttribute('aria-pressed', boxHidden ? 'true' : 'false'); }
      }
      function togglePanel(panel, storageKey) {
        if (panel) setPanelHidden(panel, !panel.classList.contains('collapsed'), storageKey);
      }
      if (sidebarToggleBtn) sidebarToggleBtn.addEventListener('click', () => togglePanel(sidebar, 'perseus_hide_sidebar'));
      const sidebarCloseBtn = el('lasSidebarCloseBtn');
      if (sidebarCloseBtn) sidebarCloseBtn.addEventListener('click', () => setPanelHidden(sidebar, true, 'perseus_hide_sidebar'));
      const sidebarMenuBtn = el('lasToggleSidebarMenuBtn');
      if (sidebarMenuBtn) sidebarMenuBtn.addEventListener('click', () => togglePanel(sidebar, 'perseus_hide_sidebar'));
      if (toggleBoxBtn) toggleBoxBtn.addEventListener('click', () => togglePanel(lasBox, 'perseus_hide_monitor'));
      const boxCloseBtn = el('lasBoxCloseBtn');
      if (boxCloseBtn) boxCloseBtn.addEventListener('click', () => setPanelHidden(lasBox, true, 'perseus_hide_monitor'));
      try {
        if (localStorage.getItem('perseus_hide_sidebar') === '1' && sidebar) sidebar.classList.add('collapsed');
        if (localStorage.getItem('perseus_hide_monitor') === '1' && lasBox) lasBox.classList.add('collapsed');
      } catch (_) { /* sin almacenamiento: paneles visibles */ }
      if (sidebar) sidebar.setAttribute('aria-hidden', sidebar.classList.contains('collapsed') ? 'true' : 'false');
      if (lasBox) lasBox.setAttribute('aria-hidden', lasBox.classList.contains('collapsed') ? 'true' : 'false');
      syncPanelToggles();
      // Secciones del explorador (v1.4.3): Plantillas, Recientes y
      // Rango colapsables y contraidas por defecto para que el arbol
      // de curvas nunca quede aplastado; recuerdan estado por navegador.
      (function initSidebarSections() {
        let saved = {};
        try { saved = JSON.parse(localStorage.getItem('perseus_sidebar_sections') || '{}') || {}; } catch (_) { saved = {}; }
        document.querySelectorAll('.las-collapsible[data-section]').forEach((section) => {
          const key = section.dataset.section;
          const toggle = section.querySelector('.las-section-toggle');
          const apply = (open) => {
            section.classList.toggle('collapsed-section', !open);
            if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
          };
          apply(saved[key] === true);
          if (toggle) toggle.addEventListener('click', () => {
            const open = section.classList.contains('collapsed-section');
            // Acordeón excluyente (Paquete 2): abrir una cierra las demás.
            document.querySelectorAll('.las-collapsible[data-section]').forEach((other) => {
              const otherOpen = other === section ? open : false;
              other.classList.toggle('collapsed-section', !otherOpen);
              const t = other.querySelector('.las-section-toggle');
              if (t) t.setAttribute('aria-expanded', otherOpen ? 'true' : 'false');
              saved[other.dataset.section] = otherOpen;
            });
            try { localStorage.setItem('perseus_sidebar_sections', JSON.stringify(saved)); } catch (_) { /* sin almacenamiento */ }
          });
        });
        const openSections = document.querySelectorAll('.las-collapsible[data-section]:not(.collapsed-section)');
        openSections.forEach((section, i) => {
          if (i === 0) return;
          section.classList.add('collapsed-section');
          const t = section.querySelector('.las-section-toggle');
          if (t) t.setAttribute('aria-expanded', 'false');
        });
      })();
      // Menús por tarea (Fase D): un solo menú abierto, cierre con clic
      // fuera o Esc, aria-expanded correcto. En móvil el panel se coloca
      // bajo su botón sin salirse de la ventana.
      function closeMenus() {
        document.querySelectorAll('.las-menu.open').forEach((m) => {
          m.classList.remove('open', 'menu-up');
          m.style.top = ''; m.style.left = ''; m.style.maxHeight = ''; m.style.width = '';
        });
        document.querySelectorAll('.las-menu-btn').forEach((b) => b.setAttribute('aria-expanded', 'false'));
      }
      // Menú dentro de la ventana: tope con scroll, volteo y clamp.
      function placeMenu(menu, btn) {
        menu.classList.remove('menu-up');
        menu.style.top = ''; menu.style.left = ''; menu.style.maxHeight = ''; menu.style.width = '';
        const vh = window.innerHeight, vw = window.innerWidth;
        const btnRect = btn.getBoundingClientRect();
        // Menú fijo siempre: la barra desplazable (overflow-x) no lo recorta.
        const width = Math.min(320, vw - 16);
        const top = Math.max(8, Math.min(btnRect.bottom + 6, vh - 120));
        menu.style.width = width + 'px';
        menu.style.left = Math.max(8, Math.min(btnRect.left, vw - width - 8)) + 'px';
        menu.style.top = top + 'px';
        menu.style.maxHeight = Math.max(120, vh - top - 10) + 'px';
      }
      document.querySelectorAll('.las-menu-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const menu = el(btn.dataset.menu);
          const wasOpen = menu && menu.classList.contains('open');
          closeMenus();
          if (menu && !wasOpen) {
            menu.classList.add('open');
            btn.setAttribute('aria-expanded', 'true');
            placeMenu(menu, btn);
          }
        });
      });
      document.addEventListener('click', (e) => {
        if (!e.target.closest('.las-menu-wrap')) closeMenus();
        else if (e.target.closest('.las-menu-item')) closeMenus();
      });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenus(); });
      function closeWellMenus() {
        document.querySelectorAll('.las-well-menu-wrap.open').forEach((w) => {
          w.classList.remove('open', 'open-up');
          const b = w.querySelector('.las-well-menu-btn');
          if (b) b.setAttribute('aria-expanded', 'false');
        });
      }
      function closeExpandedHeaders(except) {
        document.querySelectorAll('.las-th-lines.expanded').forEach((lines) => {
          if (except && lines === except) return;
          lines.classList.remove('expanded');
          const header = lines.closest('.las-track-header');
          const btn = header && header.querySelector('.las-th-expand');
          if (btn) {
            btn.setAttribute('aria-expanded', 'false');
            btn.textContent = btn.textContent.replace('▴', '▾');
          }
        });
      }
      document.addEventListener('click', (e) => {
        if (!e.target.closest || !e.target.closest('.las-well-menu-wrap')) closeWellMenus();
        if (!e.target.closest || (!e.target.closest('.las-th-lines.expanded') && !e.target.closest('.las-th-expand'))) closeExpandedHeaders(null);
      });
      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        closeWellMenus(); closeExpandedHeaders(null);
        // En tablet/celular los paneles son cajones: Esc los cierra.
        const modalOpen = Array.from(document.querySelectorAll('.las-modal-overlay'))
          .some((m) => m.style.display === 'flex');
        if (!modalOpen && window.innerWidth <= 1020 && !document.body.classList.contains('presentation')) {
          if (sidebar && !sidebar.classList.contains('collapsed')) setPanelHidden(sidebar, true, 'perseus_hide_sidebar');
          if (lasBox && !lasBox.classList.contains('collapsed')) setPanelHidden(lasBox, true, 'perseus_hide_monitor');
        }
      });
      window.addEventListener('resize', closeMenus);
      // Barra de acciones desplazable: desvanecido + barra visible solo
      // si de verdad hay acciones fuera de vista y no se llegó al final.
      (function initActionsScrollHint() {
        const actions = document.querySelector('.las-actions');
        if (!actions) return;
        const sync = () => {
          const overflow = actions.scrollWidth > actions.clientWidth + 4;
          const atEnd = actions.scrollLeft + actions.clientWidth >= actions.scrollWidth - 4;
          actions.classList.toggle('has-overflow', overflow && !atEnd);
        };
        actions.addEventListener('scroll', () => { sync(); closeMenus(); }, { passive: true });
        window.addEventListener('resize', sync);
        sync();
        setTimeout(sync, 300);
      })();
      // Si cambia el tipo de puntero (tablet con/sin ratón), las
      // cabeceras se repintan con su alto de fila correcto.
      if (window.matchMedia) {
        const coarseMq = window.matchMedia('(pointer: coarse)');
        const onCoarseChange = () => {
          if (stateDepth) renderTracks('depth');
          if (stateTime) renderTracks('time');
        };
        if (coarseMq.addEventListener) coarseMq.addEventListener('change', onCoarseChange);
      }
      // Modo presentación: vista limpia para sala, Esc o botón para salir.
      let presentationBarCache = '';
      function updatePresentationBar() {
        const st = stateDepth || stateTime;
        const title = el('lasPresentationTitle');
        const range = el('lasPresentationRange');
        const titleText = (centralWellName && centralWellName.textContent) || 'Perseus';
        const rangeText = st
          ? (st.indexIsTime ? 'Tiempo: ' : 'Profundidad: ') + fullIndexLabel(st.rangeTop, st) + ' a ' + fullIndexLabel(st.rangeBottom, st)
          : 'Sin datos cargados';
        const key = titleText + '|' + rangeText;
        if (key === presentationBarCache) return;
        presentationBarCache = key;
        if (title) title.textContent = titleText;
        if (range) range.textContent = rangeText;
        refreshDataAge();
      }
      let wakeLockSentinel = null;
      async function requestWakeLock() {
        // Sala: que la pantalla no se duerma, si el navegador lo
        // permite; si no, silencio (sin avisos que tapen la gráfica).
        try {
          if (navigator.wakeLock && navigator.wakeLock.request) {
            wakeLockSentinel = await navigator.wakeLock.request('screen');
          }
        } catch (_) { wakeLockSentinel = null; }
      }
      function releaseWakeLock() {
        try { if (wakeLockSentinel) wakeLockSentinel.release(); } catch (_) { /* ya liberado */ }
        wakeLockSentinel = null;
      }
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && document.body.classList.contains('presentation')) requestWakeLock();
      });
      function setPresentation(on) {
        document.body.classList.toggle('presentation', Boolean(on));
        if (on) { updatePresentationBar(); refreshDataAge(); followLatestIfEnabled(); requestWakeLock(); }
        else releaseWakeLock();
        // La cabecera de pista cambia de alto de fila en presentación:
        // se repinta para que no quede aire ni recorte (antes 128px fijos).
        if (stateDepth) renderTracks('depth');
        if (stateTime) renderTracks('time');
        window.dispatchEvent(new Event('resize'));
      }
      if (el('lasGoLatestBtn')) el('lasGoLatestBtn').addEventListener('click', () => {
        ['depth', 'time'].forEach((domain) => {
          const state = getState(domain);
          if (!state) return;
          const span = state.rangeBottom - state.rangeTop;
          state.rangeBottom = state.fullMax;
          state.rangeTop = Math.max(state.fullMin, state.fullMax - span);
          updateCanvases(domain);
        });
        updatePresentationBar(); refreshDataAge();
      });
      setInterval(refreshDataAge, 30000);
      if (el('lasPresentationBtn')) el('lasPresentationBtn').addEventListener('click', () => setPresentation(true));
      if (el('lasPresentationExit')) el('lasPresentationExit').addEventListener('click', () => setPresentation(false));
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && document.body.classList.contains('presentation')) setPresentation(false);
      });
      
      const resizeObserver = new ResizeObserver(() => { 
          if(stateDepth) updateCanvases('depth');
          if(stateTime) updateCanvases('time'); 
      });
      resizeObserver.observe(viewContainer);
      
      if(searchInput) searchInput.addEventListener('input', e => {
          const sq = e.target.value.toLowerCase().trim();
          globalSearchQuery = sq;
          if(stateDepth) stateDepth.searchQuery = sq;
          if(stateTime) stateTime.searchQuery = sq;
          renderCurveList();
      });

      // CARGA DE ARCHIVOS: límites, resumen único y fusión explicada.
      const MAX_FILE_BYTES = 50 * 1024 * 1024;
      const MAX_FILES = 10;
      // Primer minuto sin modal bloqueante: el resumen es un panel
      // cerrable que no tapa la gráfica ni exige «Entendido».
      let summaryTimer = null;
      function armSummaryAutoClose() {
          clearTimeout(summaryTimer);
          summaryTimer = setTimeout(() => {
            const panel = el('lasSummaryPanel');
            if (panel) panel.classList.remove('open');
          }, 25000);
      }
      function showLoadSummary(lines) {
          const panel = el('lasSummaryPanel');
          const body = el('lasSummaryBody');
          if (!panel || !body) { showNotice(lines.join(' ')); return; }
          body.innerHTML = '<ul>' + lines.map(l => '<li>' + escapeHTML(l) + '</li>').join('') + '</ul>';
          panel.classList.add('open');
          armSummaryAutoClose();
      }
      if (el('lasSummaryClose')) el('lasSummaryClose').addEventListener('click', () => {
        clearTimeout(summaryTimer);
        const panel = el('lasSummaryPanel');
        if (panel) panel.classList.remove('open');
      });
      const summaryPanelEl = el('lasSummaryPanel');
      if (summaryPanelEl) {
        summaryPanelEl.addEventListener('pointerenter', () => clearTimeout(summaryTimer));
        summaryPanelEl.addEventListener('pointerleave', armSummaryAutoClose);
        summaryPanelEl.addEventListener('focusin', () => clearTimeout(summaryTimer));
        summaryPanelEl.addEventListener('focusout', armSummaryAutoClose);
      }
      /* Parseo en Web Worker (Fase 5): la UI no se congela con archivos
         grandes. SheetJS solo se descarga si llega un Excel (dentro del
         worker, o en el respaldo). Cancelar = terminar el worker.
         Si el Worker no está disponible, se parsea en el hilo principal
         y se avisa en el resumen de carga. */
      let parseWorker = null;
      let parseSeq = 0;
      let activeParse = null; // { id, reject }
      let sheetJsPromise = null;
      function getParseWorker() {
        if (parseWorker) return parseWorker;
        parseWorker = new Worker('/assets/parse-worker.js?v=' + PERSEUS_VERSION);
        parseWorker.addEventListener('message', (e) => {
          const msg = e.data || {};
          if (!activeParse || msg.id !== activeParse.id) return;
          if (msg.type === 'progress') activeParse.onProgress(msg);
          else if (msg.type === 'result') { const p = activeParse; activeParse = null; p.resolve(msg.parsed); }
          else if (msg.type === 'error') { const p = activeParse; activeParse = null; p.reject(new Error(msg.message)); }
        });
        parseWorker.addEventListener('error', () => {
          if (activeParse) { const p = activeParse; activeParse = null; p.reject(new Error('worker-no-disponible')); }
          parseWorker = null;
        });
        return parseWorker;
      }
      function loadSheetJsMainThread() {
        if (window.XLSX) return Promise.resolve(window.XLSX);
        if (!sheetJsPromise) {
          sheetJsPromise = new Promise((resolve, reject) => {
            const sc = document.createElement('script');
            sc.src = '/vendor/xlsx-0.20.3.full.min.js';
            sc.onload = () => resolve(window.XLSX);
            sc.onerror = () => reject(new Error('no se pudo cargar la librería de Excel.'));
            document.head.appendChild(sc);
          });
        }
        return sheetJsPromise;
      }
      async function parseOnMainThread(buffer, isExcel, onProgress) {
        if (isExcel) {
          const XLSX = await loadSheetJsMainThread();
          return window.PerseusParse.parseTimeReportXLSX(buffer, XLSX, onProgress);
        }
        return window.PerseusParse.parseLAS(new TextDecoder('utf-8').decode(buffer), onProgress);
      }
      // Devuelve { parsed, usedFallback } o lanza Error('cancelado').
      async function parseFileBuffer(buffer, isExcel, onProgress, cancelState) {
        if (typeof Worker !== 'undefined') {
          try {
            const worker = getParseWorker();
            const id = ++parseSeq;
            const parsed = await new Promise((resolve, reject) => {
              activeParse = { id, resolve, reject, onProgress };
              cancelState.cancel = () => {
                if (activeParse && activeParse.id === id) {
                  activeParse = null;
                  if (parseWorker) { parseWorker.terminate(); parseWorker = null; }
                  reject(new Error('cancelado'));
                }
              };
              worker.postMessage({ id, kind: isExcel ? 'excel' : 'las', buffer }, [buffer]);
            });
            if (parsed.depthIndex >= 0) parsed.depth = parsed.curves[parsed.depthIndex];
            return { parsed, usedFallback: false };
          } catch (err) {
            if (err.message === 'cancelado') throw err;
            if (err.message !== 'worker-no-disponible') throw err;
            // El buffer se transfirió al worker y ya no sirve: el llamador
            // relee el archivo para el respaldo.
            return { parsed: null, usedFallback: true, needReread: true };
          }
        }
        return { parsed: null, usedFallback: true, needReread: false };
      }

      /* Paquete D: lote de pozos con UNA sola confirmación resumen.
         Se parsea todo primero (cancelar = no se aplica nada), se
         empareja cada archivo con su pozo cargado por la identidad
         existente (nombre WELL o nombre de archivo, mismo dominio) y
         el usuario confirma el lote entero: actualizar (conserva
         pistas/anotaciones/umbrales/vista), cargar separado o
         descartar, archivo por archivo, sin confirm() por archivo.
         Sin coincidencia exacta puede asignarlo a mano a un pozo del
         mismo dominio (Excel renombrado del turno). */
      let batchModalResolve = null;
      function batchDiffNote(entry, targetIdx) {
        const well = lasWells[targetIdx];
        if (!well) return '';
        const diff = U.diffWellUpdate(
          { indexData: well.depth.data,
            mnems: well.curves.filter((c) => c !== well.depth && !c.calculated).map((c) => c.mnem) },
          { indexData: entry.parsed.depth.data,
            mnems: entry.parsed.curves.filter((c) => c !== entry.parsed.depth).map((c) => c.mnem) });
        const rangeTxt = entry.parsed.indexIsTime
          ? U.formatDateTime(diff.newMin) + ' a ' + U.formatDateTime(diff.newMax)
          : U.fmtNum(diff.newMin, 1) + ' a ' + U.fmtNum(diff.newMax, 1) + ' m';
        return 'Filas ' + diff.oldRows.toLocaleString('es-MX') + ' → ' +
          diff.newRows.toLocaleString('es-MX') + ' · rango nuevo ' + rangeTxt +
          (diff.addedMnems.length ? ' · curvas nuevas: ' + diff.addedMnems.slice(0, 8).join(', ') : ' · sin curvas nuevas') +
          (diff.removedMnems.length ? ' · ya no vienen: ' + diff.removedMnems.slice(0, 8).join(', ') : '') + '.';
      }
      function confirmBatchPlan(entries, plan) {
        return new Promise((resolve) => {
          batchModalResolve = resolve;
          const body = el('lasBatchBody');
          const msg = el('lasBatchMsg');
          msg.textContent = '';
          el('lasBatchIntro').textContent = entries.length === 1
            ? 'Este archivo coincide con el pozo ya cargado. Elige actualizarlo conservando pistas, anotaciones, umbrales y vista, cargarlo separado para Comparar o descartarlo. Nada se aplica hasta pulsar «Aplicar lote».'
            : 'Una sola confirmación para los ' + entries.length + ' archivos del lote. Actualizar conserva pistas, anotaciones, umbrales y vista del pozo; cargar separado lo deja listo para Comparar; descartar no lo carga. Nada se aplica hasta pulsar «Aplicar lote».';
          body.innerHTML = entries.map((entry, i) => {
            const p = plan[i];
            const parsed = entry.parsed;
            const range = U.indexRangeOf(parsed.depth.data);
            const rangeTxt = parsed.indexIsTime
              ? U.formatDateTime(range.min) + ' a ' + U.formatDateTime(range.max)
              : U.fmtNum(range.min, 1) + ' a ' + U.fmtNum(range.max, 1) + ' m';
            const wellName = (parsed.wellInfo && parsed.wellInfo.WELL) || '';
            const options = lasWells.map((w, wi) => {
              if (!!w.indexIsTime !== !!parsed.indexIsTime) return '';
              const selected = p.action === 'update' && p.targetIdx === wi ? ' selected' : '';
              return '<option value="update:' + wi + '"' + selected + '>Actualizar «' +
                escapeHTML(wellDisplayName(w, wi)) + '» (' +
                (w.indexIsTime ? 'Tiempo' : 'Profundidad') +
                (w.fileName ? ' · ' + escapeHTML(w.fileName) : '') + ')</option>';
            }).join('') +
              '<option value="new"' + (p.action === 'new' ? ' selected' : '') + '>Cargar como pozo separado</option>' +
              '<option value="discard"' + (p.action === 'discard' ? ' selected' : '') + '>Descartar (no cargar)</option>';
            return '<div class="las-batch-row" data-batch-row="' + i + '">' +
              '<div><div class="las-batch-file">' + escapeHTML(entry.file.name) + '</div>' +
              '<div class="las-batch-meta">' + (parsed.indexIsTime ? 'Tiempo' : 'Profundidad') +
              (wellName ? ' · pozo «' + escapeHTML(wellName) + '»' : '') + ' · ' +
              range.totalRows.toLocaleString('es-MX') + ' filas · ' + escapeHTML(rangeTxt) +
              ' · ' + parsed.curves.length + ' curvas</div></div>' +
              '<select class="pxv-input" data-batch-select="' + i + '" aria-label="Qué hacer con ' +
              escapeHTML(entry.file.name) + '">' + options + '</select>' +
              '<div class="las-batch-note" data-batch-note="' + i + '"></div></div>';
          }).join('');
          const selects = Array.from(body.querySelectorAll('[data-batch-select]'));
          const refreshNotes = () => {
            const chosenTargets = selects.map((sel) =>
              sel.value.startsWith('update:') ? Number(sel.value.slice(7)) : -1);
            selects.forEach((sel, i) => {
              const p = plan[i];
              const note = body.querySelector('[data-batch-note="' + i + '"]');
              let text = '';
              let warn = false;
              if (p.reason === 'match') {
                text = 'Coincide con el pozo ya cargado «' +
                  wellDisplayName(lasWells[p.targetIdx], p.targetIdx) + '» por nombre de pozo o de archivo. ';
              } else if (p.reason === 'multiple') {
                text = 'Coincide con ' + p.candidates.length + ' pozos cargados; se preseleccionó «' +
                  wellDisplayName(lasWells[p.targetIdx], p.targetIdx) + '». Revisa que sea el correcto. ';
                warn = true;
              } else if (p.reason === 'duplicate-target') {
                text = 'Otro archivo del lote ya actualiza «' +
                  wellDisplayName(lasWells[p.targetIdx], p.targetIdx) +
                  '» por defecto; este nace descartado para no pisarlo. ';
                warn = true;
              } else if (p.reason === 'duplicate-in-batch') {
                text = 'Duplica a «' + entries[p.duplicateOf].file.name +
                  '» dentro de este lote; nace descartado. Cárgalo separado solo si quieres compararlo. ';
                warn = true;
              } else if (lasWells.some((w) => !!w.indexIsTime === !!entries[i].parsed.indexIsTime)) {
                text = 'Sin coincidencia exacta con un pozo cargado: asígnalo a un pozo del mismo dominio, cárgalo separado o descártalo. ';
              } else {
                text = 'No hay ningún pozo cargado de este dominio para actualizar: cárgalo separado o descártalo. ';
              }
              if (chosenTargets[i] >= 0) {
                text += batchDiffNote(entries[i], chosenTargets[i]);
                if (chosenTargets.filter((t) => t === chosenTargets[i]).length > 1) {
                  text += ' ⚠ Otro archivo del lote también actualiza este pozo: cambia uno antes de aplicar.';
                  warn = true;
                }
              }
              note.textContent = text;
              note.classList.toggle('is-warn', warn);
            });
          };
          selects.forEach((sel) => sel.addEventListener('change', refreshNotes));
          refreshNotes();
          el('lasBatchApplyBtn').onclick = () => {
            const choices = selects.map((sel) => sel.value.startsWith('update:')
              ? { action: 'update', targetIdx: Number(sel.value.slice(7)) }
              : { action: sel.value, targetIdx: -1 });
            const targets = choices.filter((c) => c.action === 'update').map((c) => c.targetIdx);
            if (new Set(targets).size !== targets.length) {
              msg.textContent = 'Dos archivos actualizan el mismo pozo. Cambia uno a otro pozo, a carga separada o a descartar; no se aplicó nada.';
              return;
            }
            const done = batchModalResolve;
            batchModalResolve = null;
            closeModal('lasBatchModal');
            if (done) done(choices);
          };
          el('lasBatchCancelBtn').onclick = () => closeModal('lasBatchModal');
          openModal('lasBatchModal');
        });
      }

      async function handleFiles(fileList, opts) {
        const updateIdx = opts && Number.isInteger(opts.updateIdx) ? opts.updateIdx : -1;
        let files = Array.from(fileList || []);
        const summary = [];
        if (!files.length) return;
        if (loadingFiles) {
          showNotice('Ya hay una carga en curso; espera a que termine y vuelve a elegir los archivos.');
          if (fileInput) fileInput.value = '';
          return;
        }
        loadingFiles = true;
        if (updateIdx >= 0 && files.length > 1) {
          summary.push('Actualizar pozo usa un solo archivo; se omitieron ' + (files.length - 1) + '.');
          files = files.slice(0, 1);
        }
        if (files.length > MAX_FILES) {
          summary.push('Solo se cargan los primeros ' + MAX_FILES + ' archivos; se omitieron ' + (files.length - MAX_FILES) + '.');
          files = files.slice(0, MAX_FILES);
        }
        const loadingModal = el('lasLoadingModal');
        const loadingTitle = el('lasLoadingTitle');
        const loadingFileName = el('lasLoadingFileName');
        const loadingBar = el('lasLoadingBar');
        const loadingStatus = el('lasLoadingStatus');
        const cancelBtn = el('lasLoadingCancel');
        const cancelState = { cancel: null, cancelled: false };
        const onCancel = () => {
          cancelState.cancelled = true;
          if (cancelState.cancel) cancelState.cancel();
        };
        if (cancelBtn) cancelBtn.addEventListener('click', onCancel);
        let fallbackNoted = false;
        let loadedAny = false;
        const loadedDomains = new Set();
        const mergeCheckbox = el('lasMergeCheckbox');
        const mergeMode = updateIdx < 0 && Boolean(mergeCheckbox && mergeCheckbox.checked);
        // Primer minuto: favoritas/plantilla de equipo/habitual deben
        // estar cargadas antes de decidir la vista inicial.
        if (!serverTemplatesLoaded) { try { await loadServerTemplates(); } catch (_) { /* locales siguen */ } }
        try { await loadTemplatePrefs(); } catch (_) { /* sin prefs: no aplicar sola */ }
        const entries = []; // {file, parsed, qualityLines} en staging
        let parseCancelled = false;
        const applyEntry = (entry, action, targetIdx) => {
          const { file: f, parsed } = entry;
          if (action === 'discard') {
            summary.push(f.name + ': descartado en la confirmación del lote; no se cargó.');
            return false;
          }
          summary.push.apply(summary, entry.qualityLines);
          if (action === 'update') {
            const upd = replaceWellData(targetIdx, parsed, f.name, true);
            summary.push.apply(summary, upd.lines);
            if (!upd.applied) return false;
          } else {
            const applied = applyParsed(parsed, f.name);
            summary.push(f.name + ': cargado como pozo separado (' + parsed.curves.length + ' curvas).' +
              (lasWells.length > 1 ? ' Usa «Comparar» en el explorador para superponerlo sin fusionar.' : ''));
            if (applied && applied.quick) summary.push(applied.quick);
            if (applied && applied.overflowMnems && applied.overflowMnems.length) {
              summary.push('Aviso: ' + applied.overflowMnems.length + ' curva(s) no entraron en las pistas iniciales (máximo 8 pistas × 10): ' +
                applied.overflowMnems.slice(0, 12).join(', ') + (applied.overflowMnems.length > 12 ? '…' : '') +
                '. Están en el explorador; quita alguna de una pista y pulsa «+ Añadir».');
            }
          }
          loadedAny = true;
          loadedDomains.add(parsed.indexIsTime ? 'time' : 'depth');
          recordRecentFile(f.name, parsed);
          return true;
        };
        try {
          // Fase 1: parsear todo a staging. Cancelar aquí no aplica
          // ningún archivo del lote (antes quedaba aplicado lo previo).
          for (let currentIndex = 0; currentIndex < files.length; currentIndex++) {
            if (cancelState.cancelled) { parseCancelled = true; break; }
            const f = files[currentIndex];
            if (f.size > MAX_FILE_BYTES) {
              summary.push(f.name + ': omitido, supera el máximo de 50 MB.');
              continue;
            }
            if (!/\.(las|txt|xlsx|xls)$/i.test(f.name)) {
              summary.push(f.name + ': omitido, formato no soportado (usa .las, .txt, .xlsx o .xls).');
              continue;
            }
            const isExcel = /\.(xlsx|xls)$/i.test(f.name);
            loadingModal.style.display = 'flex';
            loadingTitle.textContent = 'Cargando archivo (' + (currentIndex + 1) + ' de ' + files.length + ')';
            loadingFileName.textContent = f.name;
            loadingBar.style.width = '0%';
            loadingStatus.textContent = 'Leyendo archivo...';
            const onProgress = (p) => {
              if (p.phase === 'parseando' && p.totalRows) {
                const pct = Math.min(99, Math.round((p.rows / p.totalRows) * 100));
                loadingBar.style.width = pct + '%';
                loadingStatus.textContent = 'Procesando en segundo plano... ' + pct + '% (' + p.rows.toLocaleString('es-MX') + ' filas)';
              } else if (p.phase === 'leyendo-excel') {
                loadingStatus.textContent = 'Leyendo Excel en segundo plano...';
              } else {
                loadingStatus.textContent = 'Procesando en segundo plano...';
              }
            };
            try {
              let buffer = await f.arrayBuffer();
              if (cancelState.cancelled) throw new Error('cancelado');
              let out = await parseFileBuffer(buffer, isExcel, onProgress, cancelState);
              if (out.usedFallback) {
                if (!fallbackNoted) {
                  summary.push('Nota: el procesamiento en segundo plano no estuvo disponible; se procesó en la pantalla y puede tardar.');
                  fallbackNoted = true;
                }
                if (out.needReread) buffer = await f.arrayBuffer();
                const parsedFb = await parseOnMainThread(buffer, isExcel, onProgress);
                if (parsedFb.depthIndex >= 0) parsedFb.depth = parsedFb.curves[parsedFb.depthIndex];
                out = { parsed: parsedFb };
              }
              const parsed = out.parsed;
              loadingBar.style.width = '100%';
              if (!parsed.depth || !parsed.depth.data || !parsed.depth.data.length) {
                throw new Error('el archivo no trae filas de datos. Revisa el formato en Ayuda.');
              }
              let qualityLines = [];
              try { qualityLines = U.qualityReport(parsed, f.name).lines; }
              catch (qErr) { qualityLines = ['Calidad (' + f.name + '): no se pudo generar el parte (' + qErr.message + '); el archivo sí se cargó.']; }
              entries.push({ file: f, parsed, qualityLines });
            } catch (err) {
              if (err.message === 'cancelado') { parseCancelled = true; break; }
              console.error(err);
              summary.push(f.name + ': no se pudo cargar. ' + err.message);
            }
          }
          if (parseCancelled) {
            summary.push('Carga cancelada; no se aplicó ningún archivo del lote.');
          } else if (entries.length) {
            loadingModal.style.display = 'none';
            if (updateIdx >= 0) {
              // Gesto explícito «Actualizar…»: un archivo, con su
              // confirmación de diferencias de siempre.
              const entry = entries[0];
              if (!lasWells[updateIdx]) {
                summary.push(entry.file.name + ': el pozo a actualizar ya no está cargado; no se cargó.');
              } else if (!!lasWells[updateIdx].indexIsTime !== !!entry.parsed.indexIsTime) {
                summary.push(entry.file.name + ': no actualiza «' + wellDisplayName(lasWells[updateIdx], updateIdx) +
                  '» porque el dominio no coincide (' + (entry.parsed.indexIsTime ? 'Tiempo' : 'Profundidad') +
                  ' contra ' + (lasWells[updateIdx].indexIsTime ? 'Tiempo' : 'Profundidad') + '); no se cargó.');
              } else {
                summary.push.apply(summary, entry.qualityLines);
                const upd = replaceWellData(updateIdx, entry.parsed, entry.file.name, false);
                summary.push.apply(summary, upd.lines);
                if (upd.applied) {
                  loadedAny = true;
                  loadedDomains.add(entry.parsed.indexIsTime ? 'time' : 'depth');
                  recordRecentFile(entry.file.name, entry.parsed);
                }
              }
            } else if (mergeMode) {
              // Fusionar es un gesto explícito distinto: se aplica en
              // orden sobre el pozo activo, como antes.
              for (const entry of entries) {
                if (cancelState.cancelled) {
                  summary.push('Fusión cancelada; los archivos ya fusionados quedan aplicados y el resto se omitió.');
                  break;
                }
                const targetIdx = entry.parsed.indexIsTime ? activeTimeIdx : activeDepthIdx;
                if (targetIdx >= 0 && lasWells[targetIdx]) {
                  const currentWellName = wellDisplayName(lasWells[targetIdx], targetIdx);
                  loadingModal.style.display = 'flex';
                  loadingTitle.textContent = 'Fusionando archivo';
                  loadingFileName.textContent = entry.file.name;
                  loadingStatus.textContent = 'Fusionando e interpolando sobre el índice activo…';
                  try {
                    const renamed = await mergeParsedIntoActive(entry.parsed, entry.file.name, targetIdx, {
                      isCancelled: () => cancelState.cancelled,
                      onProgress: (frac, mnem) => {
                        const pct = Math.min(99, Math.round(frac * 100));
                        loadingBar.style.width = pct + '%';
                        loadingStatus.textContent = 'Fusionando ' + mnem + '… ' + pct + '% (Cancelar carga detiene la fusión sin dejar curvas a medias)';
                      },
                    });
                    summary.push.apply(summary, entry.qualityLines);
                    summary.push(entry.file.name + ': fusionado en el pozo activo ' + currentWellName + ' interpolando sobre su índice' +
                      (renamed && renamed.length ? '; curvas renombradas por duplicado: ' + renamed.join(', ') : '') + '.');
                    loadedAny = true;
                    loadedDomains.add(entry.parsed.indexIsTime ? 'time' : 'depth');
                    recordRecentFile(entry.file.name, entry.parsed);
                  } catch (err) {
                    if (err.message === 'cancelado') {
                      summary.push(entry.file.name + ': fusión cancelada sin dejar curvas a medias; el resto del lote se omitió.');
                      break;
                    }
                    throw err;
                  }
                } else {
                  summary.push(entry.file.name + ': «Fusionar» estaba marcado pero no hay pozo activo en ese dominio; se cargó como pozo nuevo.');
                  applyEntry(entry, 'new', -1);
                }
              }
            } else {
              const plan = U.matchBatchPlan(
                entries.map((e) => ({ fileName: e.file.name,
                  wellName: (e.parsed.wellInfo && e.parsed.wellInfo.WELL) || '',
                  indexIsTime: !!e.parsed.indexIsTime })),
                lasWells.map((w, i) => ({ wellName: (w.wellInfo && w.wellInfo.WELL) || '',
                  fileName: w.fileName || '', indexIsTime: !!w.indexIsTime })),
                { time: activeTimeIdx, depth: activeDepthIdx });
              const needsConfirm = lasWells.length > 0 &&
                (entries.length > 1 || plan.some((p) => p.candidates.length));
              if (needsConfirm) {
                const preActive = { depth: activeDepthIdx, time: activeTimeIdx, domain: activeDomain };
                const choices = await confirmBatchPlan(entries, plan);
                if (!choices) {
                  summary.push('Lote cancelado en la confirmación resumen; no se aplicó ningún archivo.');
                } else {
                  choices.forEach((choice, i) => applyEntry(entries[i], choice.action, choice.targetIdx));
                  // Actualizar el turno no debe cambiar el pozo que
                  // estabas mirando: se restaura el activo previo.
                  if (preActive.depth >= 0 && lasWells[preActive.depth]) switchWell(preActive.depth);
                  if (preActive.time >= 0 && lasWells[preActive.time]) switchWell(preActive.time);
                  activeDomain = preActive.domain;
                  wellStripSignature = '';
                  renderWellStrip();
                }
              } else {
                entries.forEach((entry) => applyEntry(entry, 'new', -1));
              }
            }
          }
        } finally {
          loadingFiles = false;
          if (cancelBtn) cancelBtn.removeEventListener('click', onCancel);
          loadingModal.style.display = 'none';
          if (fileInput) fileInput.value = '';
          if (summary.length) showLoadSummary(summary);
          updateFooterStatus(); refreshDataAge(); followLatestIfEnabled();
          scheduleWorkspaceSave();
          if (loadedAny) {
            if (pendingConfigTemplate && loadedDomains.has(pendingConfigTemplate.domain)) {
              const pending = pendingConfigTemplate; pendingConfigTemplate = null;
              applyTemplateData(pending.data, pending.ref);
            } else {
              applyHabitualTemplateIfEnabled(loadedDomains);
            }
          }
        }
      }
      // REGRESIÓN v1.7.0: el refactor de lote (Paquete D) borró este
      // listener y el botón «Cargar archivos» abría el selector pero
      // elegir archivos no hacía nada. No quitar: es la carga principal.
      if (fileInput) fileInput.addEventListener('change', (e) => handleFiles(e.target.files));
      if (el('lasUpdateFileInput')) el('lasUpdateFileInput').addEventListener('change', (e) => {
        const idx = pendingUpdateIdx;
        pendingUpdateIdx = -1;
        handleFiles(e.target.files, { updateIdx: idx });
        e.target.value = '';
      });
      if (el('lasUpdateWellBtn')) el('lasUpdateWellBtn').addEventListener('click', () => {
        const idx = preferredDomain() === 'time' ? activeTimeIdx : activeDepthIdx;
        if (idx < 0 || !lasWells[idx]) { showNotice('Carga un pozo primero para actualizarlo.'); return; }
        pendingUpdateIdx = idx;
        showNotice('Elige el archivo nuevo para actualizar «' + wellDisplayName(lasWells[idx], idx) +
          '» conservando pistas, anotaciones, umbrales y vista.');
        el('lasUpdateFileInput').click();
      });
      if (el('lasUndoBtn')) el('lasUndoBtn').addEventListener('click', doUndo);
      document.addEventListener('keydown', (e) => {
        const t = e.target;
        const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
        if (typing) return;
        // Ctrl+Shift+Z sería rehacer (no existe): no debe deshacer.
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
          e.preventDefault(); doUndo();
        }
      });
      ['dragenter','dragover'].forEach(ev => document.addEventListener(ev, e => e.preventDefault()));
      document.addEventListener('drop', e => {
          e.preventDefault();
          if (e.dataTransfer && e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
      });

      // ---------- Fases A/B: compartir, documentar, encontrar, vigilar ----------
      function downloadBlob(blob, filename) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 1500);
      }
      function exportDomainState(domain) { return domain === 'time' ? stateTime : stateDepth; }
      function preferredDomain() {
        if (activeDomain === 'time' && stateTime) return 'time';
        if (activeDomain === 'depth' && stateDepth) return 'depth';
        return stateDepth ? 'depth' : 'time';
      }
      function visibleMnems(state) {
        const out = [];
        (state.tracks || []).forEach((t) => (t || []).forEach((entry) => {
          if (U.isCompareEntry(entry)) return;
          const m = U.entryMnem(entry);
          const st = state.curveStyles[m] || {};
          if (st.visible !== false && !out.includes(m) && curveByMnem(m, state)) out.push(m);
        }));
        return out;
      }
      function visibleEntries(state, domain) {
        const seen = new Set(); const out = [];
        trackEntries(state, domain).forEach((r) => {
          if (seen.has(r.key)) return;
          seen.add(r.key); out.push(r);
        });
        return out;
      }
      function rangeForExport(state, mode) {
        if (mode === 'full') return { top: state.fullMin, bottom: state.fullMax };
        if (mode === 'selection' && state.selection && state.selection.start !== state.selection.end) {
          return { top: Math.min(state.selection.start, state.selection.end), bottom: Math.max(state.selection.start, state.selection.end) };
        }
        return { top: state.rangeTop, bottom: state.rangeBottom };
      }

      // CSV de reporte: diálogo propio, valores convertidos.
      if (exportBtn) exportBtn.addEventListener('click', () => {
        if (!stateDepth && !stateTime) { showNotice('No hay datos para exportar. Carga un archivo primero.'); return; }
        const sel = el('lasExportDomain');
        sel.querySelector('option[value="depth"]').disabled = !stateDepth;
        sel.querySelector('option[value="time"]').disabled = !stateTime;
        sel.value = preferredDomain();
        el('lasExportMsg').textContent = '';
        openModal('lasExportModal');
      });
      let csvExportToken = 0;
      // Cerrar el diálogo cancela la generación en curso.
      document.querySelectorAll('#lasExportModal .las-modal-close').forEach((b) =>
        b.addEventListener('click', () => { csvExportToken++; }));
      if (el('lasExportForm')) el('lasExportForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const domain = el('lasExportDomain').value;
        const state = exportDomainState(domain);
        const msg = el('lasExportMsg');
        if (!state) { msg.textContent = 'Ese dominio no está activo.'; return; }
        const scope = el('lasExportScope').value;
        const rangeMode = el('lasExportRange').value;
        if (rangeMode === 'selection' && !(state.selection && state.selection.start !== state.selection.end)) {
          msg.textContent = 'No hay selección medida en ese dominio: arrastra sobre una pista o elige rango visible.';
          return;
        }
        const range = rangeForExport(state, rangeMode);
        let curves;
        if (scope === 'all') {
          curves = state.curves.filter((c) => c !== state.depth).map((c) => {
            const st = state.curveStyles[c.mnem] || {};
            return { mnem: c.mnem, label: c.mnem, unit: st.customUnit || c.unit || '', data: c.data, multiplier: st.multiplier || 1, offset: st.offset || 0,
              smoothing: Boolean(st.smoothing), smoothingWindow: st.smoothingWindow };
          });
          // La comparación visible viaja también en «todas», con identidad.
          visibleEntries(state, domain).filter((r) => r.isCompare).forEach((r) => {
            const align = alignOffsetOf(r);
            curves.push({ mnem: r.mnem, label: r.label + (align ? ' (' + alignNote(r, state) + ')' : ''),
              unit: r.style.customUnit || r.curve.unit || '',
              data: r.curve.data,
              indexData: align ? Float64Array.from(r.indexData, (x) => x + align) : r.indexData,
              multiplier: r.style.multiplier || 1, offset: r.style.offset || 0,
              smoothing: Boolean(r.style.smoothing), smoothingWindow: r.style.smoothingWindow });
          });
        } else {
          curves = visibleEntries(state, domain).map((r) => {
            const align = alignOffsetOf(r);
            return {
              mnem: r.mnem, label: r.label + (align ? ' (' + alignNote(r, state) + ')' : ''),
              unit: r.style.customUnit || r.curve.unit || '',
              data: r.curve.data,
              indexData: r.isCompare ? (align ? Float64Array.from(r.indexData, (x) => x + align) : r.indexData) : undefined,
              multiplier: r.style.multiplier || 1, offset: r.style.offset || 0,
              smoothing: Boolean(r.style.smoothing), smoothingWindow: r.style.smoothingWindow,
            };
          });
        }
        if (!curves.length) { msg.textContent = 'No hay curvas visibles en pistas para exportar.'; return; }
        const mnems = curves.map((c) => c.label);
        // CSV grande por trozos (Paquete C): cede el hilo entre
        // trozos con progreso; cerrar el diálogo cancela. El Blob se
        // arma con las partes, sin un string gigante en memoria.
        const token = ++csvExportToken;
        const totalRows = state.depth.data.length;
        const parts = ['\ufeff'];
        let rowsDone = 0;
        try {
          for (const part of U.buildReportCsvParts({
            wellName: wellDisplayName(state, domain === 'time' ? activeTimeIdx : activeDepthIdx),
            fileName: state.fileName, indexIsTime: state.indexIsTime, indexData: state.depth.data,
            curves, rangeTop: range.top, rangeBottom: range.bottom,
            exportedAt: U.formatDateTime(Date.now()), username: currentUsername,
          }, 5000)) {
            if (token !== csvExportToken) { msg.textContent = 'Exportación cancelada.'; return; }
            parts.push(part);
            rowsDone += 5000;
            if (totalRows > 20000) {
              msg.textContent = 'Generando CSV… ' + Math.min(99, Math.round((rowsDone / totalRows) * 100)) +
                '% (cierra el diálogo para cancelar).';
              await new Promise((resolve) => setTimeout(resolve, 0));
            }
          }
        } catch (err) {
          msg.textContent = 'No se pudo generar el CSV: ' + err.message;
          return;
        }
        if (token !== csvExportToken) { msg.textContent = 'Exportación cancelada.'; return; }
        const fname = U.safeFilename(wellDisplayName(state, 0) + '-' + domain + '-reporte', 'perseus-reporte') + '.csv';
        downloadBlob(new Blob(parts, { type: 'text/csv;charset=utf-8;' }), fname);
        closeModal('lasExportModal');
        showNotice('CSV de reporte descargado (' + mnems.length + ' curvas, valores convertidos).');
      });

      // Imagen PNG / vista imprimible del tramo con encabezado y leyenda.
      function composeReportCanvas(domain, rangeMode) {
        const state = exportDomainState(domain);
        if (!state) return null;
        const tracksWrap = domain === 'depth' ? el('lasTracksWrapDepth') : el('lasTracksWrapTime');
        const depthCanvas = tracksWrap ? tracksWrap.querySelector('.las-depth-col canvas') : null;
        const trackCanvases = (trackElsGlobal[domain] || []).map((t) => t.canvas).filter(Boolean);
        if (!trackCanvases.length) return null;
        // Si hay selección medida, la imagen se RECORTA a ese tramo y
        // el encabezado anuncia ese rango real; sin selección, el
        // rango visible. Nunca se etiqueta un tramo que no se muestra.
        const hasSelection = rangeMode === 'visible' ? false
          : Boolean(state.selection && state.selection.start !== state.selection.end);
        const range = rangeForExport(state, hasSelection ? 'selection' : 'visible');
        if (hasSelection) {
          range.top = Math.max(range.top, state.rangeTop);
          range.bottom = Math.min(range.bottom, state.rangeBottom);
        }
        const legend = U.legendEntries(visibleEntries(state, domain).map((r) => {
          const st = r.style;
          // Leyenda en valores convertidos (factor/desfase aplicados).
          const lScale = U.convertedScale(r.curve, st);
          const lMin = lScale.min, lMax = lScale.max;
          return { mnem: r.label + (r.style.lineType === 'dashed' ? ' (discontinua)' : '') + (st.smoothing ? ' (suavizada)' : '') +
            (alignOffsetOf(r) ? ' (' + alignNote(r, state) + ')' : ''),
            unit: st.customUnit || r.curve.unit || '', color: validColor(r.color),
            min: lMin, max: lMax, scale: r.scale };
        }));
        const header = U.reportHeader({
          wellName: wellDisplayName(state, domain === 'time' ? activeTimeIdx : activeDepthIdx),
          fileName: state.fileName, indexIsTime: state.indexIsTime,
          rangeTop: range.top, rangeBottom: range.bottom,
          selectionTop: hasSelection ? range.top : null,
          selectionBottom: hasSelection ? range.bottom : null,
          exportedAt: U.formatDateTime(Date.now()), username: currentUsername,
        });
        const events = U.sanitizeAnnotations(state.annotations || [])
          .filter((a) => a.val >= range.top && a.val <= range.bottom);
        const scale = 2;
        const W = 1600;
        const headerH = 118;
        // Leyenda sin truncar: columnas según el ancho real de la
        // etiqueta más larga (comparaciones con pozo+curva+escala) y
        // ajuste a varias líneas si ni una columna basta.
        const measureCtx = document.createElement('canvas').getContext('2d');
        measureCtx.font = '18px system-ui, sans-serif';
        const wrapLabel = (label, maxW) => {
          const words = String(label).split(' ');
          const lines = []; let cur = '';
          words.forEach((w) => {
            const next = cur ? cur + ' ' + w : w;
            if (measureCtx.measureText(next).width > maxW && cur) { lines.push(cur); cur = w; }
            else cur = next;
          });
          if (cur) lines.push(cur);
          return lines.length ? lines : [''];
        };
        const maxLabelW = legend.reduce((m, e) => Math.max(m, measureCtx.measureText(e.label).width), 0);
        const legendCols = Math.max(1, Math.min(3, Math.floor((W - 64) / Math.max(380, maxLabelW + 42))));
        const legendColW = Math.floor((W - 64) / legendCols);
        const legendCells = legend.map((entry) => ({ entry, lines: wrapLabel(entry.label, legendColW - 42) }));
        const legendRowHeights = [];
        for (let i = 0; i < legendCells.length; i += legendCols) {
          legendRowHeights.push(Math.max(...legendCells.slice(i, i + legendCols).map((c) => c.lines.length)) * 24 + 6);
        }
        if (!legendRowHeights.length) legendRowHeights.push(30);
        const legendH = 34 + legendRowHeights.reduce((a, b) => a + b, 0);
        const chartH = 860;
        const eventsH = events.length ? 40 + Math.min(events.length, 8) * 26 + (events.length > 8 ? 26 : 0) : 0;
        const H = headerH + legendH + chartH + eventsH + 24;
        const canvas = document.createElement('canvas');
        canvas.width = W * scale; canvas.height = H * scale;
        const ctx = canvas.getContext('2d');
        ctx.scale(scale, scale);
        const light = document.documentElement.dataset.theme === 'light';
        ctx.fillStyle = light ? '#ffffff' : '#0a0a0a'; ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = '#c9822c'; ctx.font = '800 30px system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        ctx.fillText(header[0], 32, 22);
        ctx.fillStyle = light ? '#334155' : '#c9ccd4'; ctx.font = '19px system-ui, sans-serif';
        ctx.fillText(header[1] || '', 32, 64, W - 64);
        // Leyenda (etiquetas completas, ajustadas a líneas)
        ctx.font = '18px system-ui, sans-serif';
        let ly = headerH + 8;
        for (let row = 0; row < legendRowHeights.length; row++) {
          legendCells.slice(row * legendCols, (row + 1) * legendCols).forEach((cell, col) => {
            const lx = 32 + col * legendColW;
            ctx.fillStyle = validColor(cell.entry.color); ctx.fillRect(lx, ly + 4, 22, 10);
            ctx.fillStyle = light ? '#171a21' : '#e9e9ec';
            cell.lines.forEach((line, li) => ctx.fillText(line, lx + 30, ly + li * 24));
          });
          ly += legendRowHeights[row];
        }
        // Gráfica: eje + pistas actuales, proporcionales a su ancho.
        const chartY = headerH + legendH;
        const axisW = 110;
        const widths = (state.trackWidths || []).slice(0, trackCanvases.length);
        const totalW = widths.reduce((a, b) => a + (b || 240), 0) || trackCanvases.length * 240;
        let x = 32 + axisW;
        // Recorte proporcional del canvas fuente al tramo anunciado.
        const spanVisible = state.rangeBottom - state.rangeTop;
        const cropFrac = hasSelection && spanVisible > 0
          ? { from: Math.max(0, (range.top - state.rangeTop) / spanVisible),
              to: Math.min(1, (range.bottom - state.rangeTop) / spanVisible) }
          : { from: 0, to: 1 };
        const drawCropped = (src, dx, dy, dw, dh) => {
          if (!src || !src.width || !src.height) return;
          if (isHorizontal) {
            const sx = cropFrac.from * src.width;
            const sw = Math.max(1, (cropFrac.to - cropFrac.from) * src.width);
            ctx.drawImage(src, sx, 0, sw, src.height, dx, dy, dw, dh);
          } else {
            const sy = cropFrac.from * src.height;
            const sh = Math.max(1, (cropFrac.to - cropFrac.from) * src.height);
            ctx.drawImage(src, 0, sy, src.width, sh, dx, dy, dw, dh);
          }
        };
        if (depthCanvas) drawCropped(depthCanvas, 32, chartY, axisW, chartH);
        trackCanvases.forEach((tc, i) => {
          const w = ((widths[i] || 240) / totalW) * (W - 64 - axisW);
          drawCropped(tc, x, chartY, w, chartH);
          ctx.strokeStyle = light ? '#dde1e9' : '#2d2d2d'; ctx.strokeRect(x, chartY, w, chartH);
          x += w;
        });
        if (events.length) {
          let ey = chartY + chartH + 14;
          ctx.fillStyle = '#c9822c'; ctx.font = '700 19px system-ui, sans-serif';
          ctx.fillText('Eventos anotados en el rango', 32, ey); ey += 30;
          ctx.font = '17px system-ui, sans-serif'; ctx.fillStyle = light ? '#171a21' : '#e9e9ec';
          events.slice(0, 8).forEach((a) => {
            const where = a.domain === 'time' ? U.formatDateTime(a.val) : U.fmtNum(a.val, 1) + ' m';
            ctx.fillText(where + ' · ' + a.category + (a.mnem ? ' · ' + a.mnem : '') + ' · ' + a.text, 32, ey, W - 64);
            ey += 26;
          });
          if (events.length > 8) {
            ctx.fillText('… y ' + (events.length - 8) + ' evento(s) más en el rango (ver Eventos en el visor).', 32, ey, W - 64);
            ey += 26;
          }
        }
        return { canvas, state, domain };
      }
      function exportPng(domain, rangeMode) {
        domain = domain || preferredDomain();
        const out = composeReportCanvas(domain, rangeMode);
        if (!out) { showNotice('Carga datos primero para exportar la imagen.'); return; }
        const fname = U.safeFilename(wellDisplayName(out.state, 0) + '-' + domain + '-tramo', 'perseus-tramo') + '.png';
        out.canvas.toBlob((blob) => {
          if (!blob) { showNotice('No se pudo generar la imagen.'); return; }
          downloadBlob(blob, fname);
          showNotice('Imagen PNG descargada con encabezado y leyenda.');
        }, 'image/png');
      }
      function openPngModal() {
        if (!stateDepth && !stateTime) { showNotice('Carga datos primero para exportar la imagen.'); return; }
        const sel = el('lasPngDomain');
        sel.querySelector('option[value="depth"]').disabled = !stateDepth;
        sel.querySelector('option[value="time"]').disabled = !stateTime;
        sel.value = preferredDomain();
        const syncRange = () => {
          const st = exportDomainState(sel.value);
          const hasSel = Boolean(st && st.selection && st.selection.start !== st.selection.end);
          el('lasPngRange').querySelector('option[value="selection"]').disabled = !hasSel;
          el('lasPngRange').value = hasSel ? 'selection' : 'visible';
          el('lasPngMsg').textContent = hasSel ? '' : 'Sin selección medida en ese dominio: se exporta el rango visible.';
        };
        sel.onchange = syncRange;
        syncRange();
        openModal('lasPngModal');
      }
      if (el('lasExportPngBtn')) el('lasExportPngBtn').addEventListener('click', openPngModal);
      if (el('lasPrintBtn')) el('lasPrintBtn').addEventListener('click', openPngModal);
      if (el('lasPngDownloadBtn')) el('lasPngDownloadBtn').addEventListener('click', () => {
        closeModal('lasPngModal');
        exportPng(el('lasPngDomain').value, el('lasPngRange').value);
      });
      if (el('lasPngPrintBtn')) el('lasPngPrintBtn').addEventListener('click', () => {
        const out = composeReportCanvas(el('lasPngDomain').value, el('lasPngRange').value);
        if (!out) { el('lasPngMsg').textContent = 'Carga datos primero para imprimir.'; return; }
        closeModal('lasPngModal');
        const area = el('lasPrintArea');
        area.innerHTML = '';
        const img = document.createElement('img');
        img.alt = 'Tramo de Perseus con encabezado y leyenda';
        img.src = out.canvas.toDataURL('image/png');
        area.appendChild(img);
        openModal('lasPrintModal');
      });
      if (el('lasPrintNowBtn')) el('lasPrintNowBtn').addEventListener('click', () => window.print());

      // Paquete de turno en un clic: PNG + texto copiable + compartir.
      // Paquete D: tiempo+profundidad en una imagen/texto si ambos
      // dominios están cargados, una línea por pozo cargado,
      // excursiones de umbral incluibles y Web Share imagen+texto
      // con respaldo copiar texto + descargar PNG + wa.me.
      function excursionMinDuration(domain) {
        return domain === 'time'
          ? userPrefs.excursionMinTimeMin * 60000
          : userPrefs.excursionMinDepthM;
      }
      const excursionsCache = new WeakMap();
      function excursionsForEntries(state, domain, range) {
        const minDuration = excursionMinDuration(domain);
        const entries = visibleEntries(state, domain);
        // Caché (como estadísticas Paquete C): abrir/copiar/compartir
        // el paquete o reabrir umbrales no reescanea series grandes.
        const cacheKey = [domain, range.top, range.bottom, minDuration,
          entries.map((r) => r.key + ':' + r.style.thresholdMin + ':' + r.style.thresholdMax +
            ':' + (r.style.multiplier || 1) + ':' + (r.style.offset || 0) + ':' + alignOffsetOf(r)).join('|')].join('#');
        const cached = excursionsCache.get(state);
        if (cached && cached.key === cacheKey && cached.refs.length === entries.length &&
            cached.refs.every((d, i) => d === entries[i].curve.data)) {
          return cached.result;
        }
        const at = (v) => state.indexIsTime ? U.formatDateTime(v) : U.fmtNum(v, 1) + ' m';
        const lines = [];
        const rows = [];
        const byKey = {};
        let anyThreshold = false;
        let truncated = false;
        entries.forEach((r) => {
          const thr = U.sanitizeThresholds(r.style);
          if (thr.thresholdMin == null && thr.thresholdMax == null) return;
          anyThreshold = true;
          const unit = r.style.customUnit || r.curve.unit || '';
          const res = U.thresholdExcursions(r.indexData, r.curve.data, {
            rangeTop: range.top, rangeBottom: range.bottom,
            thresholdMin: thr.thresholdMin, thresholdMax: thr.thresholdMax,
            multiplier: r.style.multiplier || 1, offset: r.style.offset || 0,
            alignOffset: alignOffsetOf(r), minDuration, limit: 100,
          });
          lines.push(r.label + (unit ? ' (' + unit + ')' : '') + ': ' + res.filteredTotal +
            ' excursión(es)' + (minDuration ? ' de al menos ' + U.formatIndexDuration(minDuration, state.indexIsTime) : '') +
            ', tiempo total fuera ' + U.formatIndexDuration(res.filteredDuration, state.indexIsTime) +
            (res.total !== res.filteredTotal
              ? ' (' + res.total + ' sin filtro, ' + U.formatIndexDuration(res.totalDuration, state.indexIsTime) + ' en total)'
              : '') + '.');
          res.episodes.slice(0, 10).forEach((e) => {
            lines.push('  ' + r.label + ' ' + (e.side === 'alto' ? 'sobre el máximo' : 'bajo el mínimo') +
              ' ' + at(e.start) + '–' + at(e.end) + ' · ' +
              U.formatIndexDuration(e.duration, state.indexIsTime) +
              ' · máx desvío ' + U.fmtNum(e.maxDeviation) + (unit ? ' ' + unit : '') +
              ' (extremo ' + U.fmtNum(e.extreme) + (unit ? ' ' + unit : '') + ' en ' + at(e.extremeAt) + ')' +
              (U.excursionFlagsText(e) ? ' · ' + U.excursionFlagsText(e) : ''));
          });
          if (res.filteredTotal > 10) {
            lines.push('  ' + r.label + ': … y ' + (res.filteredTotal - 10) +
              ' excursión(es) más (ver Cruces y excursiones en el visor).');
          }
          byKey[r.key] = res;
          if (res.filteredTotal > res.episodes.length) truncated = true;
          res.episodes.forEach((e) => rows.push(Object.assign({}, e, { label: r.label, unit })));
        });
        const result = {
          lines: anyThreshold ? lines : [],
          rows, byKey, truncated,
          anyThreshold,
          note: minDuration
            ? 'duración mínima ' + U.formatIndexDuration(minDuration, state.indexIsTime)
            : 'sin duración mínima',
        };
        excursionsCache.set(state, { key: cacheKey,
          refs: entries.map((r) => r.curve.data), result });
        return result;
      }
      function shiftSection(domain, rangeMode, includeExcursions, allowSelectionFallback) {
        const state = exportDomainState(domain);
        if (!state) return null;
        const hasSelection = Boolean(state.selection && state.selection.start !== state.selection.end);
        if (rangeMode === 'selection' && !hasSelection && !allowSelectionFallback) {
          return { error: 'No hay selección medida en ese dominio: arrastra sobre una pista o elige rango visible.' };
        }
        const effectiveMode = rangeMode === 'selection' && hasSelection ? 'selection' : 'visible';
        const range = rangeForExport(state, effectiveMode);
        const events = U.sanitizeAnnotations(state.annotations || [])
          .filter((a) => a.val >= range.top && a.val <= range.bottom)
          .map((a) => (a.domain === 'time' ? U.formatDateTime(a.val) : U.fmtNum(a.val, 1) + ' m') +
            ' · ' + a.category + (a.mnem ? ' · ' + a.mnem : '') + ' · ' + a.text);
        const stats = visibleEntries(state, domain).map((r) => {
          const st = entryStatsInRange(r, range.top, range.bottom);
          return { label: r.label, unit: r.style.customUnit || r.curve.unit || '',
            mean: st.mean, min: st.min, max: st.max, n: st.n,
            note: alignNote(r, state) || (r.style.smoothing ? 'suavizada en vista; estadística sobre datos reales' : '') };
        });
        const exc = includeExcursions ? excursionsForEntries(state, domain, range) : null;
        return {
          state, domain, rangeMode: effectiveMode,
          section: {
            wellName: wellDisplayName(state, domain === 'time' ? activeTimeIdx : activeDepthIdx),
            fileName: state.fileName, indexIsTime: state.indexIsTime,
            rangeTop: range.top, rangeBottom: range.bottom,
            rangeLabel: effectiveMode === 'selection' ? 'selección medida'
              : (rangeMode === 'selection' ? 'rango visible (sin selección en este dominio)' : 'rango visible'),
            events, stats,
            excursions: exc ? exc.lines : undefined,
            excursionNote: exc ? exc.note : undefined,
          },
        };
      }
      function shiftPackageData(domain, rangeMode) {
        const includeExcursions = !el('lasShiftExcursions') || el('lasShiftExcursions').checked;
        const domains = domain === 'both' ? ['time', 'depth'] : [domain];
        if (domain === 'both' && (!stateTime || !stateDepth)) {
          return { error: 'Ambos dominios requiere un pozo de tiempo y uno de profundidad cargados y activos.' };
        }
        const parts = domains.map((d) => shiftSection(d, rangeMode, includeExcursions, domain === 'both'));
        if (parts.some((part) => !part)) return null;
        const failed = parts.find((part) => part.error);
        if (failed) return failed;
        const now = Date.now();
        const text = U.shiftPackageText({
          sections: parts.map((part) => part.section),
          wellsSummary: lasWells.map((w, i) => wellSummaryLine(w, i, now)),
          generatedAt: U.formatDateTime(now), username: currentUsername,
          notes: [dataAgeText()].filter(Boolean),
        });
        return { state: parts[0].state, domain, rangeMode, text, parts };
      }
      function refreshShiftPackage() {
        const domain = el('lasShiftDomain').value;
        const rangeMode = el('lasShiftRange').value;
        const msg = el('lasShiftMsg');
        const data = shiftPackageData(domain, rangeMode);
        if (!data || data.error) {
          el('lasShiftText').value = '';
          msg.textContent = data ? data.error : 'Ese dominio no está activo.';
          el('lasShiftWhatsApp').href = 'https://wa.me/';
          return null;
        }
        msg.textContent = '';
        el('lasShiftText').value = data.text;
        el('lasShiftWhatsApp').href = U.whatsappShareUrl(data.text);
        return data;
      }
      // Imagen multi-dominio: tiempo arriba y profundidad abajo, cada
      // una con su encabezado/leyenda, en un solo PNG.
      function composeMultiReportCanvas(rangeMode) {
        const outs = ['time', 'depth'].map((domain) => {
          const state = exportDomainState(domain);
          const hasSelection = Boolean(state && state.selection && state.selection.start !== state.selection.end);
          return composeReportCanvas(domain, rangeMode === 'selection' && hasSelection ? 'selection' : 'visible');
        });
        if (outs.some((o) => !o)) return null;
        const W = Math.max(outs[0].canvas.width, outs[1].canvas.width);
        const gap = 24;
        const canvas = document.createElement('canvas');
        canvas.width = W;
        canvas.height = outs[0].canvas.height + gap + outs[1].canvas.height;
        const ctx = canvas.getContext('2d');
        const light = document.documentElement.dataset.theme === 'light';
        ctx.fillStyle = light ? '#ffffff' : '#0a0a0a';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(outs[0].canvas, 0, 0);
        ctx.drawImage(outs[1].canvas, 0, outs[0].canvas.height + gap);
        return { canvas, state: outs[0].state, domain: 'both' };
      }
      function shiftCanvasBlob() {
        const data = refreshShiftPackage();
        if (!data) return Promise.resolve(null);
        const out = data.domain === 'both'
          ? composeMultiReportCanvas(data.rangeMode)
          : composeReportCanvas(data.domain, data.rangeMode);
        if (!out) { el('lasShiftMsg').textContent = 'No se pudo generar la imagen del tramo.'; return Promise.resolve(null); }
        return new Promise((resolve) => out.canvas.toBlob(resolve, 'image/png'))
          .then((blob) => blob ? { blob, data } : null);
      }
      function shiftFilename(data) {
        if (data.domain === 'both') {
          return U.safeFilename(wellDisplayName(stateTime, activeTimeIdx) + '-' +
            wellDisplayName(stateDepth, activeDepthIdx) + '-turno-ambos', 'perseus-turno-ambos') + '.png';
        }
        return U.safeFilename(wellDisplayName(data.state, 0) + '-' + data.domain + '-turno', 'perseus-turno') + '.png';
      }
      if (el('lasShiftBtn')) el('lasShiftBtn').addEventListener('click', () => {
        if (!stateDepth && !stateTime) { showNotice('Carga datos primero para el paquete de turno.'); return; }
        const sel = el('lasShiftDomain');
        sel.querySelector('option[value="depth"]').disabled = !stateDepth;
        sel.querySelector('option[value="time"]').disabled = !stateTime;
        sel.querySelector('option[value="both"]').disabled = !(stateDepth && stateTime);
        sel.value = stateDepth && stateTime ? 'both' : preferredDomain();
        const anySelection = [stateDepth, stateTime].some((st) =>
          st && st.selection && st.selection.start !== st.selection.end);
        el('lasShiftRange').value = anySelection ? 'selection' : 'visible';
        if (el('lasShiftExcursions')) el('lasShiftExcursions').checked = userPrefs.includeExcursions;
        refreshShiftPackage();
        openModal('lasShiftModal');
      });
      ['lasShiftDomain', 'lasShiftRange'].forEach((id) => {
        if (el(id)) el(id).addEventListener('change', refreshShiftPackage);
      });
      if (el('lasShiftExcursions')) el('lasShiftExcursions').addEventListener('change', (e) => {
        userPrefs.includeExcursions = Boolean(e.target.checked);
        saveUserPrefs();
        refreshShiftPackage();
      });
      if (el('lasShiftCopyTextBtn')) el('lasShiftCopyTextBtn').addEventListener('click', async () => {
        const data = refreshShiftPackage();
        if (!data) return;
        try {
          await navigator.clipboard.writeText(data.text);
          el('lasShiftMsg').textContent = 'Texto del paquete copiado.';
        } catch (_) {
          const ta = el('lasShiftText');
          ta.focus(); ta.select();
          el('lasShiftMsg').textContent = 'El navegador no dejó copiar solo: el texto quedó seleccionado, cópialo con Ctrl+C.';
        }
      });
      if (el('lasShiftDownloadBtn')) el('lasShiftDownloadBtn').addEventListener('click', async () => {
        const out = await shiftCanvasBlob();
        if (!out) return;
        downloadBlob(out.blob, shiftFilename(out.data));
        el('lasShiftMsg').textContent = 'PNG del paquete descargado.';
      });
      if (el('lasShiftCopyImageBtn')) el('lasShiftCopyImageBtn').addEventListener('click', async () => {
        const out = await shiftCanvasBlob();
        if (!out) return;
        try {
          if (!navigator.clipboard || !navigator.clipboard.write || typeof ClipboardItem === 'undefined') {
            throw new Error('sin-portapapeles-imagen');
          }
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': out.blob })]);
          el('lasShiftMsg').textContent = 'Imagen copiada al portapapeles: pégala en el chat o reporte.';
        } catch (_) {
          downloadBlob(out.blob, shiftFilename(out.data));
          el('lasShiftMsg').textContent = 'Este navegador no permite copiar la imagen: se descargó el PNG para adjuntarlo.';
        }
      });
      // Web Share imagen+texto (WhatsApp en tablet/celular cuando el
      // navegador lo permite). Respaldo actual si no: copiar texto +
      // descargar PNG + enlace wa.me con el texto. Nada automático:
      // el usuario elige destino en el menú del sistema.
      if (el('lasShiftShareBtn')) el('lasShiftShareBtn').addEventListener('click', async () => {
        const out = await shiftCanvasBlob();
        if (!out) return;
        const { blob, data } = out;
        const msg = el('lasShiftMsg');
        // Texto copiado por si la app destino ignora el texto compartido.
        let copied = false;
        try { await navigator.clipboard.writeText(data.text); copied = true; } catch (_) {}
        const file = typeof File !== 'undefined'
          ? new File([blob], shiftFilename(data), { type: 'image/png' }) : null;
        const shareData = file ? { files: [file], text: data.text, title: 'Perseus — Paquete de turno' } : null;
        const canShareFiles = Boolean(shareData && navigator.share &&
          (!navigator.canShare || navigator.canShare(shareData)));
        if (canShareFiles) {
          try {
            await navigator.share(shareData);
            msg.textContent = 'Compartido desde el menú del navegador.' +
              (copied ? ' El texto también quedó copiado por si la app no lo incluyó.' : '');
            return;
          } catch (err) {
            if (err && err.name === 'AbortError') {
              msg.textContent = 'Compartir cancelado; no se envió nada.' +
                (copied ? ' El texto quedó copiado.' : '');
              return;
            }
            // Otro fallo: cae al respaldo de abajo.
          }
        }
        downloadBlob(blob, shiftFilename(data));
        if (!copied) {
          const ta = el('lasShiftText');
          ta.focus(); ta.select();
        }
        msg.textContent = 'Este navegador no permite compartir imagen+texto: ' +
          (copied ? 'texto copiado' : 'texto seleccionado para copiar con Ctrl+C') +
          ' y PNG descargado. Abre WhatsApp con el botón de abajo y adjunta el PNG.';
      });

      // Cruces de umbral, extremos y marca de revisión local por usuario.
      function reviewKey() { return currentUsername ? 'perseus_review:' + currentUsername.toLowerCase() : null; }
      function lastFiniteValue(well, curve) {
        const pos = finitePositions(well.depth.data);
        for (let k = pos.length - 1; k >= 0; k--) {
          const v = curve.data[pos[k]];
          if (v != null && isFinite(v)) {
            const st = well.curveStyles[curve.mnem] || {};
            return v * (st.multiplier || 1) + (st.offset || 0);
          }
        }
        return NaN;
      }
      function buildReviewSnapshot() {
        const wells = {};
        const seenKeys = {};
        lasWells.forEach((w, i) => {
          // Homónimos (mismo nombre y archivo cargados dos veces) no se
          // pisan: la segunda copia lleva sufijo de orden en la clave.
          const baseKey = (w.indexIsTime ? 'time' : 'depth') + '|' + wellDisplayName(w, i) + '|' + (w.fileName || '');
          const occurrence = (seenKeys[baseKey] || 0) + 1;
          seenKeys[baseKey] = occurrence;
          const key = occurrence > 1 ? baseKey + '|' + occurrence : baseKey;
          const curves = {};
          w.curves.filter((c) => c !== w.depth).forEach((c) => {
            const st = w.curveStyles[c.mnem] || {};
            curves[c.mnem] = { last: lastFiniteValue(w, c), unit: st.customUnit || c.unit || '' };
          });
          wells[key] = {
            label: wellDisplayName(w, i) + (occurrence > 1 ? ' (copia ' + occurrence + ')' : '') +
              ' (' + (w.indexIsTime ? 'Tiempo' : 'Profundidad') + ')',
            rows: w.depth.data.length, fullMin: w.fullMin, fullMax: w.fullMax,
            indexIsTime: !!w.indexIsTime, curves,
          };
        });
        return { at: new Date().toISOString(), wells };
      }
      let reviewMarkCache = { key: null, raw: null, value: null };
      function loadReviewMark() {
        const key = reviewKey();
        if (!key) return null;
        try {
          const rawText = localStorage.getItem(key);
          if (reviewMarkCache.key === key && reviewMarkCache.raw === rawText) {
            return reviewMarkCache.value;
          }
          const raw = JSON.parse(rawText || 'null');
          const value = raw && raw.at && raw.wells ? raw : null;
          reviewMarkCache = { key, raw: rawText, value };
          return value;
        } catch (_) { return null; }
      }
      let lastExcursionExport = null; // {domain, rows, lines, range, state}
      function renderThresholdPanel() {
        const domain = el('lasThresholdDomain').value;
        const scope = el('lasThresholdScope').value;
        const state = exportDomainState(domain);
        const list = el('lasThresholdList');
        const msg = el('lasThresholdMsg');
        // Duración mínima de excursión de este dominio (persistida).
        const minInput = el('lasExcursionMin');
        if (minInput && document.activeElement !== minInput) {
          minInput.value = domain === 'time' ? userPrefs.excursionMinTimeMin : userPrefs.excursionMinDepthM;
        }
        if (el('lasExcursionMinUnit')) el('lasExcursionMinUnit').textContent = domain === 'time' ? 'min' : 'm';
        lastExcursionExport = null;
        // Qué cambió desde la última revisión (marca local por usuario).
        const mark = loadReviewMark();
        const reviewBox = el('lasReviewBox');
        if (mark) {
          const changes = U.reviewChanges(mark, buildReviewSnapshot());
          reviewBox.innerHTML = '<div class="pxv-j-4">Qué cambió desde tu última revisión (' +
            escapeHTML(new Date(mark.at).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' })) + ')</div>' +
            (changes.length
              ? '<ul>' + changes.slice(0, 30).map((l) => '<li>' + escapeHTML(l) + '</li>').join('') + '</ul>' +
                (changes.length > 30 ? '<p class="pxv-help-note">… y ' + (changes.length - 30) + ' cambio(s) más.</p>' : '')
              : '<p class="pxv-help-note">Sin cambios en filas, rango ni últimos valores desde la marca.</p>');
        } else {
          reviewBox.innerHTML = '<div class="pxv-j-4">Qué cambió desde tu última revisión</div>' +
            '<p class="pxv-help-note">Aún no hay marca de revisión en este navegador para tu usuario. Pulsa «Marcar revisión ahora» y al volver verás aquí filas/rango nuevos y cambios de último valor.</p>';
        }
        if (!state) { list.innerHTML = ''; msg.textContent = 'Ese dominio no está activo.'; return; }
        const hasSelection = Boolean(state.selection && state.selection.start !== state.selection.end);
        if (scope === 'selection' && !hasSelection) {
          list.innerHTML = '';
          msg.textContent = 'No hay selección medida en ese dominio: arrastra sobre una pista o elige rango visible.';
          return;
        }
        msg.textContent = '';
        const range = rangeForExport(state, scope === 'selection' ? 'selection' : 'visible');
        const at = (v) => state.indexIsTime ? U.formatDateTime(v) : U.fmtNum(v, 1) + ' m';
        const withThreshold = visibleEntries(state, domain).filter((r) => {
          const thr = U.sanitizeThresholds(r.style);
          return thr.thresholdMin != null || thr.thresholdMax != null;
        });
        if (!withThreshold.length) {
          list.innerHTML = '<p class="pxv-help-note">Ninguna curva visible tiene umbral en este dominio. Pon umbral mín/máx en la configuración de pista (engrane) y vuelve aquí. El umbral es referencia visual, no alarma certificada.</p>';
          return;
        }
        const excursionData = excursionsForEntries(state, domain, range);
        lastExcursionExport = { domain, rows: excursionData.rows,
          lines: excursionData.lines, range, state, note: excursionData.note,
          truncated: excursionData.truncated };
        list.innerHTML = withThreshold.map((r, ri) => {
          const thr = U.sanitizeThresholds(r.style);
          const opts = { rangeTop: range.top, rangeBottom: range.bottom,
            thresholdMin: thr.thresholdMin, thresholdMax: thr.thresholdMax,
            multiplier: r.style.multiplier || 1, offset: r.style.offset || 0,
            alignOffset: alignOffsetOf(r), limit: 100 };
          const crossings = U.thresholdCrossings(r.indexData, r.curve.data, opts);
          const extremes = U.extremesInRange(r.indexData, r.curve.data, opts);
          const exc = excursionData.byKey[r.key] || U.thresholdExcursions(r.indexData, r.curve.data,
            Object.assign({}, opts, { minDuration: excursionMinDuration(domain) }));
          const unit = r.style.customUnit || r.curve.unit || '';
          const thrTxt = [thr.thresholdMin != null ? 'mín ' + U.fmtNum(thr.thresholdMin) : '',
            thr.thresholdMax != null ? 'máx ' + U.fmtNum(thr.thresholdMax) : ''].filter(Boolean).join(' · ');
          return '<div class="las-threshold-curve"><div class="las-threshold-head"><b>' + escapeHTML(r.label) +
            (unit ? ' (' + escapeHTML(unit) + ')' : '') + '</b><span>Umbral ' + escapeHTML(thrTxt) +
            (alignOffsetOf(r) ? ' · ' + escapeHTML(alignNote(r, state)) : '') + '</span></div>' +
            '<div class="pxv-help-note"><b>' + exc.filteredTotal + ' excursión(es)</b>' +
            (exc.minDuration ? ' de al menos ' + U.formatIndexDuration(exc.minDuration, state.indexIsTime) : '') +
            ' · tiempo total fuera <b>' + U.formatIndexDuration(exc.filteredDuration, state.indexIsTime) + '</b>' +
            (exc.total !== exc.filteredTotal
              ? ' (' + exc.total + ' sin filtro, ' + U.formatIndexDuration(exc.totalDuration, state.indexIsTime) + ' en total)'
              : '') +
            ' · ' + (crossings.total || crossings.length) + ' cruce(s); tras un hueco de datos no se inventa el cruce ni se prolonga el episodio.</div>' +
            (exc.episodes.length
              ? '<ul class="las-excursion-list">' + exc.episodes.slice(0, 20).map((e) =>
                  '<li><button type="button" class="las-crossing-btn" data-thr-go="' + e.start + '">' +
                  escapeHTML(at(e.start)) + '–' + escapeHTML(at(e.end)) + '</button> ' +
                  (e.side === 'alto' ? 'sobre el máximo' : 'bajo el mínimo') + ' · ' +
                  U.formatIndexDuration(e.duration, state.indexIsTime) +
                  ' · máx desvío ' + U.fmtNum(e.maxDeviation) + (unit ? ' ' + escapeHTML(unit) : '') +
                  ' (extremo ' + U.fmtNum(e.extreme) + (unit ? ' ' + escapeHTML(unit) : '') +
                  ' en ' + escapeHTML(at(e.extremeAt)) + ')' +
                  (U.excursionFlagsText(e) ? ' · ' + escapeHTML(U.excursionFlagsText(e)) : '') + '</li>').join('') + '</ul>' +
                (exc.filteredTotal > 20 ? '<p class="pxv-help-note">… y ' + (exc.filteredTotal - 20) + ' excursión(es) más en el rango (total ' + exc.filteredTotal + ').</p>' : '')
              : '<p class="pxv-help-note">Sin excursiones' + (exc.minDuration ? ' de esa duración mínima' : '') + ' en el rango elegido.</p>') +
            '<div class="las-threshold-actions">' +
            (crossings.length ? '<button type="button" class="las-demo-btn" data-thr-go="' + crossings[0].x + '">Ir al primer cruce (' + escapeHTML(at(crossings[0].x)) + ')</button>' : '') +
            (extremes.n ? '<button type="button" class="las-demo-btn" data-thr-go="' + extremes.maxAt + '">Ir al máximo ' + U.fmtNum(extremes.max) + ' (' + escapeHTML(at(extremes.maxAt)) + ')</button>' +
              '<button type="button" class="las-demo-btn" data-thr-go="' + extremes.minAt + '">Ir al mínimo ' + U.fmtNum(extremes.min) + ' (' + escapeHTML(at(extremes.minAt)) + ')</button>' : '') +
            '</div>' +
            (crossings.length
              ? '<details><summary class="pxv-help-note">Ver cruces (' + (crossings.total || crossings.length) + ')</summary>' +
                '<ul class="las-crossing-list">' + crossings.slice(0, 20).map((c) =>
                  '<li><button type="button" class="las-crossing-btn" data-thr-go="' + c.x + '">' +
                  escapeHTML(at(c.x)) + '</button> ' + escapeHTML(c.direction) + ' (' + U.fmtNum(c.level) +
                  (unit ? ' ' + escapeHTML(unit) : '') + '): ' + U.fmtNum(c.from) + ' → ' + U.fmtNum(c.to) + '</li>').join('') + '</ul>' +
                ((crossings.total || crossings.length) > 20 ? '<p class="pxv-help-note">… y ' + ((crossings.total || crossings.length) - 20) + ' cruce(s) más en el rango (total ' + (crossings.total || crossings.length) + ').</p>' : '') + '</details>'
              : '<p class="pxv-help-note">Sin cruces en el rango elegido.</p>') +
            '</div>';
        }).join('');
        list.querySelectorAll('[data-thr-go]').forEach((btn) => btn.addEventListener('click', () => {
          closeModal('lasThresholdModal');
          goToIndexValue(domain, Number(btn.dataset.thrGo));
        }));
      }
      if (el('lasThresholdBtn')) el('lasThresholdBtn').addEventListener('click', () => {
        if (!stateDepth && !stateTime) { showNotice('Carga datos primero para ver cruces y excursiones de umbral.'); return; }
        const sel = el('lasThresholdDomain');
        sel.querySelector('option[value="depth"]').disabled = !stateDepth;
        sel.querySelector('option[value="time"]').disabled = !stateTime;
        sel.value = preferredDomain();
        const st = exportDomainState(sel.value);
        el('lasThresholdScope').value = st && st.selection && st.selection.start !== st.selection.end ? 'selection' : 'visible';
        renderThresholdPanel();
        openModal('lasThresholdModal');
      });
      ['lasThresholdDomain', 'lasThresholdScope'].forEach((id) => {
        if (el(id)) el(id).addEventListener('change', renderThresholdPanel);
      });
      if (el('lasExcursionMin')) el('lasExcursionMin').addEventListener('change', (e) => {
        const domain = el('lasThresholdDomain').value;
        const value = Number(e.target.value);
        if (!isFinite(value) || value < 0) {
          el('lasThresholdMsg').textContent = 'Duración mínima inválida: usa 0 o un número positivo.';
          e.target.value = domain === 'time' ? userPrefs.excursionMinTimeMin : userPrefs.excursionMinDepthM;
          return;
        }
        if (domain === 'time') userPrefs.excursionMinTimeMin = Math.min(value, 10080);
        else userPrefs.excursionMinDepthM = Math.min(value, 100000);
        saveUserPrefs();
        renderThresholdPanel();
      });
      if (el('lasExcursionsCopyBtn')) el('lasExcursionsCopyBtn').addEventListener('click', async () => {
        renderThresholdPanel();
        const data = lastExcursionExport;
        if (!data || !data.lines.length) {
          el('lasThresholdMsg').textContent = 'No hay excursiones que copiar en este dominio y rango.';
          return;
        }
        const at = (v) => data.state.indexIsTime ? U.formatDateTime(v) : U.fmtNum(v, 1) + ' m';
        const text = ['PERSEUS — Excursiones de umbral',
          'Pozo: ' + wellDisplayName(data.state, data.domain === 'time' ? activeTimeIdx : activeDepthIdx) +
            ' · ' + (data.state.indexIsTime ? 'Tiempo' : 'Profundidad') +
            ' · Rango: ' + at(data.range.top) + ' a ' + at(data.range.bottom) +
            ' (' + data.note + ')',
          ''].concat(data.lines.map((l) => '- ' + l)).join('\n');
        try {
          await navigator.clipboard.writeText(text);
          el('lasThresholdMsg').textContent = 'Excursiones copiadas para pegar en el reporte o chat.';
        } catch (_) {
          el('lasThresholdMsg').textContent = 'El navegador no dejó copiar solo; usa «CSV excursiones» o el paquete de turno.';
        }
      });
      if (el('lasExcursionsCsvBtn')) el('lasExcursionsCsvBtn').addEventListener('click', () => {
        renderThresholdPanel();
        const data = lastExcursionExport;
        if (!data || !data.rows.length) {
          el('lasThresholdMsg').textContent = 'No hay excursiones que exportar en este dominio y rango.';
          return;
        }
        const csv = U.excursionsCsv(data.rows, data.state.indexIsTime);
        downloadBlob(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' }),
          U.safeFilename(wellDisplayName(data.state, 0) + '-' + data.domain + '-excursiones', 'perseus-excursiones') + '.csv');
        el('lasThresholdMsg').textContent = 'CSV de excursiones descargado (' + data.rows.length + ' episodio(s)' +
          (data.truncated ? '; alguna curva superó 100 episodios y el CSV trae los primeros 100 por curva' : '') + ').';
      });
      if (el('lasReviewMarkBtn')) el('lasReviewMarkBtn').addEventListener('click', () => {
        const key = reviewKey();
        if (!key) { showNotice('Espera a que cargue tu sesión para marcar la revisión.'); return; }
        try {
          localStorage.setItem(key, JSON.stringify(buildReviewSnapshot()));
          showNotice('Revisión marcada: al volver, «Cruces y excursiones de umbral» mostrará qué cambió y tendrás el atajo «Desde mi revisión».');
          wellStripSignature = '';
          renderWellStrip();
          renderThresholdPanel();
        } catch (_) {
          showNotice('No se pudo guardar la marca de revisión en este navegador.');
        }
      });


      // Anotaciones de evento (personales, en autoguardado por usuario).
      function openAnnotation(domain, val, mnem, trackIndex, existing) {
        const state = exportDomainState(domain);
        if (!state) { showNotice('Carga datos primero para anotar.'); return; }
        annotationDraft = existing
          ? { domain, val: existing.val, mnem: existing.mnem || mnem || '', trackIndex, id: existing.id, wellIdx: existing.wellIdx }
          : { domain, val, mnem: mnem || '', trackIndex: trackIndex == null ? -1 : trackIndex, id: null,
              wellIdx: domain === 'time' ? activeTimeIdx : activeDepthIdx };
        el('lasAnnotationTitle').textContent = existing ? 'Editar anotación' : 'Anotar evento';
        el('lasAnnotationWhere').textContent = (domain === 'time' ? 'Tiempo: ' + U.formatDateTime(val) : 'Profundidad: ' + U.fmtNum(val, 2) + ' m') +
          (annotationDraft.mnem ? ' · Curva: ' + annotationDraft.mnem : '') + ' · Pozo: ' + wellDisplayName(state, annotationDraft.wellIdx);
        el('lasAnnotationCategory').value = existing ? existing.category : 'Evento';
        el('lasAnnotationText').value = existing ? existing.text : '';
        el('lasAnnotationMsg').textContent = '';
        openModal('lasAnnotationModal');
        el('lasAnnotationText').focus();
      }
      if (el('lasAnnotationForm')) el('lasAnnotationForm').addEventListener('submit', (e) => {
        e.preventDefault();
        if (!annotationDraft) return;
        const text = el('lasAnnotationText').value.trim();
        if (!text) { el('lasAnnotationMsg').textContent = 'Escribe la nota del evento.'; return; }
        const well = lasWells[annotationDraft.wellIdx] || exportDomainState(annotationDraft.domain);
        if (!well) return;
        if (!annotationDraft.id && U.sanitizeAnnotations(well.annotations || []).length >= 500) {
          el('lasAnnotationMsg').textContent = 'Este pozo ya tiene 500 anotaciones (el máximo). Borra una en Eventos antes de añadir otra; esta NO se guardó.';
          return;
        }
        pushUndo(annotationDraft.id ? 'editar anotación' : 'anotar evento');
        if (!Array.isArray(well.annotations)) well.annotations = [];
        const category = el('lasAnnotationCategory').value;
        if (annotationDraft.id) {
          const a = well.annotations.find((x) => x.id === annotationDraft.id);
          if (a) { a.text = text; a.category = category; }
        } else {
          const ann = {
            id: 'ev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
            val: annotationDraft.val, domain: annotationDraft.domain, mnem: annotationDraft.mnem,
            category, text, createdAt: new Date().toISOString(),
            wellName: wellDisplayName(well, annotationDraft.wellIdx),
          };
          well.annotations = U.sanitizeAnnotations(well.annotations.concat([ann]));
          if (!well.annotations.some((a) => a.id === ann.id)) {
            showNotice('La anotación NO se guardó: se alcanzó el máximo de 500 por pozo.');
            annotationDraft = null;
            closeModal('lasAnnotationModal');
            return;
          }
          if (ann.mnem) {
            if (!Array.isArray(well.markers)) well.markers = [];
            well.markers.push({ val: ann.val, mnem: ann.mnem, color: validColor(well.colors[ann.mnem]), trackIndex: annotationDraft.trackIndex, annotationId: ann.id });
          }
        }
        annotationDraft = null;
        closeModal('lasAnnotationModal');
        updateEventsCount();
        updateCanvases(well.indexIsTime ? 'time' : 'depth');
        scheduleWorkspaceSave();
        showNotice('Anotación guardada en tu autoguardado.');
      });
      function renderEventsList() {
        const list = el('lasEventsList');
        const events = allAnnotations();
        if (!events.length) {
          list.innerHTML = '<p class="pxv-help-note">Aún no hay anotaciones. Clic derecho sobre una curva o botón «Anotar evento» para crear la primera.</p>';
          return;
        }
        list.innerHTML = events.map((a) => {
          const where = a.domain === 'time' ? U.formatDateTime(a.val) : U.fmtNum(a.val, 2) + ' m';
          return '<div class="las-event-row"><div class="las-event-main">' +
            '<div class="las-event-meta">' + escapeHTML(where) + ' · ' + escapeHTML(a.category) +
            (a.mnem ? ' · ' + escapeHTML(a.mnem) : '') + ' · ' + escapeHTML(a.wellName || '') + '</div>' +
            '<div class="las-event-text">' + escapeHTML(a.text) + '</div></div>' +
            '<div class="las-event-actions">' +
            '<button type="button" class="las-demo-btn" data-event-goto="' + escapeHTML(a.id) + '" data-well="' + a.wellIdx + '">Ir</button>' +
            '<button type="button" class="las-demo-btn" data-event-edit="' + escapeHTML(a.id) + '" data-well="' + a.wellIdx + '">Editar</button>' +
            '<button type="button" class="las-demo-btn" data-event-del="' + escapeHTML(a.id) + '" data-well="' + a.wellIdx + '">Borrar</button>' +
            '</div></div>';
        }).join('');
      }
      if (el('lasEventsBtn')) el('lasEventsBtn').addEventListener('click', () => { renderEventsList(); openModal('lasEventsModal'); });
      if (el('lasEventsList')) el('lasEventsList').addEventListener('click', (e) => {
        const gotoBtn = e.target.closest('[data-event-goto]');
        const editBtn = e.target.closest('[data-event-edit]');
        const delBtn = e.target.closest('[data-event-del]');
        const btn = gotoBtn || editBtn || delBtn;
        if (!btn) return;
        const wellIdx = Number(btn.dataset.well);
        const well = lasWells[wellIdx];
        if (!well) return;
        const id = btn.dataset.eventGoto || btn.dataset.eventEdit || btn.dataset.eventDel;
        const ann = (well.annotations || []).find((a) => a.id === id);
        if (!ann) return;
        if (delBtn) {
          if (!confirm('¿Borrar esta anotación?')) return;
          pushUndo('borrar anotación');
          well.annotations = well.annotations.filter((a) => a.id !== id);
          // Borrar la anotación borra también su marca en la gráfica
          // (por id; en marcas viejas sin id, la que coincide en
          // valor y curva).
          if (Array.isArray(well.markers)) {
            let legacyRemoved = false;
            well.markers = well.markers.filter((m) => {
              if (m.annotationId) return m.annotationId !== id;
              if (!legacyRemoved && m.val === ann.val && m.mnem === ann.mnem) { legacyRemoved = true; return false; }
              return true;
            });
          }
          renderEventsList(); updateEventsCount(); scheduleWorkspaceSave();
          updateCanvases(well.indexIsTime ? 'time' : 'depth');
          return;
        }
        if (editBtn) {
          closeModal('lasEventsModal');
          openAnnotation(ann.domain, ann.val, ann.mnem, -1, Object.assign({}, ann, { wellIdx }));
          return;
        }
        // Ir al evento: activar pozo y centrar el rango en él.
        closeModal('lasEventsModal');
        switchWell(wellIdx);
        const span = well.rangeBottom - well.rangeTop;
        well.rangeTop = Math.max(well.fullMin, ann.val - span / 2);
        well.rangeBottom = well.rangeTop + span;
        if (well.rangeBottom > well.fullMax) { well.rangeBottom = well.fullMax; well.rangeTop = well.rangeBottom - span; }
        const domain = well.indexIsTime ? 'time' : 'depth';
        const tInput = el(domain === 'depth' ? 'lasTopInputDepth' : 'lasTopInputTime');
        const bInput = el(domain === 'depth' ? 'lasBottomInputDepth' : 'lasBottomInputTime');
        if (tInput) tInput.value = indexInputValue(well.rangeTop, well);
        if (bInput) bInput.value = indexInputValue(well.rangeBottom, well);
        updateCanvases(domain);
      });
      if (el('lasEventsExportBtn')) el('lasEventsExportBtn').addEventListener('click', () => {
        const events = allAnnotations();
        if (!events.length) { showNotice('No hay anotaciones para exportar.'); return; }
        const anyTime = events.some((a) => a.domain === 'time');
        downloadBlob(new Blob(['\ufeff' + U.annotationsCsv(events, anyTime)], { type: 'text/csv;charset=utf-8;' }), 'perseus-eventos.csv');
        showNotice('Eventos exportados: ' + events.length + '.');
      });
      if (el('lasAnnotateBtn')) el('lasAnnotateBtn').addEventListener('click', () => {
        const domain = preferredDomain();
        const state = exportDomainState(domain);
        if (!state) { showNotice('Carga datos primero para anotar.'); return; }
        const val = state.selection ? Math.min(state.selection.start, state.selection.end)
          : (lastCursorVal[domain] != null ? lastCursorVal[domain] : state.rangeBottom);
        const mnems = visibleMnems(state);
        openAnnotation(domain, val, mnems[0] || '', 0, null);
      });

      // Zoom con botones, teclado, pantalla completa y pinch táctil.
      function zoomDomain(domain, factor, centerVal) {
        const state = exportDomainState(domain);
        if (!state || !state.depth) return;
        const span = state.rangeBottom - state.rangeTop;
        const fullSpan = state.fullMax - state.fullMin;
        const minSpan = state.indexIsTime ? 100 : 0.0001;
        const newSpan = Math.max(minSpan, Math.min(fullSpan, span * factor));
        const center = centerVal != null ? centerVal : (state.rangeTop + span / 2);
        const ratio = span > 0 ? (center - state.rangeTop) / span : 0.5;
        let top = center - ratio * newSpan;
        let bottom = top + newSpan;
        if (top < state.fullMin) { top = state.fullMin; bottom = top + newSpan; }
        if (bottom > state.fullMax) { bottom = state.fullMax; top = bottom - newSpan; }
        state.rangeTop = top; state.rangeBottom = bottom;
        const tInput = el(domain === 'depth' ? 'lasTopInputDepth' : 'lasTopInputTime');
        const bInput = el(domain === 'depth' ? 'lasBottomInputDepth' : 'lasBottomInputTime');
        if (tInput) tInput.value = indexInputValue(top, state);
        if (bInput) bInput.value = indexInputValue(bottom, state);
        updateCanvases(domain); updateFooterStatus();
      }
      function zoomActive(factor) {
        if (!stateDepth && !stateTime) { showNotice('Carga datos primero para hacer zoom.'); return; }
        zoomDomain(preferredDomain(), factor);
      }
      if (el('lasZoomInBtn')) el('lasZoomInBtn').addEventListener('click', () => zoomActive(1 / 1.4));
      if (el('lasZoomOutBtn')) el('lasZoomOutBtn').addEventListener('click', () => zoomActive(1.4));
      if (el('lasZoomResetBtn')) el('lasZoomResetBtn').addEventListener('click', () => {
        if (!stateDepth && !stateTime) { showNotice('Carga datos primero.'); return; }
        resetRange(preferredDomain());
      });
      if (el('lasZoomSelectionBtn')) el('lasZoomSelectionBtn').addEventListener('click', () => {
        const domain = preferredDomain();
        const state = exportDomainState(domain);
        if (state && state.selection && state.selection.start !== state.selection.end) {
          state.rangeTop = Math.min(state.selection.start, state.selection.end);
          state.rangeBottom = Math.max(state.selection.start, state.selection.end);
          updateCanvases(domain);
        } else {
          showNotice('Primero mide un tramo arrastrando sobre una pista del dominio activo.');
        }
        updateFooterStatus();
      });
      if (el('lasFullscreenBtn')) el('lasFullscreenBtn').addEventListener('click', toggleFullscreen);
      function toggleFullscreen() {
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => showNotice('Pantalla completa no disponible en este navegador.'));
      }
      if (el('lasMeasureBtn')) el('lasMeasureBtn').addEventListener('click', () => {
        measureMode = !measureMode;
        document.body.classList.toggle('measure-mode', measureMode);
        el('lasMeasureBtn').setAttribute('aria-pressed', String(measureMode));
        el('lasMeasureBtn').classList.toggle('las-measure-active', measureMode);
        showNotice(measureMode ? 'Modo medir: arrastra sobre una pista para ver estadísticas del tramo.' : 'Modo medir desactivado.');
      });
      document.addEventListener('keydown', (e) => {
        const t = e.target;
        const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
        if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
        if (document.querySelector('.las-modal-overlay[style*="flex"]')) return;
        if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomActive(1 / 1.4); }
        else if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomActive(1.4); }
        else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); toggleFullscreen(); }
        else if (e.key === 'm' || e.key === 'M') { const b = el('lasMeasureBtn'); if (b) b.click(); }
      });
      // Pinch táctil: dos punteros sobre el panel ajustan el rango.
      ['depth', 'time'].forEach((domain) => {
        const inner = el(domain === 'depth' ? 'lasInnerDepth' : 'lasInnerTime');
        if (!inner) return;
        const pointers = new Map();
        let pinchStart = null;
        inner.addEventListener('pointerdown', (e) => { pointers.set(e.pointerId, { x: e.clientX, y: e.clientY }); });
        inner.addEventListener('pointermove', (e) => {
          if (!pointers.has(e.pointerId)) return;
          pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
          if (pointers.size !== 2) return;
          const pts = Array.from(pointers.values());
          const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
          const state = exportDomainState(domain);
          if (!state) return;
          if (!pinchStart) {
            pinchStart = { dist, span: state.rangeBottom - state.rangeTop, top: state.rangeTop };
            isSelectingArea = false; state.selection = null;
            return;
          }
          if (dist > 10 && pinchStart.dist > 10) {
            const factor = pinchStart.dist / dist;
            const center = pinchStart.top + pinchStart.span / 2;
            const newSpan = Math.max(state.indexIsTime ? 100 : 0.0001,
              Math.min(state.fullMax - state.fullMin, pinchStart.span * factor));
            state.rangeTop = Math.max(state.fullMin, center - newSpan / 2);
            state.rangeBottom = Math.min(state.fullMax, state.rangeTop + newSpan);
            state.rangeTop = state.rangeBottom - newSpan;
            updateCanvases(domain);
          }
        });
        const endPointer = (e) => { pointers.delete(e.pointerId); if (pointers.size < 2) pinchStart = null; };
        inner.addEventListener('pointerup', endPointer);
        inner.addEventListener('pointercancel', endPointer);
      });

      // PLANTILLAS: servidor (personales/equipo) + locales (Fase D)
      function templateValue(ref) {
        if (!ref) return '';
        if (ref.kind === 'shared') return 'shared_' + ref.id;
        if (ref.kind === 'personal') return 'server_' + ref.id;
        if (ref.kind === 'local') return 'custom_' + ref.name;
        return ref.name || '';
      }
      function findServerTemplate(kind, id) {
        const list = kind === 'shared' ? serverTemplates.shared : serverTemplates.personal;
        return list.find((t) => t.id === id) || null;
      }
      function renderTemplateOptions() {
        if (!templateSelect) return;
        const keep = templateSelect.value;
        templateSelect.querySelectorAll('optgroup:not(#lasOptgroupDefault)').forEach((g) => g.remove());
        const addGroup = (label, items, prefix, mark) => {
          if (!items.length) return;
          const group = document.createElement('optgroup'); group.label = label;
          items.forEach((t) => {
            const opt = document.createElement('option');
            opt.value = prefix + (t.id != null ? t.id : t.name);
            opt.textContent = mark + ' ' + t.name + ' (' + (t.domain === 'time' ? 'Tiempo' : 'Profundidad') + ')';
            group.appendChild(opt);
          });
          templateSelect.appendChild(group);
        };
        addGroup('Equipo (compartidas)', serverTemplates.shared, 'shared_', '👥');
        addGroup('Mis plantillas (servidor)', serverTemplates.personal, 'server_', '☁');
        const locals = Object.keys(customTemplates).sort().map((name) => ({ name, domain: customTemplates[name].domain }));
        addGroup('Este navegador (locales)', locals, 'custom_', '★');
        if (keep && Array.from(templateSelect.options).some((o) => o.value === keep)) templateSelect.value = keep;
        const src = el('lasTemplateSource');
        if (src) src.textContent = serverTemplatesLoaded
          ? serverTemplates.shared.length + ' de equipo · ' + serverTemplates.personal.length + ' tuyas · ' + locals.length + ' locales'
          : 'Sin conexión con el servidor: solo locales';
        const sharedOpt = el('lasSaveTemplateSharedOpt');
        if (sharedOpt) sharedOpt.disabled = currentUserRole !== 'admin';
        renderHabitualLabel();
      }
      function renderHabitualLabel() {
        const label = el('lasHabitualLabel');
        const toggle = el('lasAutoTemplateToggle');
        if (toggle) toggle.checked = Boolean(templatePrefs.autoApplyTemplate);
        if (!label) return;
        label.textContent = templatePrefs.habitualName
          ? 'Habitual: ' + templatePrefs.habitualName + (templatePrefs.autoApplyTemplate ? ' (se aplica al cargar)' : '')
          : 'Sin plantilla habitual';
      }
      async function apiJson(url, options) {
        const res = await fetch(url, Object.assign({ headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' } }, options || {}));
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error((data && data.error) || 'El servidor no respondió.');
        return data;
      }
      async function loadServerTemplates() {
        try {
          const data = await apiJson('/api/templates');
          serverTemplates = { personal: data.personal || [], shared: data.shared || [] };
          serverTemplatesLoaded = true;
        } catch (_) {
          serverTemplatesLoaded = false;
        }
        renderTemplateOptions();
      }
      async function loadTemplatePrefs() {
        try {
          const data = await apiJson('/api/prefs');
          if (data.prefs) templatePrefs = data.prefs;
        } catch (_) { /* preferencias locales por defecto: no aplicar sola */ }
        renderHabitualLabel();
      }
      async function saveTemplatePrefs() {
        try { await apiJson('/api/prefs', { method: 'PUT', body: JSON.stringify(templatePrefs) }); }
        catch (_) { showNotice('No se pudo guardar la preferencia de plantilla habitual en el servidor.'); }
        renderHabitualLabel();
      }
      let recentsExpanded = false;
      function renderRecents(recents) {
        const list = el('lasRecentsList');
        if (!list) return;
        list.innerHTML = '';
        const count = el('lasRecentsCount');
        if (count) count.textContent = recents && recents.length ? recents.length + ' archivo' + (recents.length === 1 ? '' : 's') : '';
        if (!recents || !recents.length) {
          list.innerHTML = '<div class="las-recents-empty">Aún no hay archivos recientes en tu cuenta.</div>';
          return;
        }
        const visible = recentsExpanded ? recents.slice() : recents.slice(0, 3);
        visible.forEach((r) => {
          const btn = document.createElement('button');
          btn.type = 'button'; btn.className = 'las-recent-item';
          btn.title = 'Volver a cargar ' + (r.file_name || 'este archivo');
          const when = r.last_opened_at ? new Date(r.last_opened_at).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' }) : '';
          const title = r.well_name || r.file_name || 'Archivo';
          const parts = [];
          if (r.file_name && r.file_name !== title) parts.push(r.file_name);
          parts.push(r.domain === 'time' ? 'Tiempo' : 'Profundidad');
          if (r.curve_count) parts.push(r.curve_count + ' curvas');
          if (when) parts.push(when);
          btn.innerHTML = '<span>' + escapeHTML(title) + '</span><small>' + escapeHTML(parts.join(' · ')) + '</small>';
          btn.addEventListener('click', () => {
            const loadedIdx = lasWells.findIndex((w, i) => (r.file_name && w.fileName === r.file_name)
              || (r.well_name && wellDisplayName(w, i) === r.well_name && !!w.indexIsTime === (r.domain === 'time')));
            if (loadedIdx >= 0) {
              switchWell(loadedIdx);
              showNotice('Pozo ya cargado: ' + wellDisplayName(lasWells[loadedIdx], loadedIdx) + '.');
              return;
            }
            showNotice('Vuelve a elegir «' + r.file_name + '» para cargarlo; el navegador no puede abrirlo solo.');
            if (fileInput) fileInput.click();
          });
          list.appendChild(btn);
        });
        if (recents.length > 3) {
          const more = document.createElement('button');
          more.type = 'button'; more.className = 'las-recents-more';
          more.textContent = recentsExpanded ? 'Ver menos' : 'Ver más (' + (recents.length - 3) + ')';
          more.addEventListener('click', () => { recentsExpanded = !recentsExpanded; renderRecents(recents); });
          list.appendChild(more);
        }
      }
      async function loadRecents() {
        try { const data = await apiJson('/api/recents'); renderRecents(data.recents || []); }
        catch (_) { /* recientes solo en servidor; sin red no se interrumpe */ }
      }
      function recordRecentFile(fileName, parsed) {
        if (!currentUsername) return;
        const wellName = (parsed.wellInfo && parsed.wellInfo.WELL) || fileName;
        apiJson('/api/recents', { method: 'POST', body: JSON.stringify({
          fileName, wellName, domain: parsed.indexIsTime ? 'time' : 'depth',
          curveCount: (parsed.curves || []).length,
        }) }).then(loadRecents).catch(() => { /* metadatos: best-effort */ });
      }
      renderTemplateOptions();

      // Exportar plantillas a JSON descargable (locales + personales)
      if (el('lasExportTemplateBtn')) el('lasExportTemplateBtn').addEventListener('click', () => {
          const sources = Object.keys(customTemplates).map((name) => ({ name, data: customTemplates[name], origin: 'local' }))
            .concat(serverTemplates.personal.filter((t) => t.data).map((t) => ({ name: t.name, data: t.data, origin: 'servidor' })));
          const all = U.exportTemplateEntries(sources);
          const names = Object.keys(all);
          if (!names.length) { showNotice('No hay plantillas personalizadas para exportar.'); return; }
          const payload = JSON.stringify({ app: 'perseus', version: 1, templates: sanitizeTemplates(all) }, null, 2);
          const blob = new Blob([payload], { type: 'application/json' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = 'perseus-plantillas.json';
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(a.href), 1000);
          showNotice('Plantillas exportadas: ' + names.length + '.');
      });

      // Importar plantillas desde JSON a locales, validando forma y valores
      if (el('lasImportTemplateBtn') && el('lasImportTemplateInput')) {
          el('lasImportTemplateBtn').addEventListener('click', () => el('lasImportTemplateInput').click());
          el('lasImportTemplateInput').addEventListener('change', async (e) => {
              const file = e.target.files && e.target.files[0];
              e.target.value = '';
              if (!file) return;
              if (file.size > 1024 * 1024) { showNotice('El archivo de plantillas supera 1 MB; no se importó.'); return; }
              try {
                  const parsed = JSON.parse(await file.text());
                  const incoming = sanitizeTemplates(parsed && parsed.templates ? parsed.templates : parsed);
                  const names = Object.keys(incoming);
                  if (!names.length) { showNotice('El archivo no trae plantillas válidas.'); return; }
                  if (names.length > 100) { showNotice('El archivo trae más de 100 plantillas; no se importó.'); return; }
                  let added = 0;
                  names.forEach(name => {
                      let finalName = name;
                      let i = 2;
                      while (customTemplates[finalName]) { finalName = name + ' (' + i + ')'; i++; }
                      customTemplates[finalName] = incoming[name];
                      added++;
                  });
                  if (saveCustomTemplates()) {
                      renderTemplateOptions();
                      showNotice('Plantillas importadas a este navegador: ' + added + '. Usa «Subir locales» para guardarlas en tu cuenta.');
                  }
              } catch (_) {
                  showNotice('No se pudo importar: el archivo no es un JSON de plantillas válido.');
              }
          });
      }
      if (el('lasUploadLocalTemplatesBtn')) el('lasUploadLocalTemplatesBtn').addEventListener('click', async () => {
          const names = Object.keys(customTemplates);
          if (!names.length) { showNotice('No hay plantillas locales para subir.'); return; }
          if (!confirm('Subir ' + names.length + ' plantilla(s) local(es) a tu cuenta en el servidor? Si ya existe una tuya con el mismo nombre y dominio, se actualiza. Las locales se conservan.')) return;
          let ok = 0; let fail = 0;
          for (const name of names) {
            try {
              await apiJson('/api/templates', { method: 'POST', body: JSON.stringify({ name, data: customTemplates[name], shared: false }) });
              ok++;
            } catch (_) { fail++; }
          }
          await loadServerTemplates();
          showNotice('Plantillas subidas a tu cuenta: ' + ok + (fail ? '; fallaron ' + fail : '') + '.');
      });
      if (el('lasCopyTemplateBtn')) el('lasCopyTemplateBtn').addEventListener('click', async () => {
          const val = templateSelect ? templateSelect.value : '';
          if (!val.startsWith('shared_')) { showNotice('Selecciona primero una plantilla de equipo para copiarla a personal.'); return; }
          try {
            const data = await apiJson('/api/templates/' + val.slice(7) + '/copy', { method: 'POST', body: '{}' });
            await loadServerTemplates();
            if (data.template) {
              // La referencia sigue a la copia: Guardar/Eliminar/Marcar
              // habitual actúan sobre la personal, no sobre la de equipo.
              currentTemplateName = data.template.name;
              currentTemplateRef = { kind: 'personal', id: data.template.id, name: data.template.name, domain: data.template.domain };
              if (templateSelect) templateSelect.value = 'server_' + data.template.id;
            }
            showNotice('Plantilla copiada a tus personales: ' + (data.template ? data.template.name : ''));
          } catch (err) { showNotice(err.message); }
      });
      if (el('lasMarkHabitualBtn')) el('lasMarkHabitualBtn').addEventListener('click', async () => {
          const ref = currentTemplateRef;
          if (!ref) { showNotice('Selecciona primero una plantilla para marcarla como habitual.'); return; }
          templatePrefs.habitualKind = ref.kind === 'preset' ? 'preset' : ref.kind;
          templatePrefs.habitualId = ref.id || null;
          templatePrefs.habitualName = ref.name;
          await saveTemplatePrefs();
          showNotice('Plantilla habitual: ' + ref.name + '. Activa «Aplicar al cargar» si quieres que se aplique sola.');
      });
      if (el('lasAutoTemplateToggle')) el('lasAutoTemplateToggle').addEventListener('change', async (e) => {
          if (e.target.checked && !templatePrefs.habitualName) {
            e.target.checked = false;
            showNotice('Primero selecciona una plantilla y pulsa «Marcar habitual».');
            return;
          }
          templatePrefs.autoApplyTemplate = e.target.checked;
          await saveTemplatePrefs();
          showNotice(e.target.checked
            ? 'Al cargar archivos se aplicará tu plantilla habitual «' + templatePrefs.habitualName + '».'
            : 'Ya no se aplicará ninguna plantilla automáticamente al cargar.');
      });
      if (el('lasRecentsBtn')) el('lasRecentsBtn').addEventListener('click', () => {
          const section = el('lasRecentsSection');
          if (sidebar) { sidebar.classList.remove('collapsed'); sidebar.setAttribute('aria-hidden', 'false'); try { localStorage.setItem('perseus_hide_sidebar', '0'); } catch (_) {} if (typeof syncPanelToggles === 'function') syncPanelToggles(); }
          if (section) {
            section.classList.remove('collapsed-section');
            const t = section.querySelector('.las-section-toggle');
            if (t) t.setAttribute('aria-expanded', 'true');
            section.scrollIntoView({ block: 'nearest' });
          }
      });

      // Usuario actual, aviso/renovación de sesión y cerrar sesión.
      // El descarte se guarda contra la expiración, no contra el texto con
      // minutos: no reaparece cada 5 min.
      let currentUsername = '';
      /* ---------- Autoguardado del espacio de trabajo (Fase 5) ----------
         IndexedDB, separado por usuario (clave ws:<usuario>): pozos con
         datos, curvas, pistas, plantilla aplicada, tema y rangos, para
         restaurar tras recarga o expiración de sesión. Nunca guarda
         contraseñas ni tokens y nada sale del navegador.
         Límite: si los datos superan ~150 MB o IndexedDB se llena, se
         guarda solo configuración + metadatos (qué archivos recargar) y
         se avisa. Registro corrupto: se descarta y se avisa. */
      const WS_MAX_BYTES = 150 * 1024 * 1024;
      let workspaceSavedOk = false;
      let workspaceSaveTimer = null;
      let workspaceSignature = '';
      let restoreOffered = false;
      let pendingRestore = null;
      let autosaveWarned = false;
      let workspaceOwner = ''; // usuario dueño de los pozos en pantalla

      function wsDb() {
        return new Promise((resolve, reject) => {
          if (!window.indexedDB) { reject(new Error('sin-indexeddb')); return; }
          const req = indexedDB.open('perseus-workspace', 1);
          req.onupgradeneeded = () => { req.result.createObjectStore('kv'); };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error || new Error('indexeddb'));
        });
      }
      async function wsGet(key) {
        const db = await wsDb();
        return new Promise((resolve, reject) => {
          const tx = db.transaction('kv', 'readonly');
          const req = tx.objectStore('kv').get(key);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
          tx.oncomplete = () => db.close();
        });
      }
      async function wsPut(key, value) {
        const db = await wsDb();
        return new Promise((resolve, reject) => {
          const tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put(value, key);
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => { db.close(); reject(tx.error || new Error('indexeddb')); };
          tx.onabort = () => { db.close(); reject(tx.error || new Error('indexeddb-abort')); };
        });
      }
      async function wsDelete(key) {
        const db = await wsDb();
        return new Promise((resolve, reject) => {
          const tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').delete(key);
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => { db.close(); reject(tx.error); };
        });
      }
      function wsKey() { return currentUsername ? 'ws:' + currentUsername.toLowerCase() : null; }
      // Paquete C: configuración y datos en registros separados
      // (ws:<usuario>:config / :data). Editar pistas/estilos/rango
      // reescribe solo la configuración (KB), no todo el workspace
      // con datos (MB) en cada edición. El registro único viejo
      // ws:<usuario> se sigue leyendo (compatibilidad) y se borra al
      // guardar en el formato nuevo.
      function wsConfigKey(base) { return base + ':config'; }
      function wsDataKey(base) { return base + ':data'; }
      async function wsDeleteAll(base) {
        for (const k of [base, wsConfigKey(base), wsDataKey(base)]) {
          try { await wsDelete(k); } catch (_) { /* best-effort */ }
        }
      }

      function serializeWell(w, withData) {
        const curve = (c) => ({
          mnem: c.mnem, unit: c.unit, desc: c.desc, min: c.min, max: c.max,
          sourceFile: c.sourceFile || null,
          calculated: c.calculated ? U.sanitizeCalculatedDef(c.calculated) : null,
          data: withData ? (c.data instanceof Float64Array ? c.data : Float64Array.from(c.data || [])) : null,
        });
        const depthIdx = w.curves.indexOf(w.depth);
        return {
          curves: w.curves.map(curve),
          depthIndex: depthIdx,
          depthExtra: depthIdx < 0 ? curve(w.depth) : null,
          indexIsTime: !!w.indexIsTime,
          wellInfo: w.wellInfo || {},
          fileName: w.fileName || '',
          colors: w.colors || {}, curveScales: w.curveScales || {},
          curveStyles: w.curveStyles || {}, trackNames: w.trackNames || [],
          markers: w.markers || [], annotations: U.sanitizeAnnotations(w.annotations || []), tracks: w.tracks || [],
          trackWidths: w.trackWidths || [], monitorCurves: w.monitorCurves || [],
          selection: w.selection || null,
          loadedAt: w.loadedAt || null,
          pendingCalculatedDefs: (w.pendingCalculatedDefs || []).map((d) => U.sanitizeCalculatedDef(d)).filter(Boolean),
          rangeTop: w.rangeTop, rangeBottom: w.rangeBottom,
          fullMin: w.fullMin, fullMax: w.fullMax, searchQuery: w.searchQuery || '',
        };
      }
      function workspaceBytes() {
        let n = 0;
        lasWells.forEach((w) => {
          w.curves.forEach((c) => { n += (c.data && c.data.byteLength) || 0; });
          if (w.depth && !w.curves.includes(w.depth)) n += (w.depth.data && w.depth.data.byteLength) || 0;
        });
        return n;
      }
      function buildWorkspaceRecord(withData) {
        return {
          app: 'perseus', version: 1, savedAt: new Date().toISOString(),
          configOnly: !withData,
          theme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
          isHorizontal, navState,
          activeDepthIdx, activeTimeIdx,
          currentTemplateName, favorites: favoriteCurves, recents: recentCurves,
          wells: lasWells.map((w) => serializeWell(w, withData)),
        };
      }
      // Huella estable de los datos (archivo+curvas+longitudes+muestra
      // de valores): igual tras restaurar, distinta si se actualiza un
      // pozo con otros valores. Decide si hay que reescribir datos o
      // basta la configuración, y empareja config<->datos al restaurar
      // (si no coinciden, no se mezclan: se ofrece solo configuración).
      function workspaceDataToken() {
        let h = 2166136261 >>> 0;
        const mix = (txt) => {
          for (let i = 0; i < txt.length; i++) { h ^= txt.charCodeAt(i); h = Math.imul(h, 16777619); }
        };
        lasWells.forEach((w) => {
          mix((w.fileName || '') + '|' + (w.indexIsTime ? 't' : 'd') + ';');
          w.curves.forEach((c) => {
            const d = c.data || [];
            mix(c.mnem + ':' + d.length + ':');
            const stride = Math.max(1, Math.floor(d.length / 256));
            for (let i = 0; i < d.length; i += stride) {
              const v = d[i];
              mix(isFinite(v) ? v.toPrecision(12) : 'x');
              mix(',');
            }
            mix(';');
          });
        });
        return 'dt-' + (h >>> 0).toString(36) + '-' + lasWells.length;
      }
      function buildWorkspaceDataRecord(token) {
        return {
          app: 'perseus', version: 1, savedAt: new Date().toISOString(),
          dataToken: token,
          wellsData: lasWells.map((w) => ({
            curvesData: w.curves.map((c) => (c.data instanceof Float64Array ? c.data : Float64Array.from(c.data || []))),
            depthExtraData: w.curves.indexOf(w.depth) < 0 && w.depth
              ? (w.depth.data instanceof Float64Array ? w.depth.data : Float64Array.from(w.depth.data || []))
              : null,
          })),
        };
      }
      let lastSavedDataToken = '';
      let lastSavedDataOwner = '';
      // Guarda de concurrencia (Paquete C): cola en serie + número de
      // secuencia. Cada guardado captura su foto (config y, si cambió,
      // datos) al empezar; una escritura vieja nunca pisa a una nueva
      // ya confirmada, y los datos se escriben ANTES que la
      // configuración que los referencia (un corte entre ambas deja
      // la config anterior, coherente con los datos anteriores).
      let workspaceSaveChain = Promise.resolve();
      let workspaceSaveSeq = 0;
      let workspaceCommittedSeq = 0;
      function saveWorkspaceNow(ownerOverride) {
        const seq = ++workspaceSaveSeq;
        const run = workspaceSaveChain.then(() => saveWorkspaceNowInner(ownerOverride, seq));
        workspaceSaveChain = run.catch(() => {});
        return run;
      }
      async function saveWorkspaceNowInner(ownerOverride, seq) {
        const owner = ownerOverride || currentUsername;
        const key = owner ? 'ws:' + owner.toLowerCase() : null;
        if (!key) return;
        if (seq < workspaceCommittedSeq) return; // vieja: ya hay una nueva confirmada
        if (!lasWells.length) {
          // Sin pozos no queda registro viejo que ofrecer al volver.
          await wsDeleteAll(key);
          workspaceSavedOk = true;
          workspaceSignature = '';
          lastSavedDataToken = ''; lastSavedDataOwner = '';
          workspaceCommittedSeq = Math.max(workspaceCommittedSeq, seq);
          return;
        }
        if (!workspaceOwner) workspaceOwner = owner;
        if (workspaceOwner !== owner) return; // no mezclar usuarios
        const token = workspaceDataToken();
        const dataChanged = token !== lastSavedDataToken || lastSavedDataOwner !== owner.toLowerCase();
        const fitsData = workspaceBytes() <= WS_MAX_BYTES;
        const configRecord = buildWorkspaceRecord(false);
        configRecord.dataToken = fitsData ? token : null;
        configRecord.configOnly = !fitsData;
        // Foto síncrona de ambos registros antes de cualquier await:
        // editar durante la escritura no mezcla config/datos de
        // momentos distintos (la edición programa otro guardado).
        const dataRecord = fitsData && dataChanged ? buildWorkspaceDataRecord(token) : null;
        try {
          if (dataRecord) {
            await wsPut(wsDataKey(key), dataRecord);
            if (seq < workspaceCommittedSeq) return;
            lastSavedDataToken = token;
            lastSavedDataOwner = owner.toLowerCase();
          }
          await wsPut(wsConfigKey(key), configRecord);
          // Formato nuevo confirmado: el registro único viejo sobra.
          try { await wsDelete(key); } catch (_) { /* best-effort */ }
          if (!fitsData) {
            try { await wsDelete(wsDataKey(key)); } catch (_) { /* best-effort */ }
            lastSavedDataToken = ''; lastSavedDataOwner = '';
          }
          workspaceCommittedSeq = Math.max(workspaceCommittedSeq, seq);
          workspaceSavedOk = fitsData;
          if (!fitsData && !autosaveWarned) {
            autosaveWarned = true;
            showNotice('El espacio supera el límite de autoguardado con datos; se guardó solo la configuración y la lista de archivos.');
          }
        } catch (err) {
          // Cuota llena u otro fallo: reintentar solo configuración.
          try {
            const only = buildWorkspaceRecord(false);
            only.configOnly = true; only.dataToken = null;
            await wsPut(wsConfigKey(key), only);
            try { await wsDelete(key); } catch (_) { /* best-effort */ }
            workspaceCommittedSeq = Math.max(workspaceCommittedSeq, seq);
            workspaceSavedOk = false;
            if (!autosaveWarned) {
              autosaveWarned = true;
              showNotice('No cupo el autoguardado con datos en este navegador; se guardó solo la configuración.');
            }
          } catch (_) {
            workspaceSavedOk = false;
            if (!autosaveWarned) {
              autosaveWarned = true;
              showNotice('No se pudo autoguardar el espacio de trabajo en este navegador.');
            }
          }
        }
      }
      // La PWA lo llama antes de recargar por nueva versión: fuerza el
      // autoguardado pendiente y espera a que termine (con tope en pwa.js).
      window.__perseusFlushAutosave = function () {
        clearTimeout(workspaceSaveTimer);
        return saveWorkspaceNow();
      };
      function scheduleWorkspaceSave() {
        // Editar invalida el «guardado ok» al momento: cerrar antes de
        // que el autoguardado corra avisa en vez de perder en silencio.
        if (lasWells.length) workspaceSavedOk = false;
        clearTimeout(workspaceSaveTimer);
        workspaceSaveTimer = setTimeout(() => saveWorkspaceNow(), 800);
      }
      function currentWorkspaceSignature() {
        try {
          return JSON.stringify({
            n: lasWells.length, a: [activeDepthIdx, activeTimeIdx],
            t: currentTemplateName, h: isHorizontal,
            th: document.documentElement.dataset.theme,
            dt: workspaceDataToken(),
            w: lasWells.map((w) => [w.fileName, w.curves.map((c) => [c.mnem, c.calculated || null]), w.tracks, w.trackNames, w.trackWidths, w.colors, w.curveScales, w.curveStyles, w.annotations, w.markers, w.monitorCurves, w.selection, w.rangeTop, w.rangeBottom]), fav: favoriteCurves, rec: recentCurves, nav: navState,
          });
        } catch (_) { return String(Date.now()); }
      }
      setInterval(() => {
        if (!lasWells.length || !currentUsername) return;
        const sig = currentWorkspaceSignature();
        if (sig !== workspaceSignature) { workspaceSignature = sig; scheduleWorkspaceSave(); }
      }, 10000);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden' && lasWells.length) saveWorkspaceNow();
      });
      window.addEventListener('pagehide', () => { if (lasWells.length) saveWorkspaceNow(); });

      function validWorkspaceRecord(rec) {
        return Boolean(rec && rec.app === 'perseus' && rec.version === 1 && Array.isArray(rec.wells) && rec.wells.length
          && rec.wells.every((w) => w && Array.isArray(w.curves) && w.curves.length
            && (rec.configOnly || rec.dataToken
              || w.curves.every((c) => c && (c.data instanceof Float64Array || Array.isArray(c.data))))));
      }
      // Une config + datos separados en el registro que restoreWorkspace
      // ya entiende. Si el token no empareja o faltan datos, degrada a
      // solo-configuración: nunca mezcla config nueva con datos viejos.
      function mergeWorkspaceRecords(config, data) {
        if (!config) return null;
        if (config.configOnly || !config.dataToken) return config;
        const ok = data && data.app === 'perseus' && data.dataToken === config.dataToken
          && Array.isArray(data.wellsData) && data.wellsData.length === config.wells.length
          && config.wells.every((w, wi) => {
            const wd = data.wellsData[wi];
            return wd && Array.isArray(wd.curvesData) && wd.curvesData.length === w.curves.length
              && wd.curvesData.every((d) => d instanceof Float64Array || Array.isArray(d));
          });
        if (!ok) {
          const only = Object.assign({}, config, { configOnly: true, dataToken: null });
          return only;
        }
        config.wells.forEach((w, wi) => {
          w.curves.forEach((c, ci) => { c.data = data.wellsData[wi].curvesData[ci]; });
          if (w.depthExtra) w.depthExtra.data = data.wellsData[wi].depthExtraData;
        });
        return config;
      }
      async function maybeOfferRestore() {
        if (restoreOffered || lasWells.length) return;
        const key = wsKey();
        if (!key) return;
        restoreOffered = true;
        let rec = null;
        try {
          const config = await wsGet(wsConfigKey(key));
          if (config) {
            const data = config.dataToken ? await wsGet(wsDataKey(key)) : null;
            rec = mergeWorkspaceRecords(config, data);
          } else {
            rec = await wsGet(key); // registro único anterior a Paquete C
          }
        } catch (_) { return; }
        if (!rec) return;
        if (!validWorkspaceRecord(rec)) {
          await wsDeleteAll(key);
          showNotice('El autoguardado anterior estaba dañado y se descartó.');
          return;
        }
        if (lasWells.length) return; // cargó algo mientras tanto
        pendingRestore = rec;
        const names = rec.wells.map((w) => (w.wellInfo && w.wellInfo.WELL) || w.fileName || 'Pozo').join(', ');
        const when = rec.savedAt ? new Date(rec.savedAt).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' }) : '';
        const configTpl = rec.configOnly && rec.currentTemplateName ? customTemplates[rec.currentTemplateName] : null;
        el('lasRestoreText').textContent = rec.configOnly
          ? 'Hay configuración guardada (' + when + ') de: ' + names + '. Los datos no cupieron en el navegador: al restaurar se aplica el tema' +
            (configTpl ? ' y la plantilla «' + rec.currentTemplateName + '» se aplicará al recargar el primer archivo de su dominio' : '') +
            '; deberás recargar los archivos.'
          : 'Hay un espacio guardado (' + when + ') con ' + rec.wells.length + ' pozo(s): ' + names + '.';
        openModal('lasRestoreModal');
      }
      function restoreWorkspace(rec) {
        if (rec.theme) {
          try { localStorage.setItem('perseus_theme', rec.theme); } catch (_) { /* sin almacenamiento */ }
          applyTheme(rec.theme, false);
        }
        currentTemplateName = rec.currentTemplateName || null;
        if (Array.isArray(rec.favorites)) favoriteCurves = U.sanitizeMnemList(rec.favorites, 100);
        if (Array.isArray(rec.recents)) recentCurves = U.sanitizeMnemList(rec.recents, 20);
        saveUserPrefs(); updateEventsCount();
        if (currentTemplateName && templateSelect) templateSelect.value = 'custom_' + currentTemplateName;
        if (rec.configOnly) {
          const tpl = currentTemplateName ? customTemplates[currentTemplateName] : null;
          pendingConfigTemplate = tpl
            ? { data: tpl, domain: tpl.domain, ref: { kind: 'local', id: null, name: currentTemplateName, domain: tpl.domain } }
            : null;
          showNotice('Configuración restaurada. Recarga los archivos: ' + rec.wells.map((w) => w.fileName).filter(Boolean).join(', ') +
            (pendingConfigTemplate ? '. La plantilla «' + currentTemplateName + '» se aplicará al cargar el primer archivo de su dominio.' : ''));
          return;
        }
        const toCurve = (c) => ({
          mnem: c.mnem, unit: c.unit, desc: c.desc, min: c.min, max: c.max,
          sourceFile: c.sourceFile || undefined,
          calculated: c.calculated ? U.sanitizeCalculatedDef(c.calculated) : null,
          data: c.data instanceof Float64Array ? c.data : Float64Array.from(c.data || []),
        });
        lasWells = rec.wells.map((w) => {
          const curves = w.curves.map(toCurve);
          return {
            curves,
            depth: w.depthIndex >= 0 ? curves[w.depthIndex] : toCurve(w.depthExtra),
            indexIsTime: !!w.indexIsTime, wellInfo: w.wellInfo || {},
            fileName: w.fileName || '', colors: w.colors || {},
            curveScales: w.curveScales || {}, curveStyles: w.curveStyles || {},
            trackNames: w.trackNames || [], markers: w.markers || [], annotations: U.sanitizeAnnotations(w.annotations || []),
            tracks: w.tracks || [], trackWidths: w.trackWidths || [],
            monitorCurves: w.monitorCurves || [], selection: w.selection || null,
            loadedAt: w.loadedAt || null,
            pendingCalculatedDefs: (w.pendingCalculatedDefs || []).map((d) => U.sanitizeCalculatedDef(d)).filter(Boolean),
            rangeTop: w.rangeTop, rangeBottom: w.rangeBottom,
            fullMin: w.fullMin, fullMax: w.fullMax,
            scrollBarEl: null, scrollContentEl: null, isSyncingScroll: false,
            searchQuery: w.searchQuery || '',
          };
        });
        // Fase C: recalcular calculadas desde su definición y re-resolver
        // la comparación por identidad; lo que ya no exista se retira.
        let droppedCompare = 0;
        lasWells.forEach((w) => { recalcCalculatedCurves(w); });
        lasWells.forEach((w) => {
          const domain = w.indexIsTime ? 'time' : 'depth';
          w.tracks = (w.tracks || []).map((t) => (t || []).filter((entry) => {
            if (!U.isCompareEntry(entry)) return Boolean(U.entryMnem(entry));
            const ok = Boolean(resolveEntry(entry, w, domain));
            if (!ok) droppedCompare++;
            return ok;
          }));
        });
        if (droppedCompare) showNotice('Se retiraron ' + droppedCompare + ' series de comparación cuyo pozo ya no está cargado.');
        navState = rec.navState && typeof rec.navState === 'object' ? rec.navState : { wells: {}, domains: {}, jobs: {} };
        isHorizontal = !!rec.isHorizontal;
        root.classList.toggle('is-horizontal', isHorizontal);
        stateDepth = null; stateTime = null; activeDepthIdx = -1; activeTimeIdx = -1;
        const ti = Math.min(rec.activeTimeIdx ?? -1, lasWells.length - 1);
        const di = Math.min(rec.activeDepthIdx ?? -1, lasWells.length - 1);
        if (ti >= 0) switchWell(ti);
        if (di >= 0) switchWell(di);
        if (ti < 0 && di < 0 && lasWells.length) switchWell(0);
        clearUndo();
        workspaceSavedOk = true;
        workspaceOwner = currentUsername;
        lastSavedDataToken = workspaceDataToken();
        lastSavedDataOwner = currentUsername.toLowerCase();
        workspaceSignature = currentWorkspaceSignature();
        updateFooterStatus();
        showNotice('Espacio de trabajo restaurado: ' + lasWells.length + ' pozo(s).');
      }
      if (el('lasRestoreBtn')) el('lasRestoreBtn').addEventListener('click', () => {
        const rec = pendingRestore; pendingRestore = null;
        closeModal('lasRestoreModal');
        if (rec) restoreWorkspace(rec);
      });
      if (el('lasRestoreDiscard')) el('lasRestoreDiscard').addEventListener('click', async () => {
        pendingRestore = null;
        closeModal('lasRestoreModal');
        const key = wsKey();
        if (key) await wsDeleteAll(key);
        lastSavedDataToken = ''; lastSavedDataOwner = '';
        showNotice('Autoguardado descartado.');
      });
      // Limpiar la pantalla al cambiar de usuario: los pozos del
      // anterior no quedan visibles ni se autoguardan bajo el nuevo.
      function clearWorkspaceScreen() {
        lasWells = [];
        stateDepth = null; stateTime = null;
        activeDepthIdx = -1; activeTimeIdx = -1;
        workspaceOwner = '';
        workspaceSavedOk = true;
        workspaceSignature = '';
        lastSavedDataToken = ''; lastSavedDataOwner = '';
        pendingRestore = null;
        restoreOffered = false;
        pendingConfigTemplate = null;
        customTemplates = {}; customTemplatesOwner = '';
        if (typeof renderTemplateOptions === 'function') renderTemplateOptions();
        undoStack.clear(); refreshUndoBtn();
        habitualAppliedDomains.clear();
        currentTemplateName = null; currentTemplateRef = null;
        if (templateSelect) templateSelect.value = '';
        paneDepth.style.display = 'none';
        paneTime.style.display = 'none';
        splitter.style.display = 'none';
        el('lasGlobalEmpty').style.display = 'flex';
        rangePanel.style.display = 'none';
        if (exportBtn) exportBtn.style.display = 'none';
        renderWellInfo(); renderBoxCards(); renderCurveList(); updateEventsCount(); updateFooterStatus();
      }
      function updateFooterStatus() {
          const f = el('lasFooterStatus');
          if (!f) return;
          if (!lasWells.length) { f.textContent = 'Sin datos cargados.'; renderWellStrip(); return; }
          const parts = [lasWells.length + (lasWells.length === 1 ? ' pozo cargado' : ' pozos cargados')];
          [['Profundidad', stateDepth], ['Tiempo', stateTime]].forEach(([label, st]) => {
              if (st && (st.rangeTop > st.fullMin || st.rangeBottom < st.fullMax)) {
                  parts.push(label + ': vista ' + fullIndexLabel(st.rangeTop, st) + ' a ' + fullIndexLabel(st.rangeBottom, st) +
                    ' (completo ' + fullIndexLabel(st.fullMin, st) + ' a ' + fullIndexLabel(st.fullMax, st) + '; usa Completo)');
              }
          });
          f.textContent = parts.join(' · ');
          f.title = f.textContent;
          renderWellStrip();
      }
      (function initSessionBar() {
          const banner = el('lasSessionBanner');
          const bannerText = el('lasSessionBannerText');
          let dismissedExpiry = null;
          let currentExpiry = null;
          if (el('lasSessionBannerClose')) el('lasSessionBannerClose').addEventListener('click', () => {
              banner.style.display = 'none';
              dismissedExpiry = currentExpiry || 'invalid';
          });
          function showBanner(text, expiryKey) {
              currentExpiry = expiryKey;
              if (dismissedExpiry === expiryKey) return;
              bannerText.textContent = text;
              banner.style.display = 'flex';
          }
          async function checkSession() {
              try {
                  const res = await fetch('/api/status', { headers: { 'Accept': 'application/json' } });
                  if (!res.ok) return;
                  const data = await res.json();
                  if (data.loggedIn && data.user) {
                      const _prevUser = currentUsername;
                      const _newUser = data.user.username || '';
                      if (_prevUser && _newUser && _prevUser.toLowerCase() !== _newUser.toLowerCase() && lasWells.length) {
                        // Otro usuario en la misma pestaña: guardar el
                        // espacio del anterior bajo su clave y limpiar.
                        await saveWorkspaceNow(workspaceOwner || _prevUser);
                        clearWorkspaceScreen();
                        showNotice('Sesión de otro usuario (' + _newUser + '): se guardó el espacio de ' + _prevUser + ' y se limpió la pantalla.');
                      }
                      currentUsername = _newUser; currentUserRole = data.user.role || '';
                      if (_prevUser !== currentUsername) { loadCustomTemplatesFor(currentUsername); loadUserPrefs(); renderCurveList(); updateEventsCount(); loadServerTemplates(); loadRecents(); loadTemplatePrefs(); }
                      maybeOfferRestore();
                      setUserName(data.user.display_name || data.user.username || '');
                      if (data.user.must_change_password) { location.href = '/?cambiar=1'; return; }
                      if (data.sessionExpiresAt) {
                          const msLeft = new Date(data.sessionExpiresAt).getTime() - Date.now();
                          if (msLeft <= 30 * 60 * 1000 && msLeft > 0) {
                              showBanner('Tu sesión expira en ' + Math.max(1, Math.ceil(msLeft / 60000)) + ' min por inactividad o antigüedad. Renueva sin perder tu trabajo.', data.sessionExpiresAt);
                              return;
                          }
                      }
                      banner.style.display = 'none';
                      dismissedExpiry = null;
                  } else {
                      showBanner('Tu sesión ya no es válida. Tu trabajo sigue en pantalla; renueva la sesión para seguir sin perderlo.', 'invalid');
                  }
              } catch (_) { /* sin red: no interrumpir el trabajo */ }
          }
          checkSession();
          setInterval(checkSession, 5 * 60 * 1000);
          // Uso real renueva la sesión: puntero/teclado/rueda/táctil en
          // el visor, o presentación de sala visible (pantalla en uso
          // aunque nadie toque nada). Sin uso, la inactividad de 24 h
          // sigue caducando: /status por sí solo no renueva.
          let lastActivityPing = 0;
          let activitySeen = false;
          ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((ev) => {
            document.addEventListener(ev, () => { activitySeen = true; }, { passive: true });
          });
          setInterval(() => {
            const presenting = document.body.classList.contains('presentation')
              && document.visibilityState === 'visible';
            if (!activitySeen && !presenting) return;
            if (Date.now() - lastActivityPing < 10 * 60 * 1000) return;
            lastActivityPing = Date.now();
            activitySeen = false;
            fetch('/api/auth/activity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
              .catch(() => { /* sin red: el aviso de expiración sigue su curso */ });
          }, 60 * 1000);
          if (el('lasSessionRenewBtn')) el('lasSessionRenewBtn').addEventListener('click', () => {
              el('lasRenewUser').value = currentUsername;
              el('lasRenewMsg').textContent = '';
              openModal('lasRenewModal');
          });
          if (el('lasRenewForm')) el('lasRenewForm').addEventListener('submit', async (e) => {
              e.preventDefault();
              const typedUser = el('lasRenewUser').value.trim();
              const switchingUser = currentUsername && typedUser
                && typedUser.toLowerCase() !== currentUsername.toLowerCase();
              if (switchingUser && lasWells.length
                && !confirm('Vas a entrar como otro usuario (' + typedUser + '). Se guardará el espacio de ' + currentUsername + ' y se limpiará la pantalla para no mezclar pozos. ¿Continuar?')) return;
              const btn = el('lasRenewSubmit');
              btn.disabled = true; btn.textContent = 'Renovando…';
              try {
                  const res = await fetch('/api/auth/login', {
                      method: 'POST', headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ username: el('lasRenewUser').value.trim(), password: el('lasRenewPass').value }),
                  });
                  const data = await res.json().catch(() => null);
                  if (!res.ok) throw new Error((data && data.error) || 'No se pudo renovar.');
                  if (data.user && data.user.must_change_password) { location.href = '/?cambiar=1'; return; }
                  if (switchingUser && lasWells.length) {
                    await saveWorkspaceNow(workspaceOwner || currentUsername);
                    clearWorkspaceScreen();
                  }
                  dismissedExpiry = null;
                  banner.style.display = 'none';
                  closeModal('lasRenewModal');
                  showNotice(switchingUser ? 'Sesión iniciada como ' + typedUser + '; pantalla limpia.' : 'Sesión renovada.');
                  checkSession();
              } catch (err) {
                  el('lasRenewMsg').textContent = err.message;
              }
              btn.disabled = false; btn.textContent = 'Renovar';
          });
          if (el('lasLogoutBtn')) el('lasLogoutBtn').addEventListener('click', async () => {
              if (lasWells.length && !workspaceSavedOk && !confirm('Cerrar sesión saldrá del visor y se perderán los pozos cargados en esta pestaña. ¿Continuar?')) return;
              try {
                  const res = await fetch('/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
                  if (!res.ok) throw new Error('logout');
              } catch (_) {
                  if (!confirm('No se pudo confirmar el cierre en el servidor; tu sesión podría seguir activa en esta computadora. ¿Salir de todas formas?')) return;
              }
              // Limpieza al salir (PC compartida): fuera las plantillas
              // locales de memoria y la cáscara offline del visor, para
              // que sin red no se reabra el visor de la sesión anterior.
              // NO se borra lo guardado por usuario (plantillas locales
              // las_templates:<usuario> ni autoguardado): es trabajo del
              // dueño y el siguiente usuario no lo ve, va por su clave.
              customTemplates = {}; customTemplatesOwner = '';
              try {
                  if ('caches' in window) {
                      const keys = await Promise.race([
                          caches.keys(),
                          new Promise((resolve) => setTimeout(() => resolve([]), 1500)),
                      ]);
                      await Promise.all(keys
                          .filter((k) => k.startsWith('perseus-shell-'))
                          .map((k) => caches.delete(k)));
                  }
              } catch (_) { /* salir igual */ }
              location.href = '/';
          });
      })();


      /* Fase C: curvas calculadas. La definición viaja en autoguardado y
         plantillas; los datos se recalculan al restaurar. Parser propio
         sin eval (viewer-utils): variables = curvas elegidas. */
      function buildCalculatedData(well, def) {
        const clean = U.sanitizeCalculatedDef(def);
        if (!clean) throw new Error('Definición de curva calculada no válida: revisa nombre, fórmula y curvas elegidas.');
        const compiled = U.compileFormula(clean.formula, clean.vars);
        const seriesByVar = {};
        compiled.vars.forEach((v) => {
          const c = curveByMnem(v, well);
          if (!c) throw new Error('La curva «' + v + '» no existe en este pozo.');
          seriesByVar[v] = { index: well.depth.data, data: c.data };
        });
        return { clean, result: U.computeCalculated(well.depth.data, seriesByVar, compiled) };
      }
      function upsertCalculatedCurve(well, def) {
        const { clean, result } = buildCalculatedData(well, def);
        const existing = curveByMnem(clean.mnem, well);
        if (existing && !existing.calculated) {
          throw new Error('Ya existe una curva real llamada «' + clean.mnem + '». Elige otro nombre para la calculada.');
        }
        if (existing) {
          existing.data = result.data; existing.min = result.min; existing.max = result.max;
          existing.unit = clean.unit; existing.desc = 'Calculada: ' + clean.formula;
          existing.calculated = clean;
          smoothCache.delete(existing);
          return existing;
        }
        const curve = {
          mnem: clean.mnem, unit: clean.unit, desc: 'Calculada: ' + clean.formula,
          min: result.min, max: result.max, data: result.data,
          sourceFile: 'Curva calculada', calculated: clean,
        };
        well.curves.push(curve);
        well.colors[clean.mnem] = PALETTE[well.curves.length % PALETTE.length];
        well.curveScales[clean.mnem] = 'lin';
        well.curveStyles[clean.mnem] = { visible: true, lineType: 'solid', lineWidth: 1.5,
          customMin: undefined, customMax: undefined, customUnit: clean.unit,
          multiplier: 1, offset: 0, thresholdMin: null, thresholdMax: null,
          smoothing: false, smoothingWindow: undefined };
        return curve;
      }
      // Recalculo en UNA pasada topológica: cada calculada se computa
      // una sola vez, después de sus dependencias. Si se indica la
      // curva cambiada, solo se recalculan ella y sus dependientes.
      function recalcCalculatedCurves(well, changedMnem) {
        if (!well || !well.curves) return { recalculated: [], cycles: [], failed: [] };
        const defs = well.curves.filter((c) => c.calculated).map((c) => c.calculated);
        if (!defs.length) return { recalculated: [], cycles: [], failed: [] };
        let targetDefs = defs;
        if (changedMnem) {
          const affected = new Set([changedMnem].concat(U.calculatedDependents(defs, changedMnem)));
          targetDefs = defs.filter((d) => affected.has(d.mnem));
        }
        const { order, cycles } = U.orderCalculatedDefs(targetDefs);
        const recalculated = []; const failed = [];
        order.forEach((def) => {
          const curve = curveByMnem(def.mnem, well);
          if (!curve) return;
          try {
            const { result } = buildCalculatedData(well, def);
            curve.data = result.data; curve.min = result.min; curve.max = result.max;
            smoothCache.delete(curve);
            recalculated.push(def.mnem);
          } catch (_) {
            curve.data = new Float64Array(well.depth.data.length).fill(NaN);
            curve.min = 0; curve.max = 1;
            smoothCache.delete(curve);
            failed.push(def.mnem);
          }
        });
        if (cycles.length) showNotice('Curvas calculadas con dependencia circular: ' + cycles.join('; ') + '. Revisa sus fórmulas.');
        return { recalculated, cycles, failed };
      }
      function deleteCalculatedCurve(well, mnem) {
        const idx = well.curves.findIndex((c) => c.mnem === mnem && c.calculated);
        if (idx < 0) return false;
        well.curves.splice(idx, 1);
        removeEntryFromTracks(well, mnem);
        delete well.colors[mnem]; delete well.curveScales[mnem]; delete well.curveStyles[mnem];
        well.monitorCurves = (well.monitorCurves || []).filter((m) => m !== mnem);
        return true;
      }
      // Renombrar una calculada al editar: se mueve la misma curva
      // (pistas, monitor, estilos, anotaciones) y las dependientes
      // actualizan su fórmula; no queda la vieja duplicada.
      function renameCalculatedCurve(well, oldMnem, newMnem) {
        const curve = curveByMnem(oldMnem, well);
        if (!curve || !curve.calculated || oldMnem === newMnem) return curve;
        if (curveByMnem(newMnem, well)) throw new Error('Ya existe una curva llamada «' + newMnem + '». Elige otro nombre.');
        curve.mnem = newMnem;
        curve.calculated = Object.assign({}, curve.calculated, { mnem: newMnem });
        ['colors', 'curveScales', 'curveStyles'].forEach((bag) => {
          if (well[bag] && well[bag][oldMnem] !== undefined) { well[bag][newMnem] = well[bag][oldMnem]; delete well[bag][oldMnem]; }
        });
        (well.tracks || []).forEach((track) => {
          for (let i = 0; i < track.length; i++) if (track[i] === oldMnem) track[i] = newMnem;
        });
        well.monitorCurves = (well.monitorCurves || []).map((m) => (m === oldMnem ? newMnem : m));
        (well.annotations || []).forEach((a) => { if (a.mnem === oldMnem) a.mnem = newMnem; });
        (well.markers || []).forEach((m) => { if (m.mnem === oldMnem) m.mnem = newMnem; });
        const word = new RegExp('\\b' + oldMnem + '\\b', 'g');
        well.curves.forEach((c) => {
          if (c.calculated && c !== curve && (c.calculated.vars || []).includes(oldMnem)) {
            c.calculated = Object.assign({}, c.calculated, {
              vars: c.calculated.vars.map((v) => (v === oldMnem ? newMnem : v)),
              formula: c.calculated.formula.replace(word, newMnem),
            });
            c.desc = 'Calculada: ' + c.calculated.formula;
          }
        });
        return curve;
      }
      function renderCalcVars(domain, checkedVars) {
        const wrap = el('lasCalcVars');
        const state = getState(domain);
        wrap.innerHTML = '';
        if (!state) { wrap.innerHTML = '<span class="pxv-help-note">No hay pozo activo en ese dominio.</span>'; return; }
        state.curves.filter((c) => c !== state.depth && c.mnem !== editingCalcMnem).forEach((c) => {
          const label = document.createElement('label');
          label.className = 'las-calc-var';
          const cb = document.createElement('input');
          cb.type = 'checkbox'; cb.value = c.mnem;
          cb.checked = (checkedVars || []).includes(c.mnem);
          label.appendChild(cb);
          const ref = U.formulaRef(c.mnem);
          label.appendChild(document.createTextNode(' ' + c.mnem + (c.calculated ? ' (calculada)' : '')
            + (ref !== c.mnem ? ' → en la fórmula: ' + ref : '')));
          wrap.appendChild(label);
        });
        renderCalcExisting(domain);
      }
      function renderCalcExisting(domain) {
        const wrap = el('lasCalcExisting');
        const state = getState(domain);
        if (!wrap) return;
        const calcs = state ? state.curves.filter((c) => c.calculated) : [];
        if (!calcs.length) { wrap.innerHTML = ''; return; }
        wrap.innerHTML = '<div class="pxv-help-note">Calculadas en este pozo:</div>' + calcs.map((c) =>
          '<div class="las-event-row"><div class="las-event-main"><div class="las-event-meta">' +
          escapeHTML(c.mnem) + (c.unit ? ' (' + escapeHTML(c.unit) + ')' : '') + '</div>' +
          '<div class="las-event-text">' + escapeHTML(c.calculated.formula) + '</div></div>' +
          '<div class="las-event-actions">' +
          '<button type="button" class="las-demo-btn" data-calc-edit="' + escapeHTML(c.mnem) + '">Editar</button>' +
          '<button type="button" class="las-demo-btn" data-calc-del="' + escapeHTML(c.mnem) + '">Borrar</button>' +
          '</div></div>').join('');
      }
      function openCalcModal(domain, existingDef) {
        if (!stateDepth && !stateTime) { showNotice('Carga datos primero para crear una curva calculada.'); return; }
        const d = domain || preferredDomain();
        const sel = el('lasCalcDomain');
        sel.querySelector('option[value="depth"]').disabled = !stateDepth;
        sel.querySelector('option[value="time"]').disabled = !stateTime;
        sel.value = getState(d) ? d : (stateDepth ? 'depth' : 'time');
        const presetSel = el('lasCalcPreset');
        if (presetSel.options.length <= 1) {
          U.FORMULA_PRESETS.forEach((preset) => {
            const opt = document.createElement('option');
            opt.value = preset.id; opt.textContent = preset.label;
            presetSel.appendChild(opt);
          });
        }
        presetSel.value = '';
        el('lasCalcPresetNote').textContent = '';
        editingCalcMnem = existingDef ? existingDef.mnem : null;
        el('lasCalcName').value = existingDef ? existingDef.mnem : '';
        el('lasCalcUnit').value = existingDef ? (existingDef.unit || '') : '';
        el('lasCalcFormula').value = existingDef ? existingDef.formula : '';
        el('lasCalcMsg').textContent = '';
        renderCalcVars(sel.value, existingDef ? existingDef.vars : []);
        openModal('lasCalcModal');
      }
      if (el('lasCalcBtn')) el('lasCalcBtn').addEventListener('click', () => openCalcModal());
      if (el('lasCalcDomain')) el('lasCalcDomain').addEventListener('change', (e) => renderCalcVars(e.target.value, []));
      if (el('lasCalcPreset')) el('lasCalcPreset').addEventListener('change', (e) => {
        const preset = U.FORMULA_PRESETS.find((x) => x.id === e.target.value);
        if (!preset) { el('lasCalcPresetNote').textContent = ''; return; }
        el('lasCalcFormula').value = preset.formula;
        el('lasCalcPresetNote').textContent = preset.note;
        if (preset.id === 'mse' && !el('lasCalcName').value) el('lasCalcName').value = 'MSE_CALC';
        if (preset.id === 'mse' && !el('lasCalcUnit').value) el('lasCalcUnit').value = 'psi';
      });
      if (el('lasCalcExisting')) el('lasCalcExisting').addEventListener('click', (e) => {
        const editBtn = e.target.closest('[data-calc-edit]');
        const delBtn = e.target.closest('[data-calc-del]');
        const domain = el('lasCalcDomain').value;
        const state = getState(domain);
        if (!state) return;
        if (editBtn) {
          const c = curveByMnem(editBtn.dataset.calcEdit, state);
          if (c && c.calculated) openCalcModal(domain, c.calculated);
          return;
        }
        if (delBtn) {
          const mnem = delBtn.dataset.calcDel;
          const defs = state.curves.filter((c) => c.calculated).map((c) => c.calculated);
          const dependents = U.calculatedDependents(defs, mnem);
          if (!confirm('¿Borrar la curva calculada «' + mnem + '»?' +
            (dependents.length ? ' Las dependientes ' + dependents.join(', ') + ' quedarán sin datos hasta corregir su fórmula.' : ''))) return;
          pushUndo('borrar curva calculada ' + mnem);
          if (deleteCalculatedCurve(state, mnem)) {
            if (dependents.length) recalcCalculatedCurves(state); // una pasada: dependientes quedan en hueco, no con datos viejos
            renderCalcVars(domain, []);
            renderCurveList(); renderTracks(domain); renderBoxCards(); scheduleWorkspaceSave();
            showNotice('Curva calculada borrada.' +
              (dependents.length ? ' Dependientes sin datos: ' + dependents.join(', ') + '.' : ''));
          }
        }
      });
      if (el('lasCalcForm')) el('lasCalcForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const domain = el('lasCalcDomain').value;
        const state = getState(domain);
        const msg = el('lasCalcMsg');
        if (!state) { msg.textContent = 'Ese dominio no está activo.'; return; }
        const vars = Array.from(el('lasCalcVars').querySelectorAll('input[type="checkbox"]:checked')).map((cb) => cb.value);
        const def = {
          mnem: el('lasCalcName').value.trim(),
          unit: el('lasCalcUnit').value.trim(),
          formula: el('lasCalcFormula').value.trim(),
          vars,
        };
        try {
          // Validar TODO antes de renombrar: si la fórmula falla, la
          // calculada conserva su nombre y sus dependientes intactos.
          const cleanDef = U.sanitizeCalculatedDef(def);
          if (!cleanDef) throw new Error('Definición no válida: nombre simple (letras, dígitos, _), fórmula y al menos una curva marcada. Las curvas con espacios o guion se escriben entre corchetes, p. ej. [PRESION DE BOMBA (psi)].');
          const compiledCheck = U.compileFormula(cleanDef.formula, cleanDef.vars);
          compiledCheck.vars.forEach((v) => {
            if (!curveByMnem(v, state)) throw new Error('La curva «' + v + '» no existe en este pozo.');
          });
          if (editingCalcMnem && editingCalcMnem !== def.mnem
            && curveByMnem(def.mnem, state)) {
            throw new Error('Ya existe una curva llamada «' + def.mnem + '». Elige otro nombre.');
          }
          pushUndo(editingCalcMnem ? 'editar curva calculada' : 'crear curva calculada');
          if (editingCalcMnem && editingCalcMnem !== def.mnem) {
            renameCalculatedCurve(state, editingCalcMnem, def.mnem);
          }
          const curve = upsertCalculatedCurve(state, def);
          recalcCalculatedCurves(state, curve.mnem);
          editingCalcMnem = null;
          const ti = addEntryToTrack(state, curve.mnem);
          closeModal('lasCalcModal');
          renderCurveList(); renderTracks(domain); renderBoxCards(); scheduleWorkspaceSave();
          showNotice('Curva calculada «' + curve.mnem + '» guardada' + (ti >= 0 ? ' en la pista ' + (ti + 1) : ' (ya estaba en una pista)') + '.');
        } catch (err) {
          msg.textContent = err.message;
        }
      });

      function buildTemplateData(state, domain) {
        return sanitizeTemplate({ domain: domain, tracks: state.tracks, trackWidths: state.trackWidths,
          colors: state.colors, curveScales: state.curveScales, trackNames: state.trackNames,
          curveStyles: state.curveStyles, monitorCurves: state.monitorCurves,
          calculatedDefs: state.curves.filter((c) => c.calculated).map((c) => c.calculated) });
      }
      async function doSaveTemplate(name, state, domain, dest) {
        if (!state) return false;
        const cleanName = String(name).trim().slice(0, 80);
        const data = buildTemplateData(state, domain);
        if (!data) { showNotice('No se pudo guardar la plantilla.'); return false; }
        if (dest === 'local') {
          customTemplates[cleanName] = data;
          if (!saveCustomTemplates()) return false;
          currentTemplateName = cleanName;
          currentTemplateRef = { kind: 'local', id: null, name: cleanName, domain };
          renderTemplateOptions();
          if (templateSelect) templateSelect.value = 'custom_' + cleanName;
          showNotice('Plantilla guardada en este navegador: ' + cleanName);
          scheduleWorkspaceSave();
          return true;
        }
        try {
          const result = await apiJson('/api/templates', { method: 'POST',
            body: JSON.stringify({ name: cleanName, data, shared: dest === 'shared' }) });
          await loadServerTemplates();
          const t = result.template;
          currentTemplateName = t.name;
          currentTemplateRef = { kind: dest === 'shared' ? 'shared' : 'personal', id: t.id, name: t.name, domain: t.domain };
          if (templateSelect) templateSelect.value = templateValue(currentTemplateRef);
          showNotice(dest === 'shared'
            ? 'Plantilla de equipo publicada: ' + t.name + ' (visible para todos).'
            : 'Plantilla guardada en tu cuenta: ' + t.name);
          scheduleWorkspaceSave();
          return true;
        } catch (err) {
          showNotice(err.message + ' Puedes guardarla en este navegador eligiendo destino local.');
          return false;
        }
      }

      // Guardar como plantilla: diálogo propio (sin prompt), con destino
      // servidor/local/equipo (Fase D).
      if (el('lasSaveAsTemplateBtn')) el('lasSaveAsTemplateBtn').addEventListener('click', () => {
          if (!stateDepth && !stateTime) { showNotice('No hay datos cargados para guardar plantilla.'); return; }
          const wrap = el('lasSaveTemplateDomainWrap');
          if (wrap) wrap.style.display = (stateDepth && stateTime) ? '' : 'none';
          const radios = document.querySelectorAll('input[name="lasSaveDomain"]');
          radios.forEach((r) => {
            r.disabled = (r.value === 'depth' && !stateDepth) || (r.value === 'time' && !stateTime);
            r.checked = r.value === (stateDepth ? 'depth' : 'time');
          });
          if (el('lasSaveTemplateDest')) el('lasSaveTemplateDest').value = serverTemplatesLoaded ? 'personal' : 'local';
          el('lasSaveTemplateName').value = '';
          el('lasSaveTemplateMsg').textContent = '';
          openModal('lasSaveTemplateModal');
          el('lasSaveTemplateName').focus();
      });
      if (el('lasSaveTemplateForm')) el('lasSaveTemplateForm').addEventListener('submit', async (e) => {
          e.preventDefault();
          const checked = document.querySelector('input[name="lasSaveDomain"]:checked');
          const domain = checked && checked.value === 'time' ? 'time' : 'depth';
          const st = domain === 'time' ? stateTime : stateDepth;
          const msg = el('lasSaveTemplateMsg');
          if (!st) { msg.textContent = 'El dominio elegido no está activo.'; return; }
          const cleanName = el('lasSaveTemplateName').value.trim().slice(0, 80);
          if (!cleanName) { msg.textContent = 'Escribe un nombre para la plantilla.'; return; }
          if (['__proto__', 'constructor', 'prototype'].includes(cleanName)) { msg.textContent = 'Ese nombre de plantilla no está permitido.'; return; }
          const dest = el('lasSaveTemplateDest') ? el('lasSaveTemplateDest').value : 'personal';
          const exists = dest === 'local'
            ? Boolean(customTemplates[cleanName])
            : (dest === 'shared' ? serverTemplates.shared : serverTemplates.personal)
                .some((t) => t.name.toLowerCase() === cleanName.toLowerCase() && t.domain === domain);
          if (exists && !confirm('Ya existe una plantilla llamada "' + cleanName + '" en ese destino. ¿Sobrescribirla?')) return;
          if (await doSaveTemplate(cleanName, st, domain, dest)) closeModal('lasSaveTemplateModal');
      });

      // Guardar: actualiza la seleccionada según su origen.
      if (el('lasSaveTemplateBtn')) el('lasSaveTemplateBtn').addEventListener('click', async () => {
          const ref = currentTemplateRef;
          if (!ref || ref.kind === 'preset') { el('lasSaveAsTemplateBtn').click(); return; }
          const st = getState(ref.domain);
          if (!st) { showNotice('El dominio de esta plantilla no está activo.'); return; }
          if (ref.kind === 'shared' && currentUserRole !== 'admin') {
            showNotice('La plantilla de equipo solo la actualiza el administrador. Cópiala a personal para editar tu versión.');
            return;
          }
          if (!confirm('¿Sobrescribir la plantilla "' + ref.name + '" con la vista actual?')) return;
          if (ref.kind === 'local') { await doSaveTemplate(ref.name, st, ref.domain, 'local'); return; }
          const data = buildTemplateData(st, ref.domain);
          try {
            await apiJson('/api/templates/' + ref.id, { method: 'PUT', body: JSON.stringify({ name: ref.name, data }) });
            await loadServerTemplates();
            if (templateSelect) templateSelect.value = templateValue(ref);
            showNotice('Plantilla actualizada: ' + ref.name);
          } catch (err) { showNotice(err.message); }
      });

      if (el('lasDeleteTemplateBtn')) el('lasDeleteTemplateBtn').addEventListener('click', async () => {
          const ref = currentTemplateRef;
          if (!ref || ref.kind === 'preset') { showNotice('Selecciona una plantilla personalizada para eliminarla.'); return; }
          const label = ref.kind === 'shared' ? 'la plantilla de equipo' : ref.kind === 'personal' ? 'tu plantilla del servidor' : 'la plantilla local';
          if (!confirm('¿Eliminar ' + label + ' "' + ref.name + '"?' + (ref.kind === 'shared' ? ' Dejará de estar disponible para todo el equipo.' : ''))) return;
          if (ref.kind === 'local') {
            delete customTemplates[ref.name];
            if (!saveCustomTemplates()) return;
          } else {
            try { await apiJson('/api/templates/' + ref.id, { method: 'DELETE' }); }
            catch (err) { showNotice(err.message); return; }
            await loadServerTemplates();
          }
          currentTemplateName = null; currentTemplateRef = null;
          renderTemplateOptions();
          if (templateSelect) templateSelect.value = '';
          const wasHabitual = templatePrefs.habitualName === ref.name
            && templatePrefs.habitualKind === ref.kind
            && (ref.id == null || templatePrefs.habitualId === ref.id);
          if (wasHabitual) {
            templatePrefs = { autoApplyTemplate: false, habitualKind: null, habitualId: null, habitualName: null };
            await saveTemplatePrefs();
            showNotice('Plantilla eliminada: ' + ref.name + '. Era tu habitual: la preferencia se limpió.');
          } else {
            showNotice('Plantilla eliminada: ' + ref.name);
          }
      });

      function applyTemplateData(rawTpl, ref) {
        const tpl = sanitizeTemplate(rawTpl);
        if (!tpl) { showNotice('Esa plantilla no es válida.'); return false; }
        const d = tpl.domain || 'depth';
        const st = getState(d);
        if (!st) {
          showNotice('No hay datos cargados en el dominio de ' + (d === 'depth' ? 'Profundidad' : 'Tiempo') + ' para aplicar esta plantilla.');
          if (templateSelect) templateSelect.value = templateValue(currentTemplateRef);
          return false;
        }
        pushUndo('aplicar plantilla ' + ref.name);
        let skippedCalc = 0, skippedCompare = 0;
        const missingOwn = [];
        (tpl.calculatedDefs || []).forEach((def) => { try { upsertCalculatedCurve(st, def); } catch (_) { skippedCalc++; } });
        st.tracks = (tpl.tracks || []).map((t) => (t || []).filter((entry) => {
          if (!U.isCompareEntry(entry)) {
            const mnem = U.entryMnem(entry);
            if (!mnem) return false;
            if (!curveByMnem(mnem, st)) { missingOwn.push(mnem); return false; }
            return true;
          }
          const ok = Boolean(resolveEntry(entry, st, d));
          if (!ok) skippedCompare++;
          return ok;
        }));
        if (!st.tracks.length) st.tracks = [[]];
        st.trackWidths = JSON.parse(JSON.stringify(tpl.trackWidths || []));
        st.trackNames = JSON.parse(JSON.stringify(tpl.trackNames || Array(st.tracks.length).fill('')));
        st.colors = Object.assign(st.colors, tpl.colors || {});
        st.curveScales = Object.assign(st.curveScales, tpl.curveScales || {});
        st.curveStyles = Object.assign(st.curveStyles || {}, tpl.curveStyles || {});
        const wantedMonitor = JSON.parse(JSON.stringify(tpl.monitorCurves || []));
        st.monitorCurves = wantedMonitor.filter((m) => curveByMnem(m, st));
        wantedMonitor.filter((m) => !curveByMnem(m, st)).forEach((m) => missingOwn.push(m + ' (monitor)'));
        currentTemplateName = ref.name;
        currentTemplateRef = Object.assign({}, ref, { domain: d });
        if (templateSelect) templateSelect.value = templateValue(currentTemplateRef);
        renderTracks(d);
        renderCurveList();
        renderBoxCards();
        wellStripSignature = '';
        renderWellStrip();
        scheduleWorkspaceSave();
        const missingTxt = missingOwn.length
          ? ' Curvas de la plantilla ausentes en este pozo (omitidas): ' +
            Array.from(new Set(missingOwn)).slice(0, 10).join(', ') + (missingOwn.length > 10 ? '…' : '') + '.'
          : '';
        showNotice('Plantilla aplicada: ' + ref.name +
          (skippedCalc || skippedCompare ? '. Se omitieron ' + skippedCalc + ' calculadas (faltan variables) y ' + skippedCompare + ' series de comparación (pozo no cargado).' : '.') + missingTxt);
        return true;
      }
      function applyPredefinedTemplate(key) {
        let rest;
        if (key === 'drilling') rest = [ ['TORQ', 'RPM'], ['ROP'], ['WOB'], [] ];
        else if (key === 'pressures') rest = [ ['SPP'], ['GPM'], [], [] ];
        else return false;
        pushUndo('aplicar plantilla predefinida');
        currentTemplateName = null;
        currentTemplateRef = { kind: 'preset', id: null, name: key, domain: stateDepth ? 'depth' : 'time' };
        ['depth', 'time'].forEach((d) => {
          const st = getState(d);
          if (st) {
            st.tracks = JSON.parse(JSON.stringify(rest));
            st.trackWidths = Array(st.tracks.length).fill(240);
            st.trackNames = Array(st.tracks.length).fill('');
            renderTracks(d);
          }
        });
        renderCurveList();
        renderBoxCards();
        scheduleWorkspaceSave();
        const missing = [];
        ['depth', 'time'].forEach((d) => {
          const st = getState(d);
          if (!st) return;
          rest.flat().forEach((m) => { if (m && !curveByMnem(m, st) && !missing.includes(m)) missing.push(m); });
        });
        if (missing.length) showNotice('Plantilla predefinida aplicada; curvas ausentes en el pozo: ' + missing.join(', ') + '.');
        return true;
      }
      async function applyHabitualTemplateIfEnabled(loadedDomains) {
        if (!templatePrefs.autoApplyTemplate || !templatePrefs.habitualName) return;
        const kind = templatePrefs.habitualKind;
        const name = templatePrefs.habitualName;
        // Solo la primera carga de cada dominio en la sesión y solo si
        // el dominio de la plantilla es el recién cargado: cargar el
        // pozo de comparación u otro dominio no pisa el trabajo manual.
        const domains = loadedDomains && loadedDomains.size ? Array.from(loadedDomains) : [preferredDomain()];
        const freshDomains = domains.filter((d) => !habitualAppliedDomains.has(d));
        if (!freshDomains.length) return;
        const clearStaleHabitual = async (why) => {
          templatePrefs = { autoApplyTemplate: false, habitualKind: null, habitualId: null, habitualName: null };
          await saveTemplatePrefs();
          showNotice(why + ' La preferencia habitual se limpió para no avisar en cada carga.');
        };
        if (kind === 'preset') {
          const domain = stateDepth ? 'depth' : 'time';
          if (!freshDomains.includes(domain)) return;
          habitualAppliedDomains.add(domain);
          applyPredefinedTemplate(name);
          return;
        }
        if (kind === 'local') {
          const tpl = customTemplates[name];
          if (!tpl) { await clearStaleHabitual('Tu plantilla habitual local "' + name + '" ya no existe en este navegador; no se aplicó ninguna.'); return; }
          if (!freshDomains.includes(tpl.domain)) return;
          habitualAppliedDomains.add(tpl.domain);
          applyTemplateData(tpl, { kind: 'local', id: null, name, domain: tpl.domain });
          return;
        }
        if (kind === 'shared' || kind === 'personal') {
          if (!serverTemplatesLoaded) await loadServerTemplates();
          if (!serverTemplatesLoaded) return; // sin red: reintentar en otra carga, sin limpiar
          const list = kind === 'shared' ? serverTemplates.shared : serverTemplates.personal;
          const found = findServerTemplate(kind, templatePrefs.habitualId)
            || list.find((t) => t.name === name && freshDomains.includes(t.domain))
            || list.find((t) => t.name === name);
          if (!found || !found.data) {
            await clearStaleHabitual('Tu plantilla habitual "' + name + '" no está disponible en el servidor; no se aplicó ninguna.');
            return;
          }
          if (!freshDomains.includes(found.domain)) return;
          habitualAppliedDomains.add(found.domain);
          applyTemplateData(found.data, { kind, id: found.id, name: found.name, domain: found.domain });
        }
      }
      if (templateSelect) templateSelect.addEventListener('change', (e) => {
        const val = e.target.value;
        if (val === '') { currentTemplateName = null; currentTemplateRef = null; return; }
        if (val === 'drilling' || val === 'pressures') { applyPredefinedTemplate(val); return; }
        if (val.startsWith('custom_')) {
          const name = val.replace('custom_', '');
          if (customTemplates[name]) applyTemplateData(customTemplates[name], { kind: 'local', id: null, name, domain: customTemplates[name].domain });
          return;
        }
        if (val.startsWith('shared_') || val.startsWith('server_')) {
          const kind = val.startsWith('shared_') ? 'shared' : 'personal';
          const found = findServerTemplate(kind, Number(val.slice(7)));
          if (found && found.data) applyTemplateData(found.data, { kind, id: found.id, name: found.name, domain: found.domain });
          else showNotice('Esa plantilla ya no está disponible.');
        }
      });

      // MODAL DE CONFIGURACIÓN DE PISTAS Y MONITOR
      function openTrackConfig(ti, domain) {
         const state = getState(domain); if(!state) return;
         targetConfigDomain = domain;
         const entries = state.tracks[ti] || []; const body = el('lasModalBody'); const trackName = state.trackNames[ti] || '';
         const winUnit = state.indexIsTime ? 's' : 'm';
         const winDefault = state.indexIsTime ? 30 : 10;
         const presetOptions = '<option value="">Conversión…</option>' + U.UNIT_PRESETS.map((preset) =>
           '<option value="' + preset.id + '">' + escapeHTML(preset.label) + '</option>').join('');
         let html = `<div class="pxv-j-1"><label class="pxv-j-2">Identificador del Carril:</label><input class="pxv-j-3" type="text" id="lasConfigTrackName" value="${escapeHTML(trackName)}" placeholder="Ej: Parámetros Superficiales"></div><div class="pxv-j-4">Series en este carril</div><div class="pxv-j-5"><table class="las-config-table"><thead><tr><th>Serie</th><th>Ver</th><th>Color</th><th>Línea</th><th>Grosor</th><th>Escala</th><th>Min</th><th>Max</th><th>Unidad</th><th>Preset unidades</th><th>A (Factor)</th><th>B (Desfase)</th><th>Umbral mín</th><th>Umbral máx</th><th>Suavizado</th><th>Ventana (${winUnit})</th><th>Autoescala</th></tr></thead><tbody>`;
         if(entries.length === 0) { html += `<tr><td class="pxv-j-6" colspan="17">No hay curvas.</td></tr>`; }
         entries.forEach((entry, ei) => {
            const r = resolveEntry(entry, state, domain); if(!r) return;
            const s = r.style; const c = r.curve;
            // Sin Min/Max personalizados el campo va vacío (escala
            // automática convertida en el placeholder): guardar sin
            // tocar no fija la escala ni congela un valor crudo.
            const cScale = U.convertedScale(c, s);
            const cMin = cScale.customMin ? cScale.min : '';
            const cMax = cScale.customMax ? cScale.max : '';
            const sm = U.sanitizeSmoothing(s, state.indexIsTime);
            html += `<tr data-entry-idx="${ei}"><td class="pxv-j-7">${escapeHTML(r.label)}${c.calculated ? ' ƒx' : ''}</td><td class="pxv-j-8"><input type="checkbox" class="cfg-visible" ${s.visible !== false ? 'checked' : ''} aria-label="Ver ${escapeHTML(r.label)}"></td><td><input type="color" class="las-native-color cfg-color pxv-j-9" value="${U.colorToHex(r.color)}"></td><td><select class="cfg-linetype"><option value="solid" ${s.lineType === 'solid' ? 'selected' : ''}>Continua</option><option value="dashed" ${s.lineType === 'dashed' ? 'selected' : ''}>Discontinua</option></select></td><td><input type="number" class="cfg-width" step="0.5" min="0.5" max="5" value="${s.lineWidth || 1.5}"></td><td><select class="cfg-scale"><option value="lin" ${r.scale === 'lin' ? 'selected' : ''}>LIN</option><option value="log" ${r.scale === 'log' ? 'selected' : ''}>LOG</option></select></td><td><input type="number" class="cfg-min" value="${cMin}" placeholder="${Number(cScale.min.toFixed(4))}" title="Vacío = escala automática convertida (${fmt(cScale.min)})" step="any"></td><td><input type="number" class="cfg-max" value="${cMax}" placeholder="${Number(cScale.max.toFixed(4))}" title="Vacío = escala automática convertida (${fmt(cScale.max)})" step="any"></td><td><input type="text" class="cfg-unit" value="${escapeHTML(s.customUnit || c.unit || '')}"></td><td><select class="cfg-unit-preset" aria-label="Preset de unidades de ${escapeHTML(r.label)}">${presetOptions}</select></td><td><input type="number" class="cfg-factor pxv-j-10" value="${s.multiplier || 1}" step="any"></td><td><input type="number" class="cfg-offset pxv-j-10" value="${s.offset || 0}" step="any"></td><td><input type="number" class="cfg-thr-min" value="${s.thresholdMin == null ? '' : s.thresholdMin}" step="any" placeholder="—" aria-label="Umbral mínimo de ${escapeHTML(r.label)}"></td><td><input type="number" class="cfg-thr-max" value="${s.thresholdMax == null ? '' : s.thresholdMax}" step="any" placeholder="—" aria-label="Umbral máximo de ${escapeHTML(r.label)}"></td><td class="pxv-j-8"><input type="checkbox" class="cfg-smoothing" ${sm.smoothing ? 'checked' : ''} aria-label="Suavizado visual de ${escapeHTML(r.label)}"></td><td><input type="number" class="cfg-smoothing-window" value="${sm.smoothingWindow || winDefault}" step="any" min="${state.indexIsTime ? 1 : 0.1}" max="${state.indexIsTime ? 3600 : 500}" aria-label="Ventana de suavizado en ${winUnit}"></td><td><button type="button" class="las-demo-btn cfg-autoscale" data-entry-idx="${ei}" title="Escala P1–P99 del rango visible">P1–P99</button></td></tr>`;
         });
         html += '</tbody></table></div>';
         const compareEntries = entries.map((entry, ei) => ({ entry, ei, r: resolveEntry(entry, state, domain) }))
           .filter((x) => x.r && x.r.isCompare);
         if (compareEntries.length) {
           const alignUnit = state.indexIsTime ? 'min' : 'm';
           const steps = state.indexIsTime ? [-60, -10, 10, 60] : [-10, -1, 1, 10];
           html += '<div class="las-align-box"><div class="pxv-j-4">Alineación de comparación</div>' +
             '<p class="pxv-help-note">Desplazamiento en ' + (state.indexIsTime ? 'minutos' : 'metros') +
             ' de la serie comparada para correlacionar formaciones o turnos. Se aplica en gráfica, tooltip, medición (con delta), CSV y PNG, y se guarda en autoguardado y plantilla. Positivo = la comparación se mueve hacia ' +
             (state.indexIsTime ? 'adelante en el tiempo' : 'mayor profundidad') + '.</p>' +
             compareEntries.map(({ ei, r }) => {
               const shown = state.indexIsTime ? alignOffsetOf(r) / 60000 : alignOffsetOf(r);
               return '<div class="las-align-row" data-align-idx="' + ei + '"><span>' + escapeHTML(r.label) + '</span>' +
                 steps.slice(0, 2).map((st) => '<button type="button" class="las-demo-btn las-align-step" data-step="' + st + '">' + st + '</button>').join('') +
                 '<input type="number" class="cfg-align pxv-input" step="any" value="' + U.fmtNum(shown, 2) +
                 '" aria-label="Desplazamiento de ' + escapeHTML(r.label) + ' en ' + alignUnit + '"><span>' + alignUnit + '</span>' +
                 steps.slice(2).map((st) => '<button type="button" class="las-demo-btn las-align-step" data-step="' + st + '">+' + st + '</button>').join('') +
                 '<button type="button" class="las-demo-btn las-align-reset">Restablecer</button></div>';
             }).join('') + '</div>';
         }
         html += `<p class="pxv-help-note">Umbrales: referencia visual en pista y monitor, no alarma certificada. Déjalos vacíos para no vigilar. Autoescala P1–P99 usa el rango visible y rellena Min/Max; se aplica al guardar.</p><p class="pxv-help-note">Suavizado: promedio móvil centrado SOLO visual, apagado por defecto. La línea suavizada va sobre la original tenue; no cambia datos, estadísticas ni exportación. Ventana en ${state.indexIsTime ? 'segundos (1–3600, defecto 30)' : 'metros (0.1–500, defecto 10)'}.</p><p class="pxv-help-note">Preset de unidades: rellena factor, desfase y unidad destino con el factor exacto; puedes ajustarlos después. Se aplica al guardar y nunca se convierte solo al cargar.</p>`; body.innerHTML = html;
         body.querySelectorAll('.cfg-unit-preset').forEach((sel) => sel.addEventListener('change', () => {
            const preset = U.unitPresetById(sel.value); if (!preset) return;
            const tr = sel.closest('tr');
            // Min/Max se transforman a la nueva escala para que la
            // curva no quede aplastada contra un borde.
            const adj = U.presetScaleAdjustment(preset, {
              factor: parseFloat(tr.querySelector('.cfg-factor').value),
              offset: parseFloat(tr.querySelector('.cfg-offset').value),
              min: tr.querySelector('.cfg-min').value,
              max: tr.querySelector('.cfg-max').value,
            });
            tr.querySelector('.cfg-factor').value = adj.factor;
            tr.querySelector('.cfg-offset').value = adj.offset;
            tr.querySelector('.cfg-unit').value = adj.unit;
            if (adj.min !== undefined) tr.querySelector('.cfg-min').value = Number(adj.min.toFixed(6));
            if (adj.max !== undefined) tr.querySelector('.cfg-max').value = Number(adj.max.toFixed(6));
            showNotice('Conversión ' + preset.label + ': ' + preset.note + '. Min/Max personalizados ajustados a la nueva escala (vacío sigue en automático convertido); se aplica al guardar.');
         }));
         body.querySelectorAll('.cfg-autoscale').forEach((btn) => btn.addEventListener('click', () => {
            const entry = (state.tracks[ti] || [])[Number(btn.dataset.entryIdx)];
            const r = resolveEntry(entry, state, domain); if (!r) return;
            const tr = btn.closest('tr');
            const factor = parseFloat(tr.querySelector('.cfg-factor').value) || 1;
            const off = parseFloat(tr.querySelector('.cfg-offset').value) || 0;
            const i1 = findNearestIndexIn(state.rangeTop - alignOffsetOf(r), r.indexData); const i2 = findNearestIndexIn(state.rangeBottom - alignOffsetOf(r), r.indexData);
            const sc = U.percentileScale(r.curve.data, Math.min(i1, i2), Math.max(i1, i2), factor, off, 1, 99);
            if (!sc) { showNotice('Sin datos en el rango visible para autoescalar ' + r.label + '.'); return; }
            tr.querySelector('.cfg-min').value = Number(sc.min.toFixed(4));
            tr.querySelector('.cfg-max').value = Number(sc.max.toFixed(4));
            showNotice('Autoescala P1–P99 para ' + r.label + ': ' + U.fmtNum(sc.min) + ' a ' + U.fmtNum(sc.max) + ' (se aplica al guardar).');
         }));
         body.querySelectorAll('.las-align-row').forEach((row) => {
            const input = row.querySelector('.cfg-align');
            row.querySelectorAll('.las-align-step').forEach((btn) => btn.addEventListener('click', () => {
              input.value = U.fmtNum((parseFloat(input.value) || 0) + Number(btn.dataset.step), 2);
            }));
            const reset = row.querySelector('.las-align-reset');
            if (reset) reset.addEventListener('click', () => { input.value = '0'; });
         });
         openModal('lasConfigModal'); el('lasModalSaveBtn').onclick = () => saveTrackConfig(ti, targetConfigDomain);
      }
      function saveTrackConfig(ti, domain) {
         const state = getState(domain); if(!state) return;
         // Validar todo antes de guardar nada: factor 0, Min>=Max o
         // log con Min<=0 se avisan y el diálogo queda abierto.
         let validationError = null;
         el('lasModalBody').querySelectorAll('tr[data-entry-idx]').forEach(tr => {
            if (validationError) return;
            const entry = (state.tracks[ti] || [])[Number(tr.dataset.entryIdx)];
            const r = resolveEntry(entry, state, domain); if (!r) return;
            const err = U.validateStyleInput({
              min: tr.querySelector('.cfg-min').value,
              max: tr.querySelector('.cfg-max').value,
              factor: tr.querySelector('.cfg-factor').value,
              scale: tr.querySelector('.cfg-scale').value,
            });
            if (err) validationError = r.label + ': ' + err;
         });
         if (validationError) { showNotice(validationError); return; }
         pushUndo('configuración de pista');
         state.trackNames[ti] = el('lasConfigTrackName').value.trim();
         el('lasModalBody').querySelectorAll('tr[data-entry-idx]').forEach(tr => {
            const entry = (state.tracks[ti] || [])[Number(tr.dataset.entryIdx)];
            const r = resolveEntry(entry, state, domain); if (!r) return;
            const key = r.key;
            if(!state.curveStyles[key]) state.curveStyles[key] = {}; const s = state.curveStyles[key];
            state.colors[key] = tr.querySelector('.cfg-color').value; state.curveScales[key] = tr.querySelector('.cfg-scale').value;
            s.visible = tr.querySelector('.cfg-visible').checked; s.lineType = tr.querySelector('.cfg-linetype').value; s.lineWidth = parseFloat(tr.querySelector('.cfg-width').value) || 1.5;
            let pMin = parseFloat(tr.querySelector('.cfg-min').value), pMax = parseFloat(tr.querySelector('.cfg-max').value); s.customMin = isNaN(pMin) ? undefined : pMin; s.customMax = isNaN(pMax) ? undefined : pMax;
            s.customUnit = tr.querySelector('.cfg-unit').value.trim();
            let pFact = parseFloat(tr.querySelector('.cfg-factor').value); s.multiplier = isNaN(pFact) ? 1 : pFact;
            let pOff = parseFloat(tr.querySelector('.cfg-offset').value); s.offset = isNaN(pOff) ? 0 : pOff;
            const thr = U.sanitizeThresholds({ thresholdMin: tr.querySelector('.cfg-thr-min').value, thresholdMax: tr.querySelector('.cfg-thr-max').value });
            s.thresholdMin = thr.thresholdMin; s.thresholdMax = thr.thresholdMax;
            const sm = U.sanitizeSmoothing({ smoothing: tr.querySelector('.cfg-smoothing').checked,
              smoothingWindow: parseFloat(tr.querySelector('.cfg-smoothing-window').value) }, state.indexIsTime);
            s.smoothing = sm.smoothing; s.smoothingWindow = sm.smoothingWindow;
         });
         el('lasModalBody').querySelectorAll('.las-align-row').forEach((row) => {
            const entry = (state.tracks[ti] || [])[Number(row.dataset.alignIdx)];
            const r = resolveEntry(entry, state, domain); if (!r) return;
            const shown = parseFloat(row.querySelector('.cfg-align').value);
            const raw = isFinite(shown) ? (state.indexIsTime ? shown * 60000 : shown) : 0;
            if (!state.curveStyles[r.key]) state.curveStyles[r.key] = {};
            state.curveStyles[r.key].alignOffset = U.sanitizeAlignOffset(raw, state.indexIsTime);
         });
         closeModal('lasConfigModal'); renderCurveList(); renderTracks(domain); renderBoxCards(); wellStripSignature = ''; renderWellStrip(); scheduleWorkspaceSave();
      }

      if(el('lasBoxConfigBtn')) el('lasBoxConfigBtn').addEventListener('click', () => {
         const body = el('lasMonitorModalBody'); body.innerHTML = '';
         const monitorSearch = el('lasMonitorSearch');
         if (monitorSearch) monitorSearch.value = '';
         ['depth', 'time'].forEach(d => {
             const st = getState(d);
             if(!st || !st.curves) return;
             const monitorSelection = st.monitorCurves || [];
             body.innerHTML += `<div class="pxv-j-11">${d === 'depth' ? 'Variables de Profundidad' : 'Variables de Tiempo'}</div>`;
             st.curves.forEach(c => {
                 if(c === st.depth) return;
                 const isChecked = monitorSelection.includes(c.mnem);
                 body.innerHTML += `<label class="pxv-j-12"><input type="checkbox" data-domain="${d}" value="${escapeHTML(c.mnem)}" ${isChecked ? 'checked' : ''}> ${escapeHTML(c.mnem)}</label>`;
             });
         });
         if (!body.children.length) body.innerHTML = '<div class="las-box-empty">Carga datos primero para elegir curvas del monitor.</div>';
         openModal('lasMonitorModal');
      });
      if (el('lasMonitorSearch')) el('lasMonitorSearch').addEventListener('input', (e) => {
         const q = e.target.value.toLowerCase().trim();
         const body = el('lasMonitorModalBody');
         if (!body) return;
         body.querySelectorAll('label.pxv-j-12').forEach((label) => {
           label.style.display = (!q || label.textContent.toLowerCase().includes(q)) ? '' : 'none';
         });
         // Encabezado de dominio solo si le queda alguna curva visible.
         body.querySelectorAll('.pxv-j-11').forEach((head) => {
           let node = head.nextElementSibling;
           let anyVisible = false;
           while (node && !node.classList.contains('pxv-j-11')) {
             if (node.style.display !== 'none') anyVisible = true;
             node = node.nextElementSibling;
           }
           head.style.display = anyVisible ? '' : 'none';
         });
      });

      if(el('lasMonitorSaveBtn')) el('lasMonitorSaveBtn').addEventListener('click', () => {
         pushUndo('curvas del monitor');
         if(stateDepth) stateDepth.monitorCurves = [];
         if(stateTime) stateTime.monitorCurves = [];
         const checks = el('lasMonitorModalBody').querySelectorAll('input[type="checkbox"]:checked');
         checks.forEach(cb => {
             const d = cb.getAttribute('data-domain');
             const st = getState(d);
             if(st) st.monitorCurves.push(cb.value);
         });
         closeModal('lasMonitorModal');
         renderBoxCards();
         scheduleWorkspaceSave();
      });

      // Parsers LAS/Excel: en parse-core.js, ejecutados en Web Worker
      // (parse-worker.js) con respaldo en hilo principal.

      // --- FUNCIONES DE FUSIÓN E INTERPOLACIÓN ---
      function getInterpolatedValue(targetX, srcXArr, srcYArr) {
          return U.interpolateAt(targetX, srcXArr, srcYArr);
      }

      // Fusión/interpolación por trozos (Paquete C): alinea cada
      // curva en bloques de filas cediendo el hilo, con progreso en
      // el modal de carga y cancelación. Las curvas se preparan en
      // staging y solo entran al pozo al terminar: cancelar no deja
      // una fusión a medias. Interpolación O(n+m) con alignSeries
      // (antes búsqueda binaria por fila y curva).
      async function mergeParsedIntoActive(parsed, fileName, targetIdx, hooks) {
          const renamed = [];
          const targetWell = lasWells[targetIdx];
          const targetDepth = targetWell.depth.data;
          const sourceDepth = parsed.depth.data;
          const toMerge = parsed.curves.filter((c) => c !== parsed.depth);
          const totalWork = Math.max(1, toMerge.length * targetDepth.length);
          let doneWork = 0;
          const staged = [];
          const taken = new Set(targetWell.curves.map((tc) => tc.mnem));
          for (const c of toMerge) {
              let mnem = c.mnem; let counter = 2; // convención _2, _3… (como duplicados al parsear)
              while (taken.has(mnem)) {
                  mnem = `${c.mnem}_${counter}`; counter++;
              }
              taken.add(mnem);
              if (mnem !== c.mnem) renamed.push(c.mnem + ' → ' + mnem);
              const mergedData = new Float64Array(targetDepth.length);
              let cMin = Infinity, cMax = -Infinity;
              const CHUNK = 65536;
              for (let a = 0; a < targetDepth.length; a += CHUNK) {
                  if (hooks && hooks.isCancelled && hooks.isCancelled()) throw new Error('cancelado');
                  const b = Math.min(targetDepth.length, a + CHUNK);
                  const slice = targetDepth.subarray ? targetDepth.subarray(a, b) : targetDepth.slice(a, b);
                  const aligned = U.alignSeries(slice, sourceDepth, c.data);
                  mergedData.set(aligned, a);
                  for (let i = 0; i < aligned.length; i++) {
                      const val = aligned[i];
                      if (isFinite(val)) {
                          if (val < cMin) cMin = val;
                          if (val > cMax) cMax = val;
                      }
                  }
                  doneWork += (b - a);
                  if (hooks && hooks.onProgress) hooks.onProgress(doneWork / totalWork, mnem);
                  if (b < targetDepth.length || toMerge.length > 1) {
                      await new Promise((resolve) => setTimeout(resolve, 0));
                  }
              }
              if (!isFinite(cMin)) { cMin = 0; cMax = 1; }
              staged.push({ mnem, unit: c.unit, desc: c.desc || c.mnem, min: cMin, max: cMax, data: mergedData, sourceFile: fileName || 'Archivo Secundario' });
          }
          if (hooks && hooks.isCancelled && hooks.isCancelled()) throw new Error('cancelado');
          staged.forEach((newCurve) => {
              targetWell.curves.push(newCurve);
              const colorIdx = targetWell.curves.length % PALETTE.length;
              targetWell.colors[newCurve.mnem] = PALETTE[colorIdx];
              targetWell.curveScales[newCurve.mnem] = 'lin';
              targetWell.curveStyles[newCurve.mnem] = { visible: true, lineType: 'solid', lineWidth: 1.5, customMin: undefined, customMax: undefined, customUnit: newCurve.unit, multiplier: 1, offset: 0, thresholdMin: null, thresholdMax: null };
          });
          clearUndo(); // fusionar añade curvas: la vista anterior ya no aplica tal cual
          renderCurveList();
          if(targetWell === stateDepth) updateCanvases('depth');
          if(targetWell === stateTime) updateCanvases('time');
          return renamed;
      }

      // Actualizar un pozo con archivo nuevo: reemplaza datos sin
      // fusionar, conserva pistas/anotaciones/umbrales/estilos por
      // mnemotécnico, plantilla/vista, monitor y rango (si la vista
      // seguía el fondo, sigue el fondo nuevo). Avisa filas nuevas,
      // rango nuevo y curvas nuevas o desaparecidas.
      function replaceWellData(idx, parsed, fileName, preConfirmed) {
        const well = lasWells[idx];
        const lines = [];
        if (!well) return { applied: false, lines: ['No se encontró el pozo a actualizar; no se cargó.'] };
        const oldMnems = well.curves.filter((c) => c !== well.depth && !c.calculated).map((c) => c.mnem);
        const newMnems = parsed.curves.filter((c) => c !== parsed.depth).map((c) => c.mnem);
        const diff = U.diffWellUpdate(
          { indexData: well.depth.data, mnems: oldMnems },
          { indexData: parsed.depth.data, mnems: newMnems });
        const rangeTxt = (min, max) => parsed.indexIsTime
          ? U.formatDateTime(min) + ' a ' + U.formatDateTime(max)
          : U.fmtNum(min, 1) + ' a ' + U.fmtNum(max, 1) + ' m';
        const diffLines = [
          'Filas: ' + diff.oldRows.toLocaleString('es-MX') + ' → ' + diff.newRows.toLocaleString('es-MX') +
            ' (' + (diff.rowsDelta >= 0 ? '+' : '') + diff.rowsDelta.toLocaleString('es-MX') + ')' +
            (diff.rowsBeyondOldRange ? '; ' + diff.rowsBeyondOldRange.toLocaleString('es-MX') + ' filas fuera del rango anterior' : '') + '.',
          'Rango: ' + rangeTxt(diff.oldMin, diff.oldMax) + ' → ' + rangeTxt(diff.newMin, diff.newMax) + '.',
          diff.addedMnems.length ? 'Curvas nuevas: ' + diff.addedMnems.join(', ') + '.' : 'Sin curvas nuevas.',
          diff.removedMnems.length
            ? 'Curvas que ya no vienen (quedan fuera de pistas/monitor; su configuración se conserva por si vuelven): ' + diff.removedMnems.join(', ') + '.'
            : 'Ninguna curva desapareció.',
        ];
        if (!preConfirmed && !confirm('Actualizar «' + wellDisplayName(well, idx) + '» con «' + fileName +
          '» reemplazando sus datos (sin fusionar) y conservando pistas, anotaciones, umbrales y vista?\n\n' +
          diffLines.join('\n') + '\n\nEsta actualización de datos no se puede deshacer.')) {
          return { applied: false, lines: [fileName + ': actualización cancelada; el pozo quedó como estaba y el archivo no se cargó.'] };
        }
        const oldName = wellDisplayName(well, idx);
        const oldFileName = well.fileName || '';
        const calcDefs = well.curves.filter((c) => c.calculated).map((c) => c.calculated)
          .concat(well.pendingCalculatedDefs || []);
        const wasFollowingBottom = well.rangeBottom >= well.fullMax - Math.max(1e-9, Math.abs(well.fullMax) * 1e-9);
        const span = well.rangeBottom - well.rangeTop;
        well.curves = parsed.curves;
        well.depth = parsed.depth;
        well.indexIsTime = !!parsed.indexIsTime;
        well.wellInfo = parsed.wellInfo || {}; // identidad del archivo nuevo, no la anterior
        well.fileName = fileName;
        well.loadedAt = Date.now();
        well.curves.forEach((c, i) => {
          c.sourceFile = fileName || 'Archivo Principal';
          if (!well.colors[c.mnem]) well.colors[c.mnem] = PALETTE[i % PALETTE.length];
          if (!well.curveScales[c.mnem]) well.curveScales[c.mnem] = 'lin';
          if (!well.curveStyles[c.mnem]) {
            well.curveStyles[c.mnem] = { visible: true, lineType: 'solid', lineWidth: 1.5,
              customMin: undefined, customMax: undefined, customUnit: c.unit, multiplier: 1, offset: 0,
              thresholdMin: null, thresholdMax: null, alignOffset: 0 };
          }
        });
        well.fullMin = diff.newMin; well.fullMax = diff.newMax;
        if (wasFollowingBottom) {
          well.rangeBottom = well.fullMax;
          well.rangeTop = Math.max(well.fullMin, well.fullMax - span);
        } else {
          well.rangeTop = Math.max(well.fullMin, Math.min(well.rangeTop, well.fullMax));
          well.rangeBottom = Math.max(well.rangeTop, Math.min(well.rangeBottom, well.fullMax));
          if (well.rangeBottom <= well.rangeTop) { well.rangeTop = well.fullMin; well.rangeBottom = well.fullMax; }
        }
        if (well.selection && (Math.min(well.selection.start, well.selection.end) < well.fullMin
            || Math.max(well.selection.start, well.selection.end) > well.fullMax)) {
          well.selection = null;
          lines.push('La selección medida quedó fuera del rango nuevo y se retiró.');
        }
        // Calculadas: se recalculan sobre los datos nuevos; si faltan
        // variables, la definición se conserva y se avisa.
        const skippedCalc = [];
        well.pendingCalculatedDefs = [];
        calcDefs.forEach((def) => {
          try { upsertCalculatedCurve(well, def); }
          catch (_) { skippedCalc.push(def.mnem); well.pendingCalculatedDefs.push(def); }
        });
        if (skippedCalc.length) {
          lines.push('Curvas calculadas sin recalcular (faltan variables en el archivo nuevo; definición conservada): ' + skippedCalc.join(', ') + '.');
        }
        // Comparaciones de otros pozos contra este: identidad nueva
        // (nombre/archivo) y claves de estilo migradas, sin perder
        // desplazamiento ni umbrales de la comparación.
        const newName = wellDisplayName(well, idx);
        if (newName !== oldName) {
          (well.annotations || []).forEach((a) => { a.wellName = newName; });
          lines.push('Nombre del pozo actualizado: «' + oldName + '» → «' + newName + '» (identidad del archivo nuevo).');
        }
        if (newName !== oldName || fileName !== oldFileName) {
          lasWells.forEach((other, oi) => {
            if (oi === idx || !Array.isArray(other.tracks)) return;
            other.tracks.forEach((track) => (track || []).forEach((entry) => {
              if (!U.isCompareEntry(entry)) return;
              const pointsHere = entry.wellIdx === idx ||
                (entry.wellIdx == null && entry.wellName === oldName && (entry.fileName || '') === oldFileName);
              if (!pointsHere) return;
              const oldKey = U.entryKey(entry);
              entry.wellName = newName;
              entry.fileName = fileName;
              const newKey = U.entryKey(entry);
              if (oldKey !== newKey) {
                ['colors', 'curveScales', 'curveStyles'].forEach((bag) => {
                  if (other[bag] && other[bag][oldKey] !== undefined && other[bag][newKey] === undefined) {
                    other[bag][newKey] = other[bag][oldKey];
                  }
                  if (other[bag]) delete other[bag][oldKey];
                });
              }
            }));
          });
        }
        clearUndo(); // la vista vieja no debe reaplicarse sobre datos nuevos
        lines.unshift(fileName + ': pozo «' + newName + '» actualizado conservando pistas, anotaciones, umbrales y vista (sin fusionar).');
        lines.push.apply(lines, diffLines);
        switchWell(idx);
        renderCurveList(); renderBoxCards(); updateEventsCount(); updateFooterStatus(); refreshDataAge();
        scheduleWorkspaceSave();
        return { applied: true, lines };
      }
      function applyParsed(parsed, fileName) {
        const newWell = {
           curves: parsed.curves, depth: parsed.depth, indexIsTime: !!parsed.indexIsTime,
           wellInfo: parsed.wellInfo || {}, fileName: fileName, colors: {}, curveScales: {},
           curveStyles: {}, trackNames: [], markers: [], annotations: [], tracks: [], trackWidths: [], monitorCurves: [],
           selection: null, rangeTop: null, rangeBottom: null, fullMin: null, fullMax: null,
           scrollBarEl: null, scrollContentEl: null, isSyncingScroll: false, searchQuery: '',
           loadedAt: Date.now()
        };
        
        newWell.curves.forEach((c, i) => { 
            c.sourceFile = fileName || 'Archivo Principal'; 
            newWell.colors[c.mnem] = PALETTE[i % PALETTE.length]; 
            newWell.curveScales[c.mnem] = 'lin'; 
            newWell.curveStyles[c.mnem] = { visible: true, lineType: 'solid', lineWidth: 1.5, customMin: undefined, customMax: undefined, customUnit: c.unit, multiplier: 1, offset: 0, thresholdMin: null, thresholdMax: null }; 
        });
        
        let rTop = Infinity, rBot = -Infinity; const dData = newWell.depth.data;
        for(let i = 0; i < dData.length; i++) { let v = dData[i]; if(!isNaN(v) && isFinite(v)) { if (v < rTop) rTop = v; if (v > rBot) rBot = v; } }
        if (rTop === Infinity || rBot === -Infinity) { rTop = 0; rBot = 100; } 
        
        newWell.fullMin = rTop; 
        newWell.fullMax = rBot;
        newWell.rangeBottom = rBot;
        
        if (newWell.indexIsTime) {
            const msIn24h = 24 * 60 * 60 * 1000;
            newWell.rangeTop = Math.max(rTop, rBot - msIn24h);
        } else {
            newWell.rangeTop = Math.max(rTop, rBot - 1000); 
        }

        const others = newWell.curves.filter(c => c !== newWell.depth);
        const domain = newWell.indexIsTime ? 'time' : 'depth';
        // Primer minuto: vista rápida por favoritas o plantilla de
        // equipo si existen (la habitual, si está activada, se aplica
        // después y manda). Sin favoritas ni plantilla de equipo,
        // primeras curvas del archivo, explicado en el resumen.
        const habitualWillApply = Boolean(templatePrefs.autoApplyTemplate && templatePrefs.habitualName
          && !habitualAppliedDomains.has(domain));
        let teamTpl = null;
        let teamMnems = [];
        if (!habitualWillApply && !favoriteCurves.some((m) => others.some((c) => c.mnem === m))
            && !lasWells.some((w) => !!w.indexIsTime === newWell.indexIsTime)) {
          const found = (serverTemplates.shared || []).find((t) => t.domain === domain && t.data);
          if (found) {
            teamTpl = sanitizeTemplate(found.data);
            if (teamTpl) {
              teamMnems = [];
              (teamTpl.tracks || []).forEach((t) => (t || []).forEach((entry) => {
                if (!U.isCompareEntry(entry)) teamMnems.push(U.entryMnem(entry));
              }));
              (teamTpl.monitorCurves || []).forEach((m) => teamMnems.push(m));
              teamTpl = Object.assign({}, teamTpl, { _name: found.name });
            }
          }
        }
        const quickPlan = habitualWillApply
          ? { source: 'habitual', mnems: others.map((c) => c.mnem) }
          : U.quickViewPlan({
              available: others.map((c) => c.mnem),
              favorites: favoriteCurves,
              templateMnems: teamMnems,
            });
        let quick = '';
        let overflowMnems = [];
        if (quickPlan.source === 'plantilla-equipo' && teamTpl) {
          newWell.tracks = (teamTpl.tracks || []).map((t) => (t || [])
            .filter((entry) => !U.isCompareEntry(entry) && others.some((c) => c.mnem === U.entryMnem(entry))));
          if (!newWell.tracks.length || !newWell.tracks.some((t) => t.length)) {
            newWell.tracks = [quickPlan.mnems.slice(0, 10)];
          }
          newWell.trackWidths = (teamTpl.trackWidths || []).slice(0, newWell.tracks.length);
          while (newWell.trackWidths.length < newWell.tracks.length) newWell.trackWidths.push(240);
          newWell.trackNames = (teamTpl.trackNames || []).slice(0, newWell.tracks.length);
          while (newWell.trackNames.length < newWell.tracks.length) newWell.trackNames.push('');
          newWell.colors = Object.assign(newWell.colors, teamTpl.colors || {});
          newWell.curveScales = Object.assign(newWell.curveScales, teamTpl.curveScales || {});
          newWell.curveStyles = Object.assign(newWell.curveStyles, teamTpl.curveStyles || {});
          newWell.monitorCurves = (teamTpl.monitorCurves || []).filter((m) => others.some((c) => c.mnem === m)).slice(0, 8);
          if (!newWell.monitorCurves.length) newWell.monitorCurves = quickPlan.mnems.slice(0, 4);
          quick = 'Vista rápida: plantilla de equipo «' + teamTpl._name + '» aplicada al cargar (curvas presentes: ' +
            quickPlan.mnems.join(', ') + '). Puedes cambiarla en Plantillas.';
        } else {
          const chosen = quickPlan.source === 'favoritas'
            ? others.filter((c) => quickPlan.mnems.includes(c.mnem))
            : others;
          const plan = U.planInitialTracks(chosen.length);
          newWell.tracks = plan.tracks.map((idxs) => idxs.map((i) => chosen[i].mnem));
          newWell.trackWidths = Array(newWell.tracks.length).fill(240);
          newWell.trackNames = Array(newWell.tracks.length).fill('');
          overflowMnems = plan.overflow.map((i) => chosen[i].mnem);
          newWell.monitorCurves = chosen.slice(0, 4).map((c) => c.mnem);
          if (quickPlan.source === 'favoritas') {
            quick = 'Vista rápida: tus favoritas presentes en el archivo (' + quickPlan.mnems.join(', ') +
              ') en pistas y monitor. El resto de curvas está en el explorador.';
          } else if (quickPlan.source === 'habitual') {
            quick = 'Vista rápida: se aplica tu plantilla habitual al terminar la carga.';
          } else {
            quick = 'Vista inicial: primeras curvas del archivo en pistas y monitor' +
              (favoriteCurves.length ? ' (tus favoritas no vienen en este archivo)' : ' (sin favoritas ni plantilla de equipo para este dominio)') +
              '. Marca favoritas con la estrella o guarda una plantilla para la próxima carga.';
          }
        }

        lasWells.push(newWell); clearUndo(); switchWell(lasWells.length - 1);
        return { well: newWell, overflowMnems, quick };
      }

      // RENDERIZADO DEL EXPLORADOR JERÁRQUICO COMPLETO
      function setUserName(fullName) {
          const nameEl = el('lasUserName');
          if (!nameEl) return;
          const full = String(fullName || '').trim();
          const words = full.split(/\s+/).filter(Boolean);
          const initials = words.length > 1
            ? (words[0][0] + words[1][0]).toUpperCase()
            : full.slice(0, 2).toUpperCase();
          nameEl.innerHTML = '<span class="las-user-full">' + escapeHTML(full) + '</span>' +
            '<span class="las-user-initials" aria-hidden="true">' + escapeHTML(initials) + '</span>';
          nameEl.title = full ? 'Usuario actual: ' + full : 'Usuario actual';
          nameEl.setAttribute('aria-label', full ? 'Usuario actual: ' + full : 'Usuario actual');
      }
      function renderWellInfo() {
          let name = '';
          if (stateDepth && stateTime) {
             let dName = (stateDepth.wellInfo && stateDepth.wellInfo.WELL) || stateDepth.fileName;
             let tName = (stateTime.wellInfo && stateTime.wellInfo.WELL) || stateTime.fileName;
             name = (dName === tName) ? dName : (dName + ' / ' + tName);
          }
          else if (stateDepth) name = (stateDepth.wellInfo && stateDepth.wellInfo.WELL) || stateDepth.fileName;
          else if (stateTime) name = (stateTime.wellInfo && stateTime.wellInfo.WELL) || stateTime.fileName;
          if (centralWellName) {
            centralWellName.textContent = name || '';
            centralWellName.title = name ? 'Pozo activo: ' + name : 'Sin pozo cargado';
            centralWellName.classList.toggle('is-empty', !name);
          }
          if (document.body.classList.contains('presentation')) updatePresentationBar();
      }
      function updateHeaderColor(mnem, color, domain) { 
          const wrap = domain === 'depth' ? el('lasTracksWrapDepth') : el('lasTracksWrapTime');
          if(!wrap) return; 
          wrap.querySelectorAll(`.las-th-name[data-mnem="${escapeHTML(mnem)}"]`).forEach(span => { span.style.color = validColor(color); }); 
      }

      // Borrar un pozo cargado: quita el pozo, sus anotaciones y las
      // comparaciones de otros pozos que apuntaban a él; reindexa
      // activos y actualiza el autoguardado (si era el último, el
      // registro se borra). El resto de pozos queda intacto.
      function deleteWell(idx) {
        const well = lasWells[idx];
        if (!well) return;
        const name = wellDisplayName(well, idx);
        const annCount = (well.annotations || []).length;
        if (!confirm('¿Borrar el pozo «' + name + '» (' + (well.fileName || 'sin archivo') + ')?' +
          (annCount ? ' Se borran también sus ' + annCount + ' anotación(es).' : '') +
          ' Las comparaciones contra este pozo se retiran. Esta acción no se puede deshacer.')) return;
        const { removedCompare } = U.cleanupAfterWellDeletion(lasWells, idx);
        lasWells.splice(idx, 1);
        clearUndo();
        const adjust = (activeIdx) => activeIdx === idx ? -1 : (activeIdx > idx ? activeIdx - 1 : activeIdx);
        activeDepthIdx = adjust(activeDepthIdx);
        activeTimeIdx = adjust(activeTimeIdx);
        stateDepth = activeDepthIdx >= 0 ? lasWells[activeDepthIdx] : null;
        stateTime = activeTimeIdx >= 0 ? lasWells[activeTimeIdx] : null;
        // Si el dominio quedó sin activo pero hay pozos de ese dominio,
        // activar el primero para no dejar el panel vacío en silencio.
        if (!stateDepth) {
          const di = lasWells.findIndex((w) => !w.indexIsTime);
          if (di >= 0) { activeDepthIdx = di; stateDepth = lasWells[di]; }
        }
        if (!stateTime) {
          const ti = lasWells.findIndex((w) => w.indexIsTime);
          if (ti >= 0) { activeTimeIdx = ti; stateTime = lasWells[ti]; }
        }
        paneDepth.style.display = stateDepth ? 'flex' : 'none';
        paneTime.style.display = stateTime ? 'flex' : 'none';
        splitter.style.display = (stateDepth && stateTime) ? 'block' : 'none';
        el('lasGlobalEmpty').style.display = (stateDepth || stateTime) ? 'none' : 'flex';
        rangePanel.style.display = (stateDepth || stateTime) ? 'block' : 'none';
        el('lasRangeDepth').style.display = stateDepth ? 'block' : 'none';
        el('lasRangeTime').style.display = stateTime ? 'block' : 'none';
        if (stateDepth) {
          el('lasTopInputDepth').value = indexInputValue(stateDepth.rangeTop, stateDepth);
          el('lasBottomInputDepth').value = indexInputValue(stateDepth.rangeBottom, stateDepth);
          renderTracks('depth');
        }
        if (stateTime) {
          el('lasTopInputTime').value = indexInputValue(stateTime.rangeTop, stateTime);
          el('lasBottomInputTime').value = indexInputValue(stateTime.rangeBottom, stateTime);
          renderTracks('time');
        }
        renderWellInfo(); renderCurveList(); renderBoxCards(); updateEventsCount(); updateFooterStatus();
        scheduleWorkspaceSave();
        showNotice('Pozo borrado: ' + name + '.' +
          (removedCompare ? ' Se retiraron ' + removedCompare + ' serie(s) de comparación contra él.' : '') +
          (lasWells.length ? '' : ' No quedan pozos cargados; el autoguardado se limpió.'));
      }
      function renderCurveList() {
        if(!curveList) return; curveList.innerHTML = '';
        if (lasWells.length === 0) { curveList.innerHTML = '<div class="pxv-j-13">Carga un archivo LAS o Excel y aquí aparecerán sus curvas. Con «+ Añadir» las pasas a una pista.</div>'; return; }
        
        // Favoritas y recientes del usuario (chips para añadir sin buscar).
        const activeWellsForQuick = [stateDepth, stateTime].filter(Boolean);
        const quickMnems = [];
        const addQuick = (m, label) => {
          const exists = activeWellsForQuick.some((w) => curveByMnem(m, w));
          if (exists && !quickMnems.some((x) => x.mnem === m)) quickMnems.push({ mnem: m, label });
        };
        favoriteCurves.forEach((m) => addQuick(m, '★ ' + m));
        recentCurves.forEach((m) => addQuick(m, m));
        if (quickMnems.length && !globalSearchQuery) {
          const quick = document.createElement('div');
          quick.className = 'las-quick-section';
          const quickShown = quickMnems.slice(0, 12);
          quick.innerHTML = '<div class="las-quick-title">Favoritas y recientes' +
            (quickMnems.length > quickShown.length ? ' <span class="las-quick-more">+' + (quickMnems.length - quickShown.length) + ' más en el árbol</span>' : '') +
            '</div><div class="las-quick-row">' +
            quickShown.map((x) => '<button type="button" class="las-quick-chip" data-quick-mnem="' + escapeHTML(x.mnem) + '" title="Añadir ' + escapeHTML(x.mnem) + ' a una pista">' + escapeHTML(x.label) + '</button>').join('') + '</div>';
          quick.querySelectorAll('[data-quick-mnem]').forEach((btn) => btn.addEventListener('click', () => {
            const m = btn.dataset.quickMnem;
            const state = [stateDepth, stateTime].find((w) => w && curveByMnem(m, w));
            if (!state) { showNotice(m + ' no está en los pozos activos.'); return; }
            if (state.tracks.some((t) => t.some((e) => !U.isCompareEntry(e) && U.entryMnem(e) === m))) { showNotice(m + ' ya está en una pista.'); return; }
            let ti = state.tracks.findIndex((t) => t.length < 10);
            if (ti < 0) {
              if (state.tracks.length >= 8) { showNotice('No hay pista con espacio (máximo 8 pistas).'); return; }
              state.tracks.push([]); state.trackWidths.push(240); state.trackNames.push(''); ti = state.tracks.length - 1;
            }
            pushUndo('añadir ' + m + ' a una pista');
            state.tracks[ti].push(m);
            recordRecent(m);
            renderCurveList(); renderTracks(state.indexIsTime ? 'time' : 'depth');
            showNotice(m + ' añadida a la pista ' + (ti + 1) + '.');
          }));
          curveList.appendChild(quick);
        }
        const wellGroups = {};
        lasWells.forEach((w, idx) => {
            const wName = (w.wellInfo && w.wellInfo.WELL) || w.fileName || `Pozo ${idx + 1}`;
            if (!wellGroups[wName]) wellGroups[wName] = { time: [], depth: [] };
            if (w.indexIsTime) wellGroups[wName].time.push({ well: w, idx });
            else wellGroups[wName].depth.push({ well: w, idx });
        });

        for (const [wName, domainGroup] of Object.entries(wellGroups)) {
            const isActiveWellGroup = (activeDepthIdx >= 0 && ((lasWells[activeDepthIdx].wellInfo && lasWells[activeDepthIdx].wellInfo.WELL) || lasWells[activeDepthIdx].fileName || `Pozo ${activeDepthIdx+1}`) === wName) ||
                                      (activeTimeIdx >= 0 && ((lasWells[activeTimeIdx].wellInfo && lasWells[activeTimeIdx].wellInfo.WELL) || lasWells[activeTimeIdx].fileName || `Pozo ${activeTimeIdx+1}`) === wName);
            
            const isSearching = Boolean(globalSearchQuery);
            if (navState.wells[wName] === undefined) navState.wells[wName] = isActiveWellGroup;
            const isWellExpanded = isSearching ? true : navState.wells[wName];

            const wellEl = document.createElement('div'); wellEl.className = 'las-tree-well';
            const wellHeader = document.createElement('div'); wellHeader.tabIndex = 0; wellHeader.setAttribute('role','button');
            wellHeader.className = 'las-tree-well-header' + (isActiveWellGroup ? ' active' : '') + (isWellExpanded ? ' is-expanded' : '');
            wellHeader.setAttribute('aria-expanded', isWellExpanded ? 'true' : 'false');
            wellHeader.innerHTML = `<span aria-hidden="true">●</span><span class="pxv-j-14" title="${escapeHTML(wName)}">${escapeHTML(wName)}</span><span class="las-file-toggle pxv-j-15" aria-hidden="true">▸</span>`;
            
            const wellContent = document.createElement('div');
            wellContent.style.cssText = `margin-left:4px; padding-left:6px; border-left:2px solid ${isActiveWellGroup ? 'var(--accent)' : 'var(--line)'}; display:${isWellExpanded ? 'block' : 'none'}; padding-top:4px; padding-bottom:4px;`;

            wellHeader.addEventListener('keydown', (e) => { if (e.target.closest && e.target.closest('button,input')) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); wellHeader.click(); } });
            wellHeader.addEventListener('click', () => {
                const isCol = wellContent.style.display === 'none';
                wellContent.style.display = isCol ? 'block' : 'none';
                navState.wells[wName] = isCol;
                wellHeader.classList.toggle('is-expanded', isCol);
                wellHeader.setAttribute('aria-expanded', isCol ? 'true' : 'false');
            });

            ['depth', 'time'].forEach(domainType => {
                const domainArr = domainGroup[domainType];
                if(domainArr.length === 0) return;
                const domainKey = wName + '|' + domainType;
                
                const isActiveTarget = domainType === 'depth' ? (domainArr.some(d => d.idx === activeDepthIdx)) : (domainArr.some(d => d.idx === activeTimeIdx));
                if(navState.domains[domainKey] === undefined) navState.domains[domainKey] = isActiveTarget;
                const isDomainExpanded = isSearching ? true : navState.domains[domainKey];

                const domGroup = document.createElement('div');
                const domHeader = document.createElement('div'); domHeader.tabIndex = 0; domHeader.setAttribute('role','button');
                domHeader.className = 'las-tree-domain-header' + (isDomainExpanded ? ' is-expanded' : '');
                domHeader.setAttribute('aria-expanded', isDomainExpanded ? 'true' : 'false');
                domHeader.innerHTML = `<span class="pxv-j-17">${domainType === 'time' ? 'Tiempo' : 'Profundidad'}</span><span class="las-file-toggle pxv-j-18" aria-hidden="true">▸</span>`;

                const domContent = document.createElement('div');
                domContent.style.cssText = `display:${isDomainExpanded ? 'block' : 'none'};`;

                domHeader.addEventListener('keydown', (e) => { if (e.target.closest && e.target.closest('button,input')) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); domHeader.click(); } });
            domHeader.addEventListener('click', () => {
                    const isCol = domContent.style.display === 'none';
                    domContent.style.display = isCol ? 'block' : 'none';
                    navState.domains[domainKey] = isCol;
                    domHeader.classList.toggle('is-expanded', isCol);
                    domHeader.setAttribute('aria-expanded', isCol ? 'true' : 'false');
                });

                domainArr.forEach(item => {
                    const { well, idx } = item;
                    const isTargetActive = domainType === 'depth' ? idx === activeDepthIdx : idx === activeTimeIdx;
                    const q = globalSearchQuery;

                    const fileGroups = {};
                    well.curves.forEach(c => {
                        if(c === well.depth) return;
                        if(q && !U.curveMatches(c.mnem, c.desc, q)) return;
                        const src = c.sourceFile || 'Archivo Principal';
                        if(!fileGroups[src]) fileGroups[src] = [];
                        fileGroups[src].push(c);
                    });

                    for (const [src, curves] of Object.entries(fileGroups)) {
                        const jobKey = domainKey + '|' + src;
                        if(navState.jobs[jobKey] === undefined) navState.jobs[jobKey] = isTargetActive;
                        const isJobExpanded = isSearching ? true : navState.jobs[jobKey];

                        const jobGroup = document.createElement('div');
                        const jobHeader = document.createElement('div'); jobHeader.tabIndex = 0; jobHeader.setAttribute('role','button');
                        jobHeader.className = 'las-tree-job-header' + (isJobExpanded ? ' is-expanded' : '');
                        jobHeader.setAttribute('aria-expanded', isJobExpanded ? 'true' : 'false');
                        // Un solo menú «⋯» por pozo: Actualizar/Borrar ya no
                        // estrangulan el nombre de archivo en cada fila.
                        jobHeader.innerHTML = `<span class="las-file-toggle pxv-j-19" aria-hidden="true">▸</span><span class="pxv-j-14 las-job-name" title="${escapeHTML(src)}">${escapeHTML(src)}</span><span class="las-job-count">(${curves.length})</span><span class="las-well-menu-wrap"><button type="button" class="las-well-menu-btn" aria-haspopup="menu" aria-expanded="false" title="Acciones del pozo ${escapeHTML(wellDisplayName(well, idx))}" aria-label="Acciones del pozo ${escapeHTML(wellDisplayName(well, idx))}">⋯</button><span class="las-well-menu" role="menu"><button type="button" class="las-well-menu-item las-update-well-btn" role="menuitem" title="Actualizar este pozo con un archivo nuevo conservando pistas, anotaciones, umbrales y vista" aria-label="Actualizar pozo ${escapeHTML(wellDisplayName(well, idx))} con archivo nuevo">Actualizar…</button><button type="button" class="las-well-menu-item las-delete-well-btn" role="menuitem" title="Borrar este pozo cargado" aria-label="Borrar pozo ${escapeHTML(wellDisplayName(well, idx))}">Borrar pozo</button></span></span>`;
                        const wellMenuWrap = jobHeader.querySelector('.las-well-menu-wrap');
                        const wellMenuBtn = jobHeader.querySelector('.las-well-menu-btn');
                        const closeWellMenu = () => {
                          wellMenuWrap.classList.remove('open', 'open-up');
                          wellMenuBtn.setAttribute('aria-expanded', 'false');
                        };
                        wellMenuBtn.addEventListener('click', (e) => {
                          e.stopPropagation();
                          const wasOpen = wellMenuWrap.classList.contains('open');
                          document.querySelectorAll('.las-well-menu-wrap.open').forEach((w) => {
                            w.classList.remove('open', 'open-up');
                            const b = w.querySelector('.las-well-menu-btn');
                            if (b) b.setAttribute('aria-expanded', 'false');
                          });
                          if (wasOpen) return;
                          // Si no cabe hacia abajo dentro del árbol, abre hacia arriba.
                          const listRect = curveList.getBoundingClientRect();
                          const btnRect = wellMenuBtn.getBoundingClientRect();
                          wellMenuWrap.classList.toggle('open-up', btnRect.bottom + 110 > listRect.bottom && btnRect.top - 110 > listRect.top);
                          wellMenuWrap.classList.add('open');
                          wellMenuBtn.setAttribute('aria-expanded', 'true');
                        });
                        wellMenuWrap.addEventListener('click', (e) => e.stopPropagation());
                        wellMenuWrap.addEventListener('keydown', (e) => {
                          if (e.key === 'Escape') { e.stopPropagation(); closeWellMenu(); wellMenuBtn.focus(); }
                        });
                        const deleteWellBtn = jobHeader.querySelector('.las-delete-well-btn');
                        if (deleteWellBtn) deleteWellBtn.addEventListener('click', (e) => { e.stopPropagation(); closeWellMenu(); deleteWell(idx); });
                        const updateWellBtn = jobHeader.querySelector('.las-update-well-btn');
                        if (updateWellBtn) updateWellBtn.addEventListener('click', (e) => {
                          e.stopPropagation();
                          closeWellMenu();
                          pendingUpdateIdx = idx;
                          showNotice('Elige el archivo nuevo para actualizar «' + wellDisplayName(well, idx) +
                            '» conservando pistas, anotaciones, umbrales y vista.');
                          el('lasUpdateFileInput').click();
                        });

                        const jobContent = document.createElement('div');
                        jobContent.style.cssText = `margin-left:6px; padding-left:6px; border-left:1px dashed var(--line); display:${isJobExpanded ? 'block' : 'none'}; margin-top:2px;`;

                        jobHeader.addEventListener('keydown', (e) => { if (e.target.closest && e.target.closest('button,input')) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); jobHeader.click(); } });
            jobHeader.addEventListener('click', () => {
                            const isCol = jobContent.style.display === 'none';
                            jobContent.style.display = isCol ? 'block' : 'none';
                            navState.jobs[jobKey] = isCol;
                            jobHeader.classList.toggle('is-expanded', isCol);
                            jobHeader.setAttribute('aria-expanded', isCol ? 'true' : 'false');
                        });

                        curves.forEach(c => {
                            const row = document.createElement('div'); row.className = 'las-curve-row'; 
                            const activeState = getState(domainType);
                            const canCompare = !isTargetActive && activeState && !!activeState.indexIsTime === !!well.indexIsTime;
                            const compareEntry = canCompare ? { mnem: c.mnem, compare: true, wellIdx: idx,
                              wellName: wellDisplayName(well, idx), fileName: well.fileName || '' } : null;
                            const isComparing = compareEntry ? entryInTracks(activeState, compareEntry) : false;
                            if (isTargetActive || canCompare) {
                                row.draggable = true; row.style.cursor = 'grab';
                            } else {
                                row.draggable = false; row.style.cursor = 'pointer'; row.title = 'Clic para activar este pozo y dominio'; row.classList.add('las-curve-row-inactive');
                            }
                            if (canCompare) row.title = 'Arrastra a una pista o pulsa Comparar para superponerla sin fusionar';
                            const currentTrack = isTargetActive
                              ? well.tracks.findIndex(t => t.some((e) => !U.isCompareEntry(e) && U.entryMnem(e) === c.mnem)) : -1;
                            const scaleType = well.curveScales[c.mnem] || 'lin';
                            
                            const isFav = favoriteCurves.includes(c.mnem);
                            row.innerHTML = `<button type="button" class="las-fav-btn" aria-pressed="${isFav}" aria-label="${isFav ? 'Quitar ' : 'Marcar '} ${escapeHTML(c.mnem)} ${isFav ? 'de favoritas' : 'como favorita'}" title="Favorita">${isFav ? '★' : '☆'}</button><div class="las-curve-meta"><div class="las-curve-name"><input type="color" class="las-native-color las-swatch-input" value="${validColor(well.colors[c.mnem])}" ${!isTargetActive ? 'disabled' : ''} aria-label="Color de ${escapeHTML(c.mnem)}"><span class="las-curve-name-text" title="${escapeHTML(c.mnem)}${c.unit ? ' (' + escapeHTML(c.unit) + ')' : ''}">${escapeHTML(c.mnem)}${c.calculated ? ' <span class="pxv-j-20" title="Curva calculada: ' + escapeHTML(c.calculated.formula) + '">ƒx</span>' : ''}</span><span class="las-track-badge${currentTrack < 0 && !isComparing ? ' las-track-badge-off' : ''}" title="${currentTrack >= 0 ? 'En la pista ' + (currentTrack + 1) : (isComparing ? 'Comparación superpuesta' : 'Sin pista')}">${currentTrack >= 0 ? 'P' + (currentTrack + 1) : (isComparing ? '⇄' : '')}</span></div><div class="las-curve-desc-row"><span class="las-curve-desc" title="${escapeHTML(c.desc)}">${escapeHTML(c.desc)}</span><span class="las-curve-unit">${c.unit ? '(' + escapeHTML(c.unit) + ')' : ''}</span><button type="button" class="las-scale-btn" aria-label="Cambiar escala de ${escapeHTML(c.mnem)}" title="Escala ${validScale(scaleType).toUpperCase()}: pulsa para alternar LIN/LOG">${validScale(scaleType).toUpperCase()}</button></div></div>${isTargetActive ? '<button type="button" class="las-add-curve-btn" aria-label="' + (currentTrack >= 0 ? 'Quitar ' : 'Añadir ') + escapeHTML(c.mnem) + (currentTrack >= 0 ? ' de su pista' : ' a una pista') + '">' + (currentTrack >= 0 ? 'Quitar' : '+ Añadir') + '</button>' : ''}${canCompare ? '<button type="button" class="las-compare-curve-btn" aria-label="' + (isComparing ? 'Quitar comparación de ' : 'Comparar ') + escapeHTML(c.mnem) + ' de ' + escapeHTML(wellDisplayName(well, idx)) + '">' + (isComparing ? 'Quitar ⇄' : 'Comparar') + '</button>' : ''}`;
                            
                            // Favorita y LIN/LOG funcionan también en
                            // filas no activas/comparación (antes se
                            // pintaban pero no hacían nada).
                            const favBtnAll = row.querySelector('.las-fav-btn');
                            if (favBtnAll) favBtnAll.addEventListener('click', (e) => {
                                e.stopPropagation();
                                if (favoriteCurves.includes(c.mnem)) favoriteCurves = favoriteCurves.filter((m) => m !== c.mnem);
                                else favoriteCurves = U.sanitizeMnemList(favoriteCurves.concat([c.mnem]), 100);
                                saveUserPrefs(); renderCurveList();
                            });
                            const scaleBtnAll = row.querySelector('.las-scale-btn');
                            if (scaleBtnAll) scaleBtnAll.addEventListener('click', (e) => {
                                e.stopPropagation();
                                const next = scaleType === 'lin' ? 'log' : 'lin';
                                well.curveScales[c.mnem] = next;
                                if (canCompare && isComparing && activeState) {
                                  activeState.curveScales[U.entryKey(compareEntry)] = next;
                                }
                                renderCurveList();
                                if (getState(domainType)) renderTracks(domainType);
                                scheduleWorkspaceSave();
                            });
                            if (isTargetActive) {
                                row.addEventListener('dragstart', e => { e.dataTransfer.setData('text/plain', JSON.stringify({ mnem: c.mnem, domain: domainType })); row.classList.add('las-dragging'); });
                                row.addEventListener('dragend', () => row.classList.remove('las-dragging'));
                                row.querySelector('.las-swatch-input').addEventListener('input', (e) => { well.colors[c.mnem] = e.target.value; updateHeaderColor(c.mnem, e.target.value, domainType); updateCanvases(domainType); scheduleWorkspaceSave(); });
                                const addBtn = row.querySelector('.las-add-curve-btn');
                                if (addBtn) addBtn.addEventListener('click', (e) => {
                                    e.stopPropagation();
                                    pushUndo(currentTrack >= 0 ? 'quitar ' + c.mnem + ' de su pista' : 'añadir ' + c.mnem + ' a una pista');
                                    if (currentTrack >= 0) {
                                        removeEntryFromTracks(well, c.mnem);
                                    } else {
                                        const ti = addEntryToTrack(well, c.mnem);
                                        if (ti < 0) { showNotice('No hay pista con espacio (máximo 8 pistas, 10 curvas por pista).'); return; }
                                        recordRecent(c.mnem); showNotice(c.mnem + ' añadida a la pista ' + (ti + 1) + '.');
                                    }
                                    renderCurveList(); renderTracks(domainType); scheduleWorkspaceSave();
                                });
                            } else if (canCompare) {
                                row.addEventListener('dragstart', e => { e.dataTransfer.setData('text/plain', JSON.stringify({ entry: compareEntry, mnem: c.mnem, domain: domainType })); row.classList.add('las-dragging'); });
                                row.addEventListener('dragend', () => row.classList.remove('las-dragging'));
                                const cmpBtn = row.querySelector('.las-compare-curve-btn');
                                if (cmpBtn) cmpBtn.addEventListener('click', (e) => {
                                    e.stopPropagation();
                                    if (isComparing) {
                                        pushUndo('quitar comparación de ' + c.mnem);
                                        removeEntryFromTracks(activeState, compareEntry);
                                        showNotice('Comparación de ' + c.mnem + ' retirada.');
                                    } else {
                                        const ownTrack = activeState.tracks.findIndex((t) => t.some((en) => !U.isCompareEntry(en) && U.entryMnem(en) === c.mnem));
                                        pushUndo('comparar ' + c.mnem);
                                        const ti = addEntryToTrack(activeState, compareEntry, ownTrack >= 0 ? ownTrack : null);
                                        if (ti < 0) { undoStack.pop(); refreshUndoBtn(); showNotice('No hay pista con espacio para comparar (máximo 8 pistas, 10 series por pista).'); return; }
                                        recordRecent(c.mnem);
                                        showNotice('Comparando ' + wellDisplayName(well, idx) + ' — ' + c.mnem + ' en la pista ' + (ti + 1) + ' (discontinua, sin fusionar).');
                                    }
                                    renderCurveList(); renderTracks(domainType); scheduleWorkspaceSave();
                                });
                                row.addEventListener('click', (e) => { if (!e.target.closest('button,input')) switchWell(idx); });
                            } else {
                                row.addEventListener('click', () => switchWell(idx));
                            }
                            jobContent.appendChild(row);
                        });
                        jobGroup.appendChild(jobHeader); jobGroup.appendChild(jobContent); domContent.appendChild(jobGroup);
                    }
                });
                domGroup.appendChild(domHeader); domGroup.appendChild(domContent); wellContent.appendChild(domGroup);
            });
            wellEl.appendChild(wellHeader); wellEl.appendChild(wellContent); curveList.appendChild(wellEl);
        }
        const q = globalSearchQuery;
        if (q && !curveList.querySelector('.las-curve-row')) {
            curveList.innerHTML = '<div class="pxv-j-13">Ninguna curva coincide con «' + escapeHTML(q) + '» (también se buscan sinónimos). Borra el filtro para ver todas.</div>';
        }
      }

      // (estado vacío de búsqueda se pinta dentro de renderCurveList)
      if(curveList) {
          curveList.addEventListener('dragover', e => { e.preventDefault(); curveList.classList.add('las-drop-hover'); });
          curveList.addEventListener('dragleave', () => curveList.classList.remove('las-drop-hover'));
          curveList.addEventListener('drop', e => { 
             e.preventDefault(); curveList.classList.remove('las-drop-hover'); 
             const data = e.dataTransfer.getData('text/plain'); if (!data) return;
             let payload; try { payload = JSON.parse(data); } catch (_) { return; }
             const state = getState(payload.domain);
             if(!state) return;
             pushUndo('quitar curva de la pista');
             removeEntryFromTracks(state, payload.entry != null ? payload.entry : payload.mnem);
             renderCurveList(); renderTracks(payload.domain); scheduleWorkspaceSave();
          });
      }

      // rAF coalescido (Paquete C): N llamadas antes del siguiente
      // frame = un solo redibujo por dominio, con el último estado.
      // Antes cada llamada encolaba su propio rAF y el scroll/zoom
      // redibujaba varias veces por frame con datos 1 Hz.
      const pendingCanvasDraw = new Map(); // dominio -> syncScroll
      let canvasDrawScheduled = false;
      function updateCanvases(domain, syncScroll = true) {
        pendingCanvasDraw.set(domain, Boolean(pendingCanvasDraw.get(domain)) || syncScroll);
        if (canvasDrawScheduled) return;
        canvasDrawScheduled = true;
        requestAnimationFrame(() => {
          canvasDrawScheduled = false;
          const jobs = Array.from(pendingCanvasDraw.entries());
          pendingCanvasDraw.clear();
          jobs.forEach(([domain, syncScroll]) => drawDomainCanvases(domain, syncScroll));
        });
      }
      function drawDomainCanvases(domain, syncScroll = true) {
          const state = getState(domain);
          const tWrap = domain === 'depth' ? el('lasTracksWrapDepth') : el('lasTracksWrapTime');
          if(!state || !tWrap) return;

          const depthCanvas = tWrap.querySelector('.las-depth-col canvas');
          if (depthCanvas) drawDepthAxis(depthCanvas, domain, state);
          if (trackElsGlobal[domain]) {
              trackElsGlobal[domain].forEach(t => drawTrack(t.canvas, t.mnems, t.ti, domain, state));
          }
          
          if (syncScroll && state.scrollBarEl) {
              state.isSyncingScroll = true; 
              const containerH = state.scrollBarEl.clientHeight; 
              const fullSpan = state.fullMax - state.fullMin; 
              const currentSpan = state.rangeBottom - state.rangeTop;
              if (currentSpan > 0 && fullSpan > 0) {
                  if (isHorizontal) {
                      const containerW = state.scrollBarEl.clientWidth;
                      const maxScale = 15000000 / Math.max(1, containerW);
                      const scale = Math.min(maxScale, Math.max(1, fullSpan / currentSpan)); 
                      const contentW = containerW * scale; 
                      state.scrollContentEl.style.width = contentW + 'px';
                      state.scrollContentEl.style.height = '1px';
                      const maxScroll = contentW - containerW; 
                      const maxTop = state.fullMax - currentSpan;
                      let ratio = 0; if (maxTop > state.fullMin) { ratio = (state.rangeTop - state.fullMin) / (maxTop - state.fullMin); }
                      state.scrollBarEl.scrollLeft = ratio * maxScroll;
                  } else {
                      const containerH = state.scrollBarEl.clientHeight; 
                      const maxScale = 15000000 / Math.max(1, containerH);
                      const scale = Math.min(maxScale, Math.max(1, fullSpan / currentSpan)); 
                      const contentH = containerH * scale; 
                      state.scrollContentEl.style.height = contentH + 'px';
                      state.scrollContentEl.style.width = '1px';
                      const maxScroll = contentH - containerH; 
                      const maxTop = state.fullMax - currentSpan;
                      let ratio = 0; if (maxTop > state.fullMin) { ratio = (state.rangeTop - state.fullMin) / (maxTop - state.fullMin); }
                      state.scrollBarEl.scrollTop = ratio * maxScroll;
                  }
              }
              state.isSyncingScroll = false;
          }
      }

      function renderTracks(domain) {
        const state = getState(domain);
        const tracksWrap = domain === 'depth' ? el('lasTracksWrapDepth') : el('lasTracksWrapTime');
        const xHair = domain === 'depth' ? el('lasCrosshairDepth') : el('lasCrosshairTime');
        
        if(!state || !tracksWrap) return;
        
        tracksWrap.innerHTML = ''; trackWraps[domain] = []; trackElsGlobal[domain] = []; 

        // Cabecera compacta con tope (v1.4.3): en v1.4.1 la altura se
        // igualaba a la pista con mas curvas y una pista de 10 obligaba a
        // todas a ~354px, aplastando la grafica. Ahora filas densas de
        // 18px y maximo 4 filas visibles: la pista con mas curvas desplaza
        // su lista por dentro (o se despliega con el boton «n ▾») sin
        // empujar la grafica ni a las demas pistas. La grafica manda.
        const HEADER_MAX_ROWS = 4;
        let maxCurves = 0;
        state.tracks.forEach((t) => {
          const visible = t.filter((entry) => { const r = resolveEntry(entry, state, domain); return r && r.style.visible !== false; }).length;
          if (visible > maxCurves) maxCurves = visible;
        });
        const headerRows = Math.min(Math.max(maxCurves, 1), HEADER_MAX_ROWS);
        // Geometría exacta (Paquete B): padding 3+4 + borde inferior 2 +
        // título + margen 1 + hueco 1 + filas. La fórmula vieja (32+22n)
        // quedaba 3px corta: scrollbar fantasma con 1 curva y cuarta fila
        // recortada. En táctil las filas miden 36px para que la × y el
        // engrane no invadan filas vecinas ni el título; en presentación
        // 24px (sin los 128px fijos que dejaban aire con 1 curva).
        const coarsePointer = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
        const titleRowH = coarsePointer ? 36 : 24;
        const headerRowH = coarsePointer ? 36
          : (document.body.classList.contains('presentation') ? 24 : 22);
        HEADER_H = 11 + titleRowH + headerRows * headerRowH;
        const trackHeaders = [];

        const depthCol = document.createElement('div'); depthCol.className = 'las-depth-col'; 
        const depthHeader = document.createElement('div');
        depthHeader.className = 'las-track-header';
        depthHeader.classList.add('las-depth-header');
        if(!isHorizontal) depthHeader.style.height = HEADER_H + 'px';
        depthHeader.innerHTML = '<span class="las-depth-title">' + (state.indexIsTime ? 'Fecha / Hora' : 'Prof.') + '</span>';
        depthCol.appendChild(depthHeader); trackHeaders.push(depthHeader);
        
        const wrapRow = document.createElement('div'); wrapRow.className = 'las-depth-canvas-container';
        const depthCanvasWrap = document.createElement('div'); depthCanvasWrap.className = 'las-depth-canvas-wrap'; 
        const depthCanvas = document.createElement('canvas'); depthCanvasWrap.appendChild(depthCanvas);
        
        const scrollBar = document.createElement('div'); scrollBar.className = 'las-native-scroll las-scrollbar'; 
        const scrollContent = document.createElement('div'); scrollBar.appendChild(scrollContent);
        
        state.scrollBarEl = scrollBar; state.scrollContentEl = scrollContent; state.isSyncingScroll = false;
        
        scrollBar.addEventListener('scroll', () => {
            if (state.isSyncingScroll) return; state.isSyncingScroll = true;
            let maxScroll, ratio;
            if (isHorizontal) {
                maxScroll = scrollContent.clientWidth - scrollBar.clientWidth;
                ratio = maxScroll > 0 ? scrollBar.scrollLeft / maxScroll : 0;
            } else {
                maxScroll = scrollContent.clientHeight - scrollBar.clientHeight;
                ratio = maxScroll > 0 ? scrollBar.scrollTop / maxScroll : 0;
            }
            
            const currentSpan = state.rangeBottom - state.rangeTop; const maxTop = state.fullMax - currentSpan;
            state.rangeTop = state.fullMin + ratio * (maxTop - state.fullMin); state.rangeBottom = state.rangeTop + currentSpan;
            
            const tInput = domain === 'depth' ? el('lasTopInputDepth') : el('lasTopInputTime');
            const bInput = domain === 'depth' ? el('lasBottomInputDepth') : el('lasBottomInputTime');
            if(tInput) tInput.value = indexInputValue(state.rangeTop, state); 
            if(bInput) bInput.value = indexInputValue(state.rangeBottom, state);
            updateCanvases(domain, false); state.isSyncingScroll = false;
          if (document.body.classList.contains('presentation')) updatePresentationBar();
        });

        wrapRow.appendChild(depthCanvasWrap); wrapRow.appendChild(scrollBar); depthCol.appendChild(wrapRow); tracksWrap.appendChild(depthCol);

        state.tracks.forEach((mnems, ti) => {
          const track = document.createElement('div'); track.className = 'las-track'; 
          if(isHorizontal) { track.style.height = Math.max(150, state.trackWidths[ti] || 240) + 'px'; track.style.width = '100%'; }
          else { track.style.width = Math.max(220, state.trackWidths[ti] || 240) + 'px'; track.style.height = 'auto'; }
          
          const header = document.createElement('div'); const tName = state.trackNames[ti] && state.trackNames[ti].trim() !== '' ? escapeHTML(state.trackNames[ti]) : `PISTA ${ti + 1}`;

          if (mnems.length === 0) {
            header.className = 'las-track-header empty'; 
            if(!isHorizontal) header.style.height = `${HEADER_H}px`;
            header.innerHTML = `
              <div class="pxv-j-21">
                <div class="las-track-grip pxv-j-22" draggable="true" data-ti="${ti}">
                    <span class="pxv-j-23" title="Mover carril">⠿</span>
                    <span class="pxv-j-24">${tName}</span>
                </div>
                <div class="pxv-j-25">
                    <button class="las-icon-btn las-gear-btn pxv-j-26" title="Configurar pista" aria-label="Configurar pista"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/></svg></button>
                    <button class="las-icon-btn las-close-track-btn pxv-j-27" title="Eliminar Pista">✖</button>
                </div>
              </div><div class="pxv-j-28">Vacía</div>`;
          } else {
            header.className = 'las-track-header';
            if(!isHorizontal) header.style.height = `${HEADER_H}px`;
            const visibleCount = mnems.filter((entry) => { const r = resolveEntry(entry, state, domain); return r && r.style.visible !== false; }).length;
            const hasOverflow = !isHorizontal && visibleCount > HEADER_MAX_ROWS;
            let html = `
              <div class="pxv-j-21">
                <div class="las-track-grip pxv-j-22" draggable="true" data-ti="${ti}">
                    <span class="pxv-j-23" title="Mover carril">⠿</span>
                    <span class="pxv-j-24">${tName}</span>
                </div>
                <div class="pxv-j-25">
                    ${hasOverflow ? `<button type="button" class="las-th-expand" aria-expanded="false" title="${visibleCount} curvas en la pista: desplaza la lista con su barra o pulsa para verlas todas">+${visibleCount - HEADER_MAX_ROWS} ▾</button>` : ''}
                    <button class="las-icon-btn las-gear-btn pxv-j-26" title="Configurar pista" aria-label="Configurar pista"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/></svg></button>
                    <button class="las-icon-btn las-close-track-btn pxv-j-27" title="Eliminar Pista" aria-label="Eliminar pista">✖</button>
                </div>
              </div>`;
            html += `<div class="las-th-lines${hasOverflow ? ' has-overflow' : ''}"${hasOverflow ? ` title="${visibleCount} curvas: desplaza la lista o pulsa «${visibleCount} ▾» para verlas todas"` : ''}>`;
            html += mnems.map((entry, ei) => {
              const r = resolveEntry(entry, state, domain); if (!r) return ''; const s = r.style; if(s.visible === false) return '';
              const c = r.curve;
              const cScale = U.convertedScale(c, s); let cMin = cScale.min; let cMax = cScale.max;
              const badge = (r.isCompare ? ' ⇄' : '') + (c.calculated ? ' ƒx' : '') + (s.smoothing ? ' ~' : '');
              const unit = s.customUnit || c.unit || '';
              return `<div class="las-th-line" draggable="true" data-entry-idx="${ei}" title="${escapeHTML(r.label)}${unit ? ' (' + escapeHTML(unit) + ')' : ''} · escala ${fmt(cMin)} a ${fmt(cMax)}${r.isCompare ? ' — comparación, ' + escapeHTML(r.sourceWell.fileName || '') : ''}"><span class="las-th-scale" title="Escala mínima">${fmt(cMin)}</span><span class="las-th-name pxv-th-name" data-key="${escapeHTML(r.key)}" data-px-color="${validColor(r.color)}">${escapeHTML(r.label)}${badge}</span><span class="las-th-live-val pxv-j-29" data-key="${escapeHTML(r.key)}"></span><span class="las-th-scale" title="Escala máxima">${fmt(cMax)}</span><button type="button" class="las-th-remove" data-entry-idx="${ei}" title="Quitar ${escapeHTML(r.label)} de la pista" aria-label="Quitar ${escapeHTML(r.label)} de la pista">×</button></div>`;
            }).join('') + '</div>'; header.innerHTML = html; applyPxColors(header);
            const expandBtn = header.querySelector('.las-th-expand');
            if (expandBtn) expandBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              const lines = header.querySelector('.las-th-lines');
              const willOpen = !lines.classList.contains('expanded');
              closeExpandedHeaders(lines);
              const open = willOpen ? (lines.classList.add('expanded'), true) : (lines.classList.remove('expanded'), false);
              expandBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
              expandBtn.textContent = '+' + (visibleCount - HEADER_MAX_ROWS) + (open ? ' ▴' : ' ▾');
            });
          }
          
          header.querySelector('.las-gear-btn').addEventListener('click', (e) => { e.stopPropagation(); openTrackConfig(ti, domain); });
          header.querySelector('.las-close-track-btn').addEventListener('click', (e) => { 
              e.stopPropagation(); 
              if(confirm(`¿Eliminar ${tName}?`)) {
                  pushUndo('eliminar pista');
                  state.tracks.splice(ti, 1); state.trackWidths.splice(ti, 1); state.trackNames.splice(ti, 1);
                  renderCurveList(); renderTracks(domain); scheduleWorkspaceSave();
              }
          });
          
          const resizer = document.createElement('div'); resizer.className = 'las-track-resizer'; resizer.title = 'Arrastrar para ajustar el ancho de la pista'; resizer.setAttribute('aria-hidden', 'true');
          let isTrackResizing = false, trackStartX = 0, trackStartWidth = 0;
          resizer.addEventListener('pointerdown', e => { e.preventDefault(); resizer.setPointerCapture(e.pointerId); isTrackResizing = true; trackStartX = isHorizontal ? e.clientY : e.clientX; trackStartWidth = state.trackWidths[ti] || 240; document.body.style.cursor = isHorizontal ? 'row-resize' : 'col-resize'; });
          resizer.addEventListener('pointermove', e => { 
              if (!isTrackResizing) return; 
              if (isHorizontal) {
                  let heightV = Math.max(150, trackStartWidth + (e.clientY - trackStartX)); state.trackWidths[ti] = heightV; track.style.height = heightV + 'px'; 
              } else {
                  let widthV = Math.max(220, trackStartWidth + (e.clientX - trackStartX)); state.trackWidths[ti] = widthV; track.style.width = widthV + 'px'; 
              }
              updateCanvases(domain); 
          });
          resizer.addEventListener('pointerup', e => { if (isTrackResizing) { isTrackResizing = false; resizer.releasePointerCapture(e.pointerId); document.body.style.cursor = ''; scheduleWorkspaceSave(); } });

          trackHeaders.push(header);
          track.appendChild(header); track.appendChild(resizer);
          header.querySelectorAll('.las-th-line').forEach(line => { line.addEventListener('dragstart', e => { const entry = state.tracks[ti][Number(line.dataset.entryIdx)]; e.dataTransfer.setData('text/plain', JSON.stringify({ entry: entry, mnem: U.entryMnem(entry), domain: domain })); line.classList.add('las-dragging'); }); line.addEventListener('dragend', () => line.classList.remove('las-dragging')); });
          header.querySelectorAll('.las-th-remove').forEach(btn => { btn.addEventListener('click', e => { e.stopPropagation(); pushUndo('quitar curva de la pista'); state.tracks[ti].splice(Number(btn.dataset.entryIdx), 1); renderCurveList(); renderTracks(domain); scheduleWorkspaceSave(); }); });

          const grip = header.querySelector('.las-track-grip');
          grip.addEventListener('dragstart', e => { e.dataTransfer.setData('text/track-index', ti.toString()); e.dataTransfer.setData('text/track-domain', domain); track.classList.add('las-dragging'); });
          grip.addEventListener('dragend', () => track.classList.remove('las-dragging'));

          track.addEventListener('dragover', e => { e.preventDefault(); track.classList.add('las-drop-hover'); });
          track.addEventListener('dragleave', () => track.classList.remove('las-drop-hover'));
          track.addEventListener('drop', e => {
            e.preventDefault(); track.classList.remove('las-drop-hover'); 
            
            const sourceTiStr = e.dataTransfer.getData('text/track-index');
            const sourceDomainStr = e.dataTransfer.getData('text/track-domain');
            
            if(sourceTiStr !== '') {
                if(sourceDomainStr !== domain) return;
                const fromIdx = parseInt(sourceTiStr);
                const toIdx = ti;
                if(fromIdx !== toIdx) {
                    pushUndo('mover pista');
                    const moveItem = (arr) => { const item = arr.splice(fromIdx, 1)[0]; arr.splice(toIdx, 0, item); };
                    moveItem(state.tracks); moveItem(state.trackWidths); moveItem(state.trackNames);
                    renderTracks(domain);
                }
                return;
            }

            const data = e.dataTransfer.getData('text/plain'); if (!data) return;
            let payload; try { payload = JSON.parse(data); } catch (_) { return; }
            if (payload.domain !== domain) {
                showNotice("No puedes mezclar variables de tiempo y profundidad en la misma pista.");
                return;
            }
            const entry = payload.entry != null ? U.sanitizeTrackEntry(payload.entry) : payload.mnem;
            if (entry == null) return;
            if (state.tracks[ti].length >= 10 && !state.tracks[ti].some((e2) => U.entryKey(e2) === U.entryKey(entry))) { showNotice("Máximo 10 curvas por pista."); return; }
            pushUndo('mover curva de pista'); removeEntryFromTracks(state, entry); state.tracks[ti].push(entry); renderCurveList(); renderTracks(domain); scheduleWorkspaceSave();
          });

          const canvasWrap = document.createElement('div'); canvasWrap.className = 'las-track-canvas-wrap';
          const canvas = document.createElement('canvas'); canvasWrap.appendChild(canvas); track.appendChild(canvasWrap); tracksWrap.appendChild(track);

          trackElsGlobal[domain].push({ canvas, mnems, ti }); trackWraps[domain].push({ wrap: canvasWrap, ti, mnems });
        });

        if (!isHorizontal && trackHeaders.length) {
          // Altura fija con tope (v1.4.3): todas las cabeceras miden lo
          // mismo y la grafica arranca alineada; el exceso de curvas se
          // recorre con el scroll interno de cada pista, no creciendo.
          trackHeaders.forEach((h) => { h.style.height = HEADER_H + 'px'; });
        }

        if(xHair) tracksWrap.appendChild(xHair);

        hoverWrapRef[domain] = depthCanvasWrap;
        updateCanvases(domain); 
        lastRenderIdx[domain] = lastDataIndex(state); updateBoxValues(lastRenderIdx[domain], domain);
      }

      function renderBoxCards() {
        if(!boxBody) return; boxBody.innerHTML = ''; boxCardRefs = [];
        let hasCards = false;

        ['depth', 'time'].forEach(d => {
            const st = getState(d);
            if (!st || !st.monitorCurves || !st.monitorCurves.length) return;
            hasCards = true;
            st.monitorCurves.forEach(m => {
              const c = curveByMnem(m, st); if (!c) return; const s = st.curveStyles[m] || {}; 
              const cScale = U.convertedScale(c, s); let cMin = cScale.min; let cMax = cScale.max;
              let unit = s.customUnit || c.unit;
              const card = document.createElement('div'); card.className = 'las-box-card';
              card.innerHTML = `<div class="las-gauge-ring" data-px-gcolor="${validColor(st.colors[m])}"><div class="las-gauge-inner"><div class="las-gauge-val">--</div><div class="las-gauge-unit">${unit ? escapeHTML(unit) : ''}</div></div></div><div class="las-box-card-meta"><div class="las-box-card-name"><span class="las-box-card-name-text" title="${escapeHTML(m)}">${escapeHTML(m)}</span><span class="las-box-card-domain">${d==='depth'?'Prof.':'Tiempo'}</span></div>${c.desc && c.desc !== m ? `<div class="las-box-card-desc" title="${escapeHTML(c.desc)}">${escapeHTML(c.desc)}</div>` : '<div class="las-box-card-desc"></div>'}<div class="las-box-card-range" title="Escala ${fmt(cMin)} a ${fmt(cMax)}">${fmt(cMin)} – ${fmt(cMax)}</div><span class="las-threshold-badge las-threshold-reserved" aria-live="polite"></span></div>`;
              applyPxColors(card); boxBody.appendChild(card); boxCardRefs.push({ mnem: m, domain: d, cardEl: card, metaEl: card.querySelector('.las-box-card-meta'), ringEl: card.querySelector('.las-gauge-ring'), valEl: card.querySelector('.las-gauge-val') });
            });
            updateBoxValues(lastRenderIdx[d], d);
        });

        if (!hasCards) boxBody.innerHTML = '<div class="las-box-empty">Ninguna curva seleccionada.</div>';
      }

      function updateBoxValues(idx, domain) {
        const state = getState(domain);
        if (!state || !state.depth) return; lastRenderIdx[domain] = idx;
        const liveEl = domain === 'depth' ? el('lasBoxLiveDepth') : el('lasBoxLiveTime');
        if(liveEl) liveEl.textContent = (domain==='depth'?'Profundidad: ':'Tiempo: ') + fullIndexLabel(state.depth.data[idx], state);
        
        boxCardRefs.forEach(ref => {
          if(ref.domain !== domain) return;
          const c = curveByMnem(ref.mnem, state); if (!c) return; const s = state.curveStyles[ref.mnem] || {};
          const cScale = U.convertedScale(c, s); let cMin = cScale.min; let cMax = cScale.max;
          let v = isNaN(c.data[idx]) ? NaN : c.data[idx] * (s.multiplier || 1) + (s.offset || 0);
          const pct = isNaN(v) ? 0 : Math.max(0, Math.min(100, ((v - cMin) / (cMax - cMin || 1)) * 100));
          if(ref.ringEl) ref.ringEl.style.setProperty('--pct', pct.toFixed(0));
          if(ref.valEl) {
            const valText = fmtValue(v);
            ref.valEl.textContent = valText;
            ref.valEl.classList.toggle('las-gauge-val-long', valText.length >= 7);
            ref.valEl.classList.toggle('las-gauge-val-xlong', valText.length >= 9);
          }
          const thrState = U.thresholdState(v, s);
          if (ref.cardEl) ref.cardEl.classList.toggle('las-box-card-alert', !!thrState);
          if (ref.metaEl) {
            const badge = ref.metaEl.querySelector('.las-threshold-badge');
            if (badge) {
              badge.textContent = thrState
                ? '⚠ ' + (thrState === 'alto' ? 'Sobre umbral máx.' : 'Bajo umbral mín.')
                : '';
              badge.title = thrState
                ? (thrState === 'alto' ? 'Sobre umbral máximo' : 'Bajo umbral mínimo') + ' (referencia visual, no alarma certificada)'
                : '';
              badge.classList.toggle('is-visible', !!thrState);
            }
          }
        });

        const tracksWrap = domain === 'depth' ? el('lasTracksWrapDepth') : el('lasTracksWrapTime');
        if(!tracksWrap) return;
        const byKey = {};
        visibleEntries(state, domain).forEach((r) => { byKey[r.key] = r; });
        tracksWrap.querySelectorAll('.las-th-live-val').forEach(span => {
          const r = byKey[span.dataset.key]; if (!r) return;
          const s = r.style;
          const raw = r.isCompare ? compareValueAt(r, state.depth.data[idx]) : r.curve.data[idx];
          let v = isNaN(raw) ? NaN : raw * (s.multiplier || 1) + (s.offset || 0);
          let unit = s.customUnit || r.curve.unit;
          span.textContent = fmtValue(v);
          span.title = unit ? fmtValue(v) + ' ' + unit : fmtValue(v);
        });
      }

      function setupCanvas(canvas) {
        const wrap = canvas.parentElement; const dpr = window.devicePixelRatio || 1; const w = wrap.clientWidth, h = wrap.clientHeight;
        canvas.width = Math.max(1, w * dpr); canvas.height = Math.max(1, h * dpr);
        const ctx = canvas.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); return { ctx, w, h };
      }
      function depthToPos(d, size, state) { if(!state || !state.depth) return 0; return ((d - state.rangeTop) / (state.rangeBottom - state.rangeTop || 1)) * size; }

      function drawDepthAxis(canvas, domain, state) {
        if(!state || !state.depth) return; const { ctx, w, h } = setupCanvas(canvas); ctx.clearRect(0, 0, w, h);
        
        if (state.selection && state.selection.start !== state.selection.end) {
            let p1 = depthToPos(state.selection.start, isHorizontal ? w : h, state), p2 = depthToPos(state.selection.end, isHorizontal ? w : h, state);
            ctx.fillStyle = document.documentElement.dataset.theme === 'light' ? 'rgba(138, 75, 15, 0.16)' : 'rgba(201, 130, 44, 0.16)';
            if(isHorizontal) ctx.fillRect(Math.min(p1, p2), 0, Math.abs(p2 - p1), h);
            else ctx.fillRect(0, Math.min(p1, p2), w, Math.abs(p2 - p1));
        }

        ctx.font = (document.body.classList.contains('presentation') ? 15 : 12) + 'px ui-monospace, Consolas, monospace'; ctx.fillStyle = themeColor('--text-dim'); ctx.strokeStyle = themeColor('--line');
        const span = state.rangeBottom - state.rangeTop; if (span <= 0) return;
        // Con zoom alejado / lienzo bajo las etiquetas se encimaban:
        // el numero de ticks sale del espacio real (28px por etiqueta
        // en vertical, ~96px en horizontal), no fijo en 8.
        const axisSize = isHorizontal ? w : h;
        const maxTicks = Math.max(2, Math.min(8, Math.floor(axisSize / (isHorizontal ? 96 : 28))));
        const step = niceStep(span / maxTicks); if (!step || isNaN(step) || step <= 0) return;

        let d = Math.ceil(state.rangeTop / step) * step;
        let lastLabelPos = -Infinity;
        for (; d <= state.rangeBottom; d += step) {
          const pos = depthToPos(d, isHorizontal ? w : h, state); ctx.beginPath();
          const tickLabel = indexTickLabel(d, state);
          const minGap = isHorizontal ? ctx.measureText(tickLabel).width + 10 : 24;
          const labelFits = pos - lastLabelPos >= minGap;
          if(isHorizontal) {
            ctx.moveTo(pos, h - 6); ctx.lineTo(pos, h); ctx.stroke(); ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
            const half = ctx.measureText(tickLabel).width / 2;
            if (labelFits) { ctx.fillText(tickLabel, Math.max(half + 2, Math.min(w - half - 2, pos)), h - 10); lastLabelPos = pos; }
          } else {
            ctx.moveTo(w - 6, pos); ctx.lineTo(w, pos); ctx.stroke(); ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
            if (labelFits) { ctx.fillText(tickLabel, w - 10, Math.max(9, Math.min(h - 9, pos))); lastLabelPos = pos; }
          }
        }

        if(state.markers) {
            state.markers.forEach(m => {
              if (m.val >= state.rangeTop && m.val <= state.rangeBottom) { 
                  const pos = depthToPos(m.val, isHorizontal ? w : h, state); ctx.fillStyle = m.color; 
                  if(isHorizontal) ctx.fillRect(pos - 1, h - 10, 2, 10);
                  else ctx.fillRect(w - 10, pos - 1, 10, 2); 
              }
            });
        }
      }

      function drawTrack(canvas, mnems, ti, domain, state) {
        if(!state || !state.depth) return; const { ctx, w, h } = setupCanvas(canvas); ctx.clearRect(0, 0, w, h);
        
        if (state.selection && state.selection.start !== state.selection.end) {
            let p1 = depthToPos(state.selection.start, isHorizontal ? w : h, state); let p2 = depthToPos(state.selection.end, isHorizontal ? w : h, state);
            let minP = Math.min(p1, p2); let sizeP = Math.abs(p2 - p1);
            const lightTheme = document.documentElement.dataset.theme === 'light';
            const selActive = state.selection.trackIndex === ti || state.selection.trackIndex === -1;
            ctx.fillStyle = selActive
              ? (lightTheme ? 'rgba(138, 75, 15, 0.20)' : 'rgba(201, 130, 44, 0.20)')
              : (lightTheme ? 'rgba(23, 26, 33, 0.07)' : 'rgba(255, 255, 255, 0.05)');
            let strokeColor = selActive
              ? (lightTheme ? 'rgba(138, 75, 15, 0.95)' : 'rgba(201, 130, 44, 0.9)')
              : (lightTheme ? 'rgba(23, 26, 33, 0.45)' : 'rgba(255, 255, 255, 0.25)');
            if(isHorizontal) { ctx.fillRect(minP, 0, sizeP, h); ctx.strokeStyle = strokeColor; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(p1, 0); ctx.lineTo(p1, h); ctx.moveTo(p2, 0); ctx.lineTo(p2, h); ctx.stroke(); }
            else { ctx.fillRect(0, minP, w, sizeP); ctx.strokeStyle = strokeColor; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(0, p1); ctx.lineTo(w, p1); ctx.moveTo(0, p2); ctx.lineTo(w, p2); ctx.stroke(); }
        }

        const span = state.rangeBottom - state.rangeTop; if (span <= 0) return;
        const step = niceStep(span / 8); if (!step || isNaN(step) || step <= 0) return;
        ctx.lineWidth = 1;
        ctx.strokeStyle = themeColor('--grid-minor');
        for (let d = Math.ceil(state.rangeTop / (step / 4)) * (step / 4); d <= state.rangeBottom; d += step / 4) {
          const pos = depthToPos(d, isHorizontal ? w : h, state); ctx.beginPath();
          if(isHorizontal) { ctx.moveTo(pos, 0); ctx.lineTo(pos, h); } else { ctx.moveTo(0, pos); ctx.lineTo(w, pos); } ctx.stroke();
        }
        ctx.strokeStyle = themeColor('--grid-major');
        for (let d = Math.ceil(state.rangeTop / step) * step; d <= state.rangeBottom; d += step) {
          const pos = depthToPos(d, isHorizontal ? w : h, state); ctx.beginPath();
          if(isHorizontal) { ctx.moveTo(pos, 0); ctx.lineTo(pos, h); } else { ctx.moveTo(0, pos); ctx.lineTo(w, pos); } ctx.stroke();
        }
        for (let i = 1; i < 4; i++) { const vPos = ((isHorizontal ? h : w) / 4) * i; ctx.beginPath(); if(isHorizontal){ ctx.moveTo(0, vPos); ctx.lineTo(w, vPos); } else { ctx.moveTo(vPos, 0); ctx.lineTo(vPos, h); } ctx.stroke(); }

        mnems.forEach(entry => {
          const r = resolveEntry(entry, state, domain); if (!r) return;
          const c = r.curve; const s = r.style; if(s.visible === false) return;
          const scale = r.scale || 'lin'; const depths = r.indexData; const vals = c.data;
          const cScale = U.convertedScale(c, s); let cMin = cScale.min; let cMax = cScale.max;
          if (scale === 'log') { if (cMin <= 0) cMin = 0.1; if (cMax <= cMin) cMax = cMin * 10; }
          const range = (cMax - cMin) || 1;
          // Umbrales visuales (referencia): banda fuera de rango + línea.
          const thr = U.sanitizeThresholds(s);
          const thrPos = (tv) => {
            if (scale === 'log') {
              if (tv <= 0) return null;
              const logMin = Math.log10(cMin); const logMax = Math.log10(cMax);
              return ((Math.log10(Math.max(cMin, tv)) - logMin) / (logMax - logMin || 1)) * ((isHorizontal ? h : w) - 16) + 8;
            }
            return ((tv - cMin) / range) * ((isHorizontal ? h : w) - 16) + 8;
          };
          ctx.save();
          if (thr.thresholdMax != null) {
            const p = thrPos(thr.thresholdMax);
            if (p != null) {
              ctx.fillStyle = 'rgba(224,85,90,0.13)';
              if (isHorizontal) ctx.fillRect(0, 0, w, Math.max(0, h - p)); else ctx.fillRect(Math.min(w, p), 0, Math.max(0, w - p), h);
              ctx.strokeStyle = 'rgba(224,85,90,0.9)'; ctx.setLineDash([6, 4]); ctx.beginPath();
              if (isHorizontal) { ctx.moveTo(0, h - p); ctx.lineTo(w, h - p); } else { ctx.moveTo(p, 0); ctx.lineTo(p, h); }
              ctx.stroke();
            }
          }
          if (thr.thresholdMin != null) {
            const p = thrPos(thr.thresholdMin);
            if (p != null) {
              ctx.fillStyle = 'rgba(224,85,90,0.13)';
              if (isHorizontal) ctx.fillRect(0, Math.max(0, h - p), w, Math.min(h, p)); else ctx.fillRect(0, 0, Math.max(0, Math.min(w, p)), h);
              ctx.strokeStyle = 'rgba(224,85,90,0.9)'; ctx.setLineDash([6, 4]); ctx.beginPath();
              if (isHorizontal) { ctx.moveTo(0, h - p); ctx.lineTo(w, h - p); } else { ctx.moveTo(p, 0); ctx.lineTo(p, h); }
              ctx.stroke();
            }
          }
          ctx.restore(); ctx.setLineDash([]);
          // Diezmado min/max por píxel: conserva picos sin recorrer ni
          // trazar todos los puntos. Medición/tooltip usan datos completos.
          const pixels = Math.max(1, Math.round(isHorizontal ? w : h));
          const drawSeries = (data, alpha, widthScale) => {
            ctx.save();
            ctx.globalAlpha = alpha;
            ctx.strokeStyle = r.color || '#ffffff';
            ctx.lineWidth = (s.lineWidth || 1.5) * widthScale;
            ctx.setLineDash(s.lineType === 'dashed' ? [5, 5] : []);
            ctx.beginPath(); let started = false;
            U.decimateMinMax(depths, data, state.rangeTop, state.rangeBottom, pixels, alignOffsetOf(r)).forEach((pt) => {
              if (pt.break) { started = false; return; }
              let v = isNaN(pt.y) ? NaN : pt.y * (s.multiplier || 1) + (s.offset || 0);
              if (isNaN(v) || !isFinite(v) || (scale === 'log' && v <= 0)) { started = false; return; }
              const dPos = depthToPos(pt.x, isHorizontal ? w : h, state); let vPos;
              if (scale === 'log') { const logMin = Math.log10(cMin); const logMax = Math.log10(cMax); const logV = Math.log10(Math.max(cMin, v)); const t = (logV - logMin) / (logMax - logMin || 1); vPos = t * ((isHorizontal ? h : w) - 16) + 8; }
              else { vPos = ((v - cMin) / range) * ((isHorizontal ? h : w) - 16) + 8; }
              let x, y; if(isHorizontal) { x = dPos; y = h - vPos; } else { x = vPos; y = dPos; }
              if (Number.isFinite(x) && Number.isFinite(y)) { if (!started) { ctx.moveTo(x, y); started = true; } else { ctx.lineTo(x, y); } } else { started = false; }
            });
            ctx.stroke(); ctx.restore(); ctx.setLineDash([]);
          };
          const smoothed = smoothedData(c, depths, s, state.indexIsTime);
          if (smoothed) { drawSeries(vals, 0.28, 1); drawSeries(smoothed, 1, 1.15); }
          else drawSeries(vals, 1, 1);
        });

        if(state.markers) {
            state.markers.forEach(m => {
              if (m.trackIndex !== undefined && mnems.some((e) => !U.isCompareEntry(e) && U.entryMnem(e) === m.mnem) && m.val >= state.rangeTop && m.val <= state.rangeBottom) {
                 const s = state.curveStyles[m.mnem] || {}; if (s.visible === false) return;
                 const dPos = depthToPos(m.val, isHorizontal ? w : h, state); const c = curveByMnem(m.mnem, state);
                 if (c) {
                    const idx = findNearestIndex(m.val, state); let rawV = c.data[idx]; let v = isNaN(rawV) ? NaN : rawV * (s.multiplier || 1) + (s.offset || 0);
                    if (!isNaN(v)) {
                       const scale = state.curveScales[m.mnem] || 'lin';
                       const cScale = U.convertedScale(c, s); let cMin = cScale.min; let cMax = cScale.max;
                       if (scale === 'log') { if(cMin<=0) cMin=0.1; if(cMax<=cMin) cMax=cMin*10; }
                       const range = (cMax - cMin) || 1; let vPos;
                       if (scale === 'log') { const logMin = Math.log10(cMin); const logMax = Math.log10(cMax); const logV = Math.log10(Math.max(cMin, v)); const t = (logV - logMin) / (logMax - logMin || 1); vPos = t * ((isHorizontal ? h : w) - 16) + 8; } 
                       else { vPos = ((v - cMin) / range) * ((isHorizontal ? h : w) - 16) + 8; }
                       
                       let x, y; if(isHorizontal) { x = dPos; y = h - vPos; } else { x = vPos; y = dPos; }
                       
                       ctx.fillStyle = m.color; ctx.beginPath(); ctx.arc(x, y, 5.5, 0, Math.PI * 2); ctx.fill();
                       ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();

                       ctx.font = '11px system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
                       const unit = s.customUnit || c.unit || '';
                       const text = `${fmtValue(v)} ${unit}`.trim();
                       const tW = ctx.measureText(text).width;
                       
                       let textX = x + 10; let textY = y;
                       if (textX + tW + 10 > w) textX = x - tW - 10;
                       
                       ctx.fillStyle = 'rgba(15, 15, 15, 0.85)';
                       ctx.fillRect(textX - 4, textY - 10, tW + 8, 20);
                       ctx.strokeStyle = m.color; ctx.lineWidth = 1;
                       ctx.strokeRect(textX - 4, textY - 10, tW + 8, 20);
                       ctx.fillStyle = '#fff';
                       ctx.fillText(text, textX, textY);
                    }
                 }
              }
            });
        }
        // Anotaciones de evento: línea + categoría/texto corto.
        const placedAnnotationLabels = [];
        U.sanitizeAnnotations(state.annotations || []).forEach((a) => {
          if (a.val < state.rangeTop || a.val > state.rangeBottom) return;
          // Anotaciones viejas guardadas con etiqueta de comparación
          // («Pozo — GR») también se dibujan en su pista.
          if (a.mnem && !mnems.some((e) => U.entryMnem(e) === a.mnem
            || U.entryLabel(e) === a.mnem || a.mnem.endsWith(' — ' + U.entryMnem(e)))) return;
          const pos = depthToPos(a.val, isHorizontal ? w : h, state);
          ctx.save();
          ctx.strokeStyle = 'rgba(201,130,44,0.95)'; ctx.lineWidth = 1.5; ctx.setLineDash([3, 3]);
          ctx.beginPath();
          if (isHorizontal) { ctx.moveTo(pos, 0); ctx.lineTo(pos, h); } else { ctx.moveTo(0, pos); ctx.lineTo(w, pos); }
          ctx.stroke(); ctx.setLineDash([]);
          ctx.font = '12px system-ui, sans-serif'; ctx.textBaseline = 'top'; ctx.textAlign = 'left';
          let label = a.category + (a.text ? ': ' + a.text.slice(0, 42) : '');
          const maxLabelW = Math.max(40, (isHorizontal ? Math.min(w - 12, 320) : w - 12) - 10);
          if (ctx.measureText(label).width > maxLabelW) {
            while (label.length > 1 && ctx.measureText(label + '…').width > maxLabelW) label = label.slice(0, -1);
            label = label.trimEnd() + '…';
          }
          const tw = Math.min(w - 8, ctx.measureText(label).width + 10);
          let lx = isHorizontal ? Math.max(2, Math.min(w - tw - 2, pos + 4)) : 4;
          let ly = isHorizontal ? 4 : Math.max(2, Math.min(h - 24, pos + 4));
          // Etiquetas cercanas: escalonar en filas de 23px hasta no
          // encimar ninguna ya puesta (sin salirse del lienzo).
          for (let attempt = 0; attempt < 5; attempt++) {
            const clash = placedAnnotationLabels.some((r) =>
              lx < r.x + r.w && lx + tw > r.x && ly < r.y + 21 && ly + 21 > r.y);
            if (!clash) break;
            if (ly + 23 <= h - 24) ly += 23;
            else if (ly - 23 >= 2) ly -= 23;
            else break;
          }
          placedAnnotationLabels.push({ x: lx, y: ly, w: tw });
          ctx.fillStyle = themeColor('--panel'); ctx.fillRect(lx, ly, tw, 21);
          ctx.strokeStyle = themeColor('--accent'); ctx.lineWidth = 1; ctx.strokeRect(lx, ly, tw, 21);
          ctx.fillStyle = themeColor('--text'); ctx.fillText(label, lx + 5, ly + 4);
          ctx.restore();
        });
      }

      function generateSelectionStatsHtml(ti, domain, state) {
          if (!state || !state.depth || !state.selection || state.selection.start == null || state.selection.end == null) return '';
          let v1 = state.selection.start; let v2 = state.selection.end;
          if (v1 > v2) { const t = v1; v1 = v2; v2 = t; }
          let i1 = findNearestIndex(v1, state); let i2 = findNearestIndex(v2, state);
          if (i1 > i2) { const t = i1; i1 = i2; i2 = t; }
          const val1 = state.depth.data[i1]; const val2 = state.depth.data[i2];
          const deltaIdx = Math.abs(val2 - val1);
          const idxName = state.indexIsTime ? 'Tiempo' : 'Profundidad';
          const deltaStr = state.indexIsTime ? formatTimeDelta(deltaIdx) : (deltaIdx.toFixed(2) + ' m');
          const at = (v) => state.indexIsTime ? fullIndexLabel(v, state) : U.fmtNum(v, 1) + ' m';
          let html = '<div class="pxv-j-31" id="lasSelectionTooltipDrag">' +
            '<b class="pxv-j-32">≡ Tramo medido (' + idxName + ')</b>' +
            '<button type="button" class="pxv-j-33 las-selection-close" aria-label="Cerrar selección">✖</button></div>' +
            '<div class="pxv-j-34">' +
            '<div><span class="pxv-j-35">Inicia:</span><br><b>' + fullIndexLabel(val1, state) + '</b></div>' +
            '<div><span class="pxv-j-35">Finaliza:</span><br><b>' + fullIndexLabel(val2, state) + '</b></div>' +
            '<div><span class="pxv-j-35">Delta (Δ):</span><br><b class="pxv-j-36">' + deltaStr + '</b></div></div>';
          // Estadísticas sobre datos completos (sin diezmado ni suavizado);
          // la comparación se mide sobre su propio índice en el mismo tramo.
          const entries = ti >= 0
            ? (state.tracks[ti] || []).map((e) => resolveEntry(e, state, domain)).filter((r) => r && r.style.visible !== false)
            : visibleEntries(state, domain);
          lastStatsDomain = domain;
          lastStatsRows = entries.map((r) => {
            const st = r.style;
            return { mnem: r.label + (alignOffsetOf(r) ? ' (' + alignNote(r, state) + ')' : ''),
              curveMnem: r.mnem,
              unit: st.customUnit || r.curve.unit || '', color: r.color,
              stats: entryStatsInRange(r, v1, v2) };
          });
          // Delta comparación − propio de la misma curva en la medición.
          const deltaRows = [];
          entries.forEach((r, i) => {
            if (!r.isCompare) return;
            const ownIdx = entries.findIndex((o) => !o.isCompare && o.mnem === r.mnem);
            if (ownIdx < 0) return;
            const own = lastStatsRows[ownIdx].stats;
            const cmp = lastStatsRows[i].stats;
            if (!isFinite(own.mean) || !isFinite(cmp.mean)) return;
            deltaRows.push({ label: r.label, mnem: r.mnem, unit: lastStatsRows[i].unit,
              mean: cmp.mean - own.mean, min: cmp.min - own.min, max: cmp.max - own.max,
              note: alignNote(r, state) });
          });
          deltaRows.forEach((d) => {
            lastStatsRows.push({ mnem: 'Δ ' + d.label + ' − ' + d.mnem, unit: d.unit, color: '#c9822c', delta: true,
              stats: { n: 0, nullPct: NaN, min: d.min, max: d.max, minAt: NaN, maxAt: NaN,
                mean: d.mean, median: NaN, p10: NaN, p90: NaN, std: NaN, slope: NaN } });
          });
          if (lastStatsRows.length) {
            html += '<div class="sel-table-wrap"><table class="sel-table"><tr><th class="th-left">Curva</th><th>n</th><th>% nulos</th><th>Min</th><th>Max</th><th>Prom.</th><th>Mediana</th><th>P10</th><th>P90</th><th>Desv.</th><th>Pendiente</th></tr>';
            lastStatsRows.forEach((r) => {
              const st = r.stats;
              const slope = state.indexIsTime && isFinite(st.slope) ? st.slope * 3600000 : st.slope;
              html += '<tr><td class="td-left pxv-td-bold" data-px-color="' + validColor(r.color) + '">' +
                escapeHTML(r.mnem) + ' <span class="pxv-j-37">' + escapeHTML(r.unit) + '</span></td>' +
                '<td>' + (r.delta ? '—' : st.n) + '</td><td>' + (r.delta ? '—' : U.fmtNum(st.nullPct, 1)) + '</td>' +
                '<td title="' + escapeHTML(at(st.minAt)) + '">' + U.fmtNum(st.min) + '</td>' +
                '<td title="' + escapeHTML(at(st.maxAt)) + '">' + U.fmtNum(st.max) + '</td>' +
                '<td><b>' + U.fmtNum(st.mean) + '</b></td><td>' + U.fmtNum(st.median) + '</td>' +
                '<td>' + U.fmtNum(st.p10) + '</td><td>' + U.fmtNum(st.p90) + '</td>' +
                '<td>' + U.fmtNum(st.std) + '</td><td>' + (isFinite(slope) ? U.fmtNum(slope, 4) : '—') + '</td></tr>';
            });
            html += '</table></div>' + (deltaRows.length
              ? '<div class="pxv-help-note">' + deltaRows.map((d) =>
                  'Delta ' + escapeHTML(d.label) + ' − ' + escapeHTML(d.mnem) + ': promedio ' +
                  (d.mean >= 0 ? '+' : '') + U.fmtNum(d.mean) + (d.unit ? ' ' + escapeHTML(d.unit) : '') +
                  ' · mín ' + (d.min >= 0 ? '+' : '') + U.fmtNum(d.min) +
                  ' · máx ' + (d.max >= 0 ? '+' : '') + U.fmtNum(d.max) +
                  (d.note ? ' (' + escapeHTML(d.note) + ')' : '') + '.').join('<br>') + '</div>'
              : '') + '<div class="pxv-help-note">Min/Max: pasa el cursor para ver ' +
              (state.indexIsTime ? 'la hora' : 'la profundidad') + '. Pendiente por ' + (state.indexIsTime ? 'hora' : 'metro') + '.</div>';
          } else {
            html += '<div class="pxv-j-40">No hay curvas visibles en esta pista para medir.</div>';
          }
          html += '<div class="las-stats-actions">' +
            '<button type="button" class="las-demo-btn las-copy-stats">Copiar tabla</button>' +
            '<button type="button" class="las-demo-btn las-annotate-selection">Anotar evento</button>' +
            '<button type="button" class="las-demo-btn las-zoom-selection">Zoom a selección</button></div>';
          return html;
      }

      // MANEJO DE ARRASTRE DEL TOOLTIP DE SELECCIÓN
      document.addEventListener('mousedown', e => {
          const dragHandle = e.target.closest('#lasSelectionTooltipDrag');
          if(dragHandle) {
              isDraggingTooltip = true;
              const rect = selectionTooltipEl.getBoundingClientRect();
              tOffsetX = e.clientX - rect.left;
              tOffsetY = e.clientY - rect.top;
              dragHandle.style.cursor = 'grabbing';
          }
      });
      document.addEventListener('mousemove', e => {
          if(!isDraggingTooltip) return;
          const maxX = Math.max(4, window.innerWidth - selectionTooltipEl.offsetWidth - 4);
          // Si el panel cabe en la ventana queda entero dentro; si es
          // mas alto que la ventana, al menos su cabecera (56px) queda
          // alcanzable para cerrarlo o seguir arrastrando.
          const panelH = selectionTooltipEl.offsetHeight;
          const maxY = panelH <= window.innerHeight - 8
            ? Math.max(4, window.innerHeight - panelH - 4)
            : Math.max(4, window.innerHeight - 56);
          selectionTooltipEl.style.left = Math.max(4, Math.min(maxX, e.clientX - tOffsetX)) + 'px';
          selectionTooltipEl.style.top = Math.max(4, Math.min(maxY, e.clientY - tOffsetY)) + 'px';
      });
      document.addEventListener('mouseup', e => {
          if(isDraggingTooltip) {
              isDraggingTooltip = false;
              const dragHandle = selectionTooltipEl.querySelector('#lasSelectionTooltipDrag');
              if(dragHandle) dragHandle.style.cursor = 'grab';
          }
      });

      // EVENTOS DE INTERACCIÓN EN CANVASES
      function handleContextMenu(e, domain) {
         activeDomain = domain;
         e.preventDefault();
         // La pulsación larga táctil ya anotó: el contextmenu que el
         // navegador dispara después no debe abrir otra anotación.
         if (Date.now() - longPressFiredAt < 900) return;
         const state = getState(domain); if (!state || !state.depth || !hoverWrapRef[domain]) return;
         if (e.target.closest('.las-track-header') || e.target.closest('.las-track-resizer')) return;

         let clickedTrack = null, trackCanvasWrap = null;
         for (const tw of trackWraps[domain]) { const twRect = tw.wrap.getBoundingClientRect(); if (e.clientX >= twRect.left && e.clientX <= twRect.right && e.clientY >= twRect.top && e.clientY <= twRect.bottom) { clickedTrack = tw; trackCanvasWrap = tw.wrap; break; } }
         if (!clickedTrack || !clickedTrack.mnems.length) return;

         const rect = trackCanvasWrap.getBoundingClientRect(); 
         const size = isHorizontal ? rect.width : rect.height;
         const offset = isHorizontal ? e.clientX - rect.left : e.clientY - rect.top;
         const relPos = Math.max(0, Math.min(size, offset));
         const span = state.rangeBottom - state.rangeTop; const val = state.rangeTop + (relPos / size) * span;
         
         const relValPos = isHorizontal ? e.clientY - rect.top : e.clientX - rect.left; 
         const idx = findNearestIndex(val, state);
         let closestMnem = null, minDist = Infinity, valSize = isHorizontal ? rect.height : rect.width;

         clickedTrack.mnems.forEach(entry => {
             const r = resolveEntry(entry, state, domain); if(!r) return;
             const c = r.curve; const s = r.style; if(s.visible === false) return;
             let rawV = r.isCompare ? compareValueAt(r, val) : c.data[idx];
             let v = isNaN(rawV) ? NaN : rawV * (s.multiplier || 1) + (s.offset || 0); if(isNaN(v)) return;

             const scale = r.scale || 'lin';
             const cScale = U.convertedScale(c, s); let cMin = cScale.min; let cMax = cScale.max;
             if(scale === 'log') { if(cMin<=0) cMin=0.1; if(cMax<=cMin) cMax=cMin*10; }
             const range = (cMax - cMin) || 1; let x;
             if(scale === 'log') { const logMin = Math.log10(cMin); const logMax = Math.log10(cMax); const logV = Math.log10(Math.max(cMin, v)); const t = (logV - logMin) / (logMax - logMin || 1); x = t * (valSize - 16) + 8; } 
             else { x = ((v - cMin) / range) * (valSize - 16) + 8; }
             const dist = Math.abs(x - relValPos); if(dist < minDist) { minDist = dist; closestMnem = r.mnem; }
         });

         if (closestMnem) openAnnotation(domain, val, closestMnem, clickedTrack.ti, null);
      }

      function handlePointerDown(e, domain) {
         activeDomain = domain;
         if(e.button !== 0) return; const state = getState(domain);
         if(e.target.closest('.las-track-header') || e.target.closest('.las-track-resizer') || e.target.closest('#lasSelectionTooltip')) return;
         if(!state || !state.depth || !hoverWrapRef[domain]) return;

         let targetIndex = -1;
         for (const tw of trackWraps[domain]) { const twRect = tw.wrap.getBoundingClientRect(); if (e.clientX >= twRect.left && e.clientX <= twRect.right && e.clientY >= twRect.top && e.clientY <= twRect.bottom) { targetIndex = tw.ti; break; } }
         
         const rect = hoverWrapRef[domain].getBoundingClientRect();
         const size = isHorizontal ? rect.width : rect.height;
         const offset = isHorizontal ? e.clientX - rect.left : e.clientY - rect.top;
         const relPos = Math.max(0, Math.min(size, offset));
         const span = state.rangeBottom - state.rangeTop;
         const val = state.rangeTop + (relPos / size) * span;

         isSelectingArea = true;
         state.selection = { trackIndex: targetIndex, start: val, end: val, domain: domain };
         selectionTooltipEl.style.display = 'none';
         // Tablet/campo: pulsación larga (táctil/lápiz) para anotar,
         // sin clic derecho; toque corto para ver valores sin hover.
         if (e.pointerType === 'touch' || e.pointerType === 'pen') {
           const startX = e.clientX, startY = e.clientY, target = e.target;
           touchGesture = { x: startX, y: startY, at: Date.now(), domain, timer: setTimeout(() => {
             touchGesture = null;
             isSelectingArea = false;
             const st = getState(domain);
             if (st) st.selection = null;
             updateCanvases(domain);
             handleContextMenu({ clientX: startX, clientY: startY, target, preventDefault() {} }, domain);
             longPressFiredAt = Date.now();
           }, 550) };
         }
      }
      let touchGesture = null;

      function handlePointerMove(e, domain) {
         if (touchGesture && Math.hypot(e.clientX - touchGesture.x, e.clientY - touchGesture.y) > 12) {
           clearTimeout(touchGesture.timer); touchGesture = null;
         }
         if (Date.now() - longPressFiredAt < 700 && e.pointerType && e.pointerType !== 'mouse') return;
         const state = getState(domain);
         if (!state || !state.depth || !hoverWrapRef[domain] || isDraggingTooltip) return; 
         
         const tracksWrap = domain === 'depth' ? el('lasTracksWrapDepth') : el('lasTracksWrapTime');
         const crosshairEl = domain === 'depth' ? el('lasCrosshairDepth') : el('lasCrosshairTime');
         
         const twRect = tracksWrap.getBoundingClientRect();
         if (e.clientY < twRect.top || e.clientY > twRect.bottom || e.clientX < twRect.left || e.clientX > twRect.right) { 
             crosshairEl.style.display = 'none'; tooltipEl.style.display = 'none'; return; 
         }
         
         const rect = hoverWrapRef[domain].getBoundingClientRect();
         
         const size = isHorizontal ? rect.width : rect.height;
         const offset = isHorizontal ? e.clientX - rect.left : e.clientY - rect.top;
         const relPos = Math.max(0, Math.min(size, offset)); 
         const span = state.rangeBottom - state.rangeTop;
         const val = state.rangeTop + (relPos / size) * span; 
         const idx = findNearestIndex(val, state); lastCursorVal[domain] = val;

         if(isSelectingArea && state.selection && state.selection.domain === domain) {
            state.selection.end = val;
            updateCanvases(domain);
            tooltipEl.style.display = 'none'; 
            return;
         }

         updateBoxValues(idx, domain);
         
         const mainRect = tracksWrap.getBoundingClientRect();
         if(isHorizontal) {
             crosshairEl.style.left = (rect.left - mainRect.left + tracksWrap.scrollLeft + relPos) + 'px'; 
             crosshairEl.style.top = '0px';
             crosshairEl.style.width = '1px';
             crosshairEl.style.height = Math.max(tracksWrap.scrollHeight, tracksWrap.clientHeight) + 'px';
         } else {
             crosshairEl.style.top = (rect.top - mainRect.top + tracksWrap.scrollTop + relPos) + 'px'; 
             crosshairEl.style.left = '0px';
             crosshairEl.style.height = '1px';
             crosshairEl.style.width = Math.max(tracksWrap.scrollWidth, tracksWrap.clientWidth) + 'px';
         }
         crosshairEl.style.display = 'block'; 

         let hovered = null; for (const tw of trackWraps[domain]) { const twRect = tw.wrap.getBoundingClientRect(); if (e.clientX >= twRect.left && e.clientX <= twRect.right && e.clientY >= twRect.top && e.clientY <= twRect.bottom) { hovered = tw; break; } }
         if (!hovered || !hovered.mnems.length || state.selection) { tooltipEl.style.display = 'none'; return; }

         let html = `<div class="pxv-j-41">${fullIndexLabel(state.depth.data[idx], state)}</div>`;
         hovered.mnems.forEach(entry => {
           const r = resolveEntry(entry, state, domain); if (!r) return;
           const c = r.curve; const s = r.style; if (s.visible === false) return;
           // Dato real completo (sin diezmado/suavizado), en su propio índice.
           const rawV = r.isCompare ? compareValueAt(r, state.depth.data[idx]) : c.data[idx];
           let v = isNaN(rawV) ? NaN : rawV * (s.multiplier || 1) + (s.offset || 0); let unit = s.customUnit || c.unit;
           const smNote = s.smoothing ? ' <span class="pxv-j-46">(suavizada en vista)</span>' : '';
           html += `<div class="pxv-j-42"><span class="pxv-j-43"><span class="pxv-dot" data-px-bg="${validColor(r.color)}"></span><span class="pxv-j-44">${escapeHTML(r.label)}${r.style.lineType === 'dashed' ? ' (discontinua)' : ''}${alignOffsetOf(r) ? ' (' + escapeHTML(alignNote(r, state)) + ')' : ''}</span></span><span class="pxv-j-45">${fmtValue(v)}${unit ? ' <span class="pxv-j-46">' + escapeHTML(unit) + '</span>' : ''}${smNote}</span></div>`;
         });
         
         tooltipEl.innerHTML = html; applyPxColors(tooltipEl);
         tooltipEl.style.display = 'block'; 

         // Calculando la posición con position: fixed para que siga al cursor a 15px de distancia
         let left = e.clientX + 15; 
         let top = e.clientY + 15;
         
         // Limitar al tamaño de la pantalla: con 10 curvas y ventana
         // baja el tooltip entero queda alcanzable (sin scroll con
         // pointer-events:none, que era inalcanzable).
         if (left + tooltipEl.offsetWidth > window.innerWidth) left = e.clientX - tooltipEl.offsetWidth - 15;
         if (top + tooltipEl.offsetHeight > window.innerHeight) top = e.clientY - tooltipEl.offsetHeight - 15;
         left = Math.max(4, Math.min(left, window.innerWidth - tooltipEl.offsetWidth - 4));
         top = Math.max(4, Math.min(top, window.innerHeight - tooltipEl.offsetHeight - 4));

         tooltipEl.style.left = left + 'px';
         tooltipEl.style.top = top + 'px'; 
      }

      function handlePointerUp(e, domain) {
         const gesture = touchGesture;
         if (touchGesture) { clearTimeout(touchGesture.timer); touchGesture = null; }
         if(!isSelectingArea) return;
         isSelectingArea = false; const state = getState(domain);
         if(!state) return;
         
         const span = state.rangeBottom - state.rangeTop;
         if(state.selection && state.selection.domain === domain && Math.abs(state.selection.end - state.selection.start) > (span * 0.002)) {
             selectionTooltipEl.innerHTML = generateSelectionStatsHtml(state.selection.trackIndex, domain, state); applyPxColors(selectionTooltipEl);
             selectionTooltipEl.style.display = 'block';

             let left = e.clientX + 20;
             let top = e.clientY - 20;
             if(left + selectionTooltipEl.offsetWidth > window.innerWidth) left = e.clientX - selectionTooltipEl.offsetWidth - 20;
             if(top + selectionTooltipEl.offsetHeight > window.innerHeight) top = e.clientY - selectionTooltipEl.offsetHeight - 20;
             left = Math.max(4, Math.min(left, window.innerWidth - selectionTooltipEl.offsetWidth - 4));
             top = Math.max(4, Math.min(top, window.innerHeight - Math.min(selectionTooltipEl.offsetHeight, window.innerHeight - 8) - 4));

             selectionTooltipEl.style.left = left + 'px';
             selectionTooltipEl.style.top = top + 'px';
         } else {
             state.selection = null;
             // Toque corto sin hover: valores del punto en tooltip y
             // monitor, igual que pasar el ratón en escritorio.
             if (gesture && Date.now() - gesture.at < 450 &&
                 Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) <= 12) {
               handlePointerMove(e, domain);
             }
         }
         if (measureMode) { measureMode = false; document.body.classList.remove('measure-mode'); const mb = el('lasMeasureBtn'); if (mb) { mb.setAttribute('aria-pressed', 'false'); mb.classList.remove('las-measure-active'); } }
         updateCanvases(domain);
      }
      function handlePointerCancel(domain) {
         if (touchGesture) { clearTimeout(touchGesture.timer); touchGesture = null; }
         isSelectingArea = false;
      }

      function handleMouseLeave(domain) {
         const crosshairEl = domain === 'depth' ? el('lasCrosshairDepth') : el('lasCrosshairTime');
         crosshairEl.style.display = 'none'; tooltipEl.style.display = 'none'; 
         if(isSelectingArea) isSelectingArea = false; 
         const state = getState(domain);
         if (state && state.depth) updateBoxValues(lastDataIndex(state), domain);
      }

      function handleWheel(e, domain) {
         activeDomain = domain;
         if (!isHorizontal && Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
         // Rueda sobre la lista de curvas de una cabecera con scroll
         // interno: desplaza la lista; al llegar a su extremo, la rueda
         // vuelve a mandar sobre la grafica (no queda atrapada).
         if (!e.ctrlKey && !e.metaKey && e.target.closest) {
           const lines = e.target.closest('.las-th-lines.has-overflow:not(.expanded)');
           if (lines) {
             const canScroll = e.deltaY > 0
               ? lines.scrollTop + lines.clientHeight < lines.scrollHeight - 1
               : lines.scrollTop > 0;
             if (canScroll) return;
           }
         }
         const state = getState(domain);
         if (!state || !state.depth || !hoverWrapRef[domain]) return; e.preventDefault(); const span = state.rangeBottom - state.rangeTop;
         if (e.ctrlKey || e.metaKey) {
           const rect = hoverWrapRef[domain].getBoundingClientRect(); 
           const size = isHorizontal ? rect.width : rect.height;
           const offset = isHorizontal ? e.clientX - rect.left : e.clientY - rect.top;
           const relPos = Math.max(0, Math.min(size, offset));
           
           const val = state.rangeTop + (span > 0 ? (relPos / size) * span : 0);
           const factor = e.deltaY > 0 ? 1.15 : (1 / 1.15); const fullSpan = state.fullMax - state.fullMin; 
           
           const minSpan = state.indexIsTime ? 100 : 0.0001;
           let newSpan = Math.max(minSpan, Math.min(fullSpan, span * factor));
           
           const ratio = span > 0 ? (val - state.rangeTop) / span : 0.5; let newTop = val - ratio * newSpan; let newBottom = newTop + newSpan;
           if (newTop < state.fullMin) { newTop = state.fullMin; newBottom = newTop + newSpan; }
           if (newBottom > state.fullMax) { newBottom = state.fullMax; newTop = newBottom - newSpan; }
           state.rangeTop = newTop; state.rangeBottom = newBottom;
         } else {
           const delta = (e.deltaY > 0 ? 1 : -1) * (span * 0.05); let newTop = state.rangeTop + delta; let newBottom = state.rangeBottom + delta;
           if (newTop < state.fullMin) { newTop = state.fullMin; newBottom = newTop + span; } if (newBottom > state.fullMax) { newBottom = state.fullMax; newTop = newBottom - span; }
           state.rangeTop = newTop; state.rangeBottom = newBottom;
         }
         
         const tInput = domain === 'depth' ? el('lasTopInputDepth') : el('lasTopInputTime');
         const bInput = domain === 'depth' ? el('lasBottomInputDepth') : el('lasBottomInputTime');
         if(tInput) tInput.value = indexInputValue(state.rangeTop, state); 
         if(bInput) bInput.value = indexInputValue(state.rangeBottom, state);
         updateCanvases(domain); 
      }

      el('lasInnerDepth').addEventListener('contextmenu', e => handleContextMenu(e, 'depth'));
      el('lasInnerDepth').addEventListener('pointerdown', e => handlePointerDown(e, 'depth'));
      el('lasInnerDepth').addEventListener('pointermove', e => handlePointerMove(e, 'depth'));
      el('lasInnerDepth').addEventListener('pointerup', e => handlePointerUp(e, 'depth'));
      el('lasInnerDepth').addEventListener('pointercancel', () => handlePointerCancel('depth'));
      el('lasInnerDepth').addEventListener('mouseleave', () => handleMouseLeave('depth'));
      el('lasInnerDepth').addEventListener('wheel', e => handleWheel(e, 'depth'), { passive: false });

      el('lasInnerTime').addEventListener('contextmenu', e => handleContextMenu(e, 'time'));
      el('lasInnerTime').addEventListener('pointerdown', e => handlePointerDown(e, 'time'));
      el('lasInnerTime').addEventListener('pointermove', e => handlePointerMove(e, 'time'));
      el('lasInnerTime').addEventListener('pointerup', e => handlePointerUp(e, 'time'));
      el('lasInnerTime').addEventListener('pointercancel', () => handlePointerCancel('time'));
      el('lasInnerTime').addEventListener('mouseleave', () => handleMouseLeave('time'));
      el('lasInnerTime').addEventListener('wheel', e => handleWheel(e, 'time'), { passive: false });


      // EVENTOS DE BOTONES INFERIORES DE RANGO
      const applyRange = (domain) => {
          const state = getState(domain); if(!state || !state.depth) return;
          const tInput = el(domain === 'depth' ? 'lasTopInputDepth' : 'lasTopInputTime');
          const bInput = el(domain === 'depth' ? 'lasBottomInputDepth' : 'lasBottomInputTime');
          const t = parseIndexInputValue(tInput.value, state), b = parseIndexInputValue(bInput.value, state); 
          if (!isNaN(t) && !isNaN(b) && t < b) { state.rangeTop = t; state.rangeBottom = b; updateCanvases(domain); updateFooterStatus(); } else { showNotice('Rango inválido: el inicio debe ser menor que el fin.'); }
      };
      const resetRange = (domain) => {
          const state = getState(domain); if(!state || !state.depth) return;
          state.rangeTop = state.fullMin; state.rangeBottom = state.fullMax; 
          const tInput = el(domain === 'depth' ? 'lasTopInputDepth' : 'lasTopInputTime');
          const bInput = el(domain === 'depth' ? 'lasBottomInputDepth' : 'lasBottomInputTime');
          tInput.value = indexInputValue(state.rangeTop, state); bInput.value = indexInputValue(state.rangeBottom, state); updateCanvases(domain); updateFooterStatus();
      };
      const scrollBottom = (domain) => {
          const state = getState(domain); if(!state || !state.depth) return;
          const span = state.rangeBottom - state.rangeTop; state.rangeBottom = state.fullMax; state.rangeTop = Math.max(state.fullMin, state.fullMax - span); 
          const tInput = el(domain === 'depth' ? 'lasTopInputDepth' : 'lasTopInputTime');
          const bInput = el(domain === 'depth' ? 'lasBottomInputDepth' : 'lasBottomInputTime');
          tInput.value = indexInputValue(state.rangeTop, state); bInput.value = indexInputValue(state.rangeBottom, state); updateCanvases(domain);
      };

      if(el('lasApplyRangeDepth')) el('lasApplyRangeDepth').addEventListener('click', () => applyRange('depth'));
      if(el('lasResetRangeDepth')) el('lasResetRangeDepth').addEventListener('click', () => resetRange('depth'));
      if(el('lasScrollBottomDepth')) el('lasScrollBottomDepth').addEventListener('click', () => scrollBottom('depth'));
      
      if(el('lasApplyRangeTime')) el('lasApplyRangeTime').addEventListener('click', () => applyRange('time'));
      if(el('lasResetRangeTime')) el('lasResetRangeTime').addEventListener('click', () => resetRange('time'));
      if(el('lasScrollBottomTime')) el('lasScrollBottomTime').addEventListener('click', () => scrollBottom('time'));

      if(el('lasClearMarkers')) el('lasClearMarkers').addEventListener('click', () => {
          pushUndo('borrar marcas');
          if(stateDepth) { stateDepth.markers = []; stateDepth.selection = null; updateCanvases('depth'); }
          if(stateTime) { stateTime.markers = []; stateTime.selection = null; updateCanvases('time'); }
          selectionTooltipEl.style.display = 'none';
          scheduleWorkspaceSave();
          showNotice('Marcas borradas. Deshacer (Ctrl+Z) las recupera.');
      });
      if(el('lasAddTrack')) el('lasAddTrack').addEventListener('click', () => {
          const domain = preferredDomain();
          const state = getState(domain);
          if (!state || !state.depth) { showNotice('Carga datos primero para añadir una pista.'); return; }
          if (state.tracks.length >= 8) { showNotice('Ya hay 8 pistas en ' + (domain === 'time' ? 'Tiempo' : 'Profundidad') + ', el máximo.'); return; }
          pushUndo('añadir pista');
          state.tracks.push([]); state.trackWidths.push(240);
          if (!state.trackNames) state.trackNames = [];
          state.trackNames.push('');
          renderTracks(domain);
          renderCurveList();
          scheduleWorkspaceSave();
          showNotice('Pista añadida en ' + (domain === 'time' ? 'Tiempo' : 'Profundidad') + ' (dominio activo).');
      });

    })();
  
