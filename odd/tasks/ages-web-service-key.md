# Credencial de servicio para la sesión web de AGES
Base del broker: d09d313. Cambios locales; sin publicación, Codex ni compilación de AGES sin autorización expresa.
Verificación: Node 22 y pruebas aisladas de AGES según disponibilidad. Dos unidades; aprox. 100 líneas de código y pruebas.

## Specs
- S1. “Ok corrige” responde a la propuesta de una credencial de servicio exclusiva para el login y la renovación. Debe identificar al broker sin hidratar un usuario GES.
- S2. Conservar intactos el login administrativo del broker, el login habitual de AGES y las API keys existentes. La nueva credencial no autoriza otras rutas ni verbos; rechazar configuración que combine alcance de servicio con identidad GES.
- S3. No reutilizar, imprimir ni guardar secretos enviados por chat; las pruebas usan valores sintéticos. Sin publicación ni cambios en Codex. Compilación/activación de AGES separada.

## Tasks
- [x] T1 — S1–S3 — inline — broker: clave separada, sin fallback a la clave asociada; probar headers y errores sin secretos.
- [ ] T2 — S1–S3 — inline — AGES: validar el alcance antes de autenticar; comprobar condiciones de exclusión, compatibilidad y rechazos. El runtime queda pendiente de autorización cuando aplique.

## Log
- L1: “Ok corrige”.
- BigBoy registró una clave reconocida y asociada, seguida de rechazo por credenciales explícitas antes de validar el usuario. No se repiten los datos del chat.
- Contrato: el broker toma AGES_WEB_SERVICE_API_KEY exclusivamente para estas dos operaciones; AGES compara el hash SHA-256 guardado bajo p_system, sin agregar la clave a apikeys_habilitadas.json. Header dedicado X-AGES-Web-Service-Key, sin fallback entre credenciales. No requiere recompilar la DLL.

- Pruebas del broker: RED por ausencia de la nueva política de cabeceras; GREEN 7/7 y control de sintaxis.
- Borrador AGES: C:/Users/diego/Documents/Codex/2026-12-05/voz-con-codex/ages-web-service-key-draft (fuera del repositorio del broker). RED/GREEN estático del dispatcher. Se confirmó por SHA-256 que default.ages operativo no cambió. Pendiente ejecución en VFPA aislado y activación local.

- Revisión independiente: probes del broker pasaron, sin defectos bloqueantes encontrados por inspección del dispatcher. Scope nativo y compatibilidad legacy no demostrados todavía. Riesgo 2 (autenticación).