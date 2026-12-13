# AGES access by URL
feat/ages-access CH09 589b85e + CH15 203ed3c. Local only, ask-on-risk, estimated 600 lines.
Runner: Node test, isolated TypeScript build, Codex clean profile HTTPS.
## Specs
- S1 “El scope tiene que ser uno solo” “Siempre único” — ages:access, consent Permitir/Denegar. “toda la seguridad se maneja dentro de el AGES”. All public tools with caller identity. No testing fixtures or service privileges.
- S2 “Conectate al MCP de AGES en https://ingenieros.deyzone.com.ar:44048/mcp” — clean Codex URL only, OAuth and automatic renewal. No client-side manual parameters.
- S3 «Dejá el callback como está» — correct CH09 dual TLS and repeat live automatic renewal.
## Tasks
- T1 S1-S2 delegated CH09 dynamic registration and single consent. Risk 2/3. Verified.
- T2 S1 delegated CH15 public tools and single scope. Risk 2/3. Verified.
- T3 S1-S2 inline isolated integration, deployment readiness. Verified in isolation.
- T4 S2-S3 inline: isolate dual TLS correction, test cached and fresh connections, redeploy CH09 only and verify Codex after expiry. Risk 2/5. Done 184cdc4.
## Log
- L1 “Sí, ese es el objetivo final, revisar todo y preparar todo.”
- Parallel disjoint implementation units (OAuth provider and MCP resource), separate worktrees from main fast-forwarded to local pilot baselines. Preserve identity, PKCE, exact callback, resource binding. No publication. No GES UI in this phase.
- Runtime refused required odd-worker gpt-6.1-luna (unknown model); pending authorization for available replacement. No source changes.

2026-12-13 “Si” — gpt-6.2-sol authorized for both implementation units.

T1 45/45 + isolated tsc. T2 107/107. T3 verified clean URL-only Codex CLI 0.177.3 via temporary HTTPS loopback, dynamic registration 201, code exchange 200, synthetic login once, refresh once by harness, stale token 401, tools 132 before and after, synthetic AGES ping 200.

Independent verification passed. CH09 46/46 including replay probe. Codex app-server 0.177.3, clean profile: shortened test expires_in=1s + simulated AGES clock advance; native refresh POST 200 without harness refresh, mcpServerStatus/list 132 tools oAuth, one login and one rotation. No live deployment. RDD CH09 disabled/unmanaged; CH15 high risk.
T1 CH09 3b834c7 (479 lines), T2 CH15 3b21b5a (158 lines), T3 isolated proof. CH15 awaiting candidate consent review-0af5a47bc7eb72d7. Temp cleanup blocked by policy.
CH15 3b21b5a: user granted review (1); risk, readability, reliability no findings; review-0af5a47bc7eb72d7 acknowledged, authority burned. No deployment.
Local deployment 2026-12-13: CH09 ch09-brk:access-3b834c7 and CH15 ch15-amg:access-3b21b5a running on Docker Desktop, overlays access-broker.yaml and access-mcp.yaml appended to ingress compose files in %LOCALAPPDATA%/Solinges/CH09-BRK/dual-latest/crud-4f1c819/runtime. Roll back by omitting access overlays. Verified metadata 200, sole ages:access, PKCE and DCR, anonymous /mcp and /ages/ping 401 after warmup. CH15 private. Clean profile %LOCALAPPDATA%/Solinges/Codex-AGES-3b21b5a (ages-access-local, keyring), Edge interactive login pending. No production or normal profile change.
Local test 2026-12-13: temporary CH09 access-3b834c7-renew via refresh-diag.yaml image-only override. Only fixed renewal event labels and numeric status, auto-off after 60 minutes from broker startup 19:19:21 UTC. 49 tests passed, independent scope review. Restart stale credential 400 as expected; fresh clean Codex login 19:20 UTC 132 tools & real ping ok. At expiry 19:25:20/22 two refresh 200, retry 19:25:47 another 200; app-server 0 notLoggedIn both times; no ages_accept/reject/error events. No restart between fresh grant and expiry. Next check subsequent MCP handshake HTTP statuses, not token values; root cause open. Asked original login designer to check external callback ownership, style CA05-GCC es-419.
2026-12-13 post-refresh diagnostic: local CH09 image access-3b834c7-postrenew, refresh-diag.yaml image-only override at 19:47:39 UTC, logs fixed events/status one hour. Callback untouched. New login: 132 tools, ping ok 19:48:31. After expiry 19:53:51 two refresh 200; both POST bearers accepted by CH09 but upstream CH15 401 and no context event. From CH15 unauthenticated context on new TLS connection reaches handler 401, resumed TLS yields earlier 403; public issuer metadata fresh 200, resumed 403. Same CH09 image offline Node 22.23.5 with synthetic certs using createDualTlsServer + certifiedHttpsOrigin: SNI correct on all requests; getX509Certificate returns public leaf fresh, private default on both resumed requests, failing origin match. No session cache control 3/3 fresh public OK. Investigate fixing CH09 dual_tls certificate binding without bypass, verify negative hostname and cross-origin controls. No fix deployed.

2026-12-13 “Si” — “¿Avanzo con la corrección de CH09 y repetimos la prueba de renovación automática?” “Dejá el callback como está”. T4 local only, no publication.
T4 RED TLS 1.2 returned 421 and TLS 1.3 showed private leaf. GREEN 82 targeted tests, 6/6 expanded dual TLS tests, isolated TypeScript build and independent baseline comparison. RDD disabled/unmanaged CH09. Local deployment pending.
T4 184cdc4 deployed locally via dual-fix-184cdc4.yaml in place of refresh-diag.yaml. No extra logging. CH09 dual TLS stateless tickets disabled on initial and reloaded contexts, no server-side cache. CH15 HTTPS probes now 401 unauthenticated context and 200 issuer across fresh/cached clients. Real Codex ages-access-local login once; at 20:53:13, 20:58:34 (+321s > 300s access lifetime) and 20:58:44 UTC fresh processes each returned 132 tools and verificar_ping_ages ok with pong. No service restart between probes; callback unchanged. Temporary build directory cleanup denied by policy after removing dependency junction. No publication.
