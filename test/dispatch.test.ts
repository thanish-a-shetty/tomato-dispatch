import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor, Client } from "../scripts/client";
import { north, startServer, town, until, type Server } from "./server";

/**
 * Two complete servers share one Postgres and one Redis, so every race here is between
 * processes, not only between promises.
 */
const TIMEOUT = 2000;
const env = { REDIS_PREFIX: "test:race:", OFFER_TIMEOUT_MS: String(TIMEOUT), RETRY_EXPIRED_RIDER_MS: "1000" };
let a: Server, b: Server;
let api: Client, api2: Client;
let admin: Actor;
beforeAll(async () => {
  a = await startServer(4201, env);
  b = await startServer(4202, env);
  [api, api2] = [a.api, b.api];
  admin = (await api.call("POST", "/api/auth/login", { body: { email: "admin@test.local", password: "admin-password" } })).body;
});
afterAll(async () => {
  await Promise.all([a.stop(), b.stop()]);
});

const firstOffer = (r: Actor, ms?: number) => until("offer", async () => (await api.offers(r))[0], ms);
const invariants = async () => (await api.call("GET", "/api/ops/summary", { token: admin.token })).body.invariants;

describe("choosing a rider", () => {
  test("nearest first, and nobody outside the radius", async () => {
    const near = town();
    const { riders, restaurants, customers } = await api.actors({ riders: 3, restaurants: 1, customers: 1, near });
    const [far, close, away] = riders as unknown as [Actor, Actor, Actor];
    await Promise.all([api.ping(far, north(near, 1200)), api.ping(close, north(near, 200)), api.ping(away, north(near, 30_000))]);
    const o = await api.paidOrder(customers[0]!, restaurants[0]!);
    expect((await firstOffer(close)).order_id).toBe(o.id);
    expect(await api.offers(far)).toEqual([]);
    expect(await api.offers(away)).toEqual([]);
  });

  test("two orders on one route go to one rider; unrelated drops go to the nearest", async () => {
    const near = town();
    const { riders, restaurants, customers } = await api.actors({ riders: 2, restaurants: 1, customers: 1, near });
    const [first, second] = riders as unknown as [Actor, Actor];
    await Promise.all([api.ping(first, north(near, 100)), api.ping(second, north(near, 3000))]);
    const drop = north(near, 2500);
    const o1 = await api.paidOrder(customers[0]!, restaurants[0]!, true, { dropoff: drop });
    await api.accept(first, (await firstOffer(first)).offer_id);
    // The first rider steps away; the second is now 500 m closer, but would be a separate trip.
    await Promise.all([api.ping(first, north(near, 700)), api.ping(second, north(near, 200))]);
    const o2 = await api.paidOrder(customers[0]!, restaurants[0]!, true, { dropoff: north(near, 2700) });
    expect((await firstOffer(first)).order_id).toBe(o2.id);
    const { offers } = (await api.call("GET", `/api/riders/${first.id}/offers?details=true`, { token: first.token })).body;
    expect(offers[0].batched).toBe(true);
    await api.accept(first, offers[0].offer_id);
    const { stops } = (await api.call("GET", `/api/riders/${first.id}/route`, { token: first.token })).body;
    expect(stops.map((x: any) => x.kind)).toEqual(["pickup", "pickup", "drop", "drop"]);
    expect(stops.slice(2).map((x: any) => x.order_id)).toEqual([o1.id, o2.id]);
    // A drop in the other direction is not the same route.
    await api.paidOrder(customers[0]!, restaurants[0]!, true, { dropoff: north(near, -4000) });
    await firstOffer(second);
  });
});

describe("offer deadline", () => {
  test("a late accept is refused and the order goes to the next rider", async () => {
    const near = town();
    const { riders, restaurants, customers } = await api.actors({ riders: 2, restaurants: 1, customers: 1, near });
    const [slow, next] = riders as unknown as [Actor, Actor];
    await Promise.all([api.ping(slow, north(near, 100)), api.ping(next, north(near, 900))]);
    const o = await api.paidOrder(customers[0]!, restaurants[0]!);
    const offer = await firstOffer(slow);
    expect(await api.offers(next)).toEqual([]);
    const second = await firstOffer(next, TIMEOUT + 3000);
    expect(second.order_id).toBe(o.id);
    const late = await api.accept(slow, offer.offer_id);
    expect([late.status, late.body.error.code]).toEqual([409, "OFFER_EXPIRED"]);
    expect((await api.accept(slow, second.offer_id)).status).toBe(403); // someone else's offer
    expect((await api.accept(next, second.offer_id)).status).toBe(200);
    expect((await api.accept(next, second.offer_id)).status).toBe(200); // retry is harmless
    expect((await api.get(o.id, customers[0]!)).rider_id).toBe(next.id);
  });

  test("accepts fired exactly at the deadline never leave two owners", async () => {
    const near = town();
    const n = 12;
    const { riders, restaurants, customers } = await api.actors({ riders: n * 2, restaurants: 1, customers: 1, near, rider_capacity: 1 });
    await Promise.all(riders.map((r, i) => api.ping(r, north(near, 50 + i * 40))));
    const orders = await Promise.all(Array.from({ length: n }, () => api.paidOrder(customers[0]!, restaurants[0]!)));
    const wins = new Map<string, string[]>();
    const tried = new Set<string>();
    const stopAt = Date.now() + 9000;
    await Promise.all(
      riders.map(async (r, i) => {
        while (Date.now() < stopAt) {
          for (const f of await api.offers(r)) {
            if (tried.has(f.offer_id)) continue;
            tried.add(f.offer_id);
            await Bun.sleep(TIMEOUT - 60 + (i % 7) * 15); // straddles the deadline
            const both = await Promise.all([api.accept(r, f.offer_id), api2.accept(r, f.offer_id)]);
            if (both.some((x) => x.status === 200)) wins.set(f.order_id, [...(wins.get(f.order_id) ?? []), r.id]);
          }
          await Bun.sleep(30);
        }
      }),
    );
    for (const [, who] of wins) expect(who.length).toBe(1);
    for (const o of orders) expect((await api.get(o.id, customers[0]!)).rider_id).toBe(wins.get(o.id)?.[0] ?? null);
    expect(await invariants()).toEqual({ double_assigned: 0, riders_over_capacity: 0 });
  });
});

describe("parallel dispatch", () => {
  test("60 orders ready at once, 10 riders with room for 2: exactly 20 assigned", async () => {
    const near = town();
    const { riders, restaurants, customers } = await api.actors({ riders: 10, restaurants: 3, customers: 5, near, rider_capacity: 2 });
    await Promise.all(riders.map((r, i) => api.ping(r, north(near, i * 60))));
    const orders = await Promise.all(Array.from({ length: 60 }, (_, i) => api.paidOrder(customers[i % 5]!, restaurants[i % 3]!, false)));
    await Promise.all(orders.map((o, i) => (i % 2 ? api : api2).status(o.id, "READY", restaurants[i % 3]!)));

    const held = new Map<string, Set<string>>(riders.map((r) => [r.id, new Set()]));
    const owner = new Map<string, string>();
    const acceptAll = () =>
      Promise.all(
        riders.map(async (r) => {
          for (const f of await api.offers(r)) {
            const results = await Promise.all([api, api2, api, api2].map((c) => c.accept(r, f.offer_id)));
            if (!results.some((x) => x.status === 200)) continue;
            expect(owner.get(f.order_id) ?? r.id).toBe(r.id);
            owner.set(f.order_id, r.id);
            held.get(r.id)!.add(f.order_id);
          }
        }),
      );
    await until("20 assignments", async () => (await acceptAll(), owner.size === 20));
    await Bun.sleep(1500); // give a buggy worker time to over-assign
    await acceptAll();
    expect([...held.values()].map((h) => h.size)).toEqual(Array(10).fill(2));
    expect(await invariants()).toEqual({ double_assigned: 0, riders_over_capacity: 0 });

    // Delivering one order frees one slot, and the longest-waiting order takes it.
    const [r, mine] = [riders[0]!, [...held.get(riders[0]!.id)!][0]!];
    await api.status(mine, "PICKED_UP", r);
    await api.status(mine, "DELIVERED", r);
    await firstOffer(r);
    expect((await api.offers(r)).length).toBe(1);
  }, 30_000);

  test("hundreds of orders nobody can serve do not starve a new one", async () => {
    const desert = town();
    const d = await api.actors({ restaurants: 1, customers: 5, near: desert });
    await Promise.all(Array.from({ length: 300 }, (_, i) => api.paidOrder(d.customers[i % 5]!, d.restaurants[0]!)));
    const near = town();
    const { riders, restaurants, customers } = await api.actors({ riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 1 });
    await api.ping(riders[0]!, north(near, 40_000)); // nobody near yet
    const o = await api.paidOrder(customers[0]!, restaurants[0]!);
    await Bun.sleep(1500);
    await api.ping(riders[0]!, near);
    expect((await firstOffer(riders[0]!, 5000)).order_id).toBe(o.id);
  });

  test("cancel racing accept has one consistent outcome", async () => {
    const near = town();
    const { riders, restaurants, customers } = await api.actors({ riders: 15, restaurants: 1, customers: 1, near, rider_capacity: 1 });
    await Promise.all(riders.map((r, i) => api.ping(r, north(near, i * 30))));
    await Promise.all(Array.from({ length: 15 }, () => api.paidOrder(customers[0]!, restaurants[0]!)));
    const open = await Promise.all(riders.map((r) => firstOffer(r)));
    await Promise.all(
      riders.map(async (r, i) => {
        const f = open[i]!;
        const [accept, cancel] = await Promise.all([api.accept(r, f.offer_id), api2.status(f.order_id, "CANCELLED", restaurants[0]!)]);
        expect(cancel.status).toBe(200); // legal both before and after the accept
        expect([200, 409]).toContain(accept.status);
        expect((await api.get(f.order_id, customers[0]!)).status).toBe("CANCELLED");
      }),
    );
    // Every slot must be free again, whichever side won.
    const again = await Promise.all(Array.from({ length: 15 }, () => api.paidOrder(customers[0]!, restaurants[0]!)));
    const offers = await Promise.all(riders.map((r) => firstOffer(r)));
    expect(new Set(offers.map((f) => f.order_id))).toEqual(new Set(again.map((o) => o.id)));
  });

  test("dispatch carries on when one server is killed mid-flight", async () => {
    const near = town();
    const c = await startServer(4203, env);
    const { riders, restaurants, customers } = await api.actors({ riders: 40, restaurants: 1, customers: 1, near, rider_capacity: 1 });
    await Promise.all(riders.map((r, i) => api.ping(r, north(near, i * 20))));
    const orders = await Promise.all(Array.from({ length: 40 }, () => api.paidOrder(customers[0]!, restaurants[0]!, false)));
    const ready = orders.map((o) => api.status(o.id, "READY", restaurants[0]!));
    await c.kill();
    await Promise.all(ready);
    const assigned = new Set<string>();
    await until("all 40 assigned", async () => {
      await Promise.all(riders.map(async (r) => {
        for (const f of await api.offers(r)) if ((await api.accept(r, f.offer_id)).status === 200) assigned.add(f.order_id);
      }));
      return assigned.size === 40;
    }, 15_000);
    expect(await invariants()).toEqual({ double_assigned: 0, riders_over_capacity: 0 });
  }, 40_000);
});
