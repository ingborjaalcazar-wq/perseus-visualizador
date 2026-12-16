# Perseus — Recuperación y respaldo (runbook)

Sin secretos en este documento. Nunca pegues tokens, contraseñas ni
`DATABASE_URL` en chats, repos o capturas.

## Respaldo periódico de cuentas (recomendado: mensual y tras crear usuarios)

En tu computadora, con la `DATABASE_URL` de Supabase/Render a mano:

```bash
PERSEUS_BACKUP_PASSPHRASE='una-frase-larga-solo-tuya' \
DATABASE_URL='postgresql://...' \
node scripts/respaldo-usuarios.js perseus-usuarios.json.enc
```

Guarda el `.enc` y la frase por separado (p. ej. archivo en tu disco y
frase en tu gestor de contraseñas). El archivo va cifrado; sin la frase no
se puede leer. Supabase Free no tiene backups automáticos: este export es
tu copia.

## Si olvidas la contraseña del administrador (hay otro admin)

El otro administrador entra a Mi cuenta / Admin y usa «Restablecer
contraseña» sobre tu cuenta. Al entrar con la temporal, Perseus te obliga
a cambiarla.

## Si eres el único admin y olvidas la contraseña

1. En Supabase (SQL Editor) marca la cuenta para cambio forzado y pon una
   contraseña temporal hasheada con bcrypt coste 12 generada en tu PC
   (nunca escribas la contraseña en claro en SQL ni en un chat):
   `UPDATE perseus_users SET password_hash = '<hash-bcrypt>', must_change_password = 1 WHERE username_key = '<tu-usuario>';`
   y borra sus sesiones: `DELETE FROM perseus_sessions WHERE user_id = (SELECT id FROM perseus_users WHERE username_key = '<tu-usuario>');`
2. Entra con la temporal y cámbiala cuando Perseus lo pida.
3. Crea un segundo administrador desde el panel para no repetir esto.

## Si se pierde la base completa (tabla vacía o proyecto borrado)

1. Crea/restaura el proyecto en Supabase y actualiza `DATABASE_URL` en
   Render si cambió. El servidor crea las tablas al arrancar.
2. Si tienes respaldo: descífralo en tu PC
   (`PERSEUS_BACKUP_PASSPHRASE=... node scripts/respaldo-usuarios.js --descifrar perseus-usuarios.json.enc usuarios.json`),
   carga las filas en `perseus_users` con psql/SQL Editor y borra el JSON
   descifrado. Las sesiones no se restauran: todos vuelven a entrar.
3. Si NO tienes respaldo y la tabla está vacía: crea un `SETUP_TOKEN`
   temporal en Render → Environment (valor largo y aleatorio generado por
   ti), redespliega, abre la URL y crea el primer administrador en
   «Configuración inicial». Inmediatamente después **elimina la variable
   `SETUP_TOKEN` de Render** y redespliega: sin token, `/setup` queda
   desactivado. Recrear las demás cuentas desde el panel.
4. Verifica `/api/health` = `{"ok":true}` y que entras al visor.

## Notas

- El chequeo de actividad cada 3 días toca `/api/status` para que Supabase
  Free no pause la base por inactividad; si aun así se pausa, se restaura
  desde el dashboard de Supabase (Resume project) sin perder datos.
- `SETUP_TOKEN` no vive en Render en operación normal ni en `render.yaml`.
