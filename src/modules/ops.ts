import { config } from "../config";
import { sql } from "../lib/db";
import { ApiError, errText } from "../lib/errors";
import type { Route } from "../lib/http";
import { redis } from "../lib/redis";
import { analyseDelay, offerStats } from "./delays";
import { onlineRiderCount } from "./locations";
import { loadLive } from "./orders";
import { queueDepth } from "./queue";
import { openStreams } from "./tracking";

export const opsRoutes: Route[] = [
  {
    method: "GET",
    path: "/healthz",
    tag: "Ops",
    summary: "Health of the process, Postgres and Redis",
    auth: "public",
    errors: [503],
    handler: async () => {
      const check = (p: Promise<unknown>) =>
        Promise.race([p, Bun.sleep(2000).then(() => Promise.reject(new Error("timed out")))]).then(() => "ok", (e) => errText(e));
      const [postgres, redisState] = await Promise.all([check(sql`SELECT 1`.execute()), check(redis("PING"))]);
      if (postgres !== "ok" || redisState !== "ok") throw new ApiError(503, "UNHEALTHY", "A dependency is down", { postgres, redis: redisState });
      return { status: "ok", postgres, redis: redisState, role: config.role };
    },
  },
  {
    method: "GET",
    path: "/api/ops/summary",
    tag: "Ops",
    summary: "Orders, riders, queue and assignment times over the last 24 hours",
    auth: ["admin"],
    handler: async () => {
      const [statuses, offers, [assign], [waiting], [breaches], online, depth] = await Promise.all([
        sql`SELECT status, count(*)::int AS n FROM orders WHERE created_at > now() - interval '24 hours' GROUP BY status`,
        sql`SELECT state, count(*)::int AS n FROM offers WHERE created_at > now() - interval '24 hours' GROUP BY state`,
        sql`SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY s)::float8 AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY s)::float8 AS p95
            FROM (SELECT extract(epoch FROM min(f.created_at) - o.ready_at) AS s FROM orders o JOIN offers f ON f.order_id = o.id
                  WHERE o.ready_at > now() - interval '24 hours' GROUP BY o.id) t`,
        sql`SELECT count(*)::int AS n, coalesce(extract(epoch FROM now() - min(ready_at)), 0)::float8 AS oldest FROM orders WHERE status = 'READY' AND rider_id IS NULL`,
        // Independent audit of the two dispatch guarantees. Both must always be zero.
        sql`SELECT (SELECT count(*) FROM (SELECT order_id FROM offers WHERE state = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) d)::int AS double_assigned,
              (SELECT count(*) FROM (SELECT o.rider_id FROM orders o JOIN riders r ON r.id = o.rider_id WHERE o.status IN ('READY','PICKED_UP')
                 GROUP BY o.rider_id, r.capacity HAVING count(*) > r.capacity) c)::int AS riders_over_capacity`,
        onlineRiderCount(),
        queueDepth(),
      ]);
      const tally = (rows: any, k: string) => Object.fromEntries(rows.map((r: any) => [r[k], r.n]));
      return {
        orders_by_status: tally(statuses, "status"),
        offers_by_state: tally(offers, "state"),
        ready_to_first_offer_seconds: { p50: assign.p50, p95: assign.p95 },
        waiting_for_rider: { count: waiting.n, oldest_seconds: Math.round(waiting.oldest) },
        invariants: breaches,
        online_riders: online,
        queue_depth: depth,
        open_tracking_streams: openStreams(),
      };
    },
  },
  {
    method: "GET",
    path: "/api/ops/delays",
    tag: "Ops",
    summary: "Orders grouped by delay reason",
    description: "Classifies the newest 300 orders of the last 24 hours that are late, or have a stage that overran.",
    auth: ["admin"],
    handler: async () => {
      const ids = (await sql`SELECT id FROM orders WHERE created_at > now() - interval '24 hours' AND status <> 'CANCELLED' ORDER BY created_at DESC LIMIT 300`).map((r: any) => r.id as string);
      const stats = await offerStats(ids);
      const orders = [];
      for (let i = 0; i < ids.length; i += 10)
        for (const live of await Promise.all(ids.slice(i, i + 10).map(loadLive))) {
          if (!live) continue;
          const d = analyseDelay(live, stats.get(live.row.id) ?? { missed: 0, batched: false });
          if (d.is_late || d.reason) orders.push({ order_id: live.row.id, status: live.row.status, restaurant_id: live.row.restaurant_id, is_late: d.is_late, late_by_minutes: d.late_by_minutes, reason: d.reason ?? "UNCLASSIFIED" });
        }
      const by: Record<string, number> = {};
      for (const o of orders) by[o.reason] = (by[o.reason] ?? 0) + 1;
      return { checked: ids.length, delayed: orders.length, by_reason: by, orders };
    },
  },
];
