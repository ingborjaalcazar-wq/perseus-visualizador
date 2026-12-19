/**
 * Worker de parseo de Perseus (Fase 5): LAS y Excel fuera del hilo
 * principal, con progreso. SheetJS se importa SOLO cuando llega un
 * Excel: abrir el visor o cargar LAS nunca descarga los ~952 KB.
 * Cancelación: el hilo principal termina este worker y crea otro.
 */
'use strict';

const VERSION = '1.7.1';
importScripts('/assets/parse-core.js?v=' + VERSION);

let sheetJsLoaded = false;
function ensureSheetJs() {
  if (!sheetJsLoaded) {
    importScripts('/vendor/xlsx-0.20.3.full.min.js');
    sheetJsLoaded = true;
  }
  return self.XLSX;
}

self.onmessage = (e) => {
  const msg = e.data || {};
  const { id, kind, buffer } = msg;
  const progress = (p) => self.postMessage({ id, type: 'progress', ...p });
  try {
    progress({ phase: 'iniciando' });
    let parsed;
    if (kind === 'excel') {
      const XLSX = ensureSheetJs();
      parsed = self.PerseusParse.parseTimeReportXLSX(buffer, XLSX, progress);
    } else {
      const text = new TextDecoder('utf-8').decode(buffer);
      parsed = self.PerseusParse.parseLAS(text, progress);
    }
    // Transferir los buffers de datos sin copiarlos. depth puede ser
    // curves[depthIndex] (LAS) o un objeto propio (Excel): se manda el
    // índice y el hilo principal reconstruye la referencia.
    const transfer = [];
    parsed.curves.forEach((c) => transfer.push(c.data.buffer));
    let depth = null;
    if (parsed.depthIndex < 0) {
      depth = parsed.depth;
      transfer.push(depth.data.buffer);
    }
    self.postMessage({
      id,
      type: 'result',
      parsed: {
        curves: parsed.curves,
        depth,
        depthIndex: parsed.depthIndex,
        wellInfo: parsed.wellInfo,
        indexIsTime: parsed.indexIsTime,
        qualityHints: parsed.qualityHints || {},
      },
    }, transfer);
  } catch (err) {
    self.postMessage({ id, type: 'error', message: (err && err.message) || 'Error al procesar el archivo.' });
  }
};
