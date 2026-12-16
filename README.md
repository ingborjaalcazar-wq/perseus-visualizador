# Perseus — Visualizador de parámetros (web con login)

Visualizador de parámetros operativos para pozos (Perseus), publicado como
servicio web en Render con enlace público y **acceso por usuario y
contraseña para grupo cerrado**. Sin sesión iniciada solo se ve la pantalla
de acceso; el visor no se sirve hasta entrar.

## Qué es

- `public/viewer.html`: el visor (pantalla de pistas, plantillas y carga de
  archivos `.las` y `.xlsx`). Todo corre en el navegador del usuario; no
  hay servidor de datos. SheetJS (xlsx) 0.20.3 se sirve local desde
  `public/vendor/`, solo con sesión; ningún script sale del origen.
- `server.js` + `src/`: servidor Node/Express con autenticación (mismo
  patrón de seguridad que el sistema de apuestas).
- `public/index.html`: pantalla de acceso (login, configuración inicial y
  panel de administración de usuarios).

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
  al último admin activo. Un admin puede restablecer a otro admin, no a sí
  mismo. Auditoría de accesos y cambios en el panel, con último acceso.
- Respaldo cifrado de cuentas con `scripts/respaldo-usuarios.js` y runbook
  en `docs/RECUPERACION.md` (Supabase Free no tiene backups automáticos).
- Cabeceras de seguridad (CSP sin CDN, HSTS, Permissions-Policy,
  X-Frame-Options, nosniff, `no-store` en páginas con sesión), rechazo de
  cuerpos Brotli y comprobación de Origin/Referer en mutaciones de la API.

## Cómo correrlo en local

```bash
cd perseus-web
npm install
npm start          # http://localhost:3000
```

Sin `DATABASE_URL` usa SQLite local (`./data/perseus.db`, se crea solo).
Con `DATABASE_URL` usa PostgreSQL (ver abajo).

```bash
npm test           # pruebas de punta a punta (SQLite temporal)
```

## Variables de entorno

| Variable | Obligatoria | Descripción |
| --- | --- | --- |
| `PORT` | No (def. 3000) | Puerto del servidor. Render lo fija solo. |
| `NODE_ENV` | No (`production` en Render) | Activa la cookie `Secure`. |
| `DATABASE_URL` | Sí en producción | Cadena de conexión PostgreSQL (Supabase/Neon). TLS con `rejectUnauthorized: false` (pooler Supabase), igual que el sistema de apuestas. Sin ella, SQLite local. |
| `SETUP_TOKEN` | No (solo recuperación) | Token temporal para crear el primer admin si la base está vacía. Se crea a mano, se usa una vez y se elimina de Render. |
| `DB_PATH` | No | Ruta del SQLite local (def. `./data/perseus.db`). Solo sin `DATABASE_URL`. |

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
| `/api/status` | GET | Público | `{ setupNeeded, loggedIn, user }` |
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
- Build: `npm ci`. Arranque: `npm start`. Health check: `/api/health`.
- URL pública: `https://perseus-visualizador.onrender.com`
- Variables en Render (*Environment*): `DATABASE_URL` (cadena de
  PostgreSQL, p. ej. Supabase), `NODE_ENV = production`,
  `NODE_VERSION = 26.13.1`. Sin `SETUP_TOKEN` en operación normal.
- Render despliega automáticamente al hacer push a `main` y su build corre
  `npm ci && npm test`: si los tests fallan, el despliegue no pasa. (La
  puerta con GitHub Actions quedó pendiente: el token OAuth actual no tiene
  scope `workflow` para subir el workflow.)

## Origen

Archivo original del visor: `workspace/user/files/medusa.html`
(21 nov 2026). La versión instalable para Windows (Perseus) vive en
`workspace/perseus-windows/` y es el mismo visualizador empaquetado.
