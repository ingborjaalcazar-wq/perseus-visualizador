/* Registro del service worker de Perseus (Fase D) y aviso de nueva
 * versión. La cáscara offline la maneja /sw.js; aquí solo se registra y,
 * si hay una versión esperando, se ofrece recargar sin quedarse pegado. */
(function () {
  'use strict';
  if (!('serviceWorker' in navigator)) return;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading) return;
    reloading = true;
    window.location.reload();
  });
  function showUpdateBanner(worker) {
    if (document.getElementById('perseus-update-banner')) return;
    const bar = document.createElement('div');
    bar.id = 'perseus-update-banner';
    bar.className = 'perseus-update-banner';
    bar.setAttribute('role', 'status');
    const text = document.createElement('span');
    text.textContent = 'Hay una versión nueva de Perseus.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Actualizar ahora';
    btn.addEventListener('click', () => worker.postMessage({ type: 'SKIP_WAITING' }));
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Después';
    close.addEventListener('click', () => bar.remove());
    bar.append(text, btn, close);
    document.body.appendChild(bar);
  }
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').then((reg) => {
      if (reg.waiting && navigator.serviceWorker.controller) showUpdateBanner(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const worker = reg.installing;
        if (!worker) return;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) showUpdateBanner(worker);
        });
      });
    }).catch(() => { /* sin PWA: la app sigue funcionando en línea */ });
  });
})();
