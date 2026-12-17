import express, { json, raw } from "express";
import { existsSync, readFileSync } from "fs";
import http from "http";
import https from "https";
import path from "path";
import type { TLSSocket } from "node:tls";
import { DoormanController, getFullCors, getServingConfig, registerService } from "se_configbase";

import { BrokerAuthService } from "./auth/auth_service";
import { verifyMs07BeatCentrally } from "./auth/central_beat";
import { createAuthHttp } from "./auth/http";
import { openOAuthState } from "./auth/oauth_state";
import { createAgesWebHandler } from "./auth/ages_web";
import { createAgesOAuthHandler, readAgesOAuthConfig } from "./auth/ages_oauth";
import { loadServiceKey } from "./auth/service_key";
import { trustedProxyAddresses } from "./auth/trusted_proxy";
import { createMcpIngress } from "./routes/ch15_ingress";
import { BrokerRouter } from "./routes/rou_broker";
import { agesConnectionPool, resolveBackendConfiguration } from "./services/ages_pool";
import { configureHeartbeatExtraData } from "./services/heartbeat_metadata";
import { readMs07RelayConfig, startMs07Relay } from "./services/ms07_relay";
import { startTlsCertificateReload } from "./services/tls_reloader";
import { createDualTlsServer, dualTlsIngress, readDualTlsConfig } from "./services/dual_tls";
import { error, isConfigEnabled, log, warn } from "./utils/logger";

configureHeartbeatExtraData();

const doorMan = DoormanController.getInstance();
const app = express();
const certbotWebroot = process.env.CERTBOT_WEBROOT ?? "/app/certbot-www";
const certificateRoot = process.env.CERT_PATH_CONTAINER ?? "/app/certificados";
const configuredRequestBodyLimit = process.env.REQUEST_BODY_LIMIT?.trim();
const requestBodyLimit = configuredRequestBodyLimit && /^[1-9]\d*(?:b|kb|mb|gb)$/i.test(configuredRequestBodyLimit) ? configuredRequestBodyLimit : "100mb";

const dualTls = readDualTlsConfig(process.env);
app.set("trust proxy", dualTls ? false : trustedProxyAddresses(process.env.BROKER_TRUSTED_PROXY_IPS));
if (dualTls) app.use(dualTlsIngress(dualTls));
app.use(
  "/.well-known/acme-challenge",
  express.static(`${certbotWebroot}/.well-known/acme-challenge`, {
    dotfiles: "allow",
    fallthrough: false
  })
);
const sslConfig = getSslConfig();
const authDatabaseFile = requiredEnvironment("BROKER_AUTH_DB_PATH");
const auth = new BrokerAuthService({
  publicOrigin: dualTls ? undefined : process.env.BROKER_PUBLIC_ORIGIN?.trim() || undefined,
  certificatePem: !dualTls && sslConfig.ready ? readFileSync(sslConfig.certPath) : undefined,
  databaseFile: authDatabaseFile
});
const serviceKey = loadServiceKey(process.env.BROKER_SERVICE_API_KEY, authDatabaseFile);
const authHttp = createAuthHttp(auth, serviceKey, undefined, verifyMs07BeatCentrally,
  dualTls ? req => (req.socket as TLSSocket).getX509Certificate() : undefined);
app.use("/auth", authHttp.routes);
const agesOAuthConfig = readAgesOAuthConfig(process.env);
if (process.env.ENABLE_CH15_MCP === "true" && !agesOAuthConfig) {
  throw new Error("CH15 ingress requires AGES OAuth");
}
if (agesOAuthConfig && process.env.BROKER_AGES_WEB_LOGIN_ENABLED !== "true") {
  throw new Error("AGES OAuth requires the AGES web login pilot");
}
if (process.env.BROKER_AGES_WEB_LOGIN_ENABLED === "true") {
  const expectedOrigin = (request: http.IncomingMessage) => {
      const req = request as express.Request;
      if (!req.secure || !req.headers.host || !/^[a-z\d.:[\]-]+$/i.test(req.headers.host)) return;
      const certificate = dualTls ? (req.socket as TLSSocket).getX509Certificate() : undefined;
      const origin = auth.expectedOrigin(req.headers.host, true, certificate);
      try {
        if (origin && new URL("https://" + req.headers.host).origin === origin) return origin;
      } catch { /* Malformed authorities are not trusted. */ }
    };
  let oauth: ReturnType<typeof createAgesOAuthHandler> | undefined;
  const state = agesOAuthConfig ? openOAuthState(authDatabaseFile, agesOAuthConfig) : undefined;
  const agesWeb = createAgesWebHandler({
    state,
    expectedOrigin,
    oauthReturn: id => oauth?.isPending(id) ?? false,
    clientKey: (request) => (request as express.Request).ip ?? request.socket.remoteAddress ?? "unknown",
    invoke: (operation, headers) => agesConnectionPool.callAgesWebCredential(operation, headers)
  });
  if (agesOAuthConfig) {
    oauth = createAgesOAuthHandler({state,config:agesOAuthConfig,expectedOrigin,
      sessionId:agesWeb.oauthSessionId,access:agesWeb.oauthAccess});
    const ingress = createMcpIngress(process.env, agesOAuthConfig, expectedOrigin, oauth.acceptsBearer);
    if (ingress) app.use(ingress);
    app.use((req,res,next) => {
      if (req.path === "/.well-known/oauth-authorization-server" || req.path.startsWith("/oauth/") ||
          req.path === "/ages-web/oauth/context") {void oauth!(req,res); return;}
      next();
    });
  }
  app.use("/ages-web", agesWeb);
}
app.use(authHttp.gate);
app.use(["/foreign/broker/ages", "/ages"], raw({ type: () => true, limit: requestBodyLimit }));
app.use(json({ limit: requestBodyLimit }));
app.disable("x-powered-by");
app.use(getFullCors());

app.use("/foreign/broker", BrokerRouter);
app.use("/ages", BrokerRouter);

app.use(doorMan.getSession.bind(doorMan));

app.get("/foreign", (_req, res) => {
  res.send("Hello from CH09-BRK - Broker !!!");
});

app.get("/", (_req, res) => {
  res.send("Hello from CH09-BRK !!!");
});

app.use((req, res) => {
  if (!isConfigEnabled("HIDE_404")) {
    error(`404 | m=${req.method.padEnd(4)} | u=${req.originalUrl}`);
  }
  res.status(404).send(`<h1>La direccion ${req.originalUrl} no fue encontrada</h1>`);
});

const config = getServingConfig();
const httpServer = http.createServer(app);

httpServer.listen(config.port, () => {
  log(`CH09-BRK HTTP Server running on port ${config.port}`);
  if (process.env.BROKER_MS07_RELAY_ENABLED === "true") {
    try {
      const relay = readMs07RelayConfig(process.env)!;
      const origins = resolveBackendConfiguration(process.env).backends.map(backend => backend.baseUrl);
      httpServer.once("close", startMs07Relay(relay, origins, process.env.AGES_API_KEY, warn));
    } catch {
      warn("Invalid MS07 heartbeat relay configuration; no registration or relay will be sent");
    }
  } else {
    void registerService();
  }
  void agesConnectionPool.warmUp().then((summary) => {
    log(`AGES pool warmup finished: ${summary.ready}/${summary.size} ready`);
    agesConnectionPool.startPingMonitor();
  });
});

if (dualTls) {
  if (sslConfig.ready && existsSync(dualTls.privateFiles.certPath) && existsSync(dualTls.privateFiles.keyPath)) {
    const server = createDualTlsServer(dualTls, sslConfig, app, { onReload: log, onError: warn });
    server.listen(sslConfig.port, () => log(`CH09-BRK dual HTTPS server running on port ${sslConfig.port}`));
  } else {
    log("CH09-BRK dual HTTPS server not started: both certificate pairs and a valid HTTPS port are required");
  }
} else if (sslConfig.ready) {
  const tlsCredentials = {
    cert: readFileSync(sslConfig.certPath),
    key: readFileSync(sslConfig.keyPath)
  };
  const httpsServer = https.createServer(
    tlsCredentials,
    app
  );
  const stopTlsReload = startTlsCertificateReload(httpsServer, {
    certPath: sslConfig.certPath,
    keyPath: sslConfig.keyPath,
    initialCredentials: tlsCredentials,
    onReload: log,
    onError: warn
  });
  httpsServer.once("close", stopTlsReload);

  httpsServer.listen(sslConfig.port, () => {
    log(`CH09-BRK HTTPS Server running on port ${sslConfig.port} | cert=${sslConfig.certPath}`);
  });
} else {
  log(`CH09-BRK HTTPS Server not started: ${sslConfig.reason} | ${formatSslConfigLog(sslConfig)}`);
}

type SslConfig = {
  certExists: boolean;
  certPath: string;
  domain: string;
  keyExists: boolean;
  keyPath: string;
  port: number;
  ready: boolean;
  reason: string;
};

function getSslConfig(): SslConfig {
  const domain = process.env.SSL_CERT_DOMAIN ?? process.env.CERTBOT_DOMAIN;
  const certPath = process.env.SSL_CERT_PATH ?? (domain ? path.join(certificateRoot, "live", domain, "fullchain.pem") : "");
  const keyPath = process.env.SSL_KEY_PATH ?? (domain ? path.join(certificateRoot, "live", domain, "privkey.pem") : "");
  const port = Number.parseInt(process.env.PORT_SSL ?? "44048", 10);
  const certExists = certPath ? existsSync(certPath) : false;
  const keyExists = keyPath ? existsSync(keyPath) : false;

  if (!domain && (!process.env.SSL_CERT_PATH || !process.env.SSL_KEY_PATH)) {
    return {
      certExists,
      certPath,
      domain: domain ?? "",
      keyExists,
      keyPath,
      port,
      ready: false,
      reason: "domain and explicit SSL paths missing"
    };
  }

  if (!Number.isInteger(port) || port < 1) {
    error(`Invalid PORT_SSL="${process.env.PORT_SSL}". HTTPS server not started.`);
    return {
      certExists,
      certPath,
      domain: domain ?? "",
      keyExists,
      keyPath,
      port,
      ready: false,
      reason: "invalid PORT_SSL"
    };
  }

  if (!certExists || !keyExists) {
    return {
      certExists,
      certPath,
      domain: domain ?? "",
      keyExists,
      keyPath,
      port,
      ready: false,
      reason: "certificate not found"
    };
  }

  return {
    certExists,
    certPath,
    domain: domain ?? "",
    keyExists,
    keyPath,
    port,
    ready: true,
    reason: "ready"
  };
}

function formatSslConfigLog(config: SslConfig): string {
  return [
    `domain=${config.domain || "(empty)"}`,
    `port=${Number.isNaN(config.port) ? "NaN" : config.port}`,
    `cert=${config.certPath || "(empty)"}`,
    `certExists=${config.certExists}`,
    `key=${config.keyPath || "(empty)"}`,
    `keyExists=${config.keyExists}`,
    `certRoot=${certificateRoot}`,
    `certbotWebroot=${certbotWebroot}`,
    `SSL_CERT_DOMAIN=${process.env.SSL_CERT_DOMAIN ?? "(unset)"}`,
    `CERTBOT_DOMAIN=${process.env.CERTBOT_DOMAIN ?? "(unset)"}`,
    `SSL_CERT_PATH=${process.env.SSL_CERT_PATH ?? "(unset)"}`,
    `SSL_KEY_PATH=${process.env.SSL_KEY_PATH ?? "(unset)"}`
  ].join(" | ");
}

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}
