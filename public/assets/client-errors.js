/**
 * Registro de errores de cliente (Fase 5): manda al servidor solo
 * mensaje, origen y línea (sin datos de pozos/archivos ni contraseñas),
 * con freno local. El endpoint exige sesión y tiene rate limit.
 * Sin sesión (pantalla de acceso) el servidor responde 401 y se ignora.
 */
(function () {
  'use strict';
  var sent = 0;
  var lastAt = 0;
  function report(message, source, line) {
    var now = Date.now();
    if (sent >= 5 || now - lastAt < 5000) return;
    sent++; lastAt = now;
    try {
      fetch('/api/client-errors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: String(message || 'Error').slice(0, 300),
          source: String(source || location.pathname).slice(0, 200),
          line: Number(line) || 0,
          page: location.pathname,
        }),
        keepalive: true,
      }).catch(function () { /* nunca interrumpir por telemetría */ });
    } catch (_) { /* idem */ }
  }
  window.addEventListener('error', function (e) {
    report(e.message, e.filename, e.lineno);
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    report(r && r.message ? r.message : String(r), location.pathname, 0);
  });
})();
