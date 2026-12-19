# Perseus — Recuperación y respaldo (runbook)

Sin secretos en este documento. Nunca pegues tokens, contraseñas ni
`DATABASE_URL` en chats, repos o capturas. Operación periódica
(respaldo, retención, SheetJS, pendientes del dueño):
`docs/OPERACION.md`.

## Respaldo periódico completo (recomendado: mensual y tras crear usuarios o plantillas de equipo)

En tu computadora, con la `DATABASE_URL` y el CA de Supabase a mano:

```bash
PERSEUS_BACKUP_PASSPHRASE='una-frase-larga-solo-tuya' \
DATABASE_URL='postgresql://...' \
DATABASE_CA_CERT='-----BEGIN CERTIFICATE----- ... -----END CERTIFICATE-----' \
node scripts/respaldo-usuarios.js perseus-completo.json.enc
```

Guarda el `.enc` y la frase por separado (p. ej. archivo en tu disco y
frase en tu gestor de contraseñas). El archivo va cifrado
(scrypt + AES-256-GCM); sin la frase no se puede leer. Supabase Free
no tiene backups automáticos: este export es tu copia.

**Alcance:** usuarios (con hashes bcrypt), plantillas personales y de
equipo del servidor, preferencias (plantilla habitual), recientes y
auditoría dentro de la retención (defecto 365 días;
`PERSEUS_AUDIT_RETENTION_DAYS`). NO incluye sesiones (tras restaurar,
todos vuelven a entrar) ni lo local de cada navegador (plantillas
locales por usuario y autoguardado de pozos viven en cada PC; las
plantillas locales se exportan desde el visor si quieres copia). La
salida del comando imprime conteos por tabla para verificarlos.

**TLS del script:** con `DATABASE_CA_CERT` (o `DATABASE_CA_CERT_FILE`)
se verifica la identidad de PostgreSQL. Sin CA el script **se
detiene** en vez de degradar en silencio; solo continúa si aceptas el
riesgo con `PERSEUS_BACKUP_ALLOW_UNVERIFIED_TLS=1` desde tu red de
confianza y con la `DATABASE_URL` copiada directamente del dashboard
de Supabase/Render, nunca de un enlace recibido.

**Restaurar** (base limpia; el script crea las tablas si faltan y se
niega si ya hay datos, salvo `--forzar` que reemplaza todo):

```bash
PERSEUS_BACKUP_PASSPHRASE='...' \
DATABASE_URL='postgresql://...' \
DATABASE_CA_CERT='...' \
node scripts/respaldo-usuarios.js --restaurar perseus-completo.json.enc
```

Los respaldos viejos de solo usuarios también se restauran con este
comando. Descifrar a JSON solo para inspección:
`--descifrar entrada.enc salida.json` (contiene hashes: bórralo al
terminar). La ruta exportar→restaurar está probada en cada `npm test`
con SQLite desechable; contra PostgreSQL real aún no se ha
ejercitado (ver pendientes en `docs/OPERACION.md`).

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
2. Si tienes respaldo completo: restauralo con el comando de arriba
   apuntando a la base nueva (antes de que nadie entre; si el servidor
   ya creó cuentas, el script se negará y tocará decidir `--forzar`).
   Vuelven usuarios, plantillas, preferencias, recientes y auditoría
   retenida; las sesiones no: todos vuelven a entrar. Lo local de
   cada navegador no va en el respaldo: las plantillas locales se
   reimportan desde el JSON que hubieras exportado del visor.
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
- Retención de auditoría, chequeo de SheetJS vendorizado y topes de
  parseo: `docs/OPERACION.md`.
