/* Perseus PWA (Fase D): cáscara offline sin filtrar sesión.
 * - La API (/api/) NUNCA se cachea: siempre red.
 * - /viewer solo entra a la caché tras una respuesta autenticada correcta
 *   en línea (200 sin redirección); quien nunca entró en línea no lo recibe.
 * - Assets versionados (?v=versión) y vendor: caché primero.
 * - Caché por versión: al desplegar, la cáscara vieja se borra al activar.
 */
'use strict';
const VERSION = '__PERSEUS_VERSION__';
const CACHE = 'perseus-shell-v' + VERSION;
const SHELL = [
  '/',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/assets/theme.js?v=' + VERSION,
  '/assets/index.css?v=' + VERSION,
  '/assets/index.js?v=' + VERSION,
  '/assets/client-errors.js?v=' + VERSION,
  '/assets/pwa.js?v=' + VERSION,
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('perseus-shell-') && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (event.request.method !== 'GET') return;
  // API: red siempre, nunca caché (datos de sesión/usuarios/plantillas).
  if (url.pathname.startsWith('/api/')) return;

  if (event.request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(event.request);
        // Solo cachear la navegación si fue 200 sin redirección: un
        // /viewer sin sesión redirige a / y no debe guardarse como visor.
        if (fresh.ok && !fresh.redirected && (url.pathname === '/' || url.pathname === '/viewer')) {
          const cache = await caches.open(CACHE);
          cache.put(url.pathname, fresh.clone());
        }
        return fresh;
      } catch (_) {
        const cache = await caches.open(CACHE);
        const cached = await cache.match(url.pathname);
        if (cached) return cached;
        const home = await cache.match('/');
        if (home) return home;
        throw _;
      }
    })());
    return;
  }

  // Assets versionados y vendor inmutable: caché primero, red de respaldo.
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/vendor/') || url.pathname.startsWith('/icons/')) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(event.request);
      if (cached) return cached;
      const fresh = await fetch(event.request);
      // Assets del visor exigen sesión: una redirección a / no se cachea.
      if (fresh.ok && !fresh.redirected) cache.put(event.request, fresh.clone());
      return fresh;
    })());
  }
});
