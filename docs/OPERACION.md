# Perseus — Operación (runbook del dueño)

Sin secretos en este documento. Nunca pegues tokens, contraseñas,
`DATABASE_URL` ni frases de respaldo en chats, repos o capturas.
Recuperación paso a paso: `docs/RECUPERACION.md`.

## Respaldo cifrado completo (recomendado: mensual y tras crear usuarios o plantillas de equipo)

Supabase Free no tiene backups automáticos: este export es tu copia.
Incluye **usuarios** (con hashes bcrypt), **plantillas personales y de
equipo**, **preferencias** (plantilla habitual), **recientes** y la
**auditoría dentro de la retención** (ver abajo). NO incluye sesiones
(tras restaurar, todos vuelven a entrar) ni lo local de cada navegador
(plantillas locales por usuario y autoguardado de pozos viven en cada
PC; las plantillas locales se pueden exportar desde el visor).

En tu computadora, en el repo `perseus-web`, con la `DATABASE_URL` y el
CA de Supabase a mano (copiados directamente de los dashboards):

```bash
PERSEUS_BACKUP_PASSPHRASE='una-frase-larga-solo-tuya' \
DATABASE_URL='postgresql://...' \
DATABASE_CA_CERT='-----BEGIN CERTIFICATE----- ... -----END CERTIFICATE-----' \
node scripts/respaldo-usuarios.js perseus-completo.json.enc
```

- El archivo sale cifrado (scrypt + AES-256-GCM); sin la frase no se
  puede leer. Guarda el `.enc` y la frase **por separado** (archivo en
  tu disco, frase en tu gestor de contraseñas). Nunca subas el `.enc`
  a un repo.
- La salida imprime conteos por tabla; compáralos con lo esperado
  (usuarios, plantillas…). Si la auditoría anterior a la retención se
  excluyó, lo dice con el número.
- **TLS:** con `DATABASE_CA_CERT` (o `DATABASE_CA_CERT_FILE` con la
  ruta al `.crt`) se verifica la identidad de PostgreSQL. Sin CA, el
  script **se detiene** en vez de degradar en silencio. Solo si aceptas
  el riesgo desde tu red de confianza: añade
  `PERSEUS_BACKUP_ALLOW_UNVERIFIED_TLS=1` y quedará el aviso en
  pantalla. Lo correcto es pegar el CA (ver «TLS verificado» en el
  README; el mismo CA sirve en Render y en tu PC).
- Los respaldos viejos de solo usuarios (`perseus-usuarios.json.enc`)
  siguen siendo restaurables con el mismo comando de restauración.

### Restaurar

En una base **limpia** (proyecto nuevo/restaurado en Supabase; el
script crea las tablas si faltan):

```bash
PERSEUS_BACKUP_PASSPHRASE='...' \
DATABASE_URL='postgresql://...' \
DATABASE_CA_CERT='...' \
node scripts/respaldo-usuarios.js --restaurar perseus-completo.json.enc
```

- Si la base destino ya tiene datos, se niega: restaurar encima
  mezclaría cuentas. `--forzar` reemplaza todo el contenido de las
  tablas de Perseus (y borra las sesiones); úsalo solo sabiendo que
  la base actual se pierde.
- Al terminar imprime los conteos restaurados. Verifica
  `GET /api/health` = `{"ok":true}`, entra con tu cuenta y revisa
  plantillas de equipo y personales.
- Descifrar a JSON solo para inspección:
  `node scripts/respaldo-usuarios.js --descifrar entrada.enc salida.json`
  (contiene hashes: bórralo al terminar).
- Probado localmente en cada `npm test` (`test/operacion.js`):
  exportar desde SQLite desechable → restaurar en otra limpia y
  verificar conteos/contenido, negativa sin `--forzar` y formato
  viejo. La restauración contra PostgreSQL real no se ha ejercitado:
  hazla una vez contra un proyecto desechable si quieres la certeza
  completa antes de necesitarla.

## Retención de auditoría

- Política: `PERSEUS_AUDIT_RETENTION_DAYS`, **defecto 365 días**;
  `0` conserva todo; rango válido 30–3650. Valor inválido: aviso en
  el log y defecto 365 (nunca borra con una política mal escrita).
- El servidor anuncia la política al arrancar, hace la **primera
  limpieza 10 minutos después** (aviso previo, no borrado de golpe al
  desplegar) y luego **a diario**, por lotes de 5 000 filas con el
  conteo de elegibles en el log antes de borrar. En Render se ve como
  líneas `[auditoria] …`.
- El respaldo completo exporta solo la auditoría dentro de la
  retención: si quieres conservarla más tiempo que la política, sube
  los días o respalda antes de que caduque.
- A mano, sin esperar al ciclo:
  `node scripts/auditoria-retencion.js --simular` (cuenta, no borra)
  o `--aplicar`, con las mismas variables `DATABASE_URL` +
  `DATABASE_CA_CERT` (o `DB_PATH` en local).
- Cambiar la política en producción es acción tuya en Render →
  Environment → `PERSEUS_AUDIT_RETENTION_DAYS` (redespliega solo).
  Sin esa variable manda el defecto de 365 días.

## SheetJS vendorizado (fuera de Dependabot / `npm audit`)

El visor usa SheetJS Community Edition **0.20.3** vendorizado en
`public/vendor/xlsx-0.20.3.full.min.js` (licencia Apache-2.0 junto a
él). No es dependencia npm — el `xlsx` de npm quedó en 0.18.5 y las
versiones vigentes solo salen en el CDN oficial de SheetJS — así que
**ni Dependabot ni `npm audit` avisan de él**. Inventario con hash:
`public/vendor/sheetjs-inventario.json`.

Chequeo (recomendado mensual, junto al respaldo):

```bash
node scripts/verificar-sheetjs.js            # local: inventario, SHA-256, referencias
node scripts/verificar-sheetjs.js --en-linea # + versión vigente en la doc oficial
```

- Salida 0 = al día; 1 = el archivo local no coincide con el
  inventario; 2 = hay versión oficial más nueva o no se pudo
  consultar (revisar a mano la documentación oficial).
- CVE conocidos por debajo de 0.20.3: CVE-2023-30533 (corregido en
  0.19.3) y CVE-2024-22363 (corregido en 0.20.2). Al 19 dic 2026 la
  versión vigente en la fuente oficial seguía siendo 0.20.3. Para
  CVE nuevos: buscar «SheetJS» / «xlsx» en la base de advisories de
  GitHub y en NVD, y contrastar la versión afectada con la
  vendorizada; el chequeo `--en-linea` avisa de versión nueva, no de
  CVE sin versión nueva.
- **Actualizar** (solo desde la fuente oficial, nunca de npm ni de
  mirrors): descargar
  `https://cdn.sheetjs.com/xlsx-<versión>/package/dist/xlsx.full.min.js`,
  guardarlo como `public/vendor/xlsx-<versión>.full.min.js`, actualizar
  las referencias en `server.js`, `public/assets/viewer.js` y
  `public/assets/parse-worker.js`, regenerar el inventario
  (versión, archivo, SHA-256, fecha) y correr `npm test` completo
  (incluye fixtures Excel y el archivo grande). Borrar el archivo
  viejo en el mismo cambio.

## Topes de parseo (Excel/LAS)

Además del máximo de 50 MB por archivo: **500 000 filas**,
**256 columnas/curvas** y **10 000 000 de celdas** por archivo
(15 000 000 sumando hojas de Excel; LAS de texto hasta 64 MB). El
Excel de turno (~130 000 filas × 29 curvas) carga con holgura.
Superar un tope es error claro que nombra el límite y sugiere dividir
el archivo; nunca se corta en silencio. Si un archivo legítimo nuevo
choca con un tope, es decisión de subirlo en
`public/assets/parse-core.js` (`PARSE_LIMITS`) con test del tamaño
real, no de quitarlo.

## Plantillas locales y PC compartida

- Las plantillas locales van **por usuario**
  (`las_templates:<usuario>` en el navegador): otro monitorista en la
  misma PC no las ve ni las borra desde el visor. Las globales
  antiguas se migran al primer usuario que entra tras actualizar y la
  clave global se borra.
- Al cerrar sesión se limpian las plantillas de memoria y la cáscara
  offline del visor (sin red no se reabre el visor de la sesión
  anterior). Lo guardado por usuario (plantillas locales y
  autoguardado) **no se borra al salir**: es trabajo del dueño y el
  siguiente usuario no lo ve. Si la PC es de sala y quieres borrado
  total al salir, es una decisión tuya pendiente: hoy no se hace para
  no destruir trabajo local sin aviso.

## Qué exige acción del dueño (pendientes exactos)

1. **TLS verificado en Render** (si aún no está): Supabase → Project
   Settings → Database → SSL Configuration → Download certificate;
   pegar el PEM completo como `DATABASE_CA_CERT` en Render →
   Environment. Verificar en logs: `TLS a PostgreSQL: identidad
   verificada con CA`. Sin esto el servidor sigue cifrado pero sin
   verificar identidad (el log lo dice en cada arranque) y el script
   de respaldo se detiene salvo aceptación explícita.
2. **Primer respaldo completo real** con el comando de arriba y
   guardar `.enc` + frase por separado. Opcional pero recomendado:
   restaurarlo una vez en un proyecto Supabase desechable para
   ejercitar la ruta PostgreSQL.
3. **Retención**: si 365 días no es tu política, fijar
   `PERSEUS_AUDIT_RETENTION_DAYS` en Render (o `0` para conservar
   todo). Sin acción, manda 365.
4. **SheetJS**: correr el chequeo `--en-linea` de vez en cuando
   (mensual con el respaldo); hoy está al día en 0.20.3.
5. Render/Supabase Free (spin-down, pausa por inactividad): riesgo
   conocido y aceptado; el chequeo cada 3 días toca `/api/status`.
   Subir de plan sigue siendo decisión tuya, no de este paquete.
6. `SETUP_TOKEN` no debe existir en Render en operación normal; solo
   se crea temporalmente en una recuperación y se elimina después
   (ver `docs/RECUPERACION.md`).
