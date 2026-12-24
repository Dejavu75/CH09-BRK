# CH09-BRK AGES Broker

Broker stateful entre clientes externos y AGES. Mantiene pools de sesiones AGES
precalentadas, separa llamadas `mini` y `bigb`, agrega trazabilidad y expone
rutas operativas para salud, pool, proxy AGES y administración controlada.

El límite máximo del cuerpo HTTP se configura con `REQUEST_BODY_LIMIT`. Si no
se define, el Broker acepta hasta `100mb` tanto para el proxy AGES como para
las solicitudes JSON.

## Latidos salientes a MS07 (opcional)

Por defecto se conserva el registro y monitoreo anterior. Para un broker sin
entrada pública, configura en MS07 el par de servicios y después activa
`BROKER_MS07_RELAY_ENABLED=true`. Define `BROKER_MS07_RELAY_URL` con la URL
HTTPS completa de `/healthmonitor/heartbeat/broker-relay` y
`BROKER_MS07_RELAY_KEY` con la clave exclusiva del par. `MSCODE` y
`MSINSTANCE` deben coincidir con el registro del broker; `MSMONINTERVAL`
define la cadencia en segundos. Inyecta la clave como secreto, no en Git.

El broker ejecuta un GET privado a `~mini~/beat.ages` en `HAAGES` o en
`HAAGES_A` y `HAAGES_B` (en modo dual basta un backend válido). Usa
`AGES_API_KEY` si está configurada. No usa slots ni dispara reinicios. Envía
su estado y el de AGES por separado. Incluye versión y fecha del broker,
versiones y fechas de Mini, BigBoy y GES, fecha de globales y seguridad
numérica de AGES (0, 1 o 2). No reenvía el cuerpo crudo ni las credenciales.
Actualizá primero el receptor MS07 para que acepte `ages.security`.
Para volver al control directo, verificá el acceso desde MS07 a ambos
servicios, quitá únicamente su par en MS07 y desactivá el relay del broker.

`BROKER_MS07_RELAY_TIMEOUT_MS` vale 5000 por defecto;
cada intervalo debe ser mayor que dos veces el límite. En este modo ya no
se llama a `MSHEARTBEATMONITOR` para el registro de arranque.

## Camino rápido

```bash
npm install
npm run tsc
npm start
```

Para build de imagen:

```bash
npm run build
```

## Login y estado persistente

La imagen incluye dos cuentas generales de Broker: `guillermo.negrete` y `diego.zacur`. Sus contraseñas no se documentan ni se incluyen en texto plano en la imagen; el Broker verifica hashes bcrypt. BackGES no se modifica ni se usa como fuente de usuarios. No hace falta crear ni montar un archivo htpasswd al instalar el Broker. Las cuentas son iguales en todas las instalaciones, de modo que deben tratarse como credenciales compartidas entre empresas.

`BROKER_STATE_HOST_PATH` debe ser un directorio persistente y privado del guest `ges01`, por ejemplo `/srv/solinges/ecosystem/ch09-brk/state` (modo 0700). Los archivos `sessions.sqlite` y `timings.sqlite` viven allí; conservar el directorio entero, incluidos los posibles archivos SQLite WAL/SHM, al recrear el contenedor. El bind mount usa `create_host_path: false` para impedir que Docker cree silenciosamente un directorio equivocado. En una instalación no Compose, configurar las rutas internas `BROKER_AUTH_DB_PATH` y `BROKER_TIMINGS_DB_PATH`. Si ambas rutas faltan, la imagen usa `/etc/nages2/logdir/broker-state` exclusivamente cuando `/etc/nages2/logdir` es un mountpoint exacto, escribible, sin symlinks, con un tipo de filesystem local permitido y cuyo propietario sea el UID del proceso o, si el Broker corre como root, el operador confiable del volumen; el mount tampoco puede ser escribible por grupo u otros usuarios, y el subdirectorio privado debe pertenecer al mismo UID. De lo contrario aborta antes de abrir SQLite. Si sólo falta una ruta, la configuración sigue incompleta y no se aplica el fallback. No se cambia el modo del directorio compartido de logs; el subdirectorio privado usa 0700 y la máscara de creación 077 protege los sidecars. Esta comprobación dentro del contenedor NO demuestra que el origen del bind esté realmente en el disco guest-local: Compose con bind corto puede crear un directorio vacío, y la rotación de logs podría eliminar el estado. Verificar el origen y la persistencia al instalar. El propietario del directorio de logs puede reemplazar el subdirectorio de estado, incluso si éste pertenece a root y tiene modo 0700; por eso aceptalo sólo si confiás en ese operador. Si no configurás `BROKER_SERVICE_API_KEY`, el Broker genera una clave aleatoria y la conserva como `service-api-key` dentro del estado privado. Un estado ausente o inseguro impide el arranque; sin origen explícito o certificado local verificable, el acceso humano falla cerrado.

Configurar `BROKER_PUBLIC_ORIGIN` con el origen HTTPS exacto que usa el
navegador (esquema, host y puerto si corresponde, sin barra final). Si falta,
el Broker usa el `Host` de cada petición humana sólo cuando la conexión ya es
HTTPS según la política de proxy confiable y el nombre coincide con el
certificado TLS local configurado mediante SAN (incluidos wildcards válidos;
un Common Name sin SAN no alcanza). Conserva el
puerto externo del `Host`; no lo deduce de `PORT_SSL` ni usa
`X-Forwarded-Host`. Sin certificado local, `Host` certificado o HTTPS confiable,
el login y las rutas humanas responden 403. En modo proxy, verificar que éste
preserve el `Host` público, sobrescriba `X-Forwarded-Proto` y bloquee acceso
directo al puerto interno. Si el certificado existe sólo en el proxy externo,
configurar `BROKER_PUBLIC_ORIGIN` explícitamente. El certificado local se
recarga al reiniciar el Broker. Generar
`BROKER_SERVICE_API_KEY` puede proporcionarse explícitamente con al menos 32
bytes. Si falta, la imagen crea una clave de ese tamaño en el estado persistente
privado. Los consumidores autorizados de controles de máquina la envían en
`X-Broker-Service-Api-Key`; las llamadas que el Broker sólo retransmite a AGES
no la usan. Nunca publiques la clave ni la incluyas en Git.

Sólo `GET /foreign/broker/heartbeat/beat` admite el Bearer emitido por MS07.
El Broker lo consulta mediante HTTPS en
`https://ec.solinges.com.ar/healthmonitor/heartbeat/broker-beat/validate`:
exige respuesta explícita `{ "valid": true }`, no sigue redirecciones y niega
el latido ante timeout, error o respuesta ambigua. MS07 verifica firma HMAC,
issuer `solinges-ecosystem`, identidad `MS07`, audiencia exacta `broker`,
scope `broker:beat` y vigencia. El secreto HMAC permanece fuera del Broker; no
hace falta distribuirlo a cada ges01. Los Bearer no habilitan otras rutas del
Broker. Desplegá primero el endpoint de validación en MS07 y verificá desde
ges01 que NAGES sea alcanzable por HTTPS; si NAGES no responde, el latido falla
cerrado. Antes de activar, verificá también que AGES conserve su autenticación
y que los controles del Broker sigan rechazando clientes no autorizados.

El Broker acepta tráfico HTTP y HTTPS y no redirige ni rechaza una petición sólo
por su transporte. Las rutas mantienen sus compuertas propias: AGES decide la
autorización del proxy, los controles de máquina exigen su credencial y las
rutas humanas exigen sesión. Para acceso humano con cookies seguras se recomienda
TLS directo o un terminador TLS confiable; en modo proxy, su IP exacta debe estar
en `BROKER_TRUSTED_PROXY_IPS` y debe sobrescribir `X-Forwarded-Proto` según el
transporte real.

`/auth/login` ofrece el acceso humano. Las páginas de pool, timings y
administración requieren sesión de navegador. Las rutas de proxy AGES bajo
`/ages` y `/foreign/broker` no exigen sesión ni clave del Broker: AGES decide
su propia autorización y sus headers de credenciales se retransmiten. Los
controles explícitos del Broker bajo ambos prefijos (`/pool`, `/iis`,
`/ages-host`, `/health`, `/heartbeat`) mantienen sus respectivas compuertas;
el beat exacto admite además el token firmado de MS07 descrito arriba.
El challenge `/.well-known/acme-challenge` permanece público para ACME.
Las sesiones usan cookie Secure/HttpOnly/SameSite=Strict, CSRF y una duración
de 30 días: es una decisión más restrictiva que los 365 días observados en
el runtime actual de BackGES. Las cuentas son propias del Broker y no comparten sesión con BackGES: esto **no es SSO**. La vista de timings ahora omite cuerpos,
parámetros de URL y headers no aprobados antes de mostrar o persistir datos.
El historial de timings no elimina registros por cantidad: queda en SQLite
hasta que un operador use **Limpiar**. `GET /foreign/broker/pool/timings`
devuelve `{ rows, liveRows?, nextCursor }`: `rows` contiene hasta 100 registros
finalizados por página, ordenados del más reciente al más antiguo; continuar
con `?cursor=<nextCursor>`. La primera página puede incluir además hasta 100
llamadas en curso en `liveRows`, que no forman parte del cursor persistente.
La vista sólo muestra una página de historial a la vez. Se debe monitorear
espacio en disco y conservar
backups del volumen persistente según la política operativa.

### Filtros de timings

La ventana permite combinar fecha/hora desde y hasta (inclusivas), texto del
endpoint, resultado HTTP y duración total mínima en milisegundos. Las fechas
se ingresan en la zona horaria del navegador y se envían como instantes UTC.
**Aplicar filtros** vuelve al inicio; **Restablecer filtros** elimina los
criterios sin borrar registros. La actualización automática y **Más antiguos**
conservan los filtros aplicados. **Ocultar beat interno** sigue siendo un
filtro visual sobre la página recibida.

El endpoint acepta los siguientes parámetros opcionales, combinados con AND:

| Parámetro | Semántica |
| --- | --- |
| `from`, `to` | Fecha ISO 8601 con segundos y zona horaria explícita; límites inclusivos sobre `brokerInAt`. |
| `url` | Subcadena literal del endpoint, sin distinguir mayúsculas; máximo 512 caracteres. No busca parámetros ni cuerpos. |
| `result` | `errors`, `2xx`, `3xx`, `4xx`, `5xx` o código HTTP exacto entre 100 y 599. `errors` incluye HTTP >= 400 o un error de transporte/evento. |
| `minTotalMs` | Entero no negativo, hasta 9007199254740991; duración total mayor o igual. Excluye registros sin duración total. |
| `cursor` | Cursor positivo devuelto por la página anterior; conservar los mismos filtros al continuar. |

Ejemplo: `/foreign/broker/pool/timings?url=clientes&result=errors&minTotalMs=2000`.
Los filtros se aplican a todo el historial **antes** del límite de 100 filas
y también a las llamadas en curso antes de limitar `liveRows`. Una duración
todavía desconocida no se interpreta como cero. Un valor inválido o un rango
de fechas invertido devuelve HTTP 400 sin modificar el historial. Omitir los
filtros conserva la paginación anterior. El filtrado no crea índices nuevos:
una búsqueda selectiva puede recorrer muchos registros en historiales grandes.

El login limita intentos por IP cliente. Un barrido periódico, acotado a 1.000
entradas por ciclo, elimina intentos vencidos y sesiones caducadas del estado
persistente sin cerrar sesiones activas. Sin configuración adicional se usa
la IP del socket directo y se ignoran los headers de reenvío. Si hay un proxy
inverso, fijar `BROKER_TRUSTED_PROXY_IPS` a sus direcciones IP concretas,
separadas por comas; no admite rangos ni `trust proxy=true`. Configurar y
verificar que el proxy elimina/sobrescribe los headers `X-Forwarded-*` que
recibe del exterior. Un valor ausente detrás de Nginx agrupa a los usuarios
en un mismo límite de intentos; uno demasiado amplio permite falsificar IPs.

Antes de cualquier recreación, confirmar que ambos paths resuelven en el
filesystem local del guest, que el archivo de usuarios no es un symlink y
que existe una copia de seguridad verificable del directorio de estado.
Validar Compose con `docker compose config --quiet` y probar login, rechazo
sin credenciales, ACME y persistencia tras recreación. Esta documentación no
autoriza ni ejecuta una instalación; los scripts existentes que usan `/mnt`
no deben invocarse para esta migración.

## Contrato público

| Área | Valor |
|---|---|
| Servicio previsto | `https://api.solinges.com.ar/foreign/broker` |
| Atajo AGES publicado | `https://nages.solinges.com.ar/ages/` |
| Local default | `http://localhost:41048` |
| Puerto contenedor | `41048` |
| MSCode | `CH09-2` |

> Nota: el SSD registra que `/ages/` estaba publicado en `nages.solinges.com.ar`
> y que `/foreign/broker` era el destino previsto, pero no estaba confirmado en
> el nginx actual al momento del baseline.

## Fuente de verdad

- Spec funcional/operativa: [`SSD.md`](SSD.md)
- OpenAPI: `postman/CH09-BRK.openapi.json`
- Postman: `postman/CH09-BRK.postman_collection.json`
- Config local: `default.env`
- Rutas principales: `src/routes/rou_broker.ts`

## Alias de centros de costos

Las rutas REST `tablas/centros_costos/centros` y
`tablas/centros_costos/subcentros`, bajo `/ages` o `/foreign/broker`,
apuntan a `otablas.oCentros.centros` y `otablas.oCentros.subcentros`.
El alias funciona con BigBoy y con el selector `~mini~`. No cambia la ruta
existente `tablas/centros/centros`, los prefijos de otros objetos ni los métodos
con guiones bajos. `oCentrosCostos` no es el objeto registrado en AVFP.

Esta correspondencia se verificó contra las fuentes AVFP locales el 2026-10-15;
no acredita la versión de una DLL desplegada ni reemplaza una prueba runtime.

## Verificación operativa

Revisar primero:

1. que el servicio arranque con `npm start`;
2. que el health responda en el puerto configurado;
3. que el pool tenga slots `ready` antes de declarar el broker operativo;
4. que los artefactos Postman/OpenAPI coincidan con `SSD.md`.

## Upstream AGES dual opcional

`HAAGES` conserva el comportamiento existente. Para repartir slots entre dos upstreams
independientes, configurar juntas `HAAGES_A` y `HAAGES_B`; una configuración parcial o
una URL que no sea HTTP(S) impide el arranque. Cada slot mantiene permanentemente su
backend, token y cookie de sesión. `GET /pool` muestra el modo y la afinidad resultante.

En modo dual, cada backend informa su estado (`active`, `draining`, `recycling`,
`warming` o `degraded`). `POST /pool/backends/A/drain-recycle` (o `B`) requiere
`X-Broker-Admin-Api-Key`, drena esa mitad y reinicia únicamente el AppPool indicado
por `AGES_IIS_APP_POOL_A/B`. El nombre acepta sólo letras, números, `_`, `-` y `.`;
no se aceptan comandos configurables. Ajustar el drenaje y SSH con
`AGES_BACKEND_DRAIN_TIMEOUT_SECONDS` y `AGES_SSH_COMMAND_TIMEOUT_SECONDS`.

El reciclado automático dual atiende los HTTP 503 de solicitudes y los HTTP 500/503
persistentes de mantenimiento o warmup, con dos slots distintos del mismo backend.
Si ambos backends cumplen ese umbral, el rescate de último recurso drena y recicla
primero A, espera su warmup completo y recién entonces drena y recupera B.
Si A falla o vence su drenaje, no toca B.
Si todos los slots de A y B agotan la inicialización con HTTP 500 o 503 y ambas
URL apuntan al destino SSH de IIS, se permite un `iisreset` global, sin
operaciones ni mantenimiento activos. El reinicio respeta además la pausa de IIS
y vuelve a iniciar el warmup si tiene éxito. El reinicio manual de IIS sigue
deshabilitado en modo dual.

### Recuperación escalonada

A, B e IIS mantienen contadores independientes en memoria. El primer intento
es inmediato. Si persiste la falla, el segundo se habilita a los **5 minutos**,
el tercero **30 minutos después del segundo** y los siguientes cada **60 minutos**.
Los plazos se cuentan desde el fin de cada intento, exitoso o fallido. Son mínimos:
el siguiente control o error habilitante dispara la acción, sin temporizadores
adicionales. Si A está en pausa durante un rescate dual, B espera la recuperación
de A. La pausa de A no bloquea un incidente aislado de B cuando A está sano.

Desde el tercer intento fallido se solicita un aviso por el canal de correo
de diagnóstico, una vez por intento, no por slot. Para IIS se conserva también
el aviso de inicio de reinicio. Los logs identifican el destino, el intento y
la próxima habilitación. El mantenimiento de slots continúa durante las pausas.

Dos barridos consecutivos con ping HTTP 200 en todos los slots del destino
y estado activo reinician su contador. Para IIS deben estar sanos ambos backends.
Un slot ocupado, omitido o reinicializado no cuenta como ping sano; un warmup
manual no reemplaza los dos controles. Reiniciar el broker borra los contadores.
Los reciclados manuales conservan su requisito de peer sano y no eluden el drenaje.
El rescate no repite operaciones de negocio ni modifica sus respuestas HTTP.

En modo legacy, un 503 persistente de inicialización o mantenimiento también
programa la recuperación sin esperar solicitudes externas. Se espera el warmup y
se drenan las operaciones activas antes del reinicio de IIS existente, con su
cooldown y exclusión de reinicios simultáneos. Si se rechaza o falla el reinicio,
se restaura el estado anterior y se despiertan las solicitudes en espera. Los 500
legacy conservan su comportamiento previo; esta ruta no se ejecuta en modo dual.
Durante el drenaje/reinicio automático se rechaza un warmup público concurrente;
el warmup interno del reinicio conserva su ejecución para restablecer el servicio.

### Identidad SSH del broker

La imagen no genera ni contiene claves SSH. La identidad se crea una sola vez en el
host Docker, queda persistida fuera del contenedor y se monta en modo de solo lectura.
En un host Linux, definir las dos rutas persistentes y ejecutar:

```bash
export SSH_KEY_HOST_PATH=/srv/solinges/ecosystem/ch09-brk/keys
export SSH_PUBLIC_KEY_HOST_PATH=/srv/solinges/ecosystem/ch09-brk/ssh-public
./scripts/setup-broker-iis-ssh-key.sh
```

El script conserva un par existente, rechaza estados parciales o claves que no
coincidan y exporta solamente `ssh-public/ch09_brk_iis.pub`. La clave privada
`keys/ch09_brk_iis` no se copia al servidor Windows, no se agrega a la imagen y el
Compose la monta mediante `${SSH_KEY_HOST_PATH}:/run/secrets/ch09-brk-iis:ro`.
El arranque rechaza archivos simbólicos y pares ausentes o inconsistentes; después
copia la privada a un `tmpfs` interno con modo 600. Esto mantiene segura la clave
aunque Docker Desktop represente un bind de `C:` con modo 777 dentro de Linux.

Copiar **únicamente** `ch09_brk_iis.pub` al servidor IIS y, desde PowerShell elevado
en ese servidor, autorizarla con:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-broker-iis-public-key.ps1 `
  -PublicKeyPath C:\RutaTemporal\ch09_brk_iis.pub
```

El instalador rechaza reparse points, reemplaza la ACL y el propietario antes de
escribir, y verifica que `administrators_authorized_keys` permita exclusivamente
control total a Administradores y SYSTEM.
Después de verificar acceso con `BatchMode=yes`, borrar la copia pública temporal.

### Preparación IIS local

`scripts/provision-ages-dual-iis.ps1` prepara dos procesos IIS independientes sobre
la aplicación local `/AGES`, sin modificar el pool ni la aplicación `AGES` originales.
Primero ejecutar una inspección sin cambios:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\provision-ages-dual-iis.ps1 -Mode Plan
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\provision-ages-dual-iis.ps1 -Mode Validate
```

Cuando se autorice, abrir PowerShell **como administrador** y usar `-Mode Apply`.
Para retirar solamente los recursos registrados y todavía coincidentes con su
fingerprint, usar `-Mode Rollback`. El estado transaccional y las raíces vacías de los
sites quedan bajo `%ProgramData%\Solinges\CH09-BRK`; no borrarlos manualmente.
Si existe un ledger v1 junto al script, retirarlo primero con el provisioner v1.
`ages-dual.env.example` contiene las URLs y nombres de pool
que luego pueden copiarse al entorno local, sin secretos.

En SRI, repetir estos parámetros para `Plan`, `Apply`, `Validate` y `Rollback`:
`powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\provision-ages-dual-iis.ps1 -Mode Plan -ExpectedPath 'C:\Servidor\Solinges\AGES' -BindAddress '192.168.89.2' -SourceSite 'Default Web Site' -SourceApp 'AGES' -SourcePool 'AGES'`.
La aplicación hija `/AGES/log` no se clona porque las rutas del broker no dependen de ella.

## Enlaces del ecosistema

- Inventario global: `../../ECOSISTEMA_APIS_NODE_POSTMAN.md`
- Hosts y rutas: `../../ECOSISTEMA_ELEMENTOS_CONFIGURACION.md`
- Índice de contratos: `../../docs/service-contract-index.md`


## Token técnico del cliente en el proxy

El proxy externo conserva únicamente el `AGES_TOKEN` aportado por el cliente; si falta, no agrega el del slot. En login lo omite, aunque el cliente lo envíe. Esto no reemplaza `AGES_USER_TOKEN` ni la API key del cliente. Warmup, ping directo y solicitudes internas siguen usando el token técnico del slot; el beat Mini retransmitido por el proxy sigue la política externa.

La cookie `ASP.NET_SessionId` continúa ligada al slot. La captura de tokens y cookies de respuesta tampoco cambia: estas pruebas no demuestran aislamiento de identidad ni aceptación con DLL AGES reales. La normalización de headers duplicados conserva el comportamiento de `Headers`, sin agregar validación nueva.

Pruebas locales: `node --test Tests/token_forwarding.test.js Tests/proxy_request_body.test.js Tests/dual_backend_routing.test.js Tests/incremental_warmup.test.js`. Usá un entorno de pruebas sin configuración operativa; los upstreams de estas pruebas son simulados o efímeros en loopback. La suite completa y TypeScript siguen siendo comprobaciones separadas.

## Login web de AGES

`/ages-web/` es independiente de `/auth/login`. Se habilita con
`BROKER_AGES_WEB_LOGIN_ENABLED=true` y requiere HTTPS en el origen configurado.
No cambia las cuentas del broker ni habilita OAuth o Codex.

El navegador recibe una cookie de sesión opaca. El broker conserva los tokens
AGES en memoria salvo las sesiones vinculadas a OAuth, y no conserva la contraseña. Mientras la
página permanezca abierta, intenta renovar cerca del vencimiento. No expone
tokens en HTML, JSON ni en diagnósticos del proxy. Si el resultado de renovar
es ambiguo, no repite el refresh: pide conectar de nuevo. Cerrar sesión borra
la sesión web local; no revoca la familia en AGES.

| Ruta web | Operación |
| --- | --- |
| `GET /ages-web/` | Formulario o estado de la sesión |
| `POST /ages-web/login` | Envía las credenciales GES al endpoint renovable de AGES |
| `GET /ages-web/session` | Devuelve solo el tiempo restante |
| `POST /ages-web/refresh` | Renueva con el refresh actual, sin reenviar ante errores |
| `POST /ages-web/logout` | Elimina la sesión web local |

El flujo requiere que la instancia de AGES incorpore y habilite
`p_ages_refresh_enabled` para `ologin.autorizar_renovable.ages` y
`ologin.renovar_sesion.ages`. El broker usa su configuración existente de API key
de AGES cuando corresponde; el navegador no recibe esa clave. El proxy genérico
rechaza el acceso a esas dos operaciones de credenciales. Usar una sola
instancia del proceso del broker para este piloto; un reinicio borra las sesiones
web sin concesión OAuth vigente. No habilitar en instalaciones cuyos backends no tengan ambos endpoints.

Prueba local con AGES simulado, desde fuente, sin generar un build:

```powershell
node --experimental-strip-types --test --test-timeout=15000 Tests/ages_web_login_source.test.js
```

### Acceso OAuth de AGES por URL

En el perfil `ages:access`, cada `POST /mcp` requiere una sola credencial: `Authorization: Bearer …` (OAuth) o `X-AGES-API-Key` (sin Bearer). No combines las dos. CH15 verifica la clave en `/ages/whoami.ages` en cada solicitud: se requiere una identidad GES asociada con autorizaciones activas. AGES evalúa los permisos de cada operación con esa misma clave. El catálogo no garantiza permisos. No incluyas la clave en la URL ni en los argumentos.

Configure `BROKER_AGES_OAUTH_SCOPE=ages:access` en CH09 y
`CH15_OAUTH_SCOPE=ages:access` en CH15. Configure también `ISSUER`, `RESOURCE`
y `PEER_KEY` del broker como se describe más abajo. Deje `CLIENT_ID` y
`REDIRECT_URI` vacíos para que Codex se registre al conectar solo con la URL
HTTPS de `/mcp`, sin parámetros OAuth manuales. Si configura un cliente fijo,
debe completar esas dos variables y se aplica el mismo alcance único.

El descubrimiento anuncia `POST /oauth/register`. Cada registro admite un solo
callback. Codex conserva el retorno HTTP canónico en `127.0.0.1`, con puerto
explícito no predeterminado y ruta `/callback` o `/callback/<identificador>`.
Para Claude web o Desktop, solo con emisor HTTPS en el puerto estándar 443,
se admite exactamente `https://claude.ai/api/mcp/auth_callback` (tipo de
aplicación `web` u omitido). No se aceptan otros destinos,
credenciales en la URL, consultas ni fragmentos. El cliente es público: no
recibe un secreto; sus nombres, logotipos y URLs no se usan ni se consultan.
La autorización utiliza el callback registrado exacto, PKCE S256, `state` y el
recurso configurado. El código y la renovación pertenecen al mismo cliente;
omitir el recurso al renovar mantiene la audiencia original.

En Claude, agregar un conector web con `https://<dominio>/mcp`, OAuth y
registro automático (DCR), no CIMD. Usar un cliente público sin secreto
(`token_endpoint_auth_method=none`). No pegar credenciales en el conector.
El registro no verifica la identidad de la aplicación por su nombre.

Claude y Codex pueden compartir un único origen HTTPS en el puerto 443.
Al migrar desde otro puerto, configurar el mismo emisor sin puerto explícito
y el recurso exacto terminado en `/mcp` en CH09 y CH15. Actualizar también
`BROKER_URL` en CH15 y volver a conectar Codex con la nueva URL.
El ingreso debe preservar el origen externo para descubrimiento, OAuth,
login y MCP. Publicar la imagen no cambia el origen configurado.
Verificar en ambos clientes el consentimiento, listado de herramientas y
renovación.

El alcance `ages:access` es el único anunciado y puede omitirse al autorizar;
no se admite ningún otro. El usuario inicia sesión en AGES y elige
**Permitir** o **Denegar**. El acceso conserva la identidad y los permisos
del usuario autenticado; no habilita perfiles de pruebas ni concede permisos
adicionales.

El registro en memoria admite JSON de hasta 8 KiB. Acepta hasta 24 intentos
por dirección y 96 en total por minuto, con un máximo de 192 registros aún no
autorizados y 1024 en total. Los registros sin uso vencen en diez minutos;
los activados se conservan durante la vigencia de su autorización. Reiniciar
el broker invalida los registros y tokens; se requiere reconectar.

### Pilotos OAuth con cliente preinscrito

El broker puede actuar como emisor OAuth para un único cliente público registrado
localmente. Configurar las cinco variables `BROKER_AGES_OAUTH_*` de `default.env`;
dejarlas vacías conserva el modo web anterior. Una configuración incompleta o
insegura impide el inicio. Estos perfiles no anuncian el registro dinámico ni
permiten usar credenciales alternativas.

- `ISSUER`: origen público canónico del broker, sin barra final. La aplicación
  normal exige HTTPS y su validación de origen existente.
- `RESOURCE`: URL canónica exacta del MCP de CH15; alcance único `ages:orders:read`.
- `CLIENT_ID`: identificador público registrado; no es una contraseña.
- `REDIRECT_URI`: callback HTTP loopback exacto, con puerto fijo y ruta completa.
  Cambiar el puerto o la ruta requiere actualizar el registro antes de autorizar.
- `PEER_KEY`: clave privada independiente, de 64 caracteres hexadecimales en
  minúsculas, configurada también en CH15. No enviarla al navegador ni a Codex.

Las rutas públicas son `GET /.well-known/oauth-authorization-server`,
`GET/POST /oauth/authorize` y `POST /oauth/token`. El usuario ingresa sus
credenciales únicamente en el broker y aprueba explícitamente el acceso de
lectura. Se exige PKCE S256, `resource`, `state` y callback registrado exacto.
La respuesta devuelve `state` e `iss` sin exponer tokens AGES.

Los códigos duran dos minutos y son de un uso; el consentimiento pendiente dura
cinco minutos. El acceso OAuth dura hasta cinco minutos y el refresh hasta siete
días, siempre subordinado a la vigencia de la sesión AGES original. La renovación
consume el refresh OAuth antes de cualquier espera y reutiliza la rotación AGES
single-flight del navegador. Un fallo ambiguo exige reconectar, sin reintento.
Reutilizar un refresh OAuth ya consumido revoca su familia OAuth; dos intentos
duplicados pueden exigir reconexión, pero nunca repiten el refresh AGES.
Cerrar sesión invalida el acceso. Los códigos y las solicitudes de autorización
en curso quedan en memoria. Los tokens OAuth se indexan por hash.

### Persistencia de OAuth y renovación de AGES

Con OAuth habilitado, CH09 crea `ages-oauth.sqlite` y `ages-oauth.key` junto a
`BROKER_AUTH_DB_PATH` (en el montaje privado `/app/state` de Compose).
Conservá el directorio completo en cada actualización, con un único proceso
escritor, permisos 0700 para el directorio y 0600 para los archivos. No copies
la clave a CH15 ni a la imagen. El estado se cifra con AES-256-GCM; quien lea
ambos archivos puede descifrarlo. Si falta la clave de una base existente o
falla la autenticación de los datos, el broker no arranca. No restaures copias
viejas: podrían reactivar credenciales ya consumidas o revocadas.

Se recuperan los clientes autorizados, las concesiones vigentes, el historial
de renovación de cada familia y las sesiones AGES vinculadas. El reinicio
no extiende los vencimientos. Arrancar con OAuth habilitado y otra configuración (incluida la clave
compartida) descarta el estado anterior. Deshabilitar OAuth temporalmente no
revoca las sesiones guardadas. Si el proceso se interrumpe durante
una renovación, se exige reconectar la familia afectada antes que reutilizar
un token posiblemente consumido. La primera actualización desde una versión
sin persistencia requiere volver a conectar una vez.

Para comprobarlo, usá el mismo cliente antes y después de recrear CH09 con
el mismo montaje. Verificá el acceso inmediato y la renovación después de
cinco minutos sin volver a iniciar sesión. Para comprobar también la renovación
de AGES, repetí la consulta una vez vencido su token original (hasta 15 minutos).

`POST /ages-web/oauth/context` es exclusivamente para CH15: requiere
`X-CH15-AMG-Key` y `Authorization: Bearer <access_token>`, sin cookies. Devuelve
solo `{"ages_user_token":"au1.…"}` para un grant válido, nunca el refresh AGES.
CH15 debe mantener privada esa respuesta y no reenviar el Bearer MCP a AGES.

Las pruebas pueden instanciar los handlers directamente, con AGES simulado y
orígenes HTTP loopback explícitos. Esa excepción local no relaja HTTPS en
`app.ts` ni demuestra aceptación de Codex o del AGES real. No habilitar este
piloto mediante reemplazos de servicios sin autorización separada.

```powershell
node --experimental-strip-types --test --test-timeout=15000 Tests/ages_oauth_source.test.js Tests/ages_web_login_source.test.js Tests/ages_web_independent_source.test.js
node --experimental-strip-types --test --test-timeout=15000 Tests/ages_access_oauth.test.js
```

### Perfil OAuth aislado de artículos

`BROKER_AGES_OAUTH_SCOPE=ages:articles:read` habilita un perfil dedicado de lectura de artículos para CH15-AMG. Sin esta variable se conserva `ages:orders:read`. Configura el mismo alcance en CH15-AMG y usa una autorización nueva para el perfil de artículos.

El perfil aislado BROKER_AGES_OAUTH_SCOPE=ages:reports:read solicita consentimiento separado para reportes y mantiene el alcance durante la renovación. No amplía las autorizaciones existentes de artículos o pedidos.

Para habilitar las operaciones de tablas de usuarios finales, configure
`BROKER_AGES_OAUTH_SCOPE=ages:tables:crud` y el mismo alcance en CH15.
Requiere un consentimiento nuevo; AGES valida los permisos de cada usuario.
El alcance `ages:tables:read` sigue siendo de solo lectura.

Para utilizar el catálogo ampliado de operaciones públicas de AGES, configure
`BROKER_AGES_OAUTH_SCOPE=ages:public:operate` y `CH15_OAUTH_SCOPE=ages:public:operate`
en el gateway correspondiente. Es un perfil de lectura y escritura: requiere
un nuevo consentimiento y conserva la identidad del usuario durante la renovación.
No habilita rutas arbitrarias ni amplía los permisos de AGES. Los perfiles
anteriores, incluido `ages:tables:crud`, no otorgan este alcance.

El perfil opcional `BROKER_AGES_OAUTH_SCOPE=ages:public:accounts` incluye las
operaciones públicas y permite crear cuentas de usuario y reemplazar claves.
Configure el mismo alcance en CH15 y solicite un consentimiento nuevo. El perfil
`ages:public:operate` conserva su alcance anterior.
## Entrada opcional de CH15-AMG

Por defecto, `ENABLE_CH15_MCP=false`: las instalaciones sin MCP no necesitan CH15.
Para activarlo, configure el login web y OAuth de AGES, `ENABLE_CH15_MCP=true`
y `CH15_MCP_URL=http://ch15-amg:41045` en CH09. Conecte ambos servicios a una
red privada de Docker con el alias `ch15-amg` para CH15, sin publicar su puerto.
Desde CH15, el nombre HTTPS de CH09 debe resolver al broker y su certificado
debe ser válido. Mantenga el acceso de CH15 a las rutas de contexto OAuth y
AGES por CH09. No configure la URL de retorno de AGES contra el propio MCP.

Use el mismo emisor HTTPS (sin barra final), alcance y clave privada de integración
en ambos servicios. Tanto `BROKER_AGES_OAUTH_RESOURCE` como `CH15_OAUTH_RESOURCE`
deben ser el emisor seguido de `/mcp`. Configure esa URL en el cliente y vuelva
a autorizarlo. Los reinicios posteriores conservan la autorización vigente.

CH09 admite POST JSON en `/mcp` (16 KiB de entrada, 3 MiB de respuesta, sin SSE)
y GET en `/.well-known/oauth-protected-resource` con o sin sufijo `/mcp`.
En `ages:access`, un GET no autorizado en `/mcp` inicia el descubrimiento con
HTTP 401; el transporte autenticado continúa por POST.
Compruebe que el descubrimiento devuelva 200 y que POST sin autorización
devuelva 401. Si CH15 no responde o anuncia otro recurso, se devuelve 502.
No repita escrituras sin verificar el resultado en AGES. Para revertir, restaure
la configuración previa de ambos servicios y del cliente, incluido el recurso OAuth.
## Reanudación de TLS en el modo de doble certificado

En el listener que comparte certificados públicos y privados, CH09 desactiva
los tickets TLS sin estado y no configura una caché de sesiones del servidor.
Cada conexión nueva negocia el certificado correspondiente al nombre solicitado.
Esto evita que una sesión reanudada pierda el nombre SNI o presente el certificado
privado al validar un origen público. La negociación adicional tiene un costo
por conexión nueva; las conexiones HTTP persistentes y la renovación de tokens
OAuth no se desactivan. La configuración de certificado único no cambia.

### Historial MCP en el broker

En **Pool → MCP** (junto a **Timings**), inicie sesión con un usuario humano
del broker. La página muestra 50 pedidos por vez. Abra **Ver detalle** para
consultar los parámetros, el resultado, los errores y el identificador del
pedido. Por defecto se ocultan las llamadas internas. Seleccione **Mostrar llamadas internas** para incluirlas.

Combine **Desde** y **Hasta** (UTC, límites inclusivos), **Tipo**, **Texto**,
**Estado** y **Duración mínima (ms)**. El texto busca coincidencias literales
sin distinguir mayúsculas en usuario, método o función, no en el detalle.
No ingrese secretos: los filtros aparecen en la URL. **Aplicar** vuelve a
la primera página; **Limpiar** restablece la vista predeterminada.
CH15 debe admitir estos filtros antes de habilitarlos en el broker.

Use **Más antiguos** para retroceder y **Ir al inicio** para volver
a los últimos pedidos. La clave de servicio del broker no da acceso.

Configure el mismo secreto exclusivo y aleatorio de al menos 32 bytes en
`MCP_AUDIT_TOKEN` en ambos servicios. No lo incluya en el repositorio.
CH09 consulta `GET /internal/mcp/audit` en `CH15_MCP_URL` por la red privada
del cliente; no publique esta ruta. No necesita habilitar la entrada MCP
pública. Sin configuración devuelve 503; si CH15 no responde o rechaza la
consulta, devuelve 502. CH09 no conserva una copia. Limpiar las métricas
de AGES no afecta al historial MCP. Preserve el volumen de auditoría de
CH15 al reinstalar. Compile con `npm run tsc` antes de construir la imagen.
