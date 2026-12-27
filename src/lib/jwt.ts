import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config";

export type Role = "customer" | "restaurant" | "rider" | "admin";
export type Auth = { id: string; role: Role };

const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
const mac = (data: string) => createHmac("sha256", config.jwtSecret).update(data).digest();
const HEADER = b64({ alg: "HS256", typ: "JWT" });
const ROLES = new Set(["customer", "restaurant", "rider", "admin"]);

export function signToken(auth: Auth, ttl = config.jwtTtlSeconds): string {
  const iat = Math.floor(Date.now() / 1000);
  const data = `${HEADER}.${b64({ sub: auth.id, role: auth.role, iat, exp: iat + ttl })}`;
  return `${data}.${mac(data).toString("base64url")}`;
}

/** Returns null for anything other than a valid, unexpired HS256 token of ours. */
export function verifyToken(token: string): Auth | null {
  const [h, p, s, extra] = token.split(".");
  // Comparing the whole header pins the algorithm, so "alg":"none" can never pass.
  if (!h || !p || !s || extra !== undefined || h !== HEADER) return null;
  const given = Buffer.from(s, "base64url");
  const want = mac(`${h}.${p}`);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  try {
    const c = JSON.parse(Buffer.from(p, "base64url").toString());
    if (typeof c.sub !== "string" || !ROLES.has(c.role) || !(c.exp > Date.now() / 1000)) return null;
    return { id: c.sub, role: c.role };
  } catch {
    return null;
  }
}
