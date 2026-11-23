const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { X509Certificate } = require("node:crypto");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const express = require("express");
const { createDualTlsServer, dualTlsIngress, readDualTlsConfig } = require("../build/services/dual_tls");

const publicHost = "ingenieros.example.test";
const privateHost = "ges01";
const ip = "127.0.0.1";

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), "ch09-dual-tls-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  function pair(label, san) {
    const certPath = join(folder, label + ".crt");
    const keyPath = join(folder, label + ".key");
    execFileSync("openssl", ["req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "2",
      "-subj", "/CN=" + label, "-addext", "subjectAltName=" + san, "-keyout", keyPath, "-out", certPath],
    { stdio: "ignore" });
    return { certPath, keyPath };
  }
  const publicPair = pair("public-initial", "DNS:" + publicHost);
  const privatePair = pair("private-initial", "DNS:" + privateHost + ",IP:" + ip);
  const config = networks => readDualTlsConfig({
    BROKER_TLS_PUBLIC_NAMES: publicHost,
    BROKER_TLS_PRIVATE_NAMES: privateHost + "," + ip,
    BROKER_TLS_PRIVATE_IPV4_CIDRS: networks ?? "127.0.0.0/8",
    BROKER_TLS_PRIVATE_CERT_PATH: privatePair.certPath,
    BROKER_TLS_PRIVATE_KEY_PATH: privatePair.keyPath
  });
  return { pair, publicPair, privatePair, config };
}

async function listen(t, server) {
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  await new Promise(resolve => server.listen(0, ip, resolve));
  return server.address().port;
}

function call(port, name, ca, options = {}) {
  return new Promise((resolve, reject) => {
    const encrypted = options.http !== true;
    const client = encrypted ? https : http;
    const host = options.host ?? name;
    const request = client.get({
      hostname: ip, port, path: options.path ?? "/ages/ologin.autorizar.ages",
      headers: { Host: host, "X-Forwarded-For": "198.51.100.9", Forwarded: "for=198.51.100.9" },
      ...(encrypted ? { ca, servername: name === ip ? "" : name, agent: false,
        checkServerIdentity: (_ignored, leaf) => require("node:tls").checkServerIdentity(name, leaf) } : {})
    }, res => {
      const fingerprint = encrypted ? res.socket.getPeerX509Certificate()?.fingerprint256 : undefined;
      let body = "";
      res.setEncoding("utf8").on("data", chunk => { body += chunk; })
        .on("end", () => resolve({ status: res.statusCode, fingerprint, body }));
    });
    request.on("error", reject);
    request.setTimeout(4000, () => request.destroy(new Error("TLS fixture timed out")));
  });
}

function application(config) {
  const app = express();
  app.use(dualTlsIngress(config));
  app.get("/.well-known/acme-challenge/test-token", (_req, res) => res.send("proof"));
  app.use((req, res) => res.json({ source: req.headers["x-forwarded-for"], forwarded: req.headers.forwarded }));
  return app;
}

const cert = pair => readFileSync(pair.certPath);
const leaf = pair => new X509Certificate(cert(pair)).fingerprint256;

test("native HTTPS selects public DNS or private DNS/IP, and binds HTTP Host to TLS", async t => {
  const { publicPair, privatePair, config } = fixture(t);
  const policy = config();
  const app = application(policy);
  const httpsPort = await listen(t, createDualTlsServer(policy, publicPair, app));
  const httpPort = await listen(t, http.createServer(app));
  for (const [host, pair] of [[publicHost, publicPair], [privateHost, privatePair], [ip, privatePair]]) {
    const reply = await call(httpsPort, host, cert(pair));
    assert.equal(reply.status, 200);
    assert.equal(reply.fingerprint, leaf(pair));
    assert.deepEqual(JSON.parse(reply.body), { source: ip });
  }
  await assert.rejects(call(httpsPort, "unknown.example.test", [cert(publicPair), cert(privatePair)]));
  assert.equal((await call(httpsPort, publicHost, cert(publicPair), { host: privateHost })).status, 421);
  assert.equal((await call(httpsPort, ip, cert(privatePair), { host: publicHost })).status, 421);
  assert.equal((await call(httpPort, publicHost, undefined, { http: true })).status, 403);
  const challenge = { http: true, path: "/.well-known/acme-challenge/test-token" };
  assert.equal((await call(httpPort, publicHost, undefined, challenge)).body, "proof");
  assert.equal((await call(httpPort, privateHost, undefined, challenge)).status, 403);
  const restricted = config("192.0.2.0/24");
  const restrictedPort = await listen(t, createDualTlsServer(restricted, publicPair, application(restricted)));
  assert.equal((await call(restrictedPort, privateHost, cert(privatePair))).status, 403);
  assert.equal((await call(restrictedPort, publicHost, cert(publicPair))).status, 200);
});

test("public and private pairs reload independently and keep the last valid context", async t => {
  const { pair, publicPair, privatePair, config } = fixture(t);
  const a = pair("public-next", "DNS:" + publicHost);
  const b = pair("private-next", "DNS:" + privateHost + ",IP:" + ip);
  const toTrust = [publicPair, privatePair, a, b].map(cert);
  const before = [leaf(publicPair), leaf(privatePair)];
  const callbacks = new Set();
  const policy = config();
  const server = createDualTlsServer(policy, publicPair, application(policy), {
    setInterval(callback) { callbacks.add(callback); return { callback }; },
    clearInterval(timer) { callbacks.delete(timer.callback); }
  });
  const port = await listen(t, server);
  const tick = () => { for (const run of callbacks) run(); };
  writeFileSync(publicPair.certPath, cert(a));
  tick();
  assert.equal((await call(port, publicHost, toTrust)).fingerprint, before[0]);
  assert.equal((await call(port, ip, toTrust)).fingerprint, before[1]);
  writeFileSync(publicPair.keyPath, readFileSync(a.keyPath));
  tick();
  assert.equal((await call(port, publicHost, toTrust)).fingerprint, leaf(a));
  assert.equal((await call(port, ip, toTrust)).fingerprint, before[1]);
  writeFileSync(privatePair.certPath, cert(b));
  writeFileSync(privatePair.keyPath, readFileSync(b.keyPath));
  tick();
  assert.equal((await call(port, privateHost, toTrust)).fingerprint, leaf(b));
  assert.equal((await call(port, publicHost, toTrust)).fingerprint, leaf(a));
  writeFileSync(privatePair.certPath, cert(a));
  writeFileSync(privatePair.keyPath, readFileSync(a.keyPath));
  tick();
  assert.equal((await call(port, ip, toTrust)).fingerprint, leaf(b));
});

test("dual TLS is opt-in and rejects incomplete configuration", () => {
  assert.equal(readDualTlsConfig({}), undefined);
  assert.throws(() => readDualTlsConfig({ BROKER_TLS_PUBLIC_NAMES: publicHost }));
});

test("browser login recognizes the certificate of each actual TLS connection", async t => {
  const { publicPair, privatePair, config } = fixture(t);
  const { BrokerAuthService } = require("../build/auth/auth_service");
  const { createAuthHttp } = require("../build/auth/http");
  const folder = mkdtempSync(join(tmpdir(), "ch09-dual-auth-"));
  const auth = new BrokerAuthService({ databaseFile: join(folder, "auth.sqlite") });
  t.after(() => { auth.close(); rmSync(folder, { recursive: true, force: true }); });
  const policy = config();
  const app = express();
  app.use(dualTlsIngress(policy));
  app.use("/auth", createAuthHttp(auth, "synthetic-dual-tls-service-key-12345", undefined, undefined,
    req => req.socket.getX509Certificate()).routes);
  const port = await listen(t, createDualTlsServer(policy, publicPair, app));
  for (const [host, pair] of [[publicHost, publicPair], [privateHost, privatePair], [ip, privatePair]]) {
    const reply = await call(port, host, cert(pair), { path: "/auth/login", host: host + ":" + port });
    assert.equal(reply.status, 200);
    assert.match(reply.body, /Broker login/);
  }
});
