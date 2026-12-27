import { config } from "../config";
import { ApiError, badRequest, errText, forbidden, log } from "../lib/errors";
import type { Point } from "../lib/geo";
import type { Route } from "../lib/http";
import { key, publish, redis } from "../lib/redis";
import { lat, lng } from "../lib/schema";

/**
 * Live positions exist only in Redis. A ping is a GEOADD plus a last-seen ZADD and
 * never touches Postgres, so 5-second pings cost the order database nothing.
 */
const GEO = key("riders:geo");
const SEEN = key("riders:seen");
/** Where riders move after 60 silent seconds: out of the search index, last position still readable. */
const OFFLINE_GEO = key("riders:offline:geo");
const OFFLINE_SEEN = key("riders:offline:seen");

export type Ping = Point & { riderId: string };
export type RiderLocation = Point & { seenAt: number; online: boolean };

let pending = new Map<string, Ping>();
let flush: Promise<void> | null = null;
let inFlight: Promise<void> = Promise.resolve();

async function write(batch: Ping[]): Promise<void> {
  const now = Date.now();
  await Promise.all([
    redis("GEOADD", GEO, ...batch.flatMap((p) => [p.lng, p.lat, p.riderId])),
    redis("ZADD", SEEN, ...batch.flatMap((p) => [now, p.riderId])),
  ]);
  for (const p of batch) void publish(`rider:${p.riderId}`, { type: "location", lat: p.lat, lng: p.lng, seenAt: now });
}

/**
 * Group commit: while one write is in flight, new pings collect into the next batch
 * (latest per rider wins). Idle cost is zero delay; under load, hundreds of pings
 * become one variadic GEOADD. Callers resolve once their ping is stored.
 */
export function recordPings(pings: Ping[]): Promise<void> {
  if (!pings.length) return Promise.resolve();
  for (const p of pings) pending.set(p.riderId, p);
  flush ??= inFlight
    .catch(() => {})
    .then(() => {
      const batch = [...pending.values()];
      pending = new Map();
      flush = null;
      return (inFlight = write(batch));
    });
  return flush;
}

/** Riders within the radius, nearest first. Staleness is checked here too, so it never waits for the sweeper. */
export async function nearbyRiders(p: Point, radiusM: number, limit: number) {
  const hits: [string, string][] = await redis(
    "GEOSEARCH", GEO, "FROMLONLAT", p.lng, p.lat, "BYRADIUS", radiusM, "m", "ASC", "COUNT", limit, "WITHDIST",
  );
  if (!hits.length) return { riders: [], exhausted: true };
  const seen: (number | string | null)[] = await redis("ZMSCORE", SEEN, ...hits.map((h) => h[0]));
  const cutoff = Date.now() - config.riderOfflineMs;
  return {
    riders: hits.flatMap(([id, d], i) => (Number(seen[i] ?? 0) > cutoff ? [{ id, distanceM: Number(d) }] : [])),
    exhausted: hits.length < limit,
  };
}

export async function riderLocation(riderId: string): Promise<RiderLocation | null> {
  const read = async (geo: string, seen: string) => {
    const [pos, at] = await Promise.all([redis("GEOPOS", geo, riderId), redis("ZSCORE", seen, riderId)]);
    return pos?.[0] ? { lng: Number(pos[0][0]), lat: Number(pos[0][1]), seenAt: Number(at ?? 0) } : null;
  };
  const loc = (await read(GEO, SEEN)) ?? (await read(OFFLINE_GEO, OFFLINE_SEEN));
  return loc && { ...loc, online: loc.seenAt > Date.now() - config.riderOfflineMs };
}

export const onlineRiderCount = async (): Promise<number> =>
  Number(await redis("ZCOUNT", SEEN, `(${Date.now() - config.riderOfflineMs}`, "+inf"));

/** One script, so a ping cannot land between the check and the move. */
const SWEEP = `local ids = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 1000)
for _, id in ipairs(ids) do
  local geo = redis.call('ZSCORE', KEYS[1], id)
  if geo then redis.call('ZADD', KEYS[3], geo, id) end
  redis.call('ZADD', KEYS[4], redis.call('ZSCORE', KEYS[2], id), id)
  redis.call('ZREM', KEYS[1], id)
  redis.call('ZREM', KEYS[2], id)
end
return ids`;

export function startOfflineSweeper(): () => void {
  const timer = setInterval(async () => {
    try {
      const gone: string[] = await redis("EVAL", SWEEP, 4, GEO, SEEN, OFFLINE_GEO, OFFLINE_SEEN, Date.now() - config.riderOfflineMs);
      if (gone.length) log("info", "riders went offline", { count: gone.length });
    } catch (e) {
      log("warn", "offline sweep failed", { error: errText(e) });
    }
  }, 5_000);
  return () => clearInterval(timer);
}

export const locationRoutes: Route[] = [
  {
    method: "POST",
    path: "/api/riders/:id/location",
    tag: "Riders",
    summary: "Report a rider's position (send every 5 seconds)",
    description: "Also the rider's heartbeat: 60 seconds without a ping and the rider is offline and gets no new offers.",
    auth: ["rider", "admin"],
    limit: { name: "ping", max: 200, windowS: 10, local: true },
    errors: [400, 403, 429, 503],
    normalize: (b) => ({ ...b, lat: b.lat ?? b.latitude, lng: b.lng ?? b.lon ?? b.longitude }),
    body: { type: "object", required: ["lat", "lng"], properties: { lat, lng } },
    handler: async ({ params, body, auth }) => {
      if (auth.role === "rider" && auth.id !== params.id) throw forbidden("Riders can only report their own location");
      // Redis GEO uses Web Mercator, which stops short of the poles.
      if (Math.abs(body.lat) > 85.05) throw badRequest("Request validation failed", [{ path: "body.lat", message: "is outside the serviceable range" }]);
      try {
        await recordPings([{ riderId: params.id!, lat: body.lat, lng: body.lng }]);
      } catch (e) {
        log("error", "location write failed", { error: errText(e) });
        throw new ApiError(503, "LOCATION_STORE_UNAVAILABLE", "Location store is unavailable, retry on the next ping");
      }
      return { ok: true, online: true };
    },
  },
];
