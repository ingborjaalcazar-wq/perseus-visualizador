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

**Alcance honesto:** el script respalda SOLO las cuentas de usuario
(`perseus_users`, con hashes bcrypt). NO incluye plantillas de equipo ni
personales del servidor, plantilla habitual/preferencias, archivos
recientes ni la auditoría; tampoco lo local del navegador (plantillas
locales por usuario y autoguardado de pozos viven en cada PC). Si se
pierde la base, las cuentas se restauran con este respaldo y el resto
hay que recrearlo. Exporta también las plantillas desde el visor
(Plantillas → Exportar) si quieres copia de ellas.

**TLS del script:** la conexión a PostgreSQL va cifrada pero el script
no verifica la identidad del servidor (`rejectUnauthorized: false`, no
usa `DATABASE_CA_CERT` como sí hace el servidor). Ejecútalo solo desde
tu red de confianza y con la `DATABASE_URL` copiada directamente del
dashboard de Supabase/Render, nunca de un enlace recibido.

## Si olvidas la contraseña del administrador (hay otro admin)

Ojo: otro administrador NO puede restablecer la contraseña de una
cuenta administradora desde el panel; el código lo rechaza a propósito
(la contraseña de un admin solo se cambia desde su propia sesión, con
la contraseña actual). El segundo admin sí sirve para seguir operando
el grupo (crear/desactivar usuarios, plantillas de equipo), pero para
recuperar tu cuenta admin hay que seguir el procedimiento SQL de la
sección siguiente, igual que si fueras el único admin.

## Si eres el único admin y olvidas la contraseña

1. En Supabase (SQL Editor) marca la cuenta para cambio forzado y pon una
   contraseña temporal hasheada con bcrypt coste 12 generada en tu PC
   (nunca escribas la contraseña en claro en SQL ni en un chat):
   `UPDATE perseus_users SET password_hash = '<hash-bcrypt>', must_change_password = 1 WHERE username_key = '<tu-usuario>';`
   y borra sus sesiones: `DELETE FROM perseus_sessions WHERE user_id = (SELECT id FROM perseus_users WHERE username_key = '<tu-usuario>');`
2. Entra con la temporal y cámbiala cuando Perseus lo pida.
3. Crea un segundo administrador desde el panel para no quedarte sin
   operación del grupo si una cuenta se bloquea (recuerda: no podrá
   restablecer tu contraseña de admin; eso sigue siendo por SQL).

## Si se pierde la base completa (tabla vacía o proyecto borrado)

1. Crea/restaura el proyecto en Supabase y actualiza `DATABASE_URL` en
   Render si cambió. El servidor crea las tablas al arrancar.
2. Si tienes respaldo: descífralo en tu PC
   (`PERSEUS_BACKUP_PASSPHRASE=... node scripts/respaldo-usuarios.js --descifrar perseus-usuarios.json.enc usuarios.json`),
   carga las filas en `perseus_users` con psql/SQL Editor y borra el JSON
   descifrado. Las sesiones no se restauran: todos vuelven a entrar.
   Plantillas del servidor, preferencias, recientes y auditoría no van
   en el respaldo: se recrean (las plantillas, importando el JSON que
   hubieras exportado desde el visor).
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
