const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { BrokerRouter } = require("../build/routes/rou_broker");

async function serve(app, t) {
  const server = app.listen(0, "127.0.0.1");
  await require("node:events").once(server, "listening");
  t.after(() => server.close());
  return "http://127.0.0.1:" + server.address().port;
}

test("MCP history links, reads CH15 privately and escapes request details", async t => {
  const upstream = express();
  const calls = [];
  upstream.get("/internal/mcp/audit", (req, res) => {
    calls.push([req.originalUrl, req.headers.authorization, req.headers.cookie]);
    res.json({ rows: [{id: 8, user:"Ana", method:"tools/call", tool:"ventas", params:{id:42},
      result:"<script>bad()</script>", status:"ok", durationMs:12, requestId:"req-8",
      timestamp:"2026-12-23T12:00:00Z"}], nextCursor:8 });
  });
  process.env.CH15_MCP_URL = await serve(upstream, t);
  process.env.MCP_AUDIT_TOKEN = "synthetic-secret";
  const app = express();
  app.use("/ages", BrokerRouter);
  const base = await serve(app,t);
  const pool = await (await fetch(base + "/ages/pool/show")).text();
  assert.match(pool, /href="\/ages\/pool\/timings\/show">Timings/);
  assert.match(pool, /href="\/ages\/pool\/mcp\/show">MCP/);
  const url = base + "/ages/pool/mcp/show";
  const response = await fetch(url + "?cursor=10", {headers:{cookie:"session=private"}});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const html = await response.text();
  for (const fragment of ["Ana","ventas","tools/call","42","&lt;script&gt;","req-8","?cursor=8","12 ms"]) {
    assert.ok(html.includes(fragment), fragment);
  }
  assert.doesNotMatch(html, /synthetic-secret|<script>/);
  assert.equal((await fetch(url + "?cursor=-1")).status, 400);
  delete process.env.MCP_AUDIT_TOKEN;
  assert.equal((await fetch(url)).status, 503);
  assert.deepEqual(calls, [["/internal/mcp/audit?limit=50&cursor=10","Bearer synthetic-secret",undefined]]);
});
