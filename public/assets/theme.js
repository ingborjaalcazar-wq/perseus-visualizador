// Tema antes del primer pintado (sin flash): script externo síncrono en
// <head>, para que el CSP no necesite 'unsafe-inline'. Defecto oscuro;
// la preferencia guardada en el visor/acceso manda.
try {
  document.documentElement.dataset.theme = localStorage.getItem('perseus_theme') === 'light' ? 'light' : 'dark';
} catch (_) {
  document.documentElement.dataset.theme = 'dark';
}
