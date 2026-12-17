import type {OAuthState} from "./oauth_state";
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export type AgesWebOperation = "login" | "refresh";
type Reply = {status: number; body: string};
export type Session = {
  origin: string; access: string; refresh: string; expires: number; deadline: number;
  rotating?: Promise<number>;
};
type Options = {
  state?: OAuthState;
  expectedOrigin: (req: IncomingMessage) => string | undefined;
  invoke: (operation: AgesWebOperation, headers: Record<string, string>) => Promise<Reply>;
  clientKey?: (req: IncomingMessage) => string;
  now?: () => number;
  oauthReturn?: (request: string) => boolean;
};

const COOKIE = "__Host-ages-web";
const FAMILY_MS = 7 * 86400_000;
const LIMIT = 8192;
const PATH = "/ages-web/";
const accessPattern = /^au1\.[0-9a-f]{64}\.[0-9a-f]{64}$/;
const refreshPattern = /^ar1\.[0-9a-f]{64}\.[0-9a-f]{64}$/;

export const AGES_WEB_ENDPOINTS = {
  login: "ologin.autorizar_renovable.ages",
  refresh: "ologin.renovar_sesion.ages"
} as const;

export function agesWebServiceHeaders(
  operation: AgesWebOperation,
  credentials: Record<string, string>,
  key: string | undefined
): Record<string, string> {
  if (!key || !/^[0-9a-f]{64}$/.test(key)) throw new Error("AGES web service credentials unavailable");
  return operation === "login"
    ? {"X-AGES-Web-Service-Key": key, AGES_USER: credentials.AGES_USER, AGES_PASS: credentials.AGES_PASS}
    : {"X-AGES-Web-Service-Key": key, AGES_REFRESH_TOKEN: credentials.AGES_REFRESH_TOKEN};
}

export function isAgesWebCredentialEndpoint(endpoint: string): boolean {
  let decoded = endpoint;
  try { decoded = decodeURIComponent(endpoint); } catch { /* Keep the literal for comparison. */ }
  const last = decoded.toLowerCase().split(/[\\/]/).filter(Boolean).at(-1)?.split(/[?;#]/)[0].trim();
  return Object.values(AGES_WEB_ENDPOINTS).some(name =>
    last === name || last === name.slice(0, -5) || last === name + ".ages"
  );
}

export function withoutAgesWebSession(value: string): string {
  return value.split(";").map(part => part.trim())
    .filter(part => part && part.split("=",1)[0].trim() !== COOKIE).join("; ");
}

export async function readAgesWebReply(response: Response): Promise<Reply> {
  const reader = response.body?.getReader();
  if (!reader) return {status: response.status, body: ""};
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > LIMIT) {
        await reader.cancel();
        throw new Error("AGES credential reply exceeds size limit");
      }
      chunks.push(next.value);
    }
    return {status: response.status, body: Buffer.concat(chunks).toString("utf8")};
  } finally {
    reader.releaseLock();
  }
}

const CLIENT = `
(() => {
  const message = document.getElementById("session-status");
  const reconnect = document.getElementById("reconnect");
  function failed() { message.textContent = "No se pudo renovar la sesión de AGES."; reconnect.hidden = false; }
  function schedule(state) {
    setTimeout(async () => {
      try {
        const reply = await fetch("/ages-web/refresh", {method:"POST", credentials:"same-origin"});
        if (!reply.ok) return failed();
        schedule(await reply.json());
      } catch { failed(); }
    }, Math.max(1000, (state.expiresIn - 30) * 1000));
  }
  fetch("/ages-web/session", {credentials:"same-origin"}).then(async reply => {
    if (!reply.ok) return failed();
    schedule(await reply.json());
  }).catch(failed);
  document.getElementById("logout").addEventListener("submit", async event => {
    event.preventDefault();
    try {
      const reply = await fetch("/ages-web/logout", {method:"POST", credentials:"same-origin"});
      if (reply.ok) location.replace("/ages-web/");
      else failed();
    } catch { failed(); }
  });
})();
`;

// Visual reference: ecosystem/docs/web-login-style.md.
const LOGIN_STYLE = `body.login-document { margin: 0; min-width: 320px; min-height: 100vh; }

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
.login-page .primary-button:disabled { cursor: progress; opacity: .62; }`;
const LOGIN_STYLE_POLICY = "style-src 'sha256-" + createHash("sha256").update(LOGIN_STYLE).digest("base64") + "'";
const LOGIN_PAGE = `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Conectar con AGES</title>
<style>${LOGIN_STYLE}</style></head><body class="login-document">
<main class="login-page"><section class="login-panel" aria-labelledby="login-title">
<div class="brand-row"><span class="brand-icon" aria-hidden="true">A</span>
<div><h1 id="login-title">Conectar con AGES</h1></div></div>
<form class="login-form" method="post" action="/ages-web/login">
<label>Usuario GES <input name="usuario" autocomplete="username" required></label>
<label>Contraseña <input name="contrasena" type="password" autocomplete="current-password" required></label>
<button class="primary-button" type="submit">Conectar</button>
</form></section></main></body></html>`;

function page(content: string, script = ""): string {
  return '<!doctype html><html lang="es"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><title>Conectar con AGES</title>' +
    '</head><body><main><h1>Conectar con AGES</h1>' + content + '</main>' + script + '</body></html>';
}

async function fields(req: IncomingMessage): Promise<URLSearchParams | undefined> {
  if (req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const value of req.iterator({destroyOnReturn: false})) {
    const chunk = Buffer.from(value);
    size += chunk.length;
    if (size > LIMIT) return;
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function credentials(form: URLSearchParams | undefined): Record<string,string> | undefined {
  if (!form || form.size !== 2 || form.getAll("usuario").length !== 1 || form.getAll("contrasena").length !== 1) return;
  const user = form.get("usuario") ?? "";
  const password = form.get("contrasena") ?? "";
  const safe = (value: string) => value.length > 0 && value.length <= 256
    && value === value.trim() && !/[^\x20-\x7e\xa0-\xff]/.test(value);
  if (safe(user) && safe(password)) return {AGES_USER: user, AGES_PASS: password};
}

function readPair(reply: Reply, now: number, deadline: number): Session | undefined {
  if (reply.status !== 200) return;
  const json = JSON.parse(reply.body);
  if (json?.login !== "Autorizado" || typeof json.AGES_USER_TOKEN !== "string" ||
      typeof json.AGES_REFRESH_TOKEN !== "string" || !accessPattern.test(json.AGES_USER_TOKEN) ||
      !refreshPattern.test(json.AGES_REFRESH_TOKEN) ||
      json.AGES_USER_TOKEN.slice(4,68) !== json.AGES_REFRESH_TOKEN.slice(4,68) || !Number.isInteger(json.expires_in) ||
      json.expires_in < 1 || json.expires_in > 900 || deadline <= now) return;
  return {origin: "", access: json.AGES_USER_TOKEN, refresh: json.AGES_REFRESH_TOKEN,
    expires: Math.min(now + json.expires_in * 1000, deadline), deadline};
}

export function createAgesWebHandler(options: Options) {
  const now = options.now ?? Date.now;
  const sessions = options.state?.sessions ?? new Map<string,Session>();
  const attempts = new Map<string,{count:number; until:number}>();
  const connected = page('<p id="session-status">Sesión de AGES iniciada.</p>' +
    '<a id="reconnect" hidden href="/ages-web/">Volver a conectar</a>' +
    '<form id="logout" method="post" action="/ages-web/logout"><button>Cerrar sesión</button></form>',
    '<script src="/ages-web/client.js" defer></script>');
  const setCookie = (res: ServerResponse, token: string, lifetime: number) => res.setHeader("Set-Cookie",
    COOKIE + "=" + token + "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" + lifetime);

  function state(res: ServerResponse, session: Session) {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({expiresIn: Math.max(0, Math.ceil((session.expires - now()) / 1000))}));
  }

  function oauthSessionId(req: IncomingMessage, origin: string): string | undefined {
    const cookies = (req.headers.cookie ?? "").split(";").map(part => part.trim())
      .filter(part => part.startsWith(COOKIE + "="));
    const id = cookies.length === 1 ? cookies[0].slice(COOKIE.length + 1) : "";
    const session = /^[0-9a-f]{64}$/.test(id) ? sessions.get(id) : undefined;
    if (session && session.deadline <= now()) sessions.delete(id);
    return session && session.deadline > now() && session.origin === origin ? id : undefined;
  }

  async function rotate(id: string, current: Session): Promise<number> {
    if (current.deadline <= now() || sessions.get(id) !== current) {sessions.delete(id); return 401;}
    if (current.expires - now() > 60000) return 200;
    if (!current.rotating) {
      current.rotating = (async () => {
        try {
          // Do not retry a possibly consumed AGES token after an interrupted rotation.
          options.state?.rotating.add(id);
          options.state?.save();
          const reply = await options.invoke("refresh", {AGES_REFRESH_TOKEN:current.refresh});
          const next = readPair(reply, now(), current.deadline);
          if (next && next.refresh !== current.refresh && next.access !== current.access
              && next.refresh.slice(4,68) === current.refresh.slice(4,68)
              && sessions.get(id) === current) {
            Object.assign(current,{access:next.access,refresh:next.refresh,expires:next.expires});
            options.state?.rotating.delete(id);
            options.state?.save();
            return 200;
          }
          if (sessions.get(id) === current) sessions.delete(id);
          return reply.status === 401 ? 401 : 503;
        } catch {
          if (sessions.get(id) === current) sessions.delete(id);
          return 503;
        } finally { options.state?.rotating.delete(id); current.rotating = undefined; }
      })();
    }
    return current.rotating;
  }

  async function oauthAccess(id: string, origin: string): Promise<string | undefined> {
    const session = sessions.get(id);
    if (!session || session.origin !== origin || await rotate(id,session) !== 200 || sessions.get(id) !== session) return;
    return session.access;
  }

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    const contentSecurityPolicy = "default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
    res.setHeader("Content-Security-Policy", contentSecurityPolicy);
    const fail = (status: number) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(status === 401 ? "Sesión o credenciales de AGES no válidas. Volvé a conectar." :
        status === 503 ? "No se pudo completar la operación con AGES." : "Solicitud no disponible.");
    };
    try {
      const origin = options.expectedOrigin(req);
      if (!origin || (req.method === "POST" && req.headers.origin !== origin)) return fail(403);
      const path = req.url;
      const id = oauthSessionId(req,origin) ?? "";
      const session = sessions.get(id);
      if (req.method === "GET" && path === "/") {
        if (!session) {
          res.setHeader("Referrer-Policy", "same-origin");
          res.setHeader("Content-Security-Policy", contentSecurityPolicy + "; " + LOGIN_STYLE_POLICY);
        }
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(session ? connected : LOGIN_PAGE);
        return;
      }
      if (req.method === "GET" && path === "/client.js") {
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.end(CLIENT);
        return;
      }
      if (req.method === "POST" && path === "/login") {
        const time = now();
        for (const [key,value] of attempts) if (value.until <= time) attempts.delete(key);
        for (const [key,value] of sessions) if (value.deadline <= time) sessions.delete(key);
        const key = options.clientKey?.(req) ?? req.socket.remoteAddress ?? "unknown";
        const entry = attempts.get(key) ?? {count:0, until:time + 300000};
        if (entry.count >= 8 || (attempts.size >= 2048 && !attempts.has(key))) return fail(429);
        ++entry.count;
        attempts.set(key,entry);
        if (sessions.size >= 1024 && !session) return fail(503);
        const form = await fields(req);
        const continuation = form?.get("oauth_request");
        if (continuation !== null && continuation !== undefined) {
          if (form?.getAll("oauth_request").length !== 1 || !options.oauthReturn?.(continuation)) return fail(400);
          form.delete("oauth_request");
        }
        const pairHeaders = credentials(form);
        if (!pairHeaders) return fail(400);
        let reply: Reply;
        try { reply = await options.invoke("login", pairHeaders); }
        finally { pairHeaders.AGES_PASS = ""; }
        const pair = readPair(reply, now(), time + FAMILY_MS);
        if (!pair) return fail(reply.status >= 500 ? 503 : 401);
        if (sessions.size >= 1024 && !session) return fail(503);
        if (session) {sessions.delete(id); options.state?.save();}
        const next = randomBytes(32).toString("hex");
        pair.origin = origin;
        sessions.set(next,pair);
        setCookie(res,next,Math.floor((pair.deadline - now()) / 1000));
        res.writeHead(303,{Location:continuation && options.oauthReturn?.(continuation)
          ? "/oauth/authorize?request=" + encodeURIComponent(continuation) : PATH}).end();
        return;
      }
      if (path === "/session" && req.method === "GET") {
        return session ? state(res,session) : fail(401);
      }
      if (path === "/logout" && req.method === "POST") {
        if (session) {sessions.delete(id); options.state?.save();}
        setCookie(res,"",0);
        res.writeHead(204).end();
        return;
      }
      if (path === "/refresh" && req.method === "POST") {
        if (!session) return fail(401);
        const current = session;
        const status = await rotate(id,current);
        if (status !== 200) return fail(status);
        return sessions.get(id) === current ? state(res,current) : fail(401);
      }
      return fail(404);
    } catch {
      return fail(503);
    }
  };
  return Object.assign(handler,{oauthSessionId,oauthAccess});
}
