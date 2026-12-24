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
  assert.deepEqual(calls, [["/internal/mcp/audit?limit=50&cursor=10&includeInternal=0","Bearer synthetic-secret",undefined]]);
});

test("MCP internal filter restarts pagination and keeps logins visible", async t => {
  const upstream = express();
  const calls = [];
  upstream.get("/internal/mcp/audit", (req,res) => {
    calls.push(req.originalUrl);
    res.json({rows:[{method:"login/ages",user:"42"},{method:"login/oauth"}],nextCursor:7});
  });
  process.env.CH15_MCP_URL = await serve(upstream,t);
  process.env.MCP_AUDIT_TOKEN = "test-only";
  t.after(() => {delete process.env.CH15_MCP_URL; delete process.env.MCP_AUDIT_TOKEN;});
  const app = express();
  app.use("/ages",BrokerRouter);
  const url = await serve(app,t) + "/ages/pool/mcp/show";
  const page = async query => (await fetch(url + query)).text();
  const filtered = await page("?cursor=10");
  assert.match(filtered,/href="\?includeInternal=1">Mostrar llamadas internas/);
  assert.match(filtered,/login\/ages/);
  assert.match(filtered,/login\/oauth/);
  const all = await page("?includeInternal=1");
  assert.match(all,/href="\?">Ocultar llamadas internas/);
  assert.match(all,/href="\?includeInternal=1">Actualizar/);
  assert.match(all,/href="\?cursor=7&amp;includeInternal=1"/);
  assert.match(await page("?cursor=7&includeInternal=1"),/href="\?includeInternal=1">Ir al inicio/);
  assert.equal((await fetch(url+"?includeInternal=1&includeInternal=0")).status,400);
  assert.deepEqual(calls,["?limit=50&cursor=10&includeInternal=0","?limit=50&includeInternal=1","?limit=50&cursor=7&includeInternal=1"].map(q=>"/internal/mcp/audit"+q));
});

test("MCP filters validate before fetch, escape input and retain criteria on navigation", async t => {
  const upstream = express(), calls = [];
  upstream.get("/internal/mcp/audit", (req,res) => {
    calls.push({...req.query});
    res.json({rows:[],nextCursor:17});
  });
  process.env.CH15_MCP_URL = await serve(upstream,t);
  process.env.MCP_AUDIT_TOKEN = "test-secret";
  t.after(() => {delete process.env.CH15_MCP_URL; delete process.env.MCP_AUDIT_TOKEN;});
  const app = express();
  app.use("/ages", BrokerRouter);
  const url = await serve(app,t) + "/ages/pool/mcp/show";
  const filters = {from:"2026-12-20T10:00",to:"2026-12-20T11:00:30",type:"tool",
    text:'A"&<',status:"error",minTotalMs:"0"};
  const response = await fetch(url+"?cursor=20&"+new URLSearchParams(filters));
  const html = await response.text();
  assert.deepEqual(calls,[{limit:"50",cursor:"20",includeInternal:"0",...filters,from:"2026-12-20T10:00:00.000Z",to:"2026-12-20T11:00:30.000Z"}]);
  assert.match(html,/value="A&quot;&amp;&lt;"/);
  assert.match(html,/<form[^>]*method="get"/);
  assert.doesNotMatch(html,/name="cursor"/);
  for (const [label,extra] of [["Ir al inicio",{}],["Más antiguos",{cursor:"17"}],["Mostrar llamadas internas",{includeInternal:"1"}]]) {
    const link = html.match(new RegExp('href="([^"]+)">'+label))[1];
    assert.deepEqual(Object.fromEntries(new URL(link.replaceAll("&amp;","&"),url).searchParams),{...filters,...extra});
  }
  for (const q of ["text=a&text=b","from=2026-02-30T12:00","from=2026-01-02T00:00&to=2026-01-01T00:00","type=no","status=no","minTotalMs=-1","minTotalMs=1.2"])
    assert.equal((await fetch(url+"?"+q)).status,400,q);
  assert.equal(calls.length,1);
});
