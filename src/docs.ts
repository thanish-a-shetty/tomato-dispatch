import type { Route } from "./lib/http";

const NAMES: Record<number, string> = {
  400: "Invalid input", 401: "Missing or invalid credentials", 403: "Not allowed for this caller", 404: "Not found",
  409: "Conflicts with the current state", 422: "Well-formed but cannot be applied", 429: "Rate limited", 503: "Dependency unavailable",
};

/** Generated from the same route table that serves requests, so the docs cannot drift. */
export function openapi(routes: Route[]) {
  const paths: Record<string, any> = {};
  for (const r of routes) {
    const path = r.path.replace(/:(\w+)/g, "{$1}");
    const param = (where: string, name: string, description: string, required: boolean) => ({ in: where, name, description, required, schema: { type: "string" } });
    const statuses = [...new Set([...(r.auth === "public" ? [] : [401, 403]), ...(r.errors ?? [])])].sort();
    (paths[path] ??= {})[r.method.toLowerCase()] = {
      tags: [r.tag],
      summary: r.summary,
      description: [r.description, r.auth === "public" ? "No token needed." : `Roles: ${r.auth.join(", ")}.`].filter(Boolean).join("\n\n"),
      security: r.auth === "public" ? [] : [{ bearer: [] }],
      parameters: [
        ...[...r.path.matchAll(/:(\w+)/g)].map((m) => param("path", m[1]!, "", true)),
        ...(r.query ?? []).map((q) => param("query", q.name, q.description, false)),
        ...(r.headers ?? []).map((h) => param("header", h.name, h.description, h.required)),
      ],
      ...(r.body && { requestBody: { required: true, content: { "application/json": { schema: r.body } } } }),
      ...(r.path === "/api/payments/webhook" && {
        requestBody: {
          required: true,
          content: { "application/json": { example: { id: "evt_1", type: "payment.succeeded", data: { order_id: "ord_...", amount: 498 } } } },
        },
      }),
      responses: {
        [r.status ?? 200]: { description: "Success", content: { [r.path.endsWith("/track") ? "text/event-stream" : "application/json"]: {} } },
        ...Object.fromEntries(statuses.map((s) => [s, { description: NAMES[s], content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } }])),
      },
    };
  }
  return {
    openapi: "3.0.3",
    info: { title: "Tomato dispatch API", version: "1.0.0", description: "Orders, rider dispatch, live tracking, payments and support. Amounts are in rupees, times are ISO 8601 UTC." },
    servers: [{ url: "/" }],
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
      schemas: {
        Error: {
          type: "object",
          properties: {
            error: {
              type: "object",
              properties: { code: { type: "string", example: "ILLEGAL_TRANSITION" }, message: { type: "string" }, details: { nullable: true }, request_id: { type: "string" } },
            },
          },
        },
      },
    },
    paths,
  };
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** Swagger UI, with a plain endpoint list in its place if the CDN cannot be reached. */
export function docsPage(routes: Route[]): string {
  const rows = routes
    .map((r) => `<tr><td><code>${r.method}</code></td><td><code>${esc(r.path)}</code></td><td>${esc(r.summary)}</td><td>${r.auth === "public" ? "public" : r.auth.join(", ")}</td></tr>`)
    .join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tomato dispatch API</title><link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css">
<style>body{margin:0;font:16px/1.5 system-ui,sans-serif}#ui>main{max-width:1000px;margin:auto;padding:24px}td{padding:6px 12px 6px 0;vertical-align:top}</style></head>
<body><div id="ui"><main><h1>Tomato dispatch API</h1><p>Full schema: <a href="/openapi.json">/openapi.json</a></p><table>${rows}</table></main></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>if(window.SwaggerUIBundle)SwaggerUIBundle({url:"/openapi.json",dom_id:"#ui",persistAuthorization:true})</script></body></html>`;
}
