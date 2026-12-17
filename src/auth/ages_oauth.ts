import type {OAuthState} from "./oauth_state";
import {createHash, randomBytes, timingSafeEqual} from "node:crypto";
import type {IncomingMessage, ServerResponse} from "node:http";

export type AgesOAuthConfig = {issuer: string; resource: string; clientId?: string; redirectUri?: string; peerKey: string; scope?: string; allowTestVehicleWrites?: boolean; allowTestCustomerCategoryWrites?: boolean; allowTestArticleFixtures?: boolean; allowTestCustomerReferences?: boolean; allowTestCostCenterFixtures?: boolean; allowTestFreightCarriers?: boolean; allowTestIsolatedFixtures?: boolean};
type Options = {
  state?: OAuthState;
  config: AgesOAuthConfig;
  expectedOrigin: (req: IncomingMessage) => string | undefined;
  sessionId: (req: IncomingMessage, origin: string) => string | undefined;
  access: (sessionId: string, origin: string) => Promise<string | undefined>;
  now?: () => number;
};
type ClientBinding = Readonly<{id: string; redirectUri: string}>;
export type RegisteredClient = {binding: ClientBinding; expires: number; authorized?: boolean};
type Pending = {client: ClientBinding; challenge: string; state: string; expires: number; session?: string; csrf?: string};
type Code = {client: ClientBinding; session: string; challenge: string; expires: number};
export type Grant = {client: ClientBinding; session: string; expires: number; accessHash: string; refreshHash: string; accessExpires: number; revoked?: boolean};
type RateWindow = {count: number; expires: number};
const AGES_ACCESS_SCOPE = "ages:access";
const ORDERS_SCOPE = "ages:orders:read";
const ARTICLES_SCOPE = "ages:articles:read";
const REPORTS_SCOPE = "ages:reports:read";
const ACCOUNT_SCOPE = "ages:public:accounts";
const PUBLIC_SCOPE = "ages:public:operate";
const TABLE_CRUD_SCOPE = "ages:tables:crud";
const TABLES_SCOPE = "ages:tables:read";
const VEHICLE_TEST_SCOPE = "ages:vehicle-types:test-crud";
const CUSTOMER_CATEGORY_TEST_SCOPE = "ages:customer-categories:test-crud";
const ARTICLE_FIXTURE_TEST_SCOPE = "ages:article-fixtures:test-crud";
const CUSTOMER_REFERENCE_TEST_SCOPE = "ages:customer-reference:test-crud";
const COST_CENTER_TEST_SCOPE = "ages:cost-centers:test-crud";
const FREIGHT_CARRIER_TEST_SCOPE = "ages:freight-carriers:test-crud";
const ISOLATED_FIXTURE_TEST_SCOPE = "ages:isolated-fixtures:test-crud";
const CAP = 1024;
const ACCESS_MS = 300_000;
const GRANT_MS = 7 * 86400_000;
const REGISTER_MS = 10 * 60_000;
const REGISTER_MAX_PENDING = 192;
const REGISTER_JSON_LIMIT = 8192;
const GRANT_TYPES = ["authorization_code","refresh_token"];
const opaque = () => randomBytes(32).toString("hex");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const validOpaque = (value: string) => /^[a-f0-9]{64}$/.test(value);
const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const loopback = (url: URL) => ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);

// Visual reference: ecosystem/docs/web-login-style.md.
const MCP_PAGE_STYLE = `body.login-document { margin: 0; min-width: 320px; min-height: 100vh; }

.login-page {
  box-sizing: border-box;
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 24px;
  color: #e5e7eb;
  background: radial-gradient(circle at 18% 18%, rgb(14 116 144 / 34%), transparent 34%),
    linear-gradient(135deg, #020617, #111827 62%, #0f172a);
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-synthesis: none;
  text-rendering: optimizeLegibility;
}

.login-page * { box-sizing: border-box; }
.login-page .login-panel {
  width: min(440px, 100%);
  padding: clamp(24px, 6vw, 36px);
  border: 1px solid #334155;
  border-radius: 12px;
  background: rgb(17 24 39 / 96%);
  box-shadow: 0 28px 70px rgb(2 6 23 / 68%);
}

.login-page .brand-row { display: flex; align-items: center; gap: 12px; }
.login-page .brand-icon {
  display: grid;
  place-items: center;
  width: 42px;
  height: 42px;
  flex: none;
  border-radius: 10px;
  background: #164e63;
  color: #cffafe;
  font-weight: 750;
}
.login-page h1 { margin: 0; font-size: clamp(1.7rem, 4vw, 2.35rem); line-height: 1.08; }
.login-page .login-form { display: grid; gap: 16px; margin-top: 24px; }
.login-page .login-form label {
  display: grid;
  gap: 7px;
  color: #cbd5e1;
  font-size: .83rem;
  font-weight: 720;
}
.login-page input, .login-page button { font: inherit; }
.login-page input {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid #475569;
  border-radius: 8px;
  outline: none;
  color: #f8fafc;
  background: #1e293b;
}
.login-page input:focus, .login-page button:focus-visible {
  outline: 3px solid rgb(34 211 238 / 42%);
  outline-offset: 2px;
}
.login-page .primary-button {
  display: inline-flex;
  min-height: 42px;
  align-items: center;
  justify-content: center;
  border: 1px solid #475569;
  border-radius: 8px;
  padding: 9px 15px;
  color: #f8fafc;
  background: #155e75;
  font-weight: 750;
  cursor: pointer;
}
.login-page .primary-button:hover { background: #0e7490; }
.login-page .primary-button:disabled { cursor: progress; opacity: .62; }
.login-page .consent-title { margin: 0; font-size: 1.12rem; }
.login-page .consent-copy { margin: 0; color: #cbd5e1; line-height: 1.45; }
.login-page .consent-copy code { overflow-wrap: anywhere; }
.login-page .secondary-button { background: #1e293b; }
.login-page .secondary-button:hover { background: #334155; }`;
const MCP_STYLE_POLICY = "style-src 'sha256-" + createHash("sha256").update(MCP_PAGE_STYLE).digest("base64") + "'";
const MCP_SCOPE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  [ORDERS_SCOPE]: "consultar pedidos",
  [ARTICLES_SCOPE]: "consultar artículos",
  [REPORTS_SCOPE]: "consultar informes",
  [ACCOUNT_SCOPE]: "consultar datos e informes, realizar operaciones comerciales, modificar inventario, importar comprobantes y gastos, crear, modificar o eliminar registros, modificar o eliminar cuentas de usuario, crear cuentas de usuario y reemplazar sus claves con los permisos de tu usuario de AGES",
  [PUBLIC_SCOPE]: "consultar datos e informes, realizar operaciones comerciales, modificar inventario, importar comprobantes y gastos, crear, modificar o eliminar registros y modificar o eliminar cuentas de usuario con los permisos de tu usuario de AGES",
  [TABLE_CRUD_SCOPE]: "consultar, crear, modificar y eliminar registros de tablas con los permisos de tu usuario de AGES",
  [TABLES_SCOPE]: "consultar tablas",
  [VEHICLE_TEST_SCOPE]: "crear, consultar, actualizar y eliminar un tipo de vehículo descartable en el entorno de pruebas",
  [CUSTOMER_CATEGORY_TEST_SCOPE]: "crear, consultar, actualizar y eliminar una categoría de cliente descartable en el entorno de pruebas",
  [ARTICLE_FIXTURE_TEST_SCOPE]: "crear, consultar, actualizar y eliminar los registros descartables configurados explícitamente en el entorno de pruebas",
  [CUSTOMER_REFERENCE_TEST_SCOPE]: "crear, consultar, actualizar y eliminar los registros descartables de referencia de clientes configurados para pruebas",
  [COST_CENTER_TEST_SCOPE]: "crear, consultar, actualizar y eliminar los centros y subcentros de costo descartables configurados para pruebas",
  [FREIGHT_CARRIER_TEST_SCOPE]: "crear, consultar, actualizar y eliminar el transportista descartable configurado para pruebas",
  [ISOLATED_FIXTURE_TEST_SCOPE]: "probar los registros descartables de vendedores y líneas de artículos en una copia de datos verificada",
};

function mcpPage(content: string): string {
  return `<!doctype html><html lang="es-419"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>AGES MCP</title>
<style>${MCP_PAGE_STYLE}</style></head><body class="login-document">
<main class="login-page"><section class="login-panel" aria-labelledby="login-title">
<div class="brand-row"><span class="brand-icon" aria-hidden="true">A</span>
<div><h1 id="login-title">AGES MCP</h1></div></div>
${content}</section></main></body></html>`;
}

function validateConfig(config: AgesOAuthConfig): AgesOAuthConfig {
  if (config.scope !== undefined && ![AGES_ACCESS_SCOPE, ORDERS_SCOPE, ARTICLES_SCOPE, REPORTS_SCOPE, TABLES_SCOPE, TABLE_CRUD_SCOPE, PUBLIC_SCOPE, ACCOUNT_SCOPE, VEHICLE_TEST_SCOPE, CUSTOMER_CATEGORY_TEST_SCOPE, ARTICLE_FIXTURE_TEST_SCOPE, CUSTOMER_REFERENCE_TEST_SCOPE, COST_CENTER_TEST_SCOPE, FREIGHT_CARRIER_TEST_SCOPE, ISOLATED_FIXTURE_TEST_SCOPE].includes(config.scope)) {
    throw new Error("Invalid AGES OAuth scope");
  }
  if (config.scope === VEHICLE_TEST_SCOPE && config.allowTestVehicleWrites !== true) throw new Error("Testing vehicle writes are disabled");
  if (config.scope === CUSTOMER_CATEGORY_TEST_SCOPE && config.allowTestCustomerCategoryWrites !== true) throw new Error("Testing customer category writes are disabled");
  if (config.scope === ARTICLE_FIXTURE_TEST_SCOPE && config.allowTestArticleFixtures !== true) throw new Error("Testing article fixtures are disabled");
  if (config.scope === CUSTOMER_REFERENCE_TEST_SCOPE && config.allowTestCustomerReferences !== true) throw new Error("Customer reference fixtures are disabled");
  if (config.scope === COST_CENTER_TEST_SCOPE && config.allowTestCostCenterFixtures !== true) throw new Error("Cost center fixtures are disabled");
  if (config.scope === FREIGHT_CARRIER_TEST_SCOPE && config.allowTestFreightCarriers !== true) throw new Error("Freight carrier fixtures are disabled");
  if (config.scope === ISOLATED_FIXTURE_TEST_SCOPE && config.allowTestIsolatedFixtures !== true) throw new Error("Isolated fixtures are disabled");
  const issuer = new URL(config.issuer), resource = new URL(config.resource);
  const redirect = config.redirectUri === undefined ? undefined : new URL(config.redirectUri);
  const transport = (url: URL) => url.protocol === "https:" || (url.protocol === "http:" && loopback(url));
  const validClient = redirect && config.clientId && /^[a-zA-Z0-9._:-]{1,128}$/.test(config.clientId) &&
    loopback(redirect) && redirect.protocol === "http:" && !!redirect.port && !redirect.username && !redirect.password &&
    !redirect.search && !redirect.hash && redirect.href === config.redirectUri;
  const dynamicOnly = config.scope === AGES_ACCESS_SCOPE && config.clientId === undefined && config.redirectUri === undefined;
  if (!transport(issuer) || issuer.origin !== config.issuer || !transport(resource) || resource.username || resource.password ||
      resource.search || resource.hash || resource.href !== config.resource || (!validClient && !dynamicOnly) || !validOpaque(config.peerKey)) {
    throw new Error("Invalid AGES OAuth pilot configuration");
  }
  return {...config};
}

export function readAgesOAuthConfig(env: Record<string, string | undefined>): AgesOAuthConfig | undefined {
  const [issuer,resource,clientId,redirectUri,peerKey] = [env.BROKER_AGES_OAUTH_ISSUER, env.BROKER_AGES_OAUTH_RESOURCE,
    env.BROKER_AGES_OAUTH_CLIENT_ID, env.BROKER_AGES_OAUTH_REDIRECT_URI, env.BROKER_AGES_OAUTH_PEER_KEY];
  const values = [issuer,resource,clientId,redirectUri,peerKey];
  const scope = env.BROKER_AGES_OAUTH_SCOPE;
  if (scope !== AGES_ACCESS_SCOPE && values.every(value => !value)) return;
  if (!issuer || !resource || !peerKey || Boolean(clientId) !== Boolean(redirectUri) || (!clientId && scope !== AGES_ACCESS_SCOPE)) {
    throw new Error("Incomplete AGES OAuth pilot configuration");
  }
  return validateConfig({issuer,resource,clientId:clientId || undefined,redirectUri:redirectUri || undefined,peerKey,
    ...(scope === undefined ? {} : {scope}),
    ...(scope === VEHICLE_TEST_SCOPE ? {allowTestVehicleWrites:env.BROKER_ENABLE_TEST_VEHICLE_WRITES === "true"} : {}),
    ...(scope === CUSTOMER_CATEGORY_TEST_SCOPE ? {allowTestCustomerCategoryWrites:env.BROKER_ENABLE_TEST_CUSTOMER_CATEGORY_WRITES === "true"} : {}),
    ...(scope === ARTICLE_FIXTURE_TEST_SCOPE ? {allowTestArticleFixtures:env.BROKER_ENABLE_TEST_ARTICLE_FIXTURES === "true"} : {}),
    ...(scope === CUSTOMER_REFERENCE_TEST_SCOPE ? {allowTestCustomerReferences:env.BROKER_ENABLE_TEST_CUSTOMER_REFERENCES === "true"} : {}),
    ...(scope === COST_CENTER_TEST_SCOPE ? {allowTestCostCenterFixtures:env.BROKER_ENABLE_TEST_COST_CENTER_FIXTURES === "true"} : {}),
    ...(scope === FREIGHT_CARRIER_TEST_SCOPE ? {allowTestFreightCarriers:env.BROKER_ENABLE_TEST_FREIGHT_CARRIERS === "true"} : {}),
    ...(scope === ISOLATED_FIXTURE_TEST_SCOPE ? {allowTestIsolatedFixtures:env.BROKER_ENABLE_TEST_ISOLATED_FIXTURES === "true"} : {})});
}

const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

function nativeRedirect(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const port = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/callback(?:\/[A-Za-z0-9_-]{1,128})?$/.exec(value)?.[1];
  return Boolean(port && Number(port) <= 65535 && new URL(value).href === value);
}

async function registrationMetadata(req: IncomingMessage): Promise<Record<string, unknown> | "too_large" | undefined> {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json" ||
      req.headers["content-encoding"]) return;
  if (Number(req.headers["content-length"]) > REGISTER_JSON_LIMIT) return "too_large";
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const value of req.iterator({destroyOnReturn:false})) {
    const chunk = Buffer.from(value); size += chunk.length;
    if (size > REGISTER_JSON_LIMIT) return "too_large";
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(Buffer.concat(chunks)));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* Invalid JSON or UTF-8. */ }
}

function exactArray(value: unknown, allowed: string[]): boolean {
  return Array.isArray(value) && value.length === allowed.length && allowed.every(entry => value.includes(entry));
}

async function form(req: IncomingMessage): Promise<URLSearchParams | undefined> {
  if (req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") return;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const value of req.iterator({destroyOnReturn:false})) {
    const chunk = Buffer.from(value); size += chunk.length;
    if (size > 8192) return;
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function only(params: URLSearchParams, allowed: string[]): boolean {
  return [...params.keys()].every(key => allowed.includes(key) && params.getAll(key).length === 1);
}

export function createAgesOAuthHandler(options: Options) {
  const config = validateConfig(options.config);
  const scope = config.scope ?? ORDERS_SCOPE;
  const dynamic = scope === AGES_ACCESS_SCOPE;
  const staticClient = config.clientId && config.redirectUri ? {id:config.clientId,redirectUri:config.redirectUri} : undefined;
  const now = options.now ?? Date.now;
  const pending = new Map<string, Pending>(), codes = new Map<string, Code>();
  const access = options.state?.access ?? new Map<string, Grant>(), refresh = options.state?.refresh ?? new Map<string, Grant>();
  const consumedRefresh = options.state?.consumedRefresh ?? new Map<string, Grant>();
  const attempts = new Map<string, RateWindow>();
  const registrationAttempts = new Map<string, RateWindow>(), clients = options.state?.clients ?? new Map<string, RegisteredClient>();
  let registrationWindow: RateWindow = {count:0,expires:0};
  function revoke(grant: Grant) {access.delete(grant.accessHash); refresh.delete(grant.refreshHash);}
  function prune() {
    const time = now();
    for (const [key, value] of pending) if (value.expires <= time) pending.delete(key);
    for (const [key, value] of codes) if (value.expires <= time) codes.delete(key);
    for (const grant of refresh.values()) if (grant.expires <= time) revoke(grant);
    for (const [key, grant] of consumedRefresh) if (grant.expires <= time) consumedRefresh.delete(key);
    for (const [key, value] of attempts) if (value.expires <= time) attempts.delete(key);
    for (const [key, value] of registrationAttempts) if (value.expires <= time) registrationAttempts.delete(key);
    for (const [key, value] of clients) if (value.expires <= time) clients.delete(key);
  }
  function isPending(id: string): boolean {
    const value = validOpaque(id) ? pending.get(digest(id)) : undefined;
    return Boolean(value && value.expires > now());
  }
  function issue(grant: Grant) {
    const token = opaque(), renewal = opaque();
    grant.accessHash = digest(token); grant.refreshHash = digest(renewal);
    grant.accessExpires = Math.min(now() + ACCESS_MS, grant.expires);
    access.set(grant.accessHash, grant); refresh.set(grant.refreshHash, grant);
    options.state?.save();
    return {access_token:token,refresh_token:renewal,token_type:"Bearer",scope:scope,
      expires_in:Math.floor((grant.accessExpires - now()) / 1000)};
  }
  const csp = (client?: ClientBinding) => "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" +
    (client ? " " + new URL(client.redirectUri).origin : "");
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Cache-Control", "no-store"); res.setHeader("Pragma", "no-cache");
    res.setHeader("Referrer-Policy", "no-referrer"); res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", csp(dynamic ? undefined : staticClient));
    const json = (status: number, value: unknown) => {
      res.statusCode = status; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(value));
    };
    const error = (status = 400, name = "invalid_request") => json(status, {error:name});
    const redirect = (value: string) => {res.writeHead(303, {Location:value}).end();};
    try {
      prune();
      if (options.expectedOrigin(req) !== config.issuer) return error(403);
      const url = new URL(req.url ?? "", config.issuer);
      if (url.origin !== config.issuer) return error();
      const path = url.pathname;
      if (path === "/.well-known/oauth-authorization-server" && req.method === "GET" && !url.search) {
        return json(200, {issuer:config.issuer,authorization_endpoint:config.issuer + "/oauth/authorize",
          token_endpoint:config.issuer + "/oauth/token",response_types_supported:["code"],
          grant_types_supported:GRANT_TYPES,token_endpoint_auth_methods_supported:["none"],
          code_challenge_methods_supported:["S256"],scopes_supported:[scope],
          ...(dynamic ? {registration_endpoint:config.issuer + "/oauth/register"} : {})});
      }
      if (path === "/ages-web/oauth/context") {
        const key = req.headers["x-ch15-amg-key"], bearer = req.headers.authorization;
        if (req.method !== "POST" || url.search || req.headers.cookie || typeof key !== "string" || !validOpaque(key) ||
            !safeEqual(key, config.peerKey) || typeof bearer !== "string" || !/^Bearer [a-f0-9]{64}$/.test(bearer)) return error(401,"invalid_token");
        const grant = access.get(digest(bearer.slice(7)));
        if (!grant || grant.revoked || grant.expires <= now() || grant.accessExpires <= now()) return error(401,"invalid_token");
        const token = await options.access(grant.session, config.issuer);
        // Recheck after awaiting custody: logout/refresh may invalidate this OAuth access token.
        if (!token || !/^au1\.[a-f0-9]{64}\.[a-f0-9]{64}$/.test(token) || access.get(digest(bearer.slice(7))) !== grant ||
            grant.revoked || grant.accessExpires <= now() || grant.expires <= now()) {if (!token) {revoke(grant); options.state?.save();} return error(401,"invalid_token");}
        return json(200,scope !== ORDERS_SCOPE ? {ages_user_token:token,scope} : {ages_user_token:token});
      }
      const rateKey = req.socket.remoteAddress ?? "unknown";
      if (dynamic && path === "/oauth/register" && req.method === "POST" && !url.search) {
        if (req.headers.authorization || (req.headers.origin && req.headers.origin !== config.issuer)) return error(400,"invalid_client");
        const time = now();
        if (registrationWindow.expires <= time) registrationWindow = {count:0,expires:time+60_000};
        const attempt = registrationAttempts.get(rateKey) ?? {count:0,expires:time+60_000};
        if (attempt.count >= 24 || registrationWindow.count >= 96 ||
            (registrationAttempts.size >= 2048 && !registrationAttempts.has(rateKey))) {
          res.setHeader("Retry-After","60"); return error(429,"temporarily_unavailable");
        }
        attempt.count++; registrationAttempts.set(rateKey,attempt); registrationWindow.count++;
        const body = await registrationMetadata(req);
        if (body === "too_large") {res.setHeader("Connection","close"); return error(413,"invalid_client_metadata");}
        if (!body) return error(400,"invalid_client_metadata");
        const redirects = body.redirect_uris;
        if (!Array.isArray(redirects) || redirects.length !== 1) return error(400,"invalid_redirect_uri");
        const redirectUri = redirects[0];
        // Match the literal callback, never a caller-supplied brand or a URL prefix.
        const claude = redirectUri === CLAUDE_CALLBACK && url.protocol === "https:" && !url.port;
        if (!claude && !nativeRedirect(redirectUri)) return error(400,"invalid_redirect_uri");
        if ((body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== "none") ||
            (body.application_type !== undefined && body.application_type !== (claude ? "web" : "native")) ||
            (body.grant_types !== undefined && !exactArray(body.grant_types,GRANT_TYPES)) ||
            (body.response_types !== undefined && !exactArray(body.response_types,["code"])) ||
            (body.scope !== undefined && body.scope !== scope)) return error(400,"invalid_client_metadata");
        if (clients.size >= CAP || [...clients.values()].filter(client=>!client.authorized).length >= REGISTER_MAX_PENDING) {
          return error(503,"temporarily_unavailable");
        }
        // Registration accepts no secret and does not trust, store, or fetch caller-supplied client branding or URLs.
        const id = (claude ? "ages-web-" : "ages-native-") + opaque();
        if (id === staticClient?.id || clients.has(id)) return error(503,"temporarily_unavailable");
        clients.set(id,{binding:{id,redirectUri},expires:now()+REGISTER_MS});
        return json(201,{client_id:id,redirect_uris:[redirectUri],token_endpoint_auth_method:"none",
          grant_types:GRANT_TYPES,response_types:["code"],scope});
      }
      const attempt = attempts.get(rateKey) ?? {count:0,expires:now()+60_000};
      if (attempt.count >= 120 || (attempts.size >= 2048 && !attempts.has(rateKey))) return error(429,"temporarily_unavailable");
      ++attempt.count; attempts.set(rateKey,attempt);
      if (path === "/oauth/authorize" && req.method === "GET") {
        let id = url.searchParams.get("request") ?? "", value: Pending | undefined;
        if (id) {
          if (!only(url.searchParams,["request"]) || !isPending(id)) return error();
          value = pending.get(digest(id));
        } else {
          const q = url.searchParams;
          const idParam = q.get("client_id") ?? "";
          const client = idParam === staticClient?.id ? staticClient : clients.get(idParam)?.binding;
          if (!only(q,["response_type","client_id","redirect_uri","resource","scope","state","code_challenge","code_challenge_method"]) ||
              q.get("response_type") !== "code" || !client || q.get("redirect_uri") !== client.redirectUri ||
              q.get("resource") !== config.resource || ((!dynamic || q.has("scope")) && q.get("scope") !== scope) ||
              q.get("code_challenge_method") !== "S256" ||
              !/^[A-Za-z0-9_-]{43}$/.test(q.get("code_challenge") ?? "") || !q.get("state") || q.get("state")!.length > 1024) return error();
          if (pending.size >= CAP) return error(503,"temporarily_unavailable");
          id = opaque(); value = {client,challenge:q.get("code_challenge")!,state:q.get("state")!,expires:now()+300_000};
          pending.set(digest(id), value);
        }
        if (!value) return error();
        const session = options.sessionId(req,config.issuer);
        res.setHeader("Referrer-Policy", "same-origin");
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Content-Security-Policy", csp(value.client) + "; " + MCP_STYLE_POLICY);
        if (!session) return res.end(mcpPage(`<form class="login-form" method="post" action="/ages-web/login">
<input type="hidden" name="oauth_request" value="${id}">
<label>Usuario GES <input name="usuario" autocomplete="username" required></label>
<label>Contraseña <input name="contrasena" type="password" autocomplete="current-password" required></label>
<button class="primary-button" type="submit">Ingresar</button></form>`));
        const csrf = opaque(); value.session = session; value.csrf = digest(csrf);
        return res.end(mcpPage(`<form class="login-form" method="post" action="/oauth/authorize">
<h2 class="consent-title">Confirmar autorización</h2>
<p class="consent-copy">${dynamic ? "¿Permitir que esta aplicación acceda a AGES con los permisos de tu usuario?" :
          "¿Permitir que esta aplicación pueda " + MCP_SCOPE_DESCRIPTIONS[scope] + " a través de AGES MCP?"}</p>
<p class="consent-copy">Permiso: <code>${scope}</code></p>
<input type="hidden" name="request" value="${id}"><input type="hidden" name="csrf" value="${csrf}">
<button class="primary-button" type="submit" name="decision" value="allow">Permitir</button>
<button class="primary-button secondary-button" type="submit" name="decision" value="deny">Denegar</button>
</form>`));
      }
      if (path === "/oauth/authorize" && req.method === "POST" && !url.search) {
        if (req.headers.origin !== config.issuer) return error(403);
        const body = await form(req), id = body?.get("request") ?? "";
        const value = validOpaque(id) ? pending.get(digest(id)) : undefined;
        const session = options.sessionId(req,config.issuer), csrf = body?.get("csrf") ?? "";
        if (!body || !only(body,["request","csrf","decision"]) || !value || value.expires <= now() || !session ||
            value.session !== session || !value.csrf || !validOpaque(csrf) || !safeEqual(digest(csrf),value.csrf) ||
            !["allow","deny"].includes(body.get("decision") ?? "")) return error();
        pending.delete(digest(id));
        res.setHeader("Content-Security-Policy", csp(value.client));
        const callback = new URL(value.client.redirectUri); callback.searchParams.set("state",value.state); callback.searchParams.set("iss",config.issuer);
        if (body.get("decision") === "deny") callback.searchParams.set("error","access_denied");
        else {
          if (codes.size >= CAP) return error(503,"temporarily_unavailable");
          const code = opaque(); codes.set(digest(code),{client:value.client,session,challenge:value.challenge,expires:now()+120_000});
          callback.searchParams.set("code",code);
        }
        return redirect(callback.href);
      }
      if (path === "/oauth/token" && req.method === "POST" && !url.search) {
        if (req.headers.authorization || (req.headers.origin && req.headers.origin !== config.issuer)) return error(400,"invalid_client");
        const body = await form(req);
        // A refresh without a resource keeps this grant on the single configured MCP audience.
        const retainsAudience = body?.get("grant_type") === "refresh_token" && !body.has("resource");
        const clientId = body?.get("client_id");
        if (!body || !only(body,["grant_type","client_id","redirect_uri","code","code_verifier","resource","refresh_token","scope"]) ||
            (!dynamic && clientId !== staticClient?.id) || (!retainsAudience && body.get("resource") !== config.resource) ||
            (body.has("scope") && body.get("scope") !== scope)) return error();
        let grant: Grant;
        if (body.get("grant_type") === "authorization_code") {
          const code = body.get("code") ?? "", verifier = body.get("code_verifier") ?? "";
          const value = validOpaque(code) ? codes.get(digest(code)) : undefined;
          if (!value || value.expires <= now() || clientId !== value.client.id ||
              body.get("redirect_uri") !== value.client.redirectUri || body.has("refresh_token")) return error(400,"invalid_grant");
          codes.delete(digest(code));
          if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
              !safeEqual(createHash("sha256").update(verifier).digest("base64url"),value.challenge)) return error(400,"invalid_grant");
          if (refresh.size >= CAP) return error(503,"temporarily_unavailable");
          grant = {client:value.client,session:value.session,expires:now()+GRANT_MS,accessHash:"",refreshHash:"",accessExpires:0};
        } else if (body.get("grant_type") === "refresh_token") {
          const token = body.get("refresh_token") ?? "";
          if (!validOpaque(token) || body.has("code") || body.has("code_verifier") || body.has("redirect_uri")) return error(400,"invalid_grant");
          const hash = digest(token), replay = consumedRefresh.get(hash);
          if (replay) {
            if (clientId === replay.client.id) {replay.revoked = true; revoke(replay); options.state?.save();}
            return error(400,"invalid_grant");
          }
          const value = refresh.get(hash);
          // Refresh carries no redirect_uri; its client is bound to the original immutable callback in the grant.
          if (!value || clientId !== value.client.id || value.revoked || value.expires <= now()) return error(400,"invalid_grant");
          if (consumedRefresh.size >= 8192) return error(503,"temporarily_unavailable");
          grant = value;
          // Consume before awaiting AGES: simultaneous refreshes cannot own the same credential.
          consumedRefresh.set(hash,grant);
          revoke(grant);
          // Never reopen a consumed refresh while upstream rotation is pending.
          options.state?.save();
        } else return error(400,"unsupported_grant_type");
        const token = await options.access(grant.session,config.issuer);
        if (!token || !/^au1\.[a-f0-9]{64}\.[a-f0-9]{64}$/.test(token) || grant.revoked || grant.expires <= now()) return error(400,"invalid_grant");
        if (refresh.size >= CAP) return error(503,"temporarily_unavailable");
        const registration = clients.get(grant.client.id);
        if (registration === undefined && dynamic && grant.client.id !== staticClient?.id && clients.size < CAP) {
          clients.set(grant.client.id,{binding:grant.client,expires:grant.expires,authorized:true});
        } else if (registration) {
          registration.authorized = true;
          registration.expires = Math.max(registration.expires,grant.expires);
        }
        return json(200,issue(grant));
      }
      return error(404);
    } catch {return error(503,"temporarily_unavailable");}
  };
  function acceptsBearer(value:string) {
    if (!/^Bearer [a-f0-9]{64}$/.test(value)) return false;
    const grant=access.get(digest(value.slice(7)));
    return !!grant && !grant.revoked && grant.expires>now() && grant.accessExpires>now();
  }
  return Object.assign(handler,{isPending,acceptsBearer});
}
