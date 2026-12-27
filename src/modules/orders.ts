import { createHash } from "node:crypto";
import { config } from "../config";
import { newId, sql, type Tx } from "../lib/db";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../lib/errors";
import { reply, type Route } from "../lib/http";
import type { Auth, Role } from "../lib/jwt";
import { publish } from "../lib/redis";
import { point } from "../lib/schema";
import { estimate, type Leg } from "./eta";
import { riderLocation, type RiderLocation } from "./locations";
import { enqueueDispatch, wakeOldestNear } from "./queue";
import { paise, rupees } from "./users";

export type Status = "PLACED" | "ACCEPTED" | "READY" | "PICKED_UP" | "DELIVERED" | "CANCELLED";
export const STATUSES: Status[] = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"];
type Actor = Role | "system";

/**
 * The whole state machine: from -> to -> who may do it. Anything absent is illegal.
 * Nothing can be cancelled once the rider has the food.
 */
export const TRANSITIONS: Record<Status, Partial<Record<Status, Actor[]>>> = {
  PLACED: { ACCEPTED: ["system", "restaurant", "admin"], CANCELLED: ["customer", "restaurant", "admin"] },
  ACCEPTED: { READY: ["restaurant", "admin"], CANCELLED: ["customer", "restaurant", "admin"] },
  READY: { PICKED_UP: ["rider", "admin"], CANCELLED: ["restaurant", "admin"] },
  PICKED_UP: { DELIVERED: ["rider", "admin"] },
  DELIVERED: {},
  CANCELLED: {},
};

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

/** Locks an order for the rest of the transaction. Lock order is always order, then offer, then rider. */
export const lockOrder = async (tx: Tx, id: string) => (await tx`SELECT * FROM orders WHERE id = ${id} FOR UPDATE`)[0];

export const recordEvent = (tx: Tx, orderId: string, event: string, role: string, actorId: string | null) =>
  tx`INSERT INTO order_events (order_id, event, actor_role, actor_id) VALUES (${orderId}, ${event}, ${role}, ${actorId})`;

/** Ends an order's live offer and gives the rider the slot back. Safe to call twice. */
export async function endLiveOffer(tx: Tx, orderId: string, state: "REVOKED"): Promise<string | null> {
  const [o] = await tx`UPDATE offers SET state = ${state}, decided_at = clock_timestamp()
    WHERE order_id = ${orderId} AND state IN ('PENDING','ACCEPTED') RETURNING rider_id`;
  if (!o) return null;
  await tx`UPDATE riders SET load = load - 1 WHERE id = ${o.rider_id}`;
  return o.rider_id;
}

export function announce(orderId: string, riderIds: (string | null)[] = []): void {
  void publish(`order:${orderId}`, { type: "status" });
  // The rider's other customers see their ETA change too.
  for (const id of new Set(riderIds)) if (id) void publish(`rider:${id}`, { type: "route" });
}

export async function acceptPaidOrder(tx: Tx, order: any, role: Actor, actorId: string | null): Promise<void> {
  const eta = estimate(etaInput({ ...order, status: "PLACED" }, null, [])).seconds!;
  const slack = Math.max(300, eta * 0.15);
  await tx`UPDATE orders SET status = 'ACCEPTED', accepted_at = now(), updated_at = now(),
      restaurant_confirmed_at = ${role === "restaurant" ? new Date() : null},
      promised_at = now() + make_interval(secs => ${eta + slack}::float8)
    WHERE id = ${order.id}`;
  await recordEvent(tx, order.id, "ACCEPTED", role, actorId);
}

export async function transition(orderId: string, to: Status, auth: Auth, reason?: string): Promise<void> {
  const riders = await sql.begin(async (tx: Tx) => {
    const order = await lockOrder(tx, orderId);
    if (!order) throw notFound("Order");
    if (!isParty(order, auth)) throw forbidden("This is not your order");
    const from = order.status as Status;

    // Payment already moved the order to ACCEPTED; the restaurant's first ACCEPTED confirms it.
    if (from === "ACCEPTED" && to === "ACCEPTED" && !order.restaurant_confirmed_at && auth.role === "restaurant") {
      await tx`UPDATE orders SET restaurant_confirmed_at = now(), updated_at = now() WHERE id = ${orderId}`;
      await recordEvent(tx, orderId, "RESTAURANT_CONFIRMED", auth.role, auth.id);
      return [];
    }

    const allowed = TRANSITIONS[from][to];
    if (!allowed)
      throw conflict("ILLEGAL_TRANSITION", `An order cannot go from ${from} to ${to}`, {
        from,
        to,
        allowed: Object.keys(TRANSITIONS[from]),
      });
    if (!allowed.includes(auth.role)) throw forbidden(`A ${auth.role} cannot move an order from ${from} to ${to}`);

    switch (to) {
      case "ACCEPTED":
        if (order.payment_status !== "PAID")
          throw new ApiError(409, "PAYMENT_REQUIRED", "The order can be accepted only after its payment succeeds");
        await acceptPaidOrder(tx, order, auth.role, auth.id);
        return [];
      case "READY":
        await tx`UPDATE orders SET status = 'READY', ready_at = now(), updated_at = now() WHERE id = ${orderId}`;
        break;
      case "PICKED_UP":
        if (!order.rider_id) throw conflict("NO_RIDER_ASSIGNED", "No rider has accepted this order yet");
        await tx`UPDATE orders SET status = 'PICKED_UP', picked_up_at = now(), updated_at = now() WHERE id = ${orderId}`;
        break;
      case "DELIVERED":
        await tx`UPDATE orders SET status = 'DELIVERED', delivered_at = now(), updated_at = now() WHERE id = ${orderId}`;
        await tx`UPDATE riders SET load = load - 1 WHERE id = ${order.rider_id}`;
        break;
      case "CANCELLED": {
        const freed = await endLiveOffer(tx, orderId, "REVOKED");
        await tx`UPDATE orders SET status = 'CANCELLED', cancelled_at = now(), updated_at = now(), cancel_reason = ${reason ?? null},
            payment_status = CASE WHEN payment_status = 'PAID' THEN 'REFUND_PENDING' ELSE payment_status END
          WHERE id = ${orderId}`;
        await recordEvent(tx, orderId, to, auth.role, auth.id);
        return [freed];
      }
    }
    await recordEvent(tx, orderId, to, auth.role, auth.id);
    return [order.rider_id];
  });
  announce(orderId, riders);
  // The request only queues the work. If this enqueue is lost, the worker's sweep finds the order.
  if (to === "READY") await enqueueDispatch(orderId);
  // This rider just got a slot back, so queue whoever has waited longest nearby.
  if ((to === "DELIVERED" || to === "CANCELLED") && riders[0]) void wakeOldestNear(riders[0]);
}

// ---------------------------------------------------------------- reading

export function isParty(order: any, auth: Auth): boolean {
  return (
    auth.role === "admin" ||
    (auth.role === "customer" && order.customer_id === auth.id) ||
    (auth.role === "restaurant" && order.restaurant_id === auth.id) ||
    (auth.role === "rider" && order.rider_id === auth.id)
  );
}

const etaInput = (o: any, rider: RiderLocation | null, legs: Leg[]) => ({
  id: o.id,
  status: o.status,
  pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
  drop: { lat: o.drop_lat, lng: o.drop_lng },
  prepMinutes: o.prep_minutes,
  acceptedAt: o.accepted_at ? +new Date(o.accepted_at) : null,
  rider,
  legs,
});

export async function riderLegs(riderId: string): Promise<Leg[]> {
  const rows = await sql`SELECT id, status, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders
    WHERE rider_id = ${riderId} AND status IN ('READY','PICKED_UP') ORDER BY assigned_at LIMIT 10`;
  return rows.map((r: any) => ({
    orderId: r.id,
    pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
    drop: { lat: r.drop_lat, lng: r.drop_lng },
    pickedUp: r.status === "PICKED_UP",
  }));
}

export type LiveOrder = { row: any; legs: Leg[]; location: RiderLocation | null };

export async function loadLive(orderId: string): Promise<LiveOrder | null> {
  const [row] = await sql`SELECT * FROM orders WHERE id = ${orderId}`;
  if (!row) return null;
  const moving = row.rider_id && (row.status === "READY" || row.status === "PICKED_UP");
  if (!moving) return { row, legs: [], location: null };
  // A Redis outage degrades the ETA; it must not take order reads down with it.
  const [legs, location] = await Promise.all([riderLegs(row.rider_id), riderLocation(row.rider_id).catch(() => null)]);
  return { row, legs, location };
}

/** The one place ETA and rider position are derived, shared by GET, tracking and support. */
export function liveView({ row, legs, location }: LiveOrder) {
  const now = Date.now();
  const { seconds, stopsBefore } = estimate(etaInput(row, location, legs), now);
  return {
    order_id: row.id as string,
    status: row.status as Status,
    rider_id: row.rider_id as string | null,
    rider_location: location && {
      lat: location.lat,
      lng: location.lng,
      updated_at: new Date(location.seenAt).toISOString(),
      stale: now - location.seenAt > config.riderOfflineMs,
    },
    eta_seconds: seconds,
    eta_minutes: seconds === null ? null : Math.ceil(seconds / 60),
    eta_at: seconds === null ? null : row.status === "DELIVERED" ? iso(row.delivered_at) : new Date(now + seconds * 1000).toISOString(),
    stops_before_yours: stopsBefore,
    promised_at: iso(row.promised_at),
  };
}

export function orderJson(live: LiveOrder) {
  const { row } = live;
  const { order_id, ...view } = liveView(live);
  return {
    id: order_id,
    ...view,
    total: rupees(row.total_paise),
    currency: "INR",
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    items: row.items,
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    dropoff: { lat: row.drop_lat, lng: row.drop_lng, address: row.drop_address },
    cancel_reason: row.cancel_reason,
    timeline: {
      placed_at: iso(row.created_at),
      accepted_at: iso(row.accepted_at),
      restaurant_confirmed_at: iso(row.restaurant_confirmed_at),
      ready_at: iso(row.ready_at),
      assigned_at: iso(row.assigned_at),
      picked_up_at: iso(row.picked_up_at),
      delivered_at: iso(row.delivered_at),
      cancelled_at: iso(row.cancelled_at),
    },
  };
}

/** Loads an order the caller is allowed to see, or throws 404 / 403. */
export async function loadFor(orderId: string, auth: Auth): Promise<LiveOrder> {
  const live = await loadLive(orderId);
  if (!live) throw notFound("Order");
  if (!isParty(live.row, auth)) {
    const [offered] = auth.role === "rider" ? await sql`SELECT 1 FROM offers WHERE order_id = ${orderId} AND rider_id = ${auth.id} AND state = 'PENDING'` : [];
    if (!offered) throw forbidden("This is not your order");
  }
  return live;
}

// ---------------------------------------------------------------- creating

const FALLBACK_ITEM_PAISE = 10_000;

function normalizeOrder(b: any) {
  const drop = b.dropoff ?? b.delivery_location ?? b.drop_location ?? b.location ?? b.delivery_address;
  return {
    ...b,
    restaurant_id: b.restaurant_id ?? b.restaurantId,
    items: Array.isArray(b.items)
      ? b.items.map((i: any) =>
          typeof i === "string"
            ? { name: i, quantity: 1 }
            : i && typeof i === "object"
              ? { ...i, menu_item_id: i.menu_item_id ?? i.item_id ?? i.id, quantity: i.quantity ?? i.qty ?? 1, price: i.price ?? i.unit_price }
              : i,
        )
      : b.items,
    dropoff: drop && typeof drop === "object" ? drop : undefined,
    address: typeof drop === "string" ? drop : b.address,
  };
}

async function priceItems(tx: Tx, restaurantId: string, items: any[]) {
  const menu = await tx`SELECT id, name, price_paise FROM menu_items WHERE restaurant_id = ${restaurantId}`;
  return items.map((i, n) => {
    const known =
      menu.find((m: any) => m.id === i.menu_item_id) ??
      (i.price === undefined ? menu.find((m: any) => m.name.toLowerCase() === i.name?.toLowerCase()) : undefined);
    // Prices come from the menu. Client-supplied prices are honoured only where ad-hoc items are switched on.
    if (known) return { menu_item_id: known.id, name: known.name, quantity: i.quantity, price: rupees(known.price_paise) };
    if (!config.allowAdhocItems)
      throw badRequest("Request validation failed", [{ path: `body.items[${n}].menu_item_id`, message: "is not on this restaurant's menu" }]);
    return { menu_item_id: null, name: i.name ?? i.menu_item_id ?? `Item ${n + 1}`, quantity: i.quantity, price: i.price ?? rupees(FALLBACK_ITEM_PAISE) };
  });
}

async function createOrder(auth: Auth, key: string, body: any): Promise<{ id: string; replayed: boolean }> {
  const hash = createHash("sha256").update(JSON.stringify([body.restaurant_id, body.items, body.dropoff ?? null, body.address ?? null])).digest("hex");
  return sql.begin(async (tx: Tx) => {
    const id = newId("ord");
    // A concurrent request with the same key waits here until the first commits, then sees its row.
    const [claimed] = await tx`INSERT INTO idempotency_keys (customer_id, key, request_hash, order_id)
      VALUES (${auth.id}, ${key}, ${hash}, ${id}) ON CONFLICT DO NOTHING RETURNING order_id`;
    if (!claimed) {
      const [prior] = await tx`SELECT order_id, request_hash FROM idempotency_keys WHERE customer_id = ${auth.id} AND key = ${key}`;
      if (prior.request_hash !== hash)
        throw new ApiError(422, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used with a different body");
      return { id: prior.order_id, replayed: true };
    }
    const [restaurant] = await tx`SELECT lat, lng, prep_minutes FROM users WHERE id = ${body.restaurant_id} AND role = 'restaurant'`;
    if (!restaurant) throw notFound("Restaurant");
    const [customer] = await tx`SELECT lat, lng FROM users WHERE id = ${auth.id}`;
    if (!customer) throw notFound("Customer");
    const drop = body.dropoff ?? (customer.lat === null ? null : customer);
    if (!drop) throw badRequest("Request validation failed", [{ path: "body.dropoff", message: "is required: your account has no saved location" }]);

    const items = await priceItems(tx, body.restaurant_id, body.items);
    const total = items.reduce((sum, i) => sum + paise(i.price) * i.quantity, 0);
    if (total <= 0 || total > 100_000_000) throw badRequest("Order total must be between 0.01 and 1,000,000");
    await tx`INSERT INTO orders (id, customer_id, restaurant_id, total_paise, items, pickup_lat, pickup_lng, drop_lat, drop_lng, drop_address, prep_minutes)
      VALUES (${id}, ${auth.id}, ${body.restaurant_id}, ${total}, ${items}::jsonb, ${restaurant.lat}, ${restaurant.lng},
              ${drop.lat}, ${drop.lng}, ${body.dropoff?.address ?? body.address ?? null}, ${restaurant.prep_minutes})`;
    await recordEvent(tx, id, "PLACED", auth.role, auth.id);
    return { id, replayed: false };
  });
}

export const orderRoutes: Route[] = [
  {
    method: "POST",
    path: "/api/orders",
    tag: "Orders",
    summary: "Place an order",
    description:
      "Retrying with the same Idempotency-Key and body returns the original order (with Idempotency-Replayed: true). The same key with a different body is a 422. `total` is in rupees and is what the payment webhook must match.",
    auth: ["customer"],
    limit: { name: "orders", max: 600, windowS: 60 },
    status: 201,
    errors: [400, 404, 422, 429],
    headers: [{ name: "Idempotency-Key", description: "Unique per intended order, 1-200 characters", required: true }],
    normalize: normalizeOrder,
    body: {
      type: "object",
      required: ["restaurant_id", "items"],
      properties: {
        restaurant_id: { type: "string", minLength: 1, maxLength: 100, example: "res_..." },
        items: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: {
            type: "object",
            required: ["quantity"],
            properties: {
              menu_item_id: { type: "string", maxLength: 100, description: "From GET /api/restaurants/:id/menu. Priced by the server." },
              name: { type: "string", minLength: 1, maxLength: 120, example: "Paneer Tikka Bowl" },
              quantity: { type: "integer", minimum: 1, maximum: 50, example: 2 },
              price: { type: "number", minimum: 0, maximum: 100000, description: "Rupees. Used only for items not on the menu, in test environments." },
            },
          },
        },
        dropoff: { ...point, description: "Defaults to the customer's saved location" },
      },
    },
    handler: async ({ req, auth, body }) => {
      const key = req.headers.get("idempotency-key")?.trim();
      if (!key || key.length > 200)
        throw badRequest("Request validation failed", [{ path: "headers.Idempotency-Key", message: "is required, 1-200 characters" }]);
      const { id, replayed } = await createOrder(auth, key, body);
      return reply(201, orderJson((await loadLive(id))!), { location: `/api/orders/${id}`, ...(replayed && { "idempotency-replayed": "true" }) });
    },
  },
  {
    method: "GET",
    path: "/api/orders",
    tag: "Orders",
    summary: "List your most recent orders (all orders for admins)",
    auth: ["customer", "restaurant", "rider", "admin"],
    query: [{ name: "limit", description: "1-100, default 20" }],
    handler: async ({ auth, query }) => {
      const limit = Math.max(1, Math.min(100, Math.trunc(Number(query.get("limit") ?? 20)) || 20));
      const rows = await sql`SELECT id, status, total_paise, rider_id, created_at FROM orders
        WHERE ${auth.role} = 'admin'
           OR (${auth.role} = 'customer'   AND customer_id   = ${auth.id})
           OR (${auth.role} = 'restaurant' AND restaurant_id = ${auth.id})
           OR (${auth.role} = 'rider'      AND rider_id      = ${auth.id})
        ORDER BY created_at DESC LIMIT ${limit}`;
      return { orders: rows.map((r: any) => ({ id: r.id, status: r.status, total: rupees(r.total_paise), rider_id: r.rider_id, placed_at: iso(r.created_at) })) };
    },
  },
  {
    method: "GET",
    path: "/api/orders/:id",
    tag: "Orders",
    summary: "Get an order with its live ETA",
    auth: ["customer", "restaurant", "rider", "admin"],
    errors: [403, 404],
    handler: async ({ params, auth }) => orderJson(await loadFor(params.id!, auth)),
  },
  {
    method: "POST",
    path: "/api/orders/:id/status",
    tag: "Orders",
    summary: "Move an order to its next status",
    description:
      "PLACED → ACCEPTED (after payment) → READY (restaurant) → PICKED_UP → DELIVERED (assigned rider). Customers can cancel until READY, restaurants until PICKED_UP, nobody after. Illegal moves return 409 ILLEGAL_TRANSITION with the allowed next statuses.",
    auth: ["customer", "restaurant", "rider", "admin"],
    errors: [400, 403, 404, 409],
    normalize: (b) => ({ ...b, status: typeof b.status === "string" ? b.status.toUpperCase() : b.status }),
    body: {
      type: "object",
      required: ["status"],
      properties: { status: { type: "string", enum: STATUSES, example: "READY" }, reason: { type: "string", maxLength: 300, description: "For cancellations" } },
    },
    handler: async ({ params, body, auth }) => {
      await transition(params.id!, body.status, auth, body.reason);
      return orderJson((await loadLive(params.id!))!);
    },
  },
];
