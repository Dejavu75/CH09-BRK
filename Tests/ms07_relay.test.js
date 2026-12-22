const assert = require("node:assert/strict");
const http = require("node:http");
const { test } = require("node:test");
const { BROKER_BUILD_INFO } = require("../build/generated/build_info");

const broker = {
  mscode: "CH09-BRK", instance: "SITE", status: "OK",
  build: { version: BROKER_BUILD_INFO.version, builtAt: BROKER_BUILD_INFO.builtAt }
};

async function mockAges(context, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  context.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return "http://127.0.0.1:" + server.address().port + "/ages";
}

const env = {
  BROKER_MS07_RELAY_ENABLED: "true", BROKER_MS07_RELAY_URL: "https://ms07.example.test/healthmonitor/heartbeat/broker-relay",
  BROKER_MS07_RELAY_KEY: "a".repeat(43), MSCODE: "CH09-BRK", MSINSTANCE: "SITE",
  BROKER_MS07_RELAY_TIMEOUT_MS: "3000"
};

test("relay requires explicit opt-in, HTTPS and complete configuration", () => {
  const { readMs07RelayConfig } = require("../build/services/ms07_relay");
  assert.equal(readMs07RelayConfig({}), undefined);
  assert.equal(readMs07RelayConfig({ ...env, BROKER_MS07_RELAY_ENABLED: "false" }), undefined);
  assert.throws(() => readMs07RelayConfig({ ...env, BROKER_MS07_RELAY_URL: "http://ms07.example.test" }));
  assert.throws(() => readMs07RelayConfig({ ...env, BROKER_MS07_RELAY_KEY: "" }));
});

test("relay reports a live broker and the real private AGES response independently", async t => {
  const { readMs07RelayConfig, relayMs07Beat } = require("../build/services/ms07_relay");
  const ages = await mockAges(t, (req, res) => {
    assert.equal(req.url, "/ages/~mini~/beat.ages");
    assert.equal(req.headers["x-ages-api-key"], "private-ages-key");
    assert.equal(req.headers.authorization, undefined);
    res.end(JSON.stringify({ Version_AGES_MINI: "1.2.3", secret: "must-not-leave" }));
  });
  const send = async (url, request) => {
    assert.equal(url, env.BROKER_MS07_RELAY_URL);
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.Authorization, "Bearer " + env.BROKER_MS07_RELAY_KEY);
    assert.deepEqual(JSON.parse(request.body), {
      broker,
      ages: { status: "OK", miniVersion: "1.2.3" }
    });
    return new Response(null, { status: 204 });
  };
  await relayMs07Beat(readMs07RelayConfig(env), [ages], "private-ages-key", send);
});

test("a private AGES error, malformed response or timeout never masks broker liveness", async t => {
  const { readMs07RelayConfig, relayMs07Beat } = require("../build/services/ms07_relay");
  const unavailable = await mockAges(t, (_req, res) => res.writeHead(503).end());
  const malformed = await mockAges(t, (_req, res) => res.end("<html>not a beat</html>"));
  const stalled = await mockAges(t, () => {});
  let calls = 0;
  await relayMs07Beat(readMs07RelayConfig({ ...env, BROKER_MS07_RELAY_TIMEOUT_MS: "200" }), [unavailable, malformed, stalled], undefined, async (_url, request) => {
    calls++;
    const body = JSON.parse(request.body);
    assert.equal(body.broker.status, "OK");
    assert.deepEqual(body.broker, broker);
    assert.deepEqual(body.ages, { status: "down" });
    return new Response(null, { status: 204 });
  });
  assert.equal(calls, 1);
});

test("relay forwards only bounded build metadata, canonicalizing MS07 aliases", async t => {
  const { readMs07RelayConfig, relayMs07Beat } = require("../build/services/ms07_relay");
  const compiledAt = "2026-12-09T10:11:12Z";
  const ages = await mockAges(t, (_req, res) => res.end(JSON.stringify({
    security: 0,
    BUILD: {
      MINI: { VERSION: " 1.2.3 ", COMPILEDAT: compiledAt, secret: "private" },
      BIGBOY: { Version: 42, compiledat: "20261209101112", url: "private" },
      GLOBALS: compiledAt,
      GES: { version: "2.0", compiledAt, token: "private" },
      secret: { version: "must-not-leave" }
    },
    password: "must-not-leave"
  })));
  await relayMs07Beat(readMs07RelayConfig(env), [ages], undefined, async (_url, request) => {
    assert.deepEqual(JSON.parse(request.body), {
      broker,
      ages: {
        status: "OK", security: 0, miniVersion: "1.2.3", bigBoyVersion: "42",
        build: {
          mini: { version: "1.2.3", compiledAt },
          bigBoy: { version: "42", compiledAt: "20261209101112" },
          globals: { compiledAt },
          ges: { version: "2.0", compiledAt }
        }
      }
    });
    return new Response(null, { status: 204 });
  });
});

test("relay skips invalid, oversized and unknown build fields without forwarding upstream secrets", async t => {
  const { readMs07RelayConfig, relayMs07Beat } = require("../build/services/ms07_relay");
  const ages = await mockAges(t, (_req, res) => res.end(JSON.stringify({
    Version_AGES_MINI: "1.0", Version_AGES: "2.0",
    build: {
      mini: { version: "1.0", compiledAt: "2026-12-09T10:11:12Z\nprivate" },
      bigBoy: { version: "must not leave", compiledAt: "x".repeat(81) },
      globals: { compiledAt: "not a timestamp", secret: "private" },
      ges: { version: "x".repeat(81) },
      secret: "private"
    }
  })));
  await relayMs07Beat(readMs07RelayConfig(env), [ages], undefined, async (_url, request) => {
    assert.deepEqual(JSON.parse(request.body), {
      broker, ages: { status: "OK", miniVersion: "1.0", build: { mini: { version: "1.0" } } }
    });
    return new Response(null, { status: 204 });
  });
});

test("relay retains valid members independently but never attaches build to down AGES", async t => {
  const { readMs07RelayConfig, relayMs07Beat } = require("../build/services/ms07_relay");
  const compiledAt = "2026-12-09T10:11:12Z";
  for (const [upstream, expected] of [
    [{ build: { mini: { version: "1.0", compiledAt: "20260231010203" },
      bigBoy: { version: "2.0", compiledAt: "2026-02-29T10:11:12Z" }, globals: "20261209240000",
      ges: { compiledAt: "20240229010203" } } },
      { status: "OK", miniVersion: "1.0", bigBoyVersion: "2.0",
        build: { mini: { version: "1.0" }, bigBoy: { version: "2.0" }, ges: { compiledAt: "20240229010203" } } }],
    [{ build: { mini: { version: "1.0", compiledAt: "invalid" }, ges: { compiledAt } } },
      { status: "OK", miniVersion: "1.0", build: { mini: { version: "1.0" }, ges: { compiledAt } } }],
    [{ build: { globals: compiledAt, ges: { version: "1.0" } } }, { status: "down" }],
    [{ Version_AGES_MINI: "1.0", build: { mini: { version: "invalid version" }, ges: { compiledAt } } },
      { status: "down" }],
    [{ Version_AGES_MINI: "1.0", build: { ges: ["private"], globals: [] } },
      { status: "OK", miniVersion: "1.0" }],
    [{ Version_AGES_MINI: "1.0", build: [] }, { status: "OK", miniVersion: "1.0" }]
  ]) {
    const ages = await mockAges(t, (_req, res) => res.end(JSON.stringify(upstream)));
    await relayMs07Beat(readMs07RelayConfig(env), [ages], undefined, async (_url, request) => {
      assert.deepEqual(JSON.parse(request.body), { broker, ages: expected });
      return new Response(null, { status: 204 });
    });
  }
});

test("relay handles lowercase AGES builds and only numeric security levels", async t => {
  const { readMs07RelayConfig, relayMs07Beat } = require("../build/services/ms07_relay");
  const compiledat = "2026-12-22T13:41:44";
  for (const security of [1, 2, "0", 3, null]) {
    const ages = await mockAges(t, (_req, res) => res.end(JSON.stringify({
      security, build: { bigboy: { version: "1.0.654", compiledat }, mini: { version: "1.0.570" } }
    })));
    await relayMs07Beat(readMs07RelayConfig(env), [ages], undefined, async (_, request) => {
      const packet = JSON.parse(request.body);
      assert.equal(packet.ages.security, security === 1 || security === 2 ? security : undefined);
      assert.equal(packet.ages.build.bigBoy.compiledAt, compiledat);
      assert.equal(packet.ages.bigBoyVersion, "1.0.654");
      return new Response(null, { status: 204 });
    });
  }
});
