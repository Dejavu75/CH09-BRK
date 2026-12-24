import type { Request, Response } from "express";

function escape(value: unknown): string {
  return String(value ?? "—").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderRow(row: Record<string, unknown>): string {
  const detail = JSON.stringify({
    id: row.id, requestId: row.requestId, params: row.params, result: row.result, error: row.error
  }, null, 2);
  const time = typeof row.durationMs === "number" ? row.durationMs + " ms" : "—";
  return `<tr><td>${escape(row.timestamp)}</td><td>${escape(row.user)}</td>
    <td>${escape(row.method)}<br><strong>${escape(row.tool)}</strong></td>
    <td>${escape(row.status)}</td><td>${time}</td>
    <td><details><summary>Ver detalle</summary><pre>${escape(detail)}</pre></details></td></tr>`;
}

function validCursor(cursor: unknown): cursor is number {
  return typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor > 0;
}

async function readPage(url: URL, token: string) {
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(8000)
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Audit unavailable");
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > 8 * 1024 * 1024) {
      await reader.cancel();
      throw new Error("Audit page too large");
    }
    chunks.push(Buffer.from(value));
  }
  const page = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Array.isArray(page.rows) || page.rows.length > 50 ||
      (page.nextCursor != null && !validCursor(page.nextCursor))) throw new Error("Invalid audit page");
  return page;
}

function parseFilters(query: Request["query"]) {
  const fields = new URLSearchParams();
  const upstream = new URLSearchParams();
  for (const key of ["from", "to", "type", "text", "status", "minTotalMs"]) {
    const value = query[key];
    if (value === undefined || value === "") continue;
    if (typeof value !== "string") return null;
    let normalized = value;
    switch (key) {
      case "from":
      case "to": {
        if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?$/.test(value)) return null;
        const time = new Date(value + "Z");
        if (!Number.isFinite(time.getTime()) || !time.toISOString().startsWith(value)) return null;
        normalized = time.toISOString();
        break;
      }
      case "type":
        if (!["login", "tool", "other"].includes(value)) return null;
        break;
      case "status":
        if (!["ok", "error"].includes(value)) return null;
        break;
      case "text":
        if (value.length > 128 || /[\x00-\x1f]/.test(value)) return null;
        break;
      case "minTotalMs":
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return null;
        break;
    }
    fields.set(key, value);
    upstream.set(key, normalized);
  }
  const from = upstream.get("from"), to = upstream.get("to");
  return from && to && from > to ? null : { fields, upstream };
}

function filterForm(fields: URLSearchParams, internal: boolean): string {
  const value = (key: string) => escape(fields.get(key) ?? "").replace(/"/g, "&quot;");
  const option = (key: string, id: string, label: string) =>
    `<option value="${id}"${fields.get(key) === id ? " selected" : ""}>${label}</option>`;
  return `<form method="get" aria-label="Filtros del historial MCP">
    ${internal ? '<input type="hidden" name="includeInternal" value="1">' : ""}
    <label>Desde (UTC)<input type="datetime-local" step="0.001" name="from" value="${value("from")}"></label>
    <label>Hasta (UTC)<input type="datetime-local" step="0.001" name="to" value="${value("to")}"></label>
    <label>Tipo<select name="type"><option value="">Todos</option>
      ${option("type","tool","Herramientas")}${option("type","login","Inicios de sesión")}${option("type","other","Otros")}
    </select></label>
    <label>Texto<input type="search" name="text" maxlength="128" placeholder="Usuario, método o función" value="${value("text")}"></label>
    <label>Estado<select name="status"><option value="">Todos</option>
      ${option("status","ok","Correcto")}${option("status","error","Error")}
    </select></label>
    <label>Duración mínima (ms)<input type="number" min="0" step="1" name="minTotalMs" value="${value("minTotalMs")}"></label>
    <div><button type="submit">Aplicar</button><a href="?">Limpiar</a></div>
  </form>`;
}

export async function showMcpAudit(req: Request, res: Response): Promise<void> {
  res.set("Cache-Control", "no-store");
  res.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  const includeInternal = req.query.includeInternal;
  const filters = parseFilters(req.query);
  if (!filters || (includeInternal !== undefined && includeInternal !== "1")) {
    res.status(400).send("Filtro no válido.");
    return;
  }
  const cursor = req.query.cursor;
  if (cursor !== undefined && (typeof cursor !== "string" || !/^[1-9]\d*$/.test(cursor) || !validCursor(Number(cursor)))) {
    res.status(400).send("Cursor no válido.");
    return;
  }
  const base = process.env.CH15_MCP_URL ?? "http://ch15-amg:41045";
  const token = process.env.MCP_AUDIT_TOKEN?.trim();
  if (!token || !/^http:\/\/(?:ch15-amg(?:-[a-z0-9-]+)?|127\.0\.0\.1):[1-9]\d{0,4}$/.test(base)) {
    res.status(503).send("La consulta del historial MCP no está configurada.");
    return;
  }
  try {
    const url = new URL("/internal/mcp/audit?limit=50", base);
    if (cursor) url.searchParams.set("cursor", cursor);
    url.searchParams.set("includeInternal", includeInternal ? "1" : "0");
    filters.upstream.forEach((value, key) => url.searchParams.set(key, value));
    const page = await readPage(url, token);
    const link = (internal: boolean, next?: number) => {
      const params = new URLSearchParams();
      if (next) params.set("cursor", String(next));
      if (internal) params.set("includeInternal", "1");
      filters.fields.forEach((value, key) => params.set(key, value));
      return "?" + escape(params.toString());
    };
    const first = link(!!includeInternal);
    const toggle = `<a href="${link(!includeInternal)}">${includeInternal ? "Ocultar" : "Mostrar"} llamadas internas</a>`;
    const older = page.nextCursor ? `<a href="${link(!!includeInternal, page.nextCursor)}">Más antiguos</a>` : "";
    res.type("html").send(`<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CH09-BRK · Historial MCP</title>
<style>
body{font:15px system-ui;background:#101927;color:#ecf2fa;margin:3vw}
nav{display:flex;gap:1rem;flex-wrap:wrap;margin-bottom:1rem}
a,summary{color:#82dcff;cursor:pointer}
form{display:grid;grid-template-columns:repeat(2,minmax(245px,1.2fr)) 1fr 1.4fr .8fr 1fr;gap:14px;background:#172638;border:1px solid #385067;border-radius:8px;padding:16px;margin-bottom:18px;color-scheme:dark}
label{display:grid;gap:6px;color:#bcd2e5;font-size:13px;min-width:0}
input,select,button,form a{box-sizing:border-box;min-width:0;border:1px solid #506982;border-radius:6px;background:#101927;color:#ecf2fa;font:14px system-ui;padding:8px 10px}
input,select{width:100%}input::placeholder{color:#a5b9cb}
form div{grid-column:1/-1;display:flex;gap:10px;justify-content:flex-end}
button,form a{padding-inline:18px;cursor:pointer;text-decoration:none}
button{background:#0f766e;color:white;border-color:#14897f}button:hover{background:#115e59}
form a:hover,input:hover,select:hover{border-color:#82dcff}
form :focus-visible{outline:2px solid #82dcff;outline-offset:3px}
@media(max-width:1380px){form{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:880px){form{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:610px){form{grid-template-columns:minmax(0,1fr)}form div>*{flex:1;text-align:center}}
main{overflow:auto}table{border-collapse:collapse;width:100%;background:#172638}
td,th{text-align:left;padding:12px;vertical-align:top;border-bottom:1px solid #385067}
th{color:#bcd2e5}pre{white-space:pre-wrap;overflow-wrap:anywhere;width:min(40rem,70vw)}
</style></head><body><h1>Historial MCP</h1>
<nav><a href="${req.baseUrl.toLowerCase() === "/ages" ? "/ages" : "/foreign/broker"}/pool/show">Volver al broker</a>
<a href="${first}">${cursor ? "Ir al inicio" : "Actualizar"}</a>${older}${toggle}</nav>
${filterForm(filters.fields, !!includeInternal)}
<main><table><thead><tr><th>Fecha (UTC)</th><th>Usuario</th><th>Método y función</th>
<th>Estado</th><th>Duración</th><th>Parámetros y resultado</th></tr></thead>
<tbody>${page.rows.map(renderRow).join("") || '<tr><td colspan="6">No hay pedidos registrados.</td></tr>'}</tbody>
</table></main></body></html>`);
  } catch {
    res.status(502).send("No se pudo consultar el historial de CH15. Intente nuevamente.");
  }
}
