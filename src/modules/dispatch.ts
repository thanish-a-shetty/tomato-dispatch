import { config } from "../config";
import { newId, sql, textArray, type Tx } from "../lib/db";
import { badRequest, conflict, errText, forbidden, log, notFound } from "../lib/errors";
import { distanceM, type Point } from "../lib/geo";
import type { Route } from "../lib/http";
import { nearbyRiders, riderLocation } from "./locations";
import { announce, endLiveOffer, loadLive, lockOrder, orderJson, recordEvent, riderLegs } from "./orders";
import { planRoute } from "./eta";
import { enqueueDispatch, startConsumer, wakeOldestNear } from "./queue";
import { rupees } from "./users";

type Candidate = { id: string; distanceM: number; batched: boolean; score: number };

/** READY orders with no rider and no offer out, near a point. */
async function waitingNear(p: Point): Promise<number> {
  const dLat = config.surgeRadiusM / 111_320;
  const dLng = dLat / Math.max(0.01, Math.cos((p.lat * Math.PI) / 180));
  const [r] = await sql`SELECT count(*)::int AS n FROM orders o
    WHERE status = 'READY' AND rider_id IS NULL
      AND pickup_lat BETWEEN ${p.lat - dLat} AND ${p.lat + dLat} AND pickup_lng BETWEEN ${p.lng - dLng} AND ${p.lng + dLng}
      AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.state = 'PENDING')`;
  return r.n;
}

/** 1.0 while free riders cover the waiting orders, rising to 2.0 as orders outnumber them. */
export const surgeLevel = (waiting: number, freeRiders: number): number =>
  Math.round(Math.min(2, 1 + Math.max(0, waiting / Math.max(1, freeRiders) - 1) * 0.25) * 10) / 10;

async function ridersWithRoom(ids: string[]): Promise<Map<string, { holding: { pickup: Point; drop: Point }[] }>> {
  if (!ids.length) return new Map();
  // `holding`: food this rider has accepted or been offered but not collected yet.
  const rows = await sql`SELECT r.id, CASE WHEN r.load = 0 THEN NULL ELSE (
      SELECT json_agg(json_build_object('pickup', json_build_object('lat', o.pickup_lat, 'lng', o.pickup_lng),
                                        'drop',   json_build_object('lat', o.drop_lat,   'lng', o.drop_lng)))
      FROM orders o WHERE o.status = 'READY' AND (o.rider_id = r.id
        OR o.id IN (SELECT f.order_id FROM offers f WHERE f.rider_id = r.id AND f.state = 'PENDING'))
    ) END AS holding
    FROM riders r WHERE r.id = ANY(${textArray(ids)}) AND r.load < r.capacity`;
  return new Map(rows.map((r: any) => [r.id, { holding: r.holding ?? [] }]));
}

export async function surgeAt(p: Point) {
  const [waiting, { riders }] = await Promise.all([waitingNear(p), nearbyRiders(p, config.surgeRadiusM, 500)]);
  const free = (await ridersWithRoom(riders.map((r) => r.id))).size;
  return { surge: surgeLevel(waiting, free), waiting_orders: waiting, free_riders: free, radius_m: config.surgeRadiusM };
}

/**
 * Finds the best rider for a READY order and sends the offer. Reads here take no locks and
 * may be stale by the time we write; tryOffer() re-checks everything that matters.
 */
export async function dispatchOrder(orderId: string): Promise<void> {
  const [o] = await sql`SELECT id, status, rider_id, ready_at, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders WHERE id = ${orderId}`;
  if (!o || o.status !== "READY" || o.rider_id) return;
  const pickup = { lat: o.pickup_lat, lng: o.pickup_lng };
  const drop = { lat: o.drop_lat, lng: o.drop_lng };

  const now = Date.now();
  // Riders who already had this offer wait out a cooldown, and go behind everyone who has not.
  const coolingUntil = new Map<string, number>();
  for (const p of await sql`SELECT rider_id, state, decided_at FROM offers WHERE order_id = ${orderId}`) {
    if (p.state === "PENDING" || p.state === "ACCEPTED") return;
    const until = +new Date(p.decided_at) + (p.state === "EXPIRED" ? config.retryExpiredMs : config.retryDeclinedMs);
    coolingUntil.set(p.rider_id, Math.max(until, coolingUntil.get(p.rider_id) ?? 0));
  }

  const waiting = await waitingNear(pickup);
  for (const limit of [64, 512, 5000]) {
    const { riders, exhausted } = await nearbyRiders(pickup, config.maxRadiusM, limit);
    const room = await ridersWithRoom(riders.map((r) => r.id));
    const free = riders.filter((r) => room.has(r.id));
    const surge = surgeLevel(waiting, free.filter((r) => r.distanceM <= config.surgeRadiusM).length);

    // The radius widens by 1 km for every 15 s of waiting, or straight to the maximum in a surge.
    const waitedS = (now - +new Date(o.ready_at)) / 1000;
    const radius = surge > 1 ? config.maxRadiusM : Math.min(config.maxRadiusM, config.baseRadiusM + Math.floor(waitedS / 15) * 1000);
    // Sharing a rider matters more when riders are scarce.
    const bonus = config.batchBonusM * surge;

    const candidates: Candidate[] = free
      .filter((r) => r.distanceM <= radius)
      .map((r) => {
        const batched = room.get(r.id)!.holding.some(
          (h) => distanceM(h.pickup, pickup) <= config.batchPickupRadiusM && distanceM(h.drop, drop) <= config.batchDropRadiusM,
        );
        return { ...r, batched, score: r.distanceM - (batched ? bonus : 0) };
      });
    const fresh = candidates.filter((c) => !coolingUntil.has(c.id));
    const pool = fresh.length ? fresh : exhausted ? candidates.filter((c) => coolingUntil.get(c.id)! <= now) : [];
    pool.sort((a, b) => a.score - b.score);

    // Another order may take a rider's last slot first. That fails cleanly, so try the next rider.
    for (const c of pool.slice(0, 64)) {
      const result = await tryOffer(orderId, c, surge, distanceM(pickup, drop));
      if (result === "offered" || result === "order_taken") return;
    }
    if (exhausted) break;
  }
  // No one right now. Look again in 1 s at first, easing to 30 s, so orders in places with no
  // riders cannot crowd out the rest. A rider who frees up wakes the oldest nearby order at once.
  await sql`UPDATE orders SET next_try_at = now() + LEAST(interval '30 seconds', GREATEST(interval '1 second', (now() - ready_at) / 20))
    WHERE id = ${orderId}`;
}

/**
 * The only code that gives an order to a rider. Three things make it safe with any number
 * of workers: the order row lock, the conditional load increment, and the unique index
 * on live offers. The last two are enforced by Postgres even if this code has a bug.
 */
export async function tryOffer(orderId: string, c: Candidate, surge: number, tripM: number): Promise<"offered" | "rider_full" | "order_taken"> {
  const result = await sql.begin(async (tx: Tx) => {
    const order = await lockOrder(tx, orderId);
    if (order.status !== "READY" || order.rider_id) return "order_taken";
    const [live] = await tx`SELECT 1 FROM offers WHERE order_id = ${orderId} AND state IN ('PENDING','ACCEPTED')`;
    if (live) return "order_taken";
    const [slot] = await tx`UPDATE riders SET load = load + 1 WHERE id = ${c.id} AND load < capacity RETURNING id`;
    if (!slot) return "rider_full";
    const payout = Math.round((3000 + ((c.distanceM + tripM) / 1000) * 800) * surge);
    await tx`INSERT INTO offers (id, order_id, rider_id, distance_m, batched, surge, payout_paise, expires_at)
      VALUES (${newId("ofr")}, ${orderId}, ${c.id}, ${Math.round(c.distanceM)}, ${c.batched}, ${surge}, ${payout},
              clock_timestamp() + make_interval(secs => ${config.offerTimeoutMs / 1000}::float8))`;
    return "offered";
  });
  return result as "offered" | "rider_full" | "order_taken";
}

/**
 * Accept and expiry both lock the order first, so exactly one of them wins. The deadline is
 * checked against the database clock here, so a late accept fails even if the expiry timer
 * has not run yet.
 */
export async function acceptOffer(riderId: string, offerId: string): Promise<string> {
  const orderId = await sql.begin(async (tx: Tx) => {
    const [found] = await tx`SELECT order_id, rider_id FROM offers WHERE id = ${offerId}`;
    if (!found) throw notFound("Offer");
    if (found.rider_id !== riderId) throw forbidden("This offer was made to another rider");
    const order = await lockOrder(tx, found.order_id);
    const [offer] = await tx`SELECT state, expires_at <= clock_timestamp() AS late FROM offers WHERE id = ${offerId}`;
    if (offer.state === "ACCEPTED") return order.id; // The rider's app retried: same answer, no second effect.
    if (offer.state === "EXPIRED" || (offer.state === "PENDING" && offer.late))
      throw conflict("OFFER_EXPIRED", "This offer has expired and is going to another rider");
    if (offer.state !== "PENDING") throw conflict("OFFER_CLOSED", `This offer was already ${offer.state.toLowerCase()}`);
    if (order.status !== "READY" || order.rider_id) throw conflict("ORDER_UNAVAILABLE", "This order is no longer available");
    // The rider's slot was reserved when the offer was made, so accepting cannot exceed capacity.
    await tx`UPDATE offers SET state = 'ACCEPTED', decided_at = clock_timestamp() WHERE id = ${offerId}`;
    await tx`UPDATE orders SET rider_id = ${riderId}, assigned_at = clock_timestamp(), updated_at = now() WHERE id = ${order.id}`;
    await recordEvent(tx, order.id, "RIDER_ASSIGNED", "rider", riderId);
    return order.id;
  });
  announce(orderId, [riderId]);
  return orderId;
}

/** Closes a pending offer and frees the slot. Returns false if it was already settled. */
async function closeOffer(offerId: string, orderId: string, state: "EXPIRED" | "DECLINED"): Promise<boolean> {
  return sql.begin(async (tx: Tx) => {
    await lockOrder(tx, orderId);
    const [o] = await tx`UPDATE offers SET state = ${state}, decided_at = clock_timestamp()
      WHERE id = ${offerId} AND state = 'PENDING' AND (${state} = 'DECLINED' OR expires_at <= clock_timestamp()) RETURNING rider_id`;
    if (!o) return false;
    await tx`UPDATE riders SET load = load - 1 WHERE id = ${o.rider_id}`;
    return true;
  }) as Promise<boolean>;
}

async function expireOffers(): Promise<void> {
  const due = await sql`SELECT id, order_id FROM offers WHERE state = 'PENDING' AND expires_at <= clock_timestamp() ORDER BY expires_at LIMIT 100`;
  for (let i = 0; i < due.length; i += 8)
    await Promise.all(
      due.slice(i, i + 8).map(async (o: any) => {
        if (await closeOffer(o.id, o.order_id, "EXPIRED")) await enqueueDispatch(o.order_id);
      }),
    );
}

/** Re-queues waiting orders whose retry is due, most overdue first. This also repairs anything Redis lost. */
async function sweepWaiting(): Promise<void> {
  const rows = await sql`SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL AND next_try_at <= now()
    AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.state = 'PENDING') ORDER BY next_try_at LIMIT 500`;
  for (const r of rows) await enqueueDispatch(r.id);
}

export async function startDispatchWorker(): Promise<() => Promise<void>> {
  let running = true;
  const every = async (ms: number, name: string, fn: () => Promise<void>) => {
    while (running) {
      await fn().catch((e) => log("error", `${name} failed`, { error: errText(e) }));
      await Bun.sleep(ms);
    }
  };
  const stopConsumer = await startConsumer(dispatchOrder);
  const loops = [every(250, "offer expiry", expireOffers), every(1000, "waiting sweep", sweepWaiting)];
  return async () => {
    running = false;
    await Promise.all([stopConsumer(), ...loops]);
  };
}

const own = (auth: { id: string; role: string }, id: string) => {
  if (auth.role !== "admin" && auth.id !== id) throw forbidden("Riders can only use their own offers and route");
};

export const dispatchRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/riders/:id/offers",
    tag: "Riders",
    summary: "Offers waiting for this rider's answer",
    description: "Returns offer_id and order_id. Add ?details=true for distance, payout, expiry and batching.",
    auth: ["rider", "admin"],
    query: [{ name: "details", description: "true to include offer details" }],
    errors: [403],
    handler: async ({ params, auth, query }) => {
      own(auth, params.id!);
      const rows = await sql`SELECT id, order_id, distance_m, batched, surge, payout_paise, expires_at FROM offers
        WHERE rider_id = ${params.id!} AND state = 'PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`;
      const details = query.get("details") === "true";
      return {
        offers: rows.map((r: any) => ({
          offer_id: r.id,
          order_id: r.order_id,
          ...(details && { distance_m: r.distance_m, batched: r.batched, surge: r.surge, payout: rupees(r.payout_paise), expires_at: new Date(r.expires_at).toISOString() }),
        })),
      };
    },
  },
  {
    method: "POST",
    path: "/api/riders/:id/offers/:offerId/accept",
    tag: "Riders",
    summary: "Accept an offer within 30 seconds",
    description: "Late: 409 OFFER_EXPIRED. Retrying an accept that already succeeded returns 200 again.",
    auth: ["rider"],
    errors: [403, 404, 409],
    handler: async ({ params, auth }) => {
      own(auth, params.id!);
      const orderId = await acceptOffer(params.id!, params.offerId!);
      return { accepted: true, offer_id: params.offerId, order_id: orderId, rider_id: params.id, order: orderJson((await loadLive(orderId))!) };
    },
  },
  {
    method: "POST",
    path: "/api/riders/:id/offers/:offerId/decline",
    tag: "Riders",
    summary: "Decline an offer so it moves on at once",
    auth: ["rider"],
    errors: [403, 404, 409],
    handler: async ({ params, auth }) => {
      own(auth, params.id!);
      const [f] = await sql`SELECT order_id, rider_id FROM offers WHERE id = ${params.offerId!}`;
      if (!f) throw notFound("Offer");
      if (f.rider_id !== params.id) throw forbidden("This offer was made to another rider");
      if (!(await closeOffer(params.offerId!, f.order_id, "DECLINED"))) throw conflict("OFFER_CLOSED", "This offer is no longer open");
      await enqueueDispatch(f.order_id);
      void wakeOldestNear(params.id!);
      return { declined: true, offer_id: params.offerId };
    },
  },
  {
    method: "GET",
    path: "/api/riders/:id/route",
    tag: "Riders",
    summary: "The quickest stop order across everything this rider is carrying",
    auth: ["rider", "admin"],
    errors: [403, 409],
    handler: async ({ params, auth }) => {
      own(auth, params.id!);
      const [legs, at] = await Promise.all([riderLegs(params.id!), riderLocation(params.id!)]);
      if (!at) throw conflict("NO_LOCATION", "Send a location ping first");
      return { stops: planRoute(at, legs).map((s) => ({ order_id: s.orderId, kind: s.kind, lat: s.at.lat, lng: s.at.lng, eta_seconds: s.etaS })) };
    },
  },
  {
    method: "GET",
    path: "/api/surge",
    tag: "Riders",
    summary: "Demand against free riders within 3 km of a point",
    auth: ["rider", "restaurant", "admin"],
    query: [
      { name: "lat", description: "Latitude" },
      { name: "lng", description: "Longitude" },
    ],
    errors: [400],
    handler: async ({ query }) => {
      const p = { lat: Number(query.get("lat") ?? NaN), lng: Number(query.get("lng") ?? NaN) };
      if (!(Math.abs(p.lat) <= 85) || !(Math.abs(p.lng) <= 180)) throw badRequest("lat and lng query parameters are required");
      return surgeAt(p);
    },
  },
  {
    method: "POST",
    path: "/api/orders/:id/release",
    tag: "Ops",
    summary: "Take an uncollected order back from its rider and dispatch it again",
    description: "For a rider who accepted and then vanished. Not possible after pickup.",
    auth: ["admin"],
    errors: [404, 409],
    handler: async ({ params, auth }) => {
      const freed = await sql.begin(async (tx: Tx) => {
        const order = await lockOrder(tx, params.id!);
        if (!order) throw notFound("Order");
        if (order.status !== "READY" || !order.rider_id) throw conflict("NOT_RELEASABLE", "Only an assigned order that has not been picked up can be released");
        await tx`UPDATE orders SET rider_id = NULL, assigned_at = NULL, updated_at = now() WHERE id = ${order.id}`;
        const rider = await endLiveOffer(tx, order.id, "REVOKED");
        await recordEvent(tx, order.id, "RIDER_RELEASED", auth.role, auth.id);
        return rider;
      });
      announce(params.id!, [freed as string]);
      await enqueueDispatch(params.id!);
      void wakeOldestNear(freed as string);
      return { released: true, order_id: params.id };
    },
  },
];
