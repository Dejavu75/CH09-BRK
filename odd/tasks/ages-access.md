# AGES access by URL
feat/ages-access CH09 589b85e + CH15 203ed3c. Local only, ask-on-risk, estimated 600 lines.
Runner: Node test, isolated TypeScript build, Codex clean profile HTTPS.
## Specs
- S1 “El scope tiene que ser uno solo” “Siempre único” — ages:access, consent Permitir/Denegar. “toda la seguridad se maneja dentro de el AGES”. All public tools with caller identity. No testing fixtures or service privileges.
- S2 “Conectate al MCP de AGES en https://ingenieros.deyzone.com.ar:44048/mcp” — clean Codex URL only, OAuth and automatic renewal. No client-side manual parameters.
## Tasks
- T1 S1-S2 delegated CH09 dynamic registration and single consent. Risk 2/3. Verified.
- T2 S1 delegated CH15 public tools and single scope. Risk 2/3. Verified.
- T3 S1-S2 inline isolated integration, deployment readiness. Verified in isolation.
## Log
- L1 “Sí, ese es el objetivo final, revisar todo y preparar todo.”
- Parallel disjoint implementation units (OAuth provider and MCP resource), separate worktrees from main fast-forwarded to local pilot baselines. Preserve identity, PKCE, exact callback, resource binding. No publication. No GES UI in this phase.
- Runtime refused required odd-worker gpt-6.1-luna (unknown model); pending authorization for available replacement. No source changes.

2026-12-13 “Si” — gpt-6.2-sol authorized for both implementation units.

T1 45/45 + isolated tsc. T2 107/107. T3 verified clean URL-only Codex CLI 0.177.3 via temporary HTTPS loopback, dynamic registration 201, code exchange 200, synthetic login once, refresh once by harness, stale token 401, tools 132 before and after, synthetic AGES ping 200.

Independent verification passed. CH09 46/46 including replay probe. Codex app-server 0.177.3, clean profile: shortened test expires_in=1s + simulated AGES clock advance; native refresh POST 200 without harness refresh, mcpServerStatus/list 132 tools oAuth, one login and one rotation. No live deployment. RDD CH09 disabled/unmanaged; CH15 high risk.
