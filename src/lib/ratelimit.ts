import { config } from "../config";
import { ApiError, errText, log } from "./errors";
import { key, redis } from "./redis";

export type Limit = { name: string; max: number; windowS: number; local?: boolean };

const SCRIPT = `local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return {n, redis.call('TTL', KEYS[1])}`;

const windows = new Map<string, { n: number; resetAt: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
}, 30_000).unref();

/**
 * Fixed window per caller. Shared through Redis, except for `local` limits
 * (location pings), which are counted in process to save a round trip.
 */
export async function enforce(limit: Limit, who: string): Promise<void> {
  if (!config.rateLimits) return;
  let count: number;
  let ttl: number;
  if (limit.local) {
    const k = `${limit.name}:${who}`;
    const now = Date.now();
    let w = windows.get(k);
    if (!w || w.resetAt <= now) windows.set(k, (w = { n: 0, resetAt: now + limit.windowS * 1000 }));
    count = ++w.n;
    ttl = Math.ceil((w.resetAt - now) / 1000);
  } else {
    try {
      [count, ttl] = (await redis("EVAL", SCRIPT, 1, key(`rl:${limit.name}:${who}`), limit.windowS)).map(Number);
    } catch (e) {
      log("warn", "rate limiter unavailable, allowing request", { error: errText(e) });
      return;
    }
  }
  if (count > limit.max)
    throw new ApiError(429, "RATE_LIMITED", `Too many requests, retry in ${ttl}s`, { limit: limit.max, window_seconds: limit.windowS }, {
      "retry-after": String(Math.max(1, ttl)),
    });
}
