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
  cookie **httpOnly**, `SameSite=Lax`, `Secure` en producción; 7 días;
  máximo 5 sesiones por usuario.
- **Sin registro público**: solo el administrador crea cuentas.
- Primera cuenta (admin) solo con el token `SETUP_TOKEN` (variable de
  entorno) y solo si la base está vacía.
- Límite de intentos fallidos: **5 en 15 minutos** por IP y por cuenta.
- El error de login es genérico («Usuario o contraseña incorrectos») y no
  revela si el usuario existe; el tiempo de respuesta es el mismo en ambos
  casos.
- Cambio de contraseña desde la sesión iniciada, con la contraseña actual;
  cierra las demás sesiones. El administrador puede restablecer la
  contraseña de un usuario (no la de otro admin) y desactivar/reactivar
  cuentas; al desactivar se cierran sus sesiones.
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
| `SETUP_TOKEN` | Sí para el primer admin | Token secreto para crear la primera cuenta en `/setup`. En Render se genera con `generateValue`. |
| `DB_PATH` | No | Ruta del SQLite local (def. `./data/perseus.db`). Solo sin `DATABASE_URL`. |

## Primera cuenta de administrador

1. Arranca el servidor con `SETUP_TOKEN` configurado (en Render, copia
   el valor generado en *Environment*).
2. Abre la URL: como no hay cuentas, aparece el formulario de
   **Configuración inicial**.
3. Escribe usuario del administrador, nombre visible, contraseña (mínimo
   8 caracteres) y el token de configuración. Se crea la cuenta de
   administrador y se entra con sesión iniciada.
4. Si la base ya tiene cuentas, `/setup` devuelve error: el token no sirve
   para crear otra cuenta.

El administrador crea después a los demás usuarios desde el panel
«Usuarios» (usuario, nombre visible y contraseña inicial).

## API

| Ruta | Método | Acceso | Descripción |
| --- | --- | --- | --- |
| `/api/health` | GET | Público | `{ ok: true }` |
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
| `/api/admin/users/:id/reset-password` | POST | Admin | Restablece la contraseña de un usuario |

El visor vive en `/viewer` (solo con sesión; sin login redirige a `/`).

## Publicación (Render, plan Free)

- Tipo: **Web Service** (Node), no Static Site: el login necesita servidor.
- Repositorio: `perseus-visualizador` en GitHub.
- Build: `npm ci`. Arranque: `npm start`. Health check: `/api/health`.
- URL pública: `https://perseus-visualizador.onrender.com`
- Variables en Render (*Environment*): `DATABASE_URL` (cadena de
  PostgreSQL, p. ej. Supabase), `SETUP_TOKEN` (generado), `NODE_ENV =
  production`, `NODE_VERSION = 26.13.1`.
- Nota: el servicio se conectó por «Public Git Repository», así que NO
  hay despliegue automático al hacer push; los cambios se publican con
  despliegue manual desde Render o conectando el repo a la app de GitHub.

## Origen

Archivo original del visor: `workspace/user/files/medusa.html`
(21 nov 2026). La versión instalable para Windows (Perseus) vive en
`workspace/perseus-windows/` y es el mismo visualizador empaquetado.
