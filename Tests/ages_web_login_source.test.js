const test = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { agesWebServiceHeaders, createAgesWebHandler, isAgesWebCredentialEndpoint, readAgesWebReply, withoutAgesWebSession } = require("../src/auth/ages_web.ts");

const origin = "https://broker.example.test";
const userToken = (c) => "au1." + "a".repeat(64) + "." + c.repeat(64);
const refreshToken = (c) => "ar1." + "a".repeat(64) + "." + c.repeat(64);
const success = (c) => ({status: 200, body: JSON.stringify({
  login: "Autorizado", AGES_USER_TOKEN: userToken(c), AGES_REFRESH_TOKEN: refreshToken(c), expires_in: 900
})});

test("web transport requires its own service key and forwards only the operation credentials", () => {
  const key = "a".repeat(64);
  const login = {AGES_USER:"user", AGES_PASS:"synthetic", Cookie:"ignored", "x-ages-api-key":"ignored"};
  assert.throws(() => agesWebServiceHeaders("login", login, undefined), /service credentials unavailable/i);
  assert.throws(() => agesWebServiceHeaders("login", login, "bad key"), /service credentials unavailable/i);
  assert.deepEqual(agesWebServiceHeaders("login", login, key), {
    "X-AGES-Web-Service-Key": key, AGES_USER: "user", AGES_PASS: "synthetic"
  });
  assert.deepEqual(agesWebServiceHeaders("refresh", {...login, AGES_REFRESH_TOKEN:"fixture"}, key), {
    "X-AGES-Web-Service-Key": key, AGES_REFRESH_TOKEN: "fixture"
  });
});

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {server.closeAllConnections(); return new Promise(resolve => server.close(resolve));});
  return "http://127.0.0.1:" + server.address().port;
}

test("web login is isolated; only one request consumes a refresh for a browser session", async t => {
  let now = 1000;
  const calls = [];
  let release;
  const rotation = new Promise(resolve => { release = resolve; });
  const handler = createAgesWebHandler({
    expectedOrigin: req => req.headers["x-test-insecure"] ? undefined : origin,
    now: () => now,
    invoke: async (operation, headers) => {
      calls.push({operation, headers: {...headers}});
      if (operation === "login") return success("b");
      return rotation;
    }
  });
  const base = await listen(t, handler);
  const form = {origin, "content-type": "application/x-www-form-urlencoded"};
  const page = await fetch(base + "/");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("referrer-policy"), "same-origin");
  assert.equal((await fetch(base + "/client.js")).headers.get("referrer-policy"), "no-referrer");
  const nullOrigin = await fetch(base + "/login", {method: "POST", headers: {...form, origin: "null"},
    body: "usuario=example&contrasena=synthetic"});
  assert.equal(nullOrigin.status, 403);
  assert.equal(nullOrigin.headers.get("referrer-policy"), "no-referrer");
  const denied = await fetch(base + "/login", {method: "POST", headers: {...form, origin: "https://foreign.invalid"},
    body: "usuario=example&contrasena=synthetic"});
  assert.equal(denied.status, 403);
  assert.equal((await fetch(base + "/", {headers: {"x-test-insecure": "1"}})).status, 403);
  assert.equal(calls.length, 0);

  const login = await fetch(base + "/login", {
    method: "POST", headers: form, body: "usuario=example&contrasena=synthetic", redirect: "manual"
  });
  assert.equal(login.status, 303);
  assert.equal(login.headers.get("location"), "/ages-web/");
  assert.equal(login.headers.get("cache-control"), "no-store");
  const rawCookie = login.headers.get("set-cookie");
  assert.match(rawCookie, /^__Host-ages-web=[0-9a-f]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(rawCookie + await login.text(), /au1\.|ar1\.|synthetic/);
  const cookie = rawCookie.split(";",1)[0];
  assert.equal((await fetch(base + "/", {headers: {cookie}})).headers.get("referrer-policy"), "no-referrer");
  assert.deepEqual(calls[0], {operation: "login", headers: {AGES_USER:"example", AGES_PASS:"synthetic"}});
  assert.equal((await fetch(base + "/session", {headers: {cookie: "broker_session=fake"}})).status, 401);
  const post = (path) => fetch(base + path, {method: "POST", headers: {origin, cookie}});
  assert.equal((await post("/refresh")).status,200);
  assert.equal(calls.length, 1);
  now += 880000;
  const requests = [post("/refresh"), post("/refresh")];
  // Wait until at least one request has reached the fake AGES.
  while (calls.length < 2) await new Promise(r => setTimeout(r, 5));
  release(success("c"));
  for (const response of await Promise.all(requests)) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {expiresIn: 900});
  }
  assert.deepEqual(calls.slice(1), [{operation:"refresh", headers:{AGES_REFRESH_TOKEN:refreshToken("b")}}]);
  assert.equal((await post("/logout")).status, 204);
  assert.equal((await fetch(base + "/session",{headers:{cookie}})).status,401);
});

test("an ambiguous refresh failure is never replayed and generic routes recognize credential endpoints", async t => {
  let now = 0;
  let attempts = 0;
  const base = await listen(t, createAgesWebHandler({expectedOrigin: () => origin, now: () => now,
    invoke: async (op) => { if (op === "login") return success("e"); ++attempts; throw new Error("private upstream detail"); }
  }));
  const response = await fetch(base + "/login",{method:"POST", redirect:"manual",
    headers:{origin,"content-type":"application/x-www-form-urlencoded"},body:"usuario=a&contrasena=b"});
  const cookie = response.headers.get("set-cookie").split(";",1)[0];
  now += 901000;
  const refresh = () => fetch(base + "/refresh",{method:"POST",headers:{origin,cookie}});
  const error = await refresh();
  assert.equal(error.status, 503);
  assert.doesNotMatch(await error.text(), /private upstream detail|ar1\./);
  assert.equal((await refresh()).status,401);
  assert.equal(attempts,1);
  assert.equal(isAgesWebCredentialEndpoint("/~mini~/OLOGIN.RENOVAR_SESION.ages"),true);
  assert.equal(isAgesWebCredentialEndpoint("/ologin.autorizar.ages"),false);
  assert.equal(withoutAgesWebSession('__Host-ages-web=secret; ASP.NET_SessionId=slot'), 'ASP.NET_SessionId=slot');
  await assert.rejects(readAgesWebReply(new Response("x".repeat(8193))), /size/);
});
