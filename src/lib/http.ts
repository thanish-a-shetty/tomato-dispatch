import { randomUUID } from "node:crypto";
import { ApiError, badRequest, errText, forbidden, log } from "./errors";
import { verifyToken, type Auth, type Role } from "./jwt";
import { enforce, type Limit } from "./ratelimit";
import { validate, type Schema } from "./schema";

export type Ctx = {
  req: Request;
  server: any;
  params: Record<string, string>;
  query: URLSearchParams;
  body: any;
  rawBody: string;
  auth: Auth;
};
export type Route = {
  method: "GET" | "POST" | "PUT";
  path: string;
  tag: string;
  summary: string;
  description?: string;
  /** Roles allowed in, or "public". Ownership checks live in the handler. */
  auth: "public" | Role[];
  body?: Schema;
  /** Maps accepted aliases onto the documented body before validation. */
  normalize?: (body: any) => any;
  headers?: { name: string; description: string; required: boolean }[];
  query?: { name: string; description: string }[];
  /** EventSource cannot send headers, so SSE routes may take ?token= instead. */
  tokenInQuery?: boolean;
  limit?: Limit;
  status?: number;
  errors?: number[];
  handler: (c: Ctx) => unknown;
};

export const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers });

const ANY = { id: "", role: "customer" } as Auth;

export function createHandler(routes: Route[]) {
  const table = routes.map((route) => {
    const names: string[] = [];
    const pattern = route.path.replace(/:(\w+)/g, (_, n) => (names.push(n), "([^/]+)"));
    return { route, names, regex: new RegExp(`^${pattern}/?$`) };
  });

  async function run(req: Request, server: any, url: URL): Promise<Response> {
    const allowed = new Set<string>();
    for (const { route, names, regex } of table) {
      const m = regex.exec(url.pathname);
      if (!m) continue;
      if (route.method !== req.method) {
        allowed.add(route.method);
        continue;
      }
      const params: Record<string, string> = {};
      names.forEach((n, i) => {
        try {
          params[n] = decodeURIComponent(m[i + 1]!);
        } catch {
          throw badRequest("Malformed URL");
        }
      });

      let auth = ANY;
      if (route.auth !== "public") {
        const header = req.headers.get("authorization");
        const token = header?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? (route.tokenInQuery ? url.searchParams.get("token") : null);
        const verified = token ? verifyToken(token) : null;
        if (!verified)
          throw new ApiError(401, "UNAUTHENTICATED", token ? "Token is invalid or expired" : "Send Authorization: Bearer <token>");
        if (!route.auth.includes(verified.role))
          throw forbidden(`This endpoint is for: ${route.auth.join(", ")}. Your role is ${verified.role}`);
        auth = verified;
      }
      if (route.limit) await enforce(route.limit, auth.id || clientIp(req, server));

      let rawBody = "";
      let body: any;
      if (req.method !== "GET") {
        rawBody = await req.text();
        if (route.body) {
          try {
            body = JSON.parse(rawBody);
          } catch {
            throw badRequest("Body must be valid JSON");
          }
          if (route.normalize && body && typeof body === "object") body = route.normalize(body);
          const issues = validate(route.body, body);
          if (issues.length) throw badRequest("Request validation failed", issues);
        }
      }
      const out = await route.handler({ req, server, params, query: url.searchParams, body, rawBody, auth });
      return out instanceof Response ? out : reply(route.status ?? 200, out);
    }
    if (allowed.size)
      throw new ApiError(405, "METHOD_NOT_ALLOWED", `Use ${[...allowed].join(" or ")}`, undefined, { allow: [...allowed].join(", ") });
    throw new ApiError(404, "NOT_FOUND", `No route for ${req.method} ${url.pathname}`);
  }

  return async function fetch(req: Request, server: any): Promise<Response> {
    const url = new URL(req.url);
    const requestId = randomUUID();
    let res: Response;
    if (req.method === "OPTIONS") res = new Response(null, { status: 204 });
    else
      try {
        res = await run(req, server, url);
      } catch (e) {
        let err: ApiError;
        if (e instanceof ApiError) err = e;
        else {
          log("error", "unhandled error", { request_id: requestId, path: url.pathname, error: errText(e), stack: (e as Error)?.stack });
          err = new ApiError(500, "INTERNAL_ERROR", "Something went wrong on our side");
        }
        res = reply(
          err.status,
          { error: { code: err.code, message: err.message, details: err.details ?? null, request_id: requestId } },
          err.headers,
        );
      }
    res.headers.set("x-request-id", requestId);
    res.headers.set("access-control-allow-origin", "*");
    res.headers.set("access-control-allow-headers", "authorization, content-type, idempotency-key");
    res.headers.set("access-control-allow-methods", "GET, POST, PUT, OPTIONS");
    return res;
  };
}

/** The last X-Forwarded-For hop is the one our own proxy added; earlier ones can be forged. */
const clientIp = (req: Request, server: any): string =>
  req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || server.requestIP(req)?.address || "unknown";
