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

export async function showMcpAudit(req: Request, res: Response): Promise<void> {
  res.set("Cache-Control", "no-store");
  res.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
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
    const page = await readPage(url, token);
    const older = page.nextCursor ? `<a href="?cursor=${page.nextCursor}">Más antiguos</a>` : "";
    res.type("html").send(`<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CH09-BRK · Historial MCP</title>
<style>
body{font:15px system-ui;background:#101927;color:#ecf2fa;margin:3vw}
nav{display:flex;gap:1rem;flex-wrap:wrap;margin-bottom:1rem}
a,summary{color:#82dcff;cursor:pointer}
main{overflow:auto}table{border-collapse:collapse;width:100%;background:#172638}
td,th{text-align:left;padding:12px;vertical-align:top;border-bottom:1px solid #385067}
th{color:#bcd2e5}pre{white-space:pre-wrap;overflow-wrap:anywhere;width:min(40rem,70vw)}
</style></head><body><h1>Historial MCP</h1>
<nav><a href="${req.baseUrl.toLowerCase() === "/ages" ? "/ages" : "/foreign/broker"}/pool/show">Volver al broker</a>
<a href="?">${cursor ? "Ir al inicio" : "Actualizar"}</a>${older}</nav>
<main><table><thead><tr><th>Fecha (UTC)</th><th>Usuario</th><th>Método y función</th>
<th>Estado</th><th>Duración</th><th>Parámetros y resultado</th></tr></thead>
<tbody>${page.rows.map(renderRow).join("") || '<tr><td colspan="6">No hay pedidos registrados.</td></tr>'}</tbody>
</table></main></body></html>`);
  } catch {
    res.status(502).send("No se pudo consultar el historial de CH15. Intente nuevamente.");
  }
}
