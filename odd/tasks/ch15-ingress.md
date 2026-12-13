# CH15 ingress via CH09
Branch feat/ch15-ingress from 932847d. Local only, ask-on-risk, estimate 340 lines.
Runner: node --test Tests/ch15_ingress_source.test.js Tests/ages_oauth_source.test.js; isolated tsc; HTTPS checks.
## Specs
- S1 “Que el broker sea la puerta de entrada del MCP.” “ok hacelo” — HTTPS /mcp and resource discovery through CH09 to private CH15. ENABLE_CH15_MCP=false by default, CH15_MCP_URL=http://ch15-amg:41045.
- S2 “Pero queda el broker atrás del MCP o no?” Keep AGES requests and OAuth on CH09, preserve permissions and isolate failures.
## Tasks
- T1 S1-S2 inline: one coupled proxy change, tests, docs. Risk 2,3. Done 8bffbce.
- T2 S1-S2 inline: local deployment and client endpoint migration. Risk 5. Done locally (runtime overlays, no repository deployment files).
## Log
- L1 “Que el broker sea la puerta de entrada del MCP. ¿Lo ves factible? ¿Lo ves simple? ¿O crearía alguna complicación?” → “ok hacelo”
- Existing local issuer https://ingenieros.deyzone.com.ar:44048, scope ages:tables:crud. Preserve scope. No publication or real writes.
- T1 RED missing ingress and bearer validator; GREEN 45/45 and isolated TypeScript build. Independent review 32 focused + 5 negative probes, 27 baseline unchanged. RDD disabled/unmanaged. 260 lines. Synthetic CH09 + CH15 87 tools before/after refresh; old token 401, stopped CH15 502 and OAuth discovery 200.
- T2 local images ch09-brk:ingress-8bffbce and ch15-amg:ingress-203ed3c; runtime/ingress-{broker,mcp}.yaml last compose overrides, ch09-ch15-local internal network, two peers, no CH15 port. Roll back by omitting both overlays and restoring the previous client URL. Reauthorize after restart.
- Changed only ch15-amg URL in local Codex. Exact callback changed with resource (400); updated redirect allowlist to the new exact client callback (200). Both resource metadata URLs and issuer 200, private TLS 200, anonymous MCP 401, AGES ping 503 during startup then 401. No live user grant or live refresh tested. No push.
