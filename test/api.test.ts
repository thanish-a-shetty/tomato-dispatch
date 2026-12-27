import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { track, type Client } from "../scripts/client";
import { north, startServer, town, until, type Server } from "./server";

let s: Server;
let api: Client;
beforeAll(async () => {
  s = await startServer(4101, { RIDER_OFFLINE_MS: "2500" });
  api = s.api;
});
afterAll(() => s.stop());

const one = async (near = town()) => {
  const a = await api.actors({ riders: 1, restaurants: 1, customers: 2, near });
  return { near, rider: a.riders[0]!, res: a.restaurants[0]!, cus: a.customers[0]!, other: a.customers[1]! };
};

describe("auth and errors", () => {
  test("rejects missing, forged and alg:none tokens", async () => {
    const { cus } = await one();
    const [h, p] = cus.token.split(".");
    const none = Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url");
    const admin = Buffer.from(JSON.stringify({ sub: cus.id, role: "admin", exp: 9e9 })).toString("base64url");
    for (const token of [undefined, "x", `${none}.${p}.`, `${h}.${admin}.${cus.token.split(".")[2]}`]) {
      const r = await api.call("GET", "/api/orders", { token });
      expect(r.status).toBe(401);
      expect(r.body.error.code).toBe("UNAUTHENTICATED");
      expect(r.body.error.request_id).toBeString();
    }
  });
  test("keeps roles and owners apart", async () => {
    const { rider, res, cus, other } = await one();
    const { body: o } = await api.order(cus, res);
    expect((await api.order(res, res)).status).toBe(403);
    expect((await api.call("GET", `/api/orders/${o.id}`, { token: other.token })).status).toBe(403);
    expect((await api.call("GET", `/api/orders/${o.id}/track`, { token: other.token })).status).toBe(403);
    expect((await api.call("GET", `/api/riders/${rider.id}/offers`, { token: cus.token })).status).toBe(403);
    expect((await api.call("GET", "/api/ops/summary", { token: cus.token })).status).toBe(403);
    expect((await api.call("GET", "/api/orders/nope", { token: cus.token })).status).toBe(404);
  });
  test("validates input with one error shape", async () => {
    const { rider, res, cus } = await one();
    const bad = [
      await api.order(cus, res, { body: { items: [] } }),
      await api.order(cus, res, { body: { items: [{ name: "x", price: -1, quantity: 1 }] } }),
      await api.order(cus, res, { body: { items: [{ name: "x", price: 1, quantity: 1.5 }] } }),
      await api.order(cus, res, { body: { restaurant_id: undefined } }),
      await api.call("POST", "/api/orders", { token: cus.token, raw: "{oops", headers: { "idempotency-key": "a" } }),
      await api.call("POST", "/api/orders", { token: cus.token, body: { restaurant_id: res.id, items: [{ name: "x", price: 5, quantity: 1 }] } }),
      await api.ping(rider, { lat: 91, lng: 0 }),
      await api.ping(rider, { lat: "12" as any, lng: 0 }),
    ];
    for (const r of bad) {
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("VALIDATION_ERROR");
    }
  });
  test("registers and logs in; admin cannot be self-assigned", async () => {
    const email = `u${Date.now()}@test.local`;
    const body = { role: "customer", name: "Asha", email, password: "long-enough" };
    expect((await api.call("POST", "/api/auth/register", { body: { ...body, role: "admin" } })).status).toBe(400);
    expect((await api.call("POST", "/api/auth/register", { body })).status).toBe(201);
    expect((await api.call("POST", "/api/auth/register", { body })).status).toBe(409);
    expect((await api.call("POST", "/api/auth/login", { body: { email, password: "wrong" } })).status).toBe(401);
    expect((await api.call("POST", "/api/auth/login", { body: { email, password: "long-enough" } })).body.token).toBeString();
  });
  test("serves docs that cover the contract", async () => {
    expect((await api.call("GET", "/docs")).status).toBe(200);
    const { paths } = (await api.call("GET", "/openapi.json")).body;
    for (const p of ["/api/orders", "/api/orders/{id}/status", "/api/riders/{id}/location", "/api/riders/{id}/offers/{offerId}/accept", "/api/orders/{id}", "/api/orders/{id}/track", "/api/payments/webhook", "/api/support/ask"])
      expect(paths[p]).toBeDefined();
  });
});

describe("orders", () => {
  test("20 parallel creates with one key make one order", async () => {
    const { res, cus, other } = await one();
    const all = await Promise.all(Array.from({ length: 20 }, () => api.order(cus, res, { key: "same" })));
    expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
    expect(all.filter((r) => !r.headers.get("idempotency-replayed")).length).toBe(1);
    expect((await api.call("GET", "/api/orders", { token: cus.token })).body.orders.length).toBe(1);
    // Same key, different body is a client bug; same key, different customer is unrelated.
    expect((await api.order(cus, res, { key: "same", body: { items: [{ name: "Other", price: 9, quantity: 1 }] } })).status).toBe(422);
    expect((await api.order(other, res, { key: "same" })).body.id).not.toBe(all[0]!.body.id);
  });
  test("menu items are priced by the server", async () => {
    const { res, cus } = await one();
    const [item] = (await api.call("GET", `/api/restaurants/${res.id}/menu`, { token: cus.token })).body.items;
    const { body } = await api.order(cus, res, { body: { items: [{ menu_item_id: item.id, quantity: 2, price: 1 }] } });
    expect(body.total).toBe(item.price * 2);
  });
  test("only legal transitions pass, in every state", async () => {
    const { near, rider, res, cus } = await one();
    const { body: o } = await api.order(cus, res);
    const refuse = async (...to: string[]) => {
      for (const t of to) expect([t, (await api.status(o.id, t, res)).status]).toEqual([t, 409]);
    };
    await refuse("PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED");
    await api.webhook(o.id, o.total);
    expect((await api.get(o.id, cus)).status).toBe("ACCEPTED");
    expect((await api.status(o.id, "ACCEPTED", res)).status).toBe(200); // the restaurant's confirmation
    await refuse("PLACED", "ACCEPTED", "PICKED_UP", "DELIVERED");
    expect((await api.status(o.id, "READY", cus)).status).toBe(403);
    await api.ping(rider, near);
    expect((await api.status(o.id, "READY", res)).status).toBe(200);
    await refuse("PLACED", "ACCEPTED", "READY", "DELIVERED");
    expect((await api.status(o.id, "PICKED_UP", rider)).status).toBe(403); // offered, not yet accepted
    const [offer] = await until("offer", async () => { const f = await api.offers(rider); return f.length ? f : null; });
    expect((await api.accept(rider, offer!.offer_id)).status).toBe(200);
    expect((await api.status(o.id, "PICKED_UP", rider)).status).toBe(200);
    await refuse("PLACED", "ACCEPTED", "READY", "PICKED_UP", "CANCELLED");
    expect((await api.status(o.id, "DELIVERED", rider)).status).toBe(200);
    await refuse("PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED");
    expect((await api.status(o.id, "EATEN", res)).status).toBe(400);
  });
  test("cancelling a paid order marks the refund and frees the rider", async () => {
    const { near, rider, res, cus } = await one();
    await api.ping(rider, near);
    const o = await api.paidOrder(cus, res);
    await until("offer", async () => (await api.offers(rider)).length === 1);
    expect((await api.status(o.id, "CANCELLED", cus)).status).toBe(403); // food is ready, too late for the customer
    expect((await api.status(o.id, "CANCELLED", res)).body.payment_status).toBe("REFUND_PENDING");
    expect(await api.offers(rider)).toEqual([]);
  });
});

describe("payment webhook", () => {
  test("refuses forged, altered, stale and mismatched events", async () => {
    const { res, cus } = await one();
    const { body: o } = await api.order(cus, res);
    const now = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({ id: "evt_x", type: "payment.succeeded", data: { order_id: o.id, amount: o.total } });
    const post = (body: string, sig?: string) => api.call("POST", "/api/payments/webhook", { raw: body, headers: sig ? { "x-signature": sig } : {} });
    expect((await post(raw)).status).toBe(401);
    expect((await post(raw, "garbage")).status).toBe(401);
    expect((await post(raw, `t=${now},v1=${"0".repeat(64)}`)).status).toBe(401);
    expect((await post(raw, `t=${now},v1=`)).status).toBe(401);
    expect((await post(raw, api.sign(raw, now, "wrong"))).status).toBe(401);
    expect((await post(raw + " ", api.sign(raw))).status).toBe(401);
    expect((await post(raw, api.sign(raw, now - 3600))).status).toBe(401);
    // A captured signature with a refreshed timestamp must fail as well.
    expect((await post(raw, api.sign(raw, now - 3600).replace(/t=\d+/, `t=${now}`))).status).toBe(401);
    expect((await api.webhook(o.id, o.total - 1)).status).toBe(422);
    expect((await api.webhook("ord_missing", 10)).status).toBe(404);
    const after = await api.get(o.id, cus);
    expect([after.status, after.payment_status]).toEqual(["PLACED", "PENDING"]);
  });
  test("20 parallel deliveries of one event apply once", async () => {
    const { res, cus } = await one();
    const { body: o } = await api.order(cus, res);
    const all = await Promise.all(Array.from({ length: 20 }, () => api.webhook(o.id, o.total, { id: `evt_${o.id}` })));
    expect(all.every((r) => r.status === 200)).toBe(true);
    expect(all.filter((r) => !r.body.duplicate).length).toBe(1);
  });
  test("paying a cancelled order triggers a refund, not an acceptance", async () => {
    const { res, cus } = await one();
    const { body: o } = await api.order(cus, res);
    await api.status(o.id, "CANCELLED", cus);
    expect((await api.webhook(o.id, o.total)).body.outcome).toBe("refund_pending");
    expect((await api.get(o.id, cus)).status).toBe("CANCELLED");
  });
  test("the mock provider pays through the real webhook", async () => {
    const { res, cus } = await one();
    const { body: o } = await api.order(cus, res);
    expect((await api.call("POST", "/api/payments/mock/charge", { token: cus.token, body: { order_id: o.id } })).status).toBe(202);
    await until("acceptance", async () => (await api.get(o.id, cus)).status === "ACCEPTED");
  });
});

describe("tracking", () => {
  test("streams statuses and positions, with an ETA that falls as the rider nears", async () => {
    const { near, rider, res, cus } = await one();
    await api.ping(rider, north(near, 1000));
    const drop = north(near, -3000);
    const o = await api.paidOrder(cus, res, false, { dropoff: drop });
    const live = track(api.base, o.id, cus.token);
    await until("snapshot", async () => live.events[0]?.type === "snapshot");
    await api.status(o.id, "READY", res);
    const [offer] = await until("offer", async () => { const f = await api.offers(rider); return f.length ? f : null; });
    await api.accept(rider, offer!.offer_id);
    await until("assignment", async () => live.events.find((e) => e.type === "rider_assigned"));
    await api.ping(rider, near);
    await api.status(o.id, "PICKED_UP", rider);
    await until("pickup", async () => live.events.find((e) => e.status === "PICKED_UP"));
    const from = live.events.length;
    for (const m of [-1000, -2000, -2900]) await api.ping(rider, north(near, m));
    await until("pings", async () => live.events.slice(from).filter((e) => e.type === "location").length === 3);
    const etas = live.events.slice(from).filter((e) => e.type === "location").map((e) => e.eta_seconds);
    expect(etas[0]).toBeGreaterThan(etas[1]);
    expect(etas[1]).toBeGreaterThan(etas[2]);
    expect(etas[0]).toBeWithin(300, 600); // 2 km by road at city speed
    expect(etas[2]).toBeLessThan(60);
    await api.status(o.id, "DELIVERED", rider);
    await live.done; // the server ends the stream itself
    expect(live.events.at(-1)).toMatchObject({ status: "DELIVERED", final: true, eta_seconds: 0 });
  });
});

test("delivering one order of a batch keeps the other customer's tracking alive", async () => {
  const { near, rider, res, cus, other } = await one();
  await api.ping(rider, near);
  const pair = [];
  for (const c of [cus, other]) {
    const o = await api.paidOrder(c, res, true, { dropoff: north(near, 2000 + pair.length * 200) });
    const f = await until("offer", async () => (await api.offers(rider))[0]);
    await api.accept(rider, f.offer_id);
    const live = track(api.base, o.id, c.token);
    await until("snapshot", async () => live.events.length > 0);
    pair.push({ o, live });
  }
  const [first, second] = pair as [(typeof pair)[number], (typeof pair)[number]];
  for (const p of pair) await api.status(p.o.id, "PICKED_UP", rider);
  await until("route-aware ETA", async () => second.live.events.at(-1).stops_before_yours === 1);
  await api.status(first.o.id, "DELIVERED", rider);
  await first.live.done;
  await until("second order moves up", async () => second.live.events.at(-1).stops_before_yours === 0);
  const from = second.live.events.length;
  await api.ping(rider, north(near, 2100));
  await until("position", async () => second.live.events.slice(from).some((e) => e.type === "location"), 2000);
  second.live.close();
});

describe("locations", () => {
  test("a silent rider goes offline and gets no offers until the next ping", async () => {
    const { near, rider, res, cus } = await one();
    await api.ping(rider, near);
    await Bun.sleep(3000); // RIDER_OFFLINE_MS is 2500 here
    await api.paidOrder(cus, res);
    await Bun.sleep(1200);
    expect(await api.offers(rider)).toEqual([]);
    await api.ping(rider, near);
    await until("offer after coming back", async () => (await api.offers(rider)).length === 1, 3000);
  });
});
