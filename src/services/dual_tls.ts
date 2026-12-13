import { constants, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import type { RequestListener } from "node:http";
import { createServer } from "node:https";
import { BlockList, isIPv4 } from "node:net";
import { createSecureContext, type TLSSocket } from "node:tls";
import type { RequestHandler } from "express";

import { startTlsCertificateReload } from "./tls_reloader";

type Files = { certPath: string; keyPath: string };
type Socket = TLSSocket & { servername?: string | false };
type Config = {
  publicNames: ReadonlySet<string>;
  privateNames: ReadonlySet<string>;
  privateNetworks: BlockList;
  privateFiles: Files;
};
type Reload = Pick<Parameters<typeof startTlsCertificateReload>[1],
  "intervalMs" | "setInterval" | "clearInterval" | "onReload" | "onError">;

const configKeys = ["BROKER_TLS_PUBLIC_NAMES", "BROKER_TLS_PRIVATE_NAMES", "BROKER_TLS_PRIVATE_IPV4_CIDRS",
  "BROKER_TLS_PRIVATE_CERT_PATH", "BROKER_TLS_PRIVATE_KEY_PATH"] as const;
const acme = "/.well-known/acme-challenge/";
const clientIpAliases = new Set(["forwarded", "x-real-ip", "x-client-ip", "x-original-forwarded-for",
  "cf-connecting-ip", "true-client-ip", "x-envoy-external-address"]);

function isDnsName(name: string): boolean {
  return name.length <= 253 && !/^[0-9.]+$/.test(name) &&
    name.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

export function readDualTlsConfig(env: NodeJS.ProcessEnv): Config | undefined {
  if (configKeys.every(key => env[key] === undefined)) return undefined;
  const required = (key: typeof configKeys[number]): string => {
    const value = env[key]?.trim();
    if (!value) throw new Error(`${key} is required in dual TLS mode`);
    return value;
  };
  const names = (key: typeof configKeys[number]) =>
    new Set(required(key).toLowerCase().split(",").map(name => name.trim()));
  const publicNames = names("BROKER_TLS_PUBLIC_NAMES");
  const privateNames = names("BROKER_TLS_PRIVATE_NAMES");
  if ([...publicNames].some(name => !name.includes(".") || !isDnsName(name) || privateNames.has(name)) ||
      [...privateNames].some(name => !isDnsName(name) && !isIPv4(name))) {
    throw new Error("Configure disjoint, exact public DNS and private DNS/IPv4 TLS names");
  }
  const privateNetworks = new BlockList();
  for (const subnet of required("BROKER_TLS_PRIVATE_IPV4_CIDRS").split(",")) {
    const parts = subnet.trim().split("/");
    if (parts.length !== 2 || !isIPv4(parts[0]) || !/^(?:[1-9]|[12]\d|3[0-2])$/.test(parts[1])) {
      throw new Error("BROKER_TLS_PRIVATE_IPV4_CIDRS requires IPv4 CIDRs with nonzero prefixes");
    }
    privateNetworks.addSubnet(parts[0], Number(parts[1]), "ipv4");
  }
  return { publicNames, privateNames, privateNetworks, privateFiles: {
    certPath: required("BROKER_TLS_PRIVATE_CERT_PATH"),
    keyPath: required("BROKER_TLS_PRIVATE_KEY_PATH")
  } };
}

export function dualTlsIngress(config: Config): RequestHandler {
  return (req, res, next): void => {
    const socket = req.socket as Socket;
    const authority = req.headers.host?.toLowerCase();
    const host = authority && /^([a-z0-9.-]+)(?::([1-9]\d{0,4}))?$/.exec(authority);
    const uniqueHost = req.rawHeaders.filter((name, i) => i % 2 === 0 && name.toLowerCase() === "host").length === 1;
    if (!host || !uniqueHost || Number(host[2]) > 65535) {
      res.sendStatus(421);
      return;
    }
    const name = host[1];
    const isPublic = config.publicNames.has(name);
    const isPrivate = config.privateNames.has(name);
    if (socket.encrypted !== true) {
      if (isPublic && ["GET", "HEAD"].includes(req.method) && req.path.startsWith(acme)) next();
      else res.sendStatus(403);
      return;
    }
    const sni = socket.servername || "";
    if ((!isPublic && !isPrivate) || (sni ? sni.toLowerCase() !== name : !isPrivate)) {
      res.sendStatus(421);
      return;
    }

    const peer = socket.remoteAddress?.replace(/^::ffff:/i, "") ?? "";
    if (isPrivate && (!isIPv4(peer) || !config.privateNetworks.check(peer, "ipv4"))) {
      res.sendStatus(403);
      return;
    }
    if (isPrivate && req.path.startsWith(acme)) {
      res.sendStatus(404);
      return;
    }
    // Downstream consumers also inspect these headers independently of Express proxy trust.
    for (const field of Object.keys(req.headers)) {
      if (field.startsWith("x-forwarded-") || clientIpAliases.has(field)) delete req.headers[field];
    }
    if (peer) req.headers["x-forwarded-for"] = peer;
    req.headers["x-forwarded-host"] = authority;
    req.headers["x-forwarded-proto"] = "https";
    next();
  };
}

export function createDualTlsServer(config: Config, publicFiles: Files, listener: RequestListener, reload: Reload = {}) {
  const read = (files: Files) => ({ cert: readFileSync(files.certPath), key: readFileSync(files.keyPath) });
  const checkNames = (cert: Buffer, names: ReadonlySet<string>) => {
    const leaf = new X509Certificate(cert);
    for (const name of names) {
      const match = isIPv4(name) ? leaf.checkIP(name) : leaf.checkHost(name, { subject: "never" });
      if (!match) throw new Error("Certificate SAN does not cover all configured TLS names");
    }
  };

  const publicCredentials = read(publicFiles);
  const privateCredentials = read(config.privateFiles);
  checkNames(publicCredentials.cert, config.publicNames);
  checkNames(privateCredentials.cert, config.privateNames);
  // Resumed connections can lose SNI (TLS 1.2) or report the default private
  // certificate (TLS 1.3). Keep full handshakes for both contexts, including
  // hot reloads. Do not enable a stateful TLS session cache on this listener.
  const secureOptions = constants.SSL_OP_NO_TICKET;
  let publicContext = createSecureContext({ ...publicCredentials, secureOptions });
  const server = createServer({
    ...privateCredentials,
    secureOptions,
    SNICallback(name, callback) {
      const normalized = name.toLowerCase();
      if (config.publicNames.has(normalized)) callback(null, publicContext);
      else if (config.privateNames.has(normalized)) callback(null);
      else callback(new Error("Unrecognized TLS server name"));
    }
  }, listener);

  const stopPublic = startTlsCertificateReload({
    setSecureContext(next) {
      checkNames(next.cert, config.publicNames);
      publicContext = createSecureContext({ ...next, secureOptions });
    }
  }, { ...reload, ...publicFiles, initialCredentials: publicCredentials });
  const stopPrivate = startTlsCertificateReload({
    setSecureContext(next) {
      checkNames(next.cert, config.privateNames);
      server.setSecureContext({ ...next, secureOptions });
    }
  }, { ...reload, ...config.privateFiles, initialCredentials: privateCredentials });
  server.once("close", () => { stopPublic(); stopPrivate(); });
  return server;
}
