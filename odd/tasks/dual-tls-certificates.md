# Native public and private TLS certificates
Branch: `codex/dual-tls-certificates`. Baseline: public main `c138d6f`. Delivery: single local candidate; no publication or deployment. Verification: TypeScript build, real TLS tests, and existing Node suite.

## Specs
- S1. “Necesito dos certificados. Uno que será emitido por let's Encrypt via el certbot y otro que será como ya lo vimos emitido por Solinces CA.” The broker accepts separate public Certbot and private certificate/key file pairs, keeps standard single-certificate deployments unchanged, and independently recognizes normal certificate replacement.
- S2. “El broker tiene que responder por uno o por otro según que se pide en la conexión. Si la llamada es la externa con ingenieros.deyzone.com.ar por ejemplo será el remoto, si la llamada viene con el IP o el nombre del equipo usará ese otro certificado” The native listener selects the public certificate for configured public DNS names and the private certificate for configured private DNS/IP. The decision is made in TLS before HTTP request headers are available.

## Tasks
- T1 — S1–S2. Implement opt-in native certificate selection, origin enforcement, independent renewal and real TLS regression tests. Inline; risk items 2 and 5, independent verification. Complete in 937d579.

## Log
- L1. 2026-11-23: “necesito que hagas eso. Necesito dos certificados. Uno que será emitido por let's Encrypt via el certbot y otro que será como ya lo vimos emitido por Solinces CA. El broker tiene que responder por uno o por otro según que se pide en la conexión. Si la llamada es la externa con ingenieros.deyzone.com.ar por ejemplo será el remoto, si la llamada viene con el IP o el nombre del equipo usará ese otro certificado”
- L2. Verified anonymous GitHub main and inspected its single-certificate reload helper. The feature branch is based on that revision without updating local main.

- L3. RED observed in the isolated runner before implementation. TypeScript build and four native TLS tests passed. Full suite: 173 passed; two Windows-specific tests skipped. Same legacy origin, reload and proxy TAP results, exit code and stderr against c138d6f. Independent verifier passed eight focused checks and added an isolated successful login/session/mutation/logout probe across all three native transports. RDD off by the pre-existing clone setting. No push, issuance or deployment.
