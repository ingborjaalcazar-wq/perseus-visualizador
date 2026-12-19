# Cambios

## 1.7.1 — Regresión: cargar archivos (19 dic 2026)

- El refactor de lote del Paquete D (v1.6.2) borró sin querer el
  listener `change` del input principal: «Cargar archivos» abría el
  selector pero elegir archivos no hacía nada (arrastrar y soltar y
  Actualizar pozo sí funcionaban). Listener restaurado y regresión
  en tests para que no vuelva a pasar.

## 1.7.0 — Cuarta revisión, Paquete E: operación (19 dic 2026)

Cierre de la cuarta revisión (A datos que no engañan y B visual en
1.6.0, C rendimiento en 1.6.1, D turno 7 pozos en 1.6.2, E operación
aquí). Fase 6 (MFA/plan pago/dominio) sigue sin aprobar.

- **Respaldo cifrado completo**: `scripts/respaldo-usuarios.js` ya no
  exporta solo usuarios: usuarios, plantillas personales y de equipo,
  preferencias, recientes y auditoría dentro de la retención, cifrado
  igual que siempre (scrypt + AES-256-GCM), sin sesiones. Restauración
  con `--restaurar` en base limpia (crea tablas, se niega si ya hay
  datos salvo `--forzar` explícito, repara secuencias en PostgreSQL);
  los respaldos viejos de solo usuarios siguen restaurables. TLS a
  PostgreSQL verificando identidad con `DATABASE_CA_CERT`/
  `DATABASE_CA_CERT_FILE`; sin CA el script se detiene en vez de
  degradar en silencio (aceptación explícita
  `PERSEUS_BACKUP_ALLOW_UNVERIFIED_TLS=1`). Probado en `npm test`
  exportando y restaurando en SQLite desechable con conteos/contenido.
- **Retención de auditoría**: `PERSEUS_AUDIT_RETENTION_DAYS` (defecto
  365 días, `0` conserva todo, inválido avisa y usa el defecto).
  Política anunciada al arrancar, primera limpieza diferida 10 min y
  luego diaria por lotes de 5 000 con conteo previo en el log: nada
  se borra de golpe sin aviso. Comando manual
  `scripts/auditoria-retencion.js --simular|--aplicar`.
- **SheetJS vendorizado con aviso**: inventario con versión, fuente
  oficial y SHA-256 en `public/vendor/sheetjs-inventario.json`;
  `scripts/verificar-sheetjs.js` comprueba inventario/hash/referencias
  sin red y con `--en-linea` compara contra la versión vigente en la
  documentación oficial (salida 2 si hay una más nueva). Al cerrar,
  la oficial seguía siendo 0.20.3, la vendorizada; CVE-2023-30533 y
  CVE-2024-22363 quedan por debajo. Procedimiento de actualización
  solo desde cdn.sheetjs.com en `docs/OPERACION.md`.
- **Topes de parseo** además de 50 MB/archivo: 500 000 filas, 256
  columnas/curvas, 10 M de celdas (15 M sumando hojas de Excel, LAS
  de texto hasta 64 MB), revisados antes de expandir la hoja
  (`!ref`) o construir columnas, con error claro. El Excel legítimo
  de 130 000 filas × 29 curvas sigue cargando (test).
- **Plantillas locales por usuario** (ya en Paquete A, verificado):
  clave por usuario y migración de la global antigua. Al cerrar
  sesión se limpian de memoria y se borra la cáscara offline del
  visor; lo guardado por usuario no se borra al salir, para no
  destruir trabajo local sin aviso (decisión de borrado total en PC
  de sala queda del dueño, documentada).
- **Runbooks**: nuevo `docs/OPERACION.md` (respaldo completo,
  retención, SheetJS, topes, PC compartida y pendientes exactos del
  dueño en Render/Supabase) y `docs/RECUPERACION.md` actualizado;
  README corregido (un admin no restablece a otro admin).

Pendientes del dueño (detalle en `docs/OPERACION.md`): pegar
`DATABASE_CA_CERT` en Render si aún no está, primer respaldo completo
real guardando `.enc` y frase por separado, decidir retención si 365
días no es su política y chequeo periódico de SheetJS. Sin tocar
paneles de Render/Supabase desde el código.

## 1.6.2 — Cuarta revisión, Paquete D: turno 7 pozos (19 dic 2026)

- **Actualizar lote en un gesto**: soltar/elegir varios archivos con
  pozos ya cargados parsea todo primero y abre UNA sola confirmación
  resumen que empareja cada archivo con su pozo (identidad existente:
  nombre WELL o nombre de archivo, mismo dominio; prefiere el activo).
  Por archivo se elige actualizar (conserva pistas, anotaciones,
  umbrales y vista, con filas/rango/curvas del cambio), cargar
  separado o descartar; sin coincidencia exacta se puede asignar a
  mano a un pozo del mismo dominio (Excel renombrado). Dos archivos
  contra el mismo pozo o duplicados dentro del lote nacen descartados
  y aplicar con destino repetido se bloquea con aviso. Sin
  `confirm()` por archivo; cancelar el parseo o la confirmación no
  aplica nada del lote, y el pozo activo previo se restaura al
  terminar. Un solo archivo que coincide usa la misma confirmación;
  «Actualizar…» explícito conserva su confirmación de diferencias y
  «Fusionar» marcado sigue fusionando en orden sobre el activo.
- **Tira de pozos cargados**: chips sobre la gráfica en una fila
  desplazable (cerrable, preferencia por usuario) con pozo, dominio,
  último dato/antigüedad (fondo y carga en profundidad) y badge de
  curvas fuera de umbral en su último valor; clic activa el pozo sin
  abrir el árbol. Ambos temas, tablet/celular con objetivos táctiles.
- **Rangos de turno en un clic** junto a la tira, por dominio
  cargado y sin mover el otro: últimas 1/6/12/24 h hasta el último
  dato, turno según cortes configurables por usuario (defecto
  06:00/18:00, guardados por usuario, sin asumirlos oficiales; el
  turno que contiene el último dato o el más reciente de ese tipo,
  recortado a los datos), últimos 100/500/1.000 m y «Desde mi
  revisión» cuando hay marca para el pozo activo.
- **Excursiones de umbral**: episodios fuera de banda con inicio/fin,
  duración, máximo desvío (con extremo y dónde) y tiempo total
  fuera, con duración mínima configurable por usuario y dominio.
  Tras un hueco de datos no se inventa el cruce ni se prolonga el
  episodio (misma regla del Paquete A); episodios ya fuera al inicio
  o que siguen fuera se marcan y su duración es el mínimo conocido.
  Exportables con «Copiar excursiones»/CSV e incluibles en el
  paquete de turno; los cruces quedan desplegables debajo.
- **Compartir imagen+texto**: «Compartir imagen+texto» usa Web Share
  con el PNG y el texto donde el navegador lo permite (p. ej.
  WhatsApp en tablet/celular), con el texto también copiado por si
  la app lo ignora; si no, respaldo actual: copiar texto, descargar
  PNG y enlace `wa.me` con el texto. Nada se envía automáticamente.
- **Paquete multi-dominio y resumen de pozos**: con tiempo y
  profundidad activos, el paquete por defecto trae ambos en una sola
  imagen (tiempo arriba, profundidad abajo) y un solo texto por
  secciones; el texto incluye siempre una línea por pozo cargado
  (último dato, antigüedad y fuera de umbral) y las excursiones si
  están incluidas.

Sin aplicar: Paquete E (operación/respaldo completo, cierre 1.7.0).
Sin push/WITSML/tiempo real.

## 1.6.1 — Cuarta revisión, Paquete C: rendimiento con datos grandes (19 dic 2026)

- **Diezmado sin objetos y recortado al rango visible**: ya no se
  asigna un objeto por muestra de toda la serie en cada redibujo.
  Con índice monótono se recorta por búsqueda binaria (metadatos de
  monotonía/paso cacheados por arreglo) y en zoom bajo los
  candidatos por píxel viven en arreglos tipados: solo se crean
  objetos para los puntos emitidos (≤4 por píxel + cortes). Se
  mantiene el zoom alto continuo de v1.5.1 (0 cortes falsos con
  muestras de 30 s, borde interpolado, nulos y hueco >20× paso
  cortan) y los picos min/max al alejar. Nulos alternados ya no
  devuelven ~130k puntos: quedan acotados por píxel.
  Benchmark sintético en esta VM (12 curvas 1 Hz, 650 px, por
  redibujo): 24 h vista 1 h 152→~5 ms; 24 h completa 236→~27 ms;
  7 días vista 1 h 1.689→~4 ms; 7 días completa 1.647→~161 ms
  (la vista completa sigue escaneando lo visible para el min/max
  exacto); nulos alternados 3 días 813→~42 ms y de ~259k a ~2,8k
  puntos por curva.
- **rAF coalescido en `updateCanvases`**: N llamadas antes del
  siguiente frame = un redibujo por dominio con el último estado.
- **Estadísticas y paquete de turno sin recalcular**: estadísticas
  de tramo recortadas por búsqueda binaria (sin construir arreglos
  ni ordenar) y cacheadas por datos+índice+tramo+factor/desfase;
  abrir/copiar el paquete o remedir el mismo tramo reusa el cálculo.
- **CSV grande sin congelar**: generación por trozos cediendo el
  hilo, con progreso en el diálogo y cancelación al cerrarlo; el
  Blob se arma por partes. Las comparaciones se alinean una vez en
  O(n+m) en vez de búsqueda binaria por fila.
- **Autoguardado separado config/datos**: registros
  `ws:<usuario>:config` y `ws:<usuario>:data` emparejados por huella
  de datos; editar pistas/estilos/rango reescribe solo la
  configuración. Cola en serie con número de secuencia (una
  escritura vieja no pisa a una nueva), datos antes que la config
  que los referencia y foto síncrona de ambos registros. El
  autoguardado anterior de registro único se sigue restaurando y se
  migra al guardar; si config y datos no emparejan, se ofrece solo
  configuración, nunca una mezcla.
- **Fusión/interpolación con progreso y cancelación**: alineación
  O(n+m) por bloques de filas cediendo el hilo, progreso en el modal
  de carga y curvas en staging: cancelar no deja fusión a medias.

Sin aplicar: Paquete D (turno 7 pozos) y E (operación/respaldo
completo, cierre 1.7.0).

## 1.6.0 — Cuarta revisión, Paquetes A y B (19 dic 2026)

Paquete A — Datos que no engañen:

- **Fechas que ya no desplazan ni falsifican el eje**: LAS con
  `dd/mm/aaaa hh:mm:ss` con espacio une fecha y hora sin desplazar
  curvas; Excel con DATE y TIME en columnas separadas se combina en
  un solo índice; encabezados de fecha tolerantes y hoja con más datos
  si varias traen DATE, con aviso. Fechas inválidas (`31/02`, `25:00`)
  quedan como hueco contado y avisado, nunca desplazadas a otro día.
- **Escala convertida coherente**: con factor/desfase sin Min/Max, la
  escala por defecto se calcula sobre valores convertidos en dibujo,
  cabecera, monitor, configuración y leyenda; factor negativo
  reordena Min/Max; guardar configuración sin tocar no fija la
  escala cruda.
- **Contraseña temporal bloquea la API**: hasta cambiarla, admin,
  plantillas, recientes y prefs responden 403; solo quedan status,
  logout y cambio de contraseña.
- **Cruces de umbral honestos**: tras un hueco de datos no se inventa
  el cruce; salto directo bajo→alto emite ambos cruces con el regreso
  bien etiquetado y el conteo «y N más» es exacto.
- **Calculadas con mnem reales**: sintaxis entre corchetes
  `[PRESION DE BOMBA (psi)]` para mnem con espacios, guion o dígito
  inicial; mnem largos ya no desaparecen en plantillas; topes de
  plantilla razonables y anotación que excede el límite avisa que no
  se guardó.
- Anotación de comparación visible en gráfica, PWA que guarda antes
  de recargar por versión nueva, actualizar pozo actualiza su nombre,
  deshacer sin huecos conocidos, sesión que se renueva con uso real,
  estadísticas solo dentro del tramo, PNG con rango visible o
  selección a elegir y leyenda sin truncar, CSV que declara el
  suavizado, plantillas locales por usuario con migración, etiquetas
  de auditoría legibles y runbook de recuperación corregido.

Paquete B — Visual sin amontonar:

- Cabecera de pista con altura exacta (+3 px): sin scrollbar fantasma
  ni última fila recortada; en táctil filas de 36 px para que × y
  engrane no se encimen; presentación según contenido.
- Menú «⋯» por pozo en el árbol (Actualizar/Borrar) sin estrangular
  el nombre de archivo; favoritas/recientes con tope; buscador fijo y
  un solo scroll en el explorador.
- Resumen de carga, aviso y banner de actualización apilados sin
  taparse; resumen con auto-cierre; medición a 640 px sin scroll
  horizontal permanente.
- Tablet/celular: explorador y monitor como cajones superpuestos
  cerrables, gráfica a todo el alto; barra en una fila con pista de
  acciones desplazables.
- Badge «Inactivo» y «Desactivar» legibles en tema claro (AA),
  monitor estable sin tarjetas que saltan, tooltip alcanzable,
  alineación de pista fuera del scroll de la tabla y splash que
  respeta el tema claro.

Sin aplicar: Paquete C (rendimiento 1 Hz), D (turno 7 pozos) y E
(operación/respaldo completo).

## 1.5.1 — Zoom alto sin punteado (16 dic 2026)

- **Curvas continuas con mucho zoom**: el diezmado min/max por píxel
  cortaba la línea en cada píxel sin muestra; con muestras cada 30 s
  en una vista de 1 h casi todos los píxeles quedaban vacíos y la
  curva se veía punteada, con segmentos sueltos. Ahora las muestras
  válidas consecutivas se unen siempre a cualquier zoom, el borde
  visible se interpola y la línea solo se corta donde el dato falta
  de verdad (nulos o hueco grande de muestreo). Aplica igual a
  gráfica, PNG y presentación, que comparten el mismo dibujo.

## 1.5.0 — Paquete 3: utilidades de turno (16 dic 2026)

Versión final del paquete de utilidades sobre 1.4.5, sin romper los
Paquetes 1–2: CSP sin `unsafe-inline` ni `eval`, plantillas y
autoguardado compatibles (los campos nuevos son opcionales).

- **Actualizar pozo con archivo nuevo**: «Actualizar pozo activo…» en
  Archivo y «Actualizar…» junto a cada pozo en el explorador. Reemplaza
  los datos sin fusionar, conservando pistas, anotaciones, umbrales,
  estilos por mnemotécnico, monitor, plantilla/vista y rango (si la
  vista seguía el fondo, sigue el fondo nuevo). Antes de aplicar avisa
  filas, filas fuera del rango anterior, rango nuevo y curvas nuevas o
  desaparecidas; las calculadas se recalculan y, si faltan variables,
  su definición se conserva avisando. Si al cargar un archivo coincide
  con un pozo ya cargado (nombre o archivo, mismo dominio) se pregunta:
  actualizarlo o cargarlo separado para Comparar. No se puede deshacer
  (confirmación previa con el resumen de cambios).
- **Primer minuto sin modal bloqueante**: el resumen de carga es un
  panel cerrable que no tapa la gráfica. La vista inicial usa tus
  favoritas presentes en el archivo o, en la primera carga del dominio,
  la plantilla de equipo si existe; la plantilla habitual activada
  sigue mandando. Sin favoritas ni plantilla, primeras curvas como
  antes, explicado en el resumen.
- **Comparar con alineación**: desplazamiento ajustable por serie
  comparada en la configuración de pista (input en m o min, pasos
  ±1/±10 m o ±10/±60 min y Restablecer). Se aplica igual en dibujo,
  tooltip, valor vivo, medición, CSV y PNG (la leyenda lo declara) y se
  guarda en autoguardado y plantilla (`alignOffset`, opcional: las
  plantillas viejas siguen válidas). La medición muestra el delta
  comparación − propio (promedio/mín/máx) cuando la misma curva propia
  está en la medición.
- **Paquete de turno en un clic** (Compartir): elige dominio y rango
  visible o selección; genera PNG del tramo (con el recorte corregido
  del Paquete 1) y texto copiable con pozo, rango, eventos y
  estadísticas de curvas visibles. Copiar imagen al portapapeles si el
  navegador lo permite, con descarga PNG de respaldo; WhatsApp abre
  `wa.me` con el texto listo, sin envío automático (la imagen se
  adjunta a mano).
- **Cruces de umbral y revisión** (Análisis): lista de cruces en rango
  visible o selección por curva visible con umbral (posición
  interpolada, dirección y valores), ir al primer cruce, al máximo y
  al mínimo. «Marcar revisión ahora» guarda en este navegador, solo
  para tu usuario, filas/rango/últimos valores; al volver, «qué cambió
  desde mi última revisión» compara contra esa marca sin servidor nuevo.
- **Deshacer** (Archivo o Ctrl+Z, pila de 30): quitar/añadir/mover
  curva o comparación, eliminar/añadir/mover pista, borrar marcas,
  anotar/editar/borrar anotación, aplicar plantilla, configuración de
  pista y curvas del monitor. No deshace cargas, fusiones,
  actualizaciones ni borrados de pozo (piden confirmación).
- **Sala**: presentación con Wake Lock si el navegador lo permite
  (respaldo silencioso), «Seguir último dato» al actualizar e «Ir al
  último dato», y antigüedad del dato visible en presentación y
  monitor (último dato en tiempo; fondo y edad del archivo en
  profundidad).
- **Tablet en campo**: pulsación larga táctil/lápiz para anotar, toque
  corto para ver valores sin hover, «Medir tramo» arrastrando sin que
  el navegador robe el gesto, y botones de fila ≥40 px (× de pista y
  engrane 40 px con puntero grueso). Clic derecho y arrastre de
  escritorio sin cambios.
- **Higiene**: test de consistencia de versión en todos los sitios
  (package.json/lock, `?v=` de HTML, `PERSEUS_VERSION`, worker, pies y
  CHANGELOG) y utilidades puras nuevas en `viewer-utils.js` con tests.

## 1.4.5 — Paquete 2: visual a detalle (16 dic 2026)

Sin utilidades nuevas (Paquete 3 intacto) y sin tocar la lógica del
Paquete 1. Versión 1.4.5 (no 1.5.0) por assets inmutables con
`?v=<versión>` y caché del service worker por versión.

- **Explorador**: scroll propio del panel y acordeón excluyente
  (Plantillas/Recientes/Rango, una abierta); el árbol baja su mínimo
  con sección abierta y sigue primero con «+ Añadir». Favoritas y
  recientes sin scroll atrapado; placeholder del buscador completo.
- **Fila de curva en dos líneas**: sin asa, LIN/LOG como texto sin
  caja, badge compacto junto al nombre y meta ≥140 px; descripción
  legible, estrella/LIN vivos también en filas no activas y fila
  inactiva sin opacidad global.
- **Pistas**: scroll horizontal real con el eje fijo a la izquierda
  (arriba en horizontal), ancho mínimo 220 px sin invadir la vecina,
  cabecera sin estrangular el nombre (valor vivo sin unidad; unidad en
  título/tooltip/monitor) y tope de 4 curvas con scroll interno y «+n».
- **Diálogos**: inputs/select/textarea con fondo, borde y color del
  tema y foco dorado en todos los modales, también los que viven fuera
  de `#las-app` (variables en `:root`, `color-scheme` por tema).
- **Estado vacío** centrado en el contenedor de la vista y visible;
  menús con altura máxima, scroll, volteo hacia arriba y clamp
  horizontal para no salirse de la ventana.
- **Contraste**: dorado claro #8a4b0f (AA en texto pequeño y botón
  principal con texto blanco), rejilla perceptible en ambos temas con
  divisiones horizontales mayor/menor, selección de tramo visible en
  claro y etiqueta de anotación truncada con «…» sin aplastar.
- **Barra superior**: sin PERSEUS duplicado sin pozo, nombre del pozo
  con más sitio entre 1241–1440 px y usuario en iniciales en medianas.
- **Eje y curva**: título del eje alineado con «PISTA n», ticks sin
  cortar en los extremos, margen de 8 px para que min/max no toquen
  el borde y scrollbars coherentes con el tema.
- **Monitor estable**: anillo mayor y valor que encoge según longitud,
  aviso de umbral con espacio reservado (la tarjeta no crece de golpe)
  y nombre largo con ellipsis sin desalinear.
- **Tooltip** con tope de altura y tabla de estadísticas con scroll
  propio sin partir números en celular.
- **Avisos**: notificación y banner de actualización sobre el pie, sin
  tapar la barra; banner de sesión acorde al tema.
- **Configuración de pista**: columna de serie y cabecera fijas al
  desplazar; modal más ancho en escritorio.
- **Presentación**: un solo título, valores y eje grandes para sala y
  Monitor visible (también si estaba cerrado; al salir vuelve a su
  estado), salir con Esc o botón como antes.
- **Acceso/admin**: filas de usuario compactas, sin scroll horizontal
  en escritorio estrecho (tarjetas en ≤900 px) y un solo dorado.
- **Detalle fino**: objetivos táctiles mayores (× de curva, engrane,
  estrella), texto mínimo 11 px donde aplica, dorado solo en acción
  principal/activo/marca, hover en claro, estilo deshabilitado, foco
  visible en «Cargar archivos» y gráfica visible en celular sin
  desplazar infinito.

## 1.4.4 — Paquete 1: corrección de bugs P1/P2 (16 dic 2026)

Sin rediseño visual ni utilidades nuevas. La versión sube a 1.4.4 (no
1.5.0) porque los assets se sirven inmutables con `?v=<versión>` y la
caché del service worker va por versión: sin bump, el navegador
seguiría con el JS/CSS anterior.

- **Archivo grande**: el parte de calidad ya no desborda con ~130 mil
  filas y, si fallara, no tumba una carga ya parseada.
- **Fusionar ya no es el defecto**: cada archivo carga como pozo
  separado, listo para Comparar; fusionar solo si se marca, y siempre
  en el pozo activo (nunca en un homónimo). Nuevo «Borrar pozo» en el
  explorador, con confirmación y limpieza de comparaciones y
  autoguardado.
- **LAS wrapped (WRAP YES)** se lee agrupando valores por filas
  completas (incompleto = error claro); fecha y hora en columnas
  separadas se combinan; `NULL. N/A` usa -999.25 avisando.
- **Fechas Excel serie** en hora local ingenua, igual que en texto
  (sin desplazamiento por zona); el Worker reenvía los avisos de
  calidad al resumen.
- **CSV**: los negativos numéricos llegan a Excel como número; el
  texto con pinta de fórmula sigue neutralizado.
- **Calculadas**: recálculo en una pasada topológica, solo
  dependientes al editar; renombrar no duplica y borrar avisa a las
  dependientes (quedan en hueco, no con datos viejos).
- **P2**: autoguardado que se marca sucio al editar y borra el
  registro si no quedan pozos; comparación restaurada por identidad;
  31+ curvas sin desaparición silenciosa; mnemotécnicos duplicados
  desambiguados (`_2`); índice descendente/nulos en medición,
  suavizado e interpolación sin inventar en huecos enormes; PNG/PDF
  recorta a la selección con leyenda convertida y eventos truncados
  avisados; preset de unidades ajusta Min/Max con validación;
  habitual una vez por dominio y limpia al borrarla; referencia de
  plantilla sincronizada y exportar sin colapsar por nombre; botones
  vivos en filas no activas y recientes alcanzables; zoom/Añadir
  pista por dominio activo y pie de vista honesto; renovar sesión
  como otro usuario limpia la pantalla sin mezclar espacios y el
  chequeo de sesión ya no cuenta como actividad.
- **Tests**: puertos efímeros en la verificación (sin servidor ajeno)
  y carrera del limitador de login corregida.

## 1.4.3 — Explorador sin amontonar: las curvas mandan (16 dic 2026)

- **El árbol de curvas ya no queda aplastado**: buscador y curvas van
  primero en el explorador, con altura mínima garantizada (240 px) y
  scroll vertical propio, sin scroll horizontal. Antes Plantillas,
  Recientes y Rango ocupaban todo el panel y el árbol quedaba en una
  franja inutilizable.
- **Secciones colapsables**: Plantillas, Recientes y Rango y atajos se
  contraen/expanden desde su encabezado, vienen contraídas por defecto
  y recuerdan su estado en el navegador.
- **Agregar curvas, obvio**: aviso «Pulsa + Añadir o arrastra la curva
  a una pista» sobre el árbol, botón «+ Añadir» destacado en cada
  curva y el archivo del pozo activo expandido por defecto, con las
  curvas a la vista al cargar.
- **Recientes compactos**: máximo 3 con «Ver más», contador en el
  encabezado y sin repetir dos veces el nombre del archivo.

## 1.4.2 — Cabeceras compactas con scroll interno (16 dic 2026)

- **Ni encimado ni invasivo**: la cabecera de pista ya no crece con la
  pista que más curvas tenga. Filas densas de 18 px y máximo 4 curvas
  visibles (102 px de cabecera en el escenario de 6 pistas con una de
  10 curvas, contra ~354 px en v1.4.1); la gráfica recupera la mayor
  parte de la altura y todas las pistas siguen arrancando alineadas,
  con Fecha/Hora junto al eje.
- **Scroll interno tras 4 curvas**: la pista con más curvas recorre su
  lista con barra visible e indicador «+n» en el título; pulsar «+n»
  despliega todas las curvas sobre la gráfica sin empujarla. La rueda
  sobre la lista la desplaza y al llegar a su extremo vuelve a mandar
  sobre la gráfica.
- **Sin dato, sin -999.25**: el centinela -999.25 de los reportes Excel
  (y -9999) se trata como nulo al cargar y se muestra «—»; los
  negativos reales pequeños se conservan. Nombre de curva con más
  sitio y valor en vivo sin corchetes.

## 1.4.1 — Monitor cerrable y cabeceras de pista sin encimar (16 dic 2026)

- **Cerrar el Monitor**: botón × visible en la cabecera del Monitor (y
  simétrico en el Explorador de pozos). Se reabre desde el menú Vista
  («Mostrar monitor» / «Mostrar explorador») o la hamburguesa; la
  preferencia se guarda en el navegador y al cambiar el ancho se
  redibujan las pistas.
- **Cabeceras de pista**: la altura reservada se mide del contenido real
  (título de pista + una fila por curva) y se iguala en todas las pistas
  y la columna de fecha/profundidad. Con 4-5 curvas por pista la última
  etiqueta ya no se encima con la gráfica ni la fila de título queda
  cortada. Filas en rejilla sin envoltura: escala mínima, nombre con
  ellipsis, valor en vivo, escala máxima y × siempre en su sitio.
- **Auditoría visual de la captura**: hora en vivo del Monitor a ancho
  completo sin cortarse, dominio del árbol sin duplicar («Tiempo
  Tiempo»), descripción del gauge sin repetir el nombre, fechas de
  rango Inicio/Fin sin cortar, «Importar» a ancho completo, ayuda de
  atajos legible y botones de cerrar explorador con área y etiqueta
  claras.

## 1.4.0 — Diseño sin solapes y utilidades Fase D: equipo y campo (16 dic 2026)

- **Diseño corregido**: la barra superior ya no se enciman botones ni título.
  El título del pozo va en flujo (antes absoluto al centro), las acciones
  se agrupan por tarea en menús Archivo / Análisis / Compartir / Vista
  (Cargar y Ayuda siempre visibles), todo envuelve a segunda fila en
  ventanas estrechas y no hay scroll horizontal. Plantillas en rejilla,
  rangos en rejilla, monitor/pie/modales que envuelven, tabla de
  configuración con scroll propio, acceso/admin sin solape del botón de
  tema y tabla ancha solo en administración. Botones de 38 px, radios y
  sombras consistentes, temas claro/oscuro legibles.
- **Plantillas en servidor**: personales por cuenta y compartidas de
  equipo (solo el admin publica/actualiza/borra compartidas; los demás
  las aplican y pueden copiarlas a personal). Autorización estricta:
  nadie ve ni edita plantillas personales de otro. Misma lista blanca de
  validación, máximo 50 personales y 50 compartidas, 128 KB por plantilla,
  auditoría de publicar/actualizar/borrar compartida. Las locales se
  pueden subir a la cuenta («Subir locales») sin perderlas; si el
  servidor no responde, el visor sigue con las locales y avisa.
- **Recientes y habitual**: últimos archivos/pozos por usuario (solo
  metadatos: archivo, pozo, dominio, curvas, fecha; máximo 20). Plantilla
  habitual marcada por el usuario y opción «Aplicar al cargar» apagada
  por defecto: solo se aplica sola si el usuario lo activa.
- **Modo presentación**: vista limpia para pantalla de sala sin paneles
  laterales, con pozo y rango visibles en barra grande, salir con botón
  o Esc, compatible con pantalla completa.
- **PWA / sin conexión**: manifest e iconos instalables y service worker
  que cachea la cáscara y assets versionados. La API nunca se cachea y
  `/viewer` solo se guarda tras entrar con sesión en línea. Caché por
  versión con aviso «Hay una versión nueva de Perseus» para actualizar
  sin quedarse en cáscara vieja.

# Perseus — Historial de cambios

## 1.3.0 — Utilidades Fase C: comparar y calcular (16 dic 2026)

- **Comparación superpuesta mismo dominio:** botón «Comparar» (o arrastrar)
  en una curva de otro pozo/archivo del mismo dominio la superpone en la
  misma pista con identidad propia («Pozo — CURVA», línea discontinua por
  defecto), sin fusionar archivos ni renombrar curvas. Funciona en
  profundidad y tiempo; tooltip, medición/estadísticas, PNG y CSV
  distinguen la serie (en CSV se interpola sobre el índice principal, con
  nota). Plantillas y autoguardado la restauran por identidad; las
  plantillas viejas siguen cargando.
- **Curvas calculadas:** editor con parser propio seguro (sin `eval`),
  variables = curvas elegidas, constantes y `+ − * / ^` con paréntesis,
  error claro, unidad editable y presets prudentes (diferencia, suma,
  producto, cociente con guarda de división por cero, promedio y MSE
  aprox. editable marcado para validar fórmula/unidades). Se comporta
  como curva (pista, color, escala, umbrales, estadísticas, CSV/PNG) y su
  definición viaja en plantilla/autoguardado para recalcular al restaurar.
- **Suavizado visual:** interruptor por curva en configuración de pista,
  **apagado por defecto**, ventana ajustable (segundos en tiempo,
  metros en profundidad), promedio móvil centrado O(n) con nulos sin
  inventar; línea suavizada sobre la original tenue, sin alterar datos,
  estadísticas ni exportación. Persiste en plantilla/autoguardado.
- **Conversión de unidades con presets:** ft↔m, in↔mm/cm, ppg↔g/cm³,
  psi↔kg/cm² y bar, bbl↔m³, gal/min↔L/min, klbf↔t y °F↔°C con factor
  exacto documentado; rellena factor/desfase/unidad y el usuario ajusta.
  Nunca se convierte automáticamente al cargar.
- **Diezmado al dibujar:** min/max por píxel conserva picos visibles sin
  trazar todos los puntos en archivos largos 1 Hz; crosshair/tooltip y
  medición siguen sobre datos completos.

## 1.2.0 — Utilidades Fases A y B (15 dic 2026)

- **Fase A, compartir y documentar:** imagen PNG del tramo (2x) y vista
  imprimible/PDF con encabezado (pozo, archivo, dominio, rango/selección,
  fecha, usuario), leyenda con unidad/escala y eventos del rango;
  anotaciones de evento con texto y categoría, lista con ir/editar/borrar,
  exportación CSV y persistencia personal en el autoguardado por usuario;
  estadísticas de tramo ampliadas (n, % nulos, min/max con profundidad u
  hora, promedio, mediana, P10/P90, desviación, pendiente) con botón
  «Medir tramo» y copiar tabla TSV; CSV de reporte con diálogo propio,
  curvas visibles o todas, rango visible/selección/completo, valores
  convertidos con nota, unidades y tiempo legible + epoch.
- **Fase B, encontrar y vigilar:** buscador con sinónimos de campo
  editables en `viewer-utils.js`, favoritas (estrella) y recientes por
  usuario con chips de acceso rápido; umbrales mínimo/máximo por curva
  (referencia visual) con bandas en pista y aviso en monitor, guardados
  en plantilla/autoguardado; autoescala P1–P99 del rango visible;
  botones de zoom, zoom a selección, vista completa, pantalla completa,
  atajos (+/−, F, M) y pinch táctil; parte de calidad al cargar en el
  resumen único (duplicados, desorden, huecos, % nulos, curvas todo
  nulos/constantes, fechas Excel numéricas convertidas y aviso de
  posible profundidad en pies marcado como deducción).
- Núcleo puro nuevo `public/assets/viewer-utils.js` (con sesión) con
  tests de estadísticas, CSV, anotaciones, sinónimos, umbrales,
  autoescala, calidad y encabezado/leyenda.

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
