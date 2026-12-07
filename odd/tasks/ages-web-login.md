# Inicio de sesión web de AGES mediante CH09-BRK
Rama: feat/ages-web-login | Base local conocida: 85253d9 | Entrega local; sin fetch ni publicación.
Runner: Node 22, strip de tipos en memoria, sin build. Estimación: alrededor de 400 líneas.

## Specs
- S1. “implementá el login web en el broker usando el refresh rotativo de AGES”: formulario HTTPS y renovación por cookie opaca, con el par de AGES solo en memoria del broker. Pasarela de credenciales sin replay, previews ni registros de secretos.
- S2. “Mantené separado el login actual del broker”: ruta y sesión separadas sin alterar /auth ni sus usuarios.
- S3. “no toques Codex todavía y no compiles ni publiques.”

## Tasks
- [x] T1 — S1–S3 — inline — ruta web, transporte privado, pruebas y guía; riesgo 2 (credenciales) y 4 (rotación concurrente).

## Log
- L1: “Dale, ahora implementá el login web en el broker usando el refresh rotativo de AGES. Mantené separado el login actual del broker, no toques Codex todavía y no compiles ni publiques.”
- Pool reutiliza selección de slot, no la ruta proxy normal, que conserva los cuerpos y puede reintentar. Worktree nuevo basado en origin/main local, checkout sucio intacto.
- RED: el runner desde fuente no encontró src/auth/ages_web.ts antes de implementar.
- GREEN: los dos archivos de pruebas desde fuente pasaron 6 escenarios con un AGES simulado; node --check pasó en app, pool y proxy. Revisión independiente aprobó dentro del alcance local. No hay verificación Express/TLS de la aplicación ni AGES en ejecución porque no se compiló ni desplegó.
- RDD desactivado por la configuración local existente; no se abrió revisión nativa. Los archivos del login administrativo y build no difieren de 85253d9.

- S4 amendment to S3: user replied "Si" to applying the form-only Origin fix to the local broker and retesting in Edge. Broker-only build/replacement authorized; AGES, Codex, publication and administrative login remain out of scope.
- T2 (S1-S4, local hotfix): RED reproduced the form-specific Referrer-Policy mismatch. GREEN: 6/6 source tests; independent verification compared 17 scenarios against 6b1e5d3. Only the signed-out form gets same-origin; null and foreign Origin still fail. Risk: item 2 (Origin guard), item 5 (local rollout).
