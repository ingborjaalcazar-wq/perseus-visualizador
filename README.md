# Perseus — Visualizador de parámetros (web con login)

Visualizador de parámetros operativos para pozos (Perseus), publicado como
servicio web en Render con enlace público y **acceso por usuario y
contraseña para grupo cerrado**. Sin sesión iniciada solo se ve la pantalla
de acceso; el visor no se sirve hasta entrar.

## Qué es

- `public/viewer.html` + `public/assets/viewer.{css,js}`: el visor
  (pistas, plantillas y carga de `.las`/`.xlsx`). Todo corre en el
  navegador; no hay servidor de datos. El parseo va en un **Web Worker**
  (`public/assets/parse-worker.js` + `parse-core.js`, mismo código que
  prueban los tests; utilidades puras en `viewer-utils.js`) con progreso y cancelación; SheetJS 0.20.3 se sirve
  local desde `public/vendor/`, solo con sesión y **solo se descarga al
  cargar un Excel**. El espacio de trabajo se autoguarda en IndexedDB,
  separado por usuario, y al volver se ofrece restaurar o descartar.
- `server.js` + `src/`: servidor Node/Express con autenticación (mismo
  patrón de seguridad que el sistema de apuestas). Sirve los assets por
  lista blanca: los del acceso sin sesión, los del visor con sesión.
- `public/index.html` + `public/assets/index.{css,js}`: pantalla de
  acceso (login, configuración inicial y administración de usuarios).
- Versión actual: ver `package.json` (visible en el pie del visor y en
  Mi cuenta; también en `GET /api/status`). Historial en `CHANGELOG.md`.
- Diseño y Fase D (v1.4.0): barra superior agrupada por tarea
  (Archivo/Análisis/Compartir/Vista) sin botones sobrepuestos a ningún
  ancho; plantillas personales en servidor y compartidas de equipo (solo
  admin publica), recientes por usuario (metadatos), plantilla habitual
  con aplicación automática opcional apagada por defecto, modo
  presentación para sala y PWA instalable con cáscara offline (la API
  nunca se cachea; el visor solo se cachea tras entrar con sesión).
- Utilidades Fase C (v1.3.0): comparación superpuesta de la misma curva
  entre pozos/archivos del mismo dominio (botón «Comparar», identidad
  propia, sin fusionar), curvas calculadas con parser seguro sin `eval`
  y presets editables, suavizado visual por curva apagado por defecto
  (promedio móvil centrado, solo vista), conversión de unidades con
  presets de factor exacto y diezmado min/max por píxel al dibujar.
  Comparación y definiciones calculadas viajan en plantilla/autoguardado.

## Seguridad

- Contraseñas con **bcrypt** (coste 12); nunca se guardan en texto plano.
- Sesiones con token aleatorio guardado con hash SHA-256 en la base;
  cookie **httpOnly**, `SameSite=Lax`, `Secure` en producción; máximo 7 días
  y 24 h de inactividad; máximo 5 sesiones por usuario; el token rota al
  entrar y al cambiar la contraseña.
- **Sin registro público**: solo el administrador crea cuentas.
- Primera cuenta (admin) solo con un `SETUP_TOKEN` temporal y solo si la
  base está vacía. En operación normal el token NO existe en Render ni en
  `render.yaml`; solo se crea en una recuperación y se retira después
  (ver `docs/RECUPERACION.md`).
- Límite de intentos fallidos: **5 en 15 minutos** por IP y por cuenta.
- El error de login es genérico («Usuario o contraseña incorrectos») y no
  revela si el usuario existe; el tiempo de respuesta es el mismo en ambos
  casos.
- Cambio de contraseña desde la sesión iniciada, con la contraseña actual;
  cierra las demás sesiones. Las cuentas creadas o restablecidas por un
  admin deben cambiar la contraseña temporal al primer acceso.
- Puede haber varios administradores; nunca se puede desactivar ni degradar
  al último admin activo. Un admin NO puede restablecer la contraseña de
  otra cuenta administradora (cada admin cambia la suya con la actual;
  recuperar un admin es por SQL, ver `docs/RECUPERACION.md`). Auditoría de
  accesos y cambios en el panel, con último acceso y retención
  configurable (`PERSEUS_AUDIT_RETENTION_DAYS`, defecto 365 días).
- Respaldo cifrado completo (usuarios, plantillas personales/de equipo,
  preferencias, recientes y auditoría retenida; sin sesiones) con
  `scripts/respaldo-usuarios.js`, restauración incluida y TLS verificado
  con CA o detención explícita. Runbooks en `docs/OPERACION.md` y
  `docs/RECUPERACION.md` (Supabase Free no tiene backups automáticos).
- SheetJS 0.20.3 vendorizado fuera de Dependabot/`npm audit`: inventario
  con SHA-256 en `public/vendor/sheetjs-inventario.json` y chequeo con
  `node scripts/verificar-sheetjs.js [--en-linea]` (ver OPERACION.md).
- Topes de parseo además de 50 MB/archivo: 500 000 filas, 256
  columnas/curvas, 10 M de celdas (15 M sumando hojas); el Excel de
  turno ~130 000 × 29 carga con holgura y superar un tope es error claro.
- Cabeceras de seguridad (CSP **sin `unsafe-inline`** en script ni style
  y sin CDN, HSTS, Permissions-Policy, X-Frame-Options, nosniff,
  `no-store` en páginas con sesión), rechazo de cuerpos Brotli y
  comprobación de Origin/Referer en mutaciones de la API.
- Errores de cliente y del servidor en el log como JSON estructurado
  (`POST /api/client-errors`, solo con sesión, con rate limit y sin
  datos de pozos/archivos). Sin servicios externos de monitoreo.

## Cómo correrlo en local

```bash
cd perseus-web
npm install
npm start          # http://localhost:3000
```

Sin `DATABASE_URL` usa SQLite local (`./data/perseus.db`, se crea solo).
Con `DATABASE_URL` usa PostgreSQL (ver abajo).

### Tests

- `test/viewer.js`: parseo LAS/Excel con fixtures (`test/fixtures/`),
  LAS grande generado (200 000 filas, progreso), XSS de plantillas,
  CSV seguro, CSP sin inline, SheetJS perezoso, worker simulado con el
  mismo código, y `sslConfig` del CA.
- `test/verify.js`: flujo completo de autenticación/admin contra SQLite
  temporal, cabeceras, assets y errores de cliente.
- `test/operacion.js`: respaldo completo exportar→restaurar en SQLite
  desechable, retención de auditoría, SheetJS vendorizado, topes de
  parseo con Excel legítimo 130 000 × 29 y plantillas locales por usuario.
- PostgreSQL: `test/pg-smoke.js` (migración idempotente + auditoría)
  corre dentro de `npm test` solo si defines
  `PERSEUS_TEST_DATABASE_URL` apuntando a una base **desechable** de
  prueba. Sin esa variable se declara omitido.

```bash
npm test           # visor/fixtures/XSS/CSV/CA + punta a punta (SQLite temporal)
```

## Variables de entorno

| Variable | Obligatoria | Descripción |
| --- | --- | --- |
| `PORT` | No (def. 3000) | Puerto del servidor. Render lo fija solo. |
| `NODE_ENV` | No (`production` en Render) | Activa la cookie `Secure`. |
| `DATABASE_URL` | Sí en producción | Cadena de conexión PostgreSQL (Supabase/Neon), siempre con TLS. Sin ella, SQLite local. |
| `DATABASE_CA_CERT` | Recomendada | PEM completo del CA de Supabase: activa verificación TLS (`rejectUnauthorized: true`). Ver «TLS verificado a Supabase». |
| `DATABASE_CA_CERT_FILE` | No | Alternativa: ruta a un archivo `.crt` con el CA (p. ej. secret file de Render). |
| `SETUP_TOKEN` | No (solo recuperación) | Token temporal para crear el primer admin si la base está vacía. Se crea a mano, se usa una vez y se elimina de Render. |
| `DB_PATH` | No | Ruta del SQLite local (def. `./data/perseus.db`). Solo sin `DATABASE_URL`. |
| `PERSEUS_AUDIT_RETENTION_DAYS` | No (def. 365) | Retención de auditoría en días (30–3650; `0` conserva todo). Limpieza diaria por lotes con aviso en log. |
| `PERSEUS_BACKUP_PASSPHRASE` | Solo scripts | Frase del respaldo cifrado (≥12 caracteres); nunca en Render ni en el repo. |
| `PERSEUS_BACKUP_ALLOW_UNVERIFIED_TLS` | Solo scripts | `1` acepta explícitamente respaldar sin verificar identidad TLS; sin CA y sin esto el script se detiene. |

## TLS verificado a Supabase (paso del dueño, una sola vez)

El código ya soporta verificar la identidad de Supabase; falta pegar el
certificado en Render (no se puede hacer desde el repo):

1. En Supabase: **Project Settings → Database → SSL Configuration →
   Download certificate** (descarga `prod-ca-2021.crt`).
2. En Render: servicio `perseus-visualizador` → **Environment** → añade
   `DATABASE_CA_CERT` pegando el contenido completo del archivo,
   incluidas las líneas `-----BEGIN CERTIFICATE-----` y
   `-----END CERTIFICATE-----`. Guarda (Render redespliega solo).
3. Verifica en los logs de Render: `TLS a PostgreSQL: identidad
   verificada con CA` y `GET /api/health` = `{"ok":true}`.

Hasta completar ese paso, la conexión sigue **cifrada pero sin verificar
identidad** (como antes; el log lo dice en cada arranque). Si el PEM
está mal pegado, el servidor no arranca y el log explica por qué: corrige
la variable o elimínala para volver al comportamiento anterior.

## Primera cuenta de administrador

1. Solo en una instalación nueva o recuperación con la base vacía: crea
   temporalmente `SETUP_TOKEN` en Render → *Environment* con un valor largo
   y aleatorio generado por ti, y redespliega.
2. Abre la URL: como no hay cuentas, aparece el formulario de
   **Configuración inicial**.
3. Escribe usuario del administrador, nombre visible, contraseña (mínimo
   8 caracteres) y el token de configuración. Se crea la cuenta de
   administrador y se entra con sesión iniciada.
4. Elimina `SETUP_TOKEN` de Render y redespliega: sin token, `/setup`
   queda desactivado.
5. Si la base ya tiene cuentas, `/setup` devuelve error: el token no sirve
   para crear otra cuenta.

El administrador crea después a los demás usuarios (y, si quiere, un
segundo administrador) desde el panel, con contraseña temporal que cada
cuenta debe cambiar al entrar.

## API

| Ruta | Método | Acceso | Descripción |
| --- | --- | --- | --- |
| `/api/health` | GET | Público | `{ ok: true }` probando la base (503 si no responde) |
| `/api/status` | GET | Público | `{ version, setupNeeded, loggedIn, user, sessionExpiresAt }` |
| `/api/client-errors` | POST | Sesión | Registra un error de cliente (recortado, rate limit) |
| `/api/setup` | POST | Token | Primera cuenta (admin) |
| `/api/auth/login` | POST | Público | Inicio de sesión (cookie de sesión) |
| `/api/auth/logout` | POST | Público | Cierra la sesión |
| `/api/auth/change-password` | POST | Sesión | Cambia la contraseña propia |
| `/api/me` | GET | Sesión | Usuario actual |
| `/api/admin/users` | GET | Admin | Lista de usuarios |
| `/api/admin/users` | POST | Admin | Crea un usuario |
| `/api/admin/users/:id/deactivate` | POST | Admin | Desactiva (cierra sus sesiones) |
| `/api/admin/users/:id/activate` | POST | Admin | Reactiva |
| `/api/admin/users/:id/reset-password` | POST | Admin | Restablece la contraseña de otra cuenta |
| `/api/admin/users/:id/role` | POST | Admin | Promueve/degrada administrador con salvaguardas |
| `/api/admin/audit` | GET | Admin | Auditoría reciente |
| `/ejemplo.las` | GET | Sesión | LAS de ejemplo descargable |

El visor vive en `/viewer` (solo con sesión; sin login redirige a `/`).

## Publicación (Render, plan Free)

- Tipo: **Web Service** (Node), no Static Site: el login necesita servidor.
- Repositorio: `perseus-visualizador` en GitHub.
- Build: `npm ci && npm test`. Arranque: `npm start`. Health check:
  `/api/health` (profundo: prueba la base).
- URL pública: `https://perseus-visualizador.onrender.com`
- Variables en Render (*Environment*): `DATABASE_URL`, `NODE_ENV =
  production` y, cuando el dueño lo pegue, `DATABASE_CA_CERT`. Sin
  `SETUP_TOKEN` en operación normal.
- Node en rango compatible `>=22.0.0 <27` (`engines` en `package.json` y
  `NODE_VERSION` en `render.yaml`): los parches de seguridad entran sin
  editar el repo. Ojo: si en el dashboard de Render quedó un
  `NODE_VERSION` exacto de antes, esa variable manda sobre el repo;
  actualízala al rango o elimínala para que mande `engines`.
- Dependabot (`.github/dependabot.yml`, semanal, solo npm) abre PRs de
  actualización; no es un workflow.
- Render despliega automáticamente al hacer push a `main` y su build corre
  `npm ci && npm test`: si los tests fallan, el despliegue no pasa. (La
  puerta con GitHub Actions quedó pendiente: el token OAuth actual no tiene
  scope `workflow` para subir el workflow.)

## Origen

Archivo original del visor: `workspace/user/files/medusa.html`
(21 nov 2026). La versión instalable para Windows (Perseus) vive en
`workspace/perseus-windows/` y es el mismo visualizador empaquetado.
