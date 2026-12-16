# Perseus — Historial de cambios

## 1.1.0 — Fase 5: robustez (15 dic 2026)

- CSS/JS extraídos a `public/assets/` (lista blanca en el servidor:
  acceso sin sesión, visor con sesión), cero handlers/estilos inline y
  CSP sin `unsafe-inline` en `script-src` y `style-src`. Tema sin flash
  con script externo síncrono.
- SheetJS perezoso: no se descarga hasta cargar un Excel; caché privada
  inmutable de 1 año (nombre versionado), igual que los assets `?v=`.
- Parseo LAS/Excel en Web Worker con progreso y cancelación (límites
  50 MB / 10 archivos y resumen único intactos); respaldo en hilo
  principal con aviso si el Worker no está disponible.
- Autoguardado del espacio de trabajo en IndexedDB por usuario
  (pozos/curvas/pistas/plantilla/tema/rangos), con restaurar/descartar,
  límite ~150 MB con caída a solo-configuración y manejo de registro
  corrupto o cuota llena. Sin contraseñas ni tokens.
- TLS a Supabase verificable: `DATABASE_CA_CERT` / `DATABASE_CA_CERT_FILE`
  activan `rejectUnauthorized: true`; sin la variable, comportamiento
  anterior y aviso en el log. Paso del dueño en README.
- Tests del visor: fixtures LAS/Excel, LAS grande generado, XSS de
  plantillas/nombres, CSV seguro, worker simulado, `sslConfig` y humo
  PostgreSQL preparado (`PERSEUS_TEST_DATABASE_URL`).
- Errores de cliente en el log del servidor (`POST /api/client-errors`,
  sesión + rate limit, sin datos sensibles) y logs JSON estructurados.
- Diálogo propio para «Guardar como plantilla» (dominio + nombre): ya no
  quedan `prompt()` en el visor.
- Node en rango `>=22.0.0 <27` (engines + render.yaml), Dependabot
  semanal para npm, versión visible en la app y en `/api/status`.

## 1.0.0 — Fases 1 a 4 (15 dic 2026)

- **Fase 1 — Seguridad rápida:** SheetJS 0.20.3 local (fuera cdnjs),
  plantillas validadas por lista blanca, HSTS/Permissions-Policy/
  `no-store`, `SETUP_TOKEN` fuera de Render, confirmación al desactivar
  y modal de contraseña.
- **Fase 2 — Flujo diario:** login directo a `/viewer`, barra con
  usuario/Mi cuenta/Cerrar sesión, aviso y renovación de sesión, tema
  guardado y coherente (oscuro por defecto), splash sin clic, estado
  «despertando el servidor», exportar/importar plantillas.
- **Fase 3 — Cuentas y seguridad:** rate limit sin evasión por acentos,
  health profundo con timeouts, freno global, CSV anti-fórmulas, límites
  de tamaño, segundo administrador con salvaguardas, cambio forzado de
  contraseña temporal, auditoría + último acceso, rotación de sesión e
  inactividad de 24 h, respaldo cifrado y runbook de recuperación,
  tests como puerta del despliegue (`npm ci && npm test`).
- **Fase 4 — Responsive, accesibilidad y visual:** media queries,
  foco visible, aria-labels, modales con Esc y foco atrapado, diálogos
  propios, iconos SVG, logo en acceso, ayuda con LAS de ejemplo,
  resumen único de carga, arrastrar y soltar, paleta clara legible.

## Base (28 nov 2026)

- Login por usuario y contraseña para grupo cerrado (bcrypt, sesiones
  con hash, `/viewer` solo con sesión), PostgreSQL en producción
  (Render/Supabase) y SQLite local.
