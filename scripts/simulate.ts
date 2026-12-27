/**
 * Drives a running deployment the way the city would, then audits the result from outside.
 *
 *   bun scripts/simulate.ts --url http://localhost:3000 --orders 200 --riders 100
 *   bun scripts/simulate.ts --orders 300 --seconds 120       (the brief's load test)
 *
 * The server needs EVAL_HOOKS=true. Riders ping every 5 s and move at --speed times city
 * speed. Some ignore or decline offers, and every accept is sent twice at once.
 * Exits 1 if any order got two riders, any rider went over capacity, or any order was lost.
 */
import { parseArgs } from "node:util";
import { distanceM, offset, type Point } from "../src/lib/geo";
import { Client, track } from "./client";

const { values: v } = parseArgs({
  options: {
    url: { type: "string", default: process.env.BASE_URL ?? "http://localhost:3000" },
    orders: { type: "string", default: "200" },
    riders: { type: "string", default: "100" },
    restaurants: { type: "string", default: "15" },
    customers: { type: "string", default: "50" },
    capacity: { type: "string", default: "2" },
    seconds: { type: "string", default: "60" },
    speed: { type: "string", default: "12" },
    lat: { type: "string", default: "28.6315" },
    lng: { type: "string", default: "77.2167" },
  },
});
const n = (k: keyof typeof v) => Number(v[k]);
const [ORDERS, RIDERS, CAPACITY, SECONDS] = [n("orders"), n("riders"), n("capacity"), n("seconds")];
const PING_MS = 5000;
const near: Point = { lat: n("lat"), lng: n("lng") };
const api = new Client(v.url!.replace(/\/$/, ""));
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const pct = (xs: number[], p: number) => (xs.length ? Math.round([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]!) : NaN);

const actors = await api.actors({ riders: RIDERS, restaurants: n("restaurants"), customers: n("customers"), near, rider_capacity: CAPACITY });
if (!actors?.riders) throw new Error("Could not create actors. Is EVAL_HOOKS=true set on the server?");

type Job = { id: string; pickup: Point; drop: Point; picked: boolean };
const readyAt = new Map<string, number>();
const owners = new Map<string, Set<string>>();
const pinged = new Map<string, number>();
const violations: string[] = [];
const unexpected = new Map<string, number>();
const assignMs: number[] = [], pingMs: number[] = [], liveMs: number[] = [];
let delivered = 0, ignored = 0, declined = 0, pings = 0, peak = 0, over = false;
const oops = (what: string, status: number) => unexpected.set(`${what} ${status}`, (unexpected.get(`${what} ${status}`) ?? 0) + 1);

async function runRider(r: (typeof actors.riders)[number]) {
  let at = offset(near, rand(0, 3000), rand(0, 6.28));
  const jobs: Job[] = [];
  const seen = new Set<string>();
  let nextPing = Date.now() + rand(0, 1000);
  let moved = Date.now();
  while (!over) {
    const now = Date.now();
    // Drive to the nearest legal stop.
    const target = jobs.map((j) => ({ j, to: j.picked ? j.drop : j.pickup })).sort((a, b) => distanceM(at, a.to) - distanceM(at, b.to))[0];
    if (target) {
      const step = ((22_000 * n("speed")) / 3_600_000) * (now - moved);
      const d = distanceM(at, target.to);
      const f = d <= step ? 1 : step / d;
      at = { lat: at.lat + (target.to.lat - at.lat) * f, lng: at.lng + (target.to.lng - at.lng) * f };
      if (f === 1) {
        const to = target.j.picked ? "DELIVERED" : "PICKED_UP";
        const res = await api.status(target.j.id, to, r);
        if (res.status !== 200) oops(to, res.status);
        else if (target.j.picked) {
          jobs.splice(jobs.indexOf(target.j), 1);
          delivered++;
        } else target.j.picked = true;
      }
    }
    moved = now;
    if (now >= nextPing) {
      nextPing += PING_MS;
      pinged.set(r.id, now);
      const res = await api.ping(r, at);
      pingMs.push(Date.now() - now);
      pings++;
      if (res.status !== 200) oops("ping", res.status);
    }
    for (const f of (await api.offers(r)) ?? []) {
      if (seen.has(f.offer_id)) continue;
      seen.add(f.offer_id);
      assignMs.push(Date.now() - (readyAt.get(f.order_id) ?? Date.now()));
      const mood = Math.random();
      if (mood < 0.03) { ignored++; continue; }
      if (mood < 0.08) { await api.call("POST", `/api/riders/${r.id}/offers/${f.offer_id}/decline`, { token: r.token }); declined++; continue; }
      const [a, b] = await Promise.all([api.accept(r, f.offer_id), api.accept(r, f.offer_id)]);
      const ok = a.status === 200 ? a : b.status === 200 ? b : null;
      if (!ok) { oops("accept", a.status); continue; }
      const who = owners.get(f.order_id) ?? new Set();
      owners.set(f.order_id, who.add(r.id));
      if (who.size > 1) violations.push(`order ${f.order_id} has ${who.size} riders`);
      jobs.push({ id: f.order_id, pickup: ok.body.order.pickup, drop: ok.body.order.dropoff, picked: false });
      peak = Math.max(peak, jobs.length);
      if (jobs.length > CAPACITY) violations.push(`rider ${r.id} holds ${jobs.length} orders, capacity ${CAPACITY}`);
    }
    await Bun.sleep(500);
  }
}

const placed: { id: string; customer: (typeof actors.customers)[number] }[] = [];
async function runOrder(i: number) {
  await Bun.sleep((i / ORDERS) * SECONDS * 1000);
  const customer = actors.customers[i % actors.customers.length]!;
  const restaurant = actors.restaurants[i % actors.restaurants.length]!;
  const o = await api.paidOrder(customer, restaurant, false, { dropoff: offset(near, rand(500, 3000), rand(0, 6.28)) });
  placed.push({ id: o.id, customer });
  if (i % 5 === 0)
    streams.push(track(api.base, o.id, customer.token, (e) => {
      if (e.type === "location") liveMs.push(Date.now() - (pinged.get(e.rider_id) ?? Date.now()));
    }));
  await Bun.sleep(rand(200, 2000));
  readyAt.set(o.id, Date.now());
  const res = await api.status(o.id, "READY", restaurant);
  if (res.status !== 200) oops("READY", res.status);
}

const streams: ReturnType<typeof track>[] = [];
console.log(`${ORDERS} orders over ${SECONDS}s, ${RIDERS} riders with capacity ${CAPACITY}, against ${api.base}`);
const started = Date.now();
const riders = actors.riders.map(runRider);
const orders = Array.from({ length: ORDERS }, (_, i) => runOrder(i).catch((e) => { violations.push(String(e)); }));
const progress = setInterval(() => console.log(`  ${Math.round((Date.now() - started) / 1000)}s  placed ${placed.length}  assigned ${owners.size}  delivered ${delivered}`), 10_000);
await Promise.all(orders);
const deadline = Date.now() + 240_000;
while (delivered < placed.length && Date.now() < deadline) await Bun.sleep(250);
over = true;
clearInterval(progress);
await Promise.all(riders);
await Bun.sleep(500);
const finals = streams.filter((s) => s.events.at(-1)?.final).length;
streams.forEach((s) => s.close());

// Ask the server too: its view must match what the riders saw.
for (let i = 0; i < placed.length; i += 20)
  await Promise.all(placed.slice(i, i + 20).map(async ({ id, customer }) => {
    const o = await api.get(id, customer);
    if (o.status !== "DELIVERED") violations.push(`order ${id} ended as ${o.status}`);
    if (o.rider_id !== [...(owners.get(id) ?? [])][0]) violations.push(`order ${id} owner differs between server and riders`);
  }));

console.log(`
delivered              ${delivered}/${ORDERS} in ${Math.round((Date.now() - started) / 1000)}s
double assignments     ${[...owners.values()].filter((s) => s.size > 1).length}
most orders on a rider ${peak} (capacity ${CAPACITY})
READY to offer seen    p50 ${pct(assignMs, 0.5)} ms, p95 ${pct(assignMs, 0.95)} ms (includes re-offers and 500 ms polling)
offers ignored         ${ignored}, declined ${declined}, all re-offered
pings                  ${pings}, p95 ${pct(pingMs, 0.95)} ms
ping to customer (SSE) p50 ${pct(liveMs, 0.5)} ms, p95 ${pct(liveMs, 0.95)} ms, ${finals}/${streams.length} streams ended cleanly
unexpected responses   ${[...unexpected].map(([k, c]) => `${k} x${c}`).join(", ") || "none"}
violations             ${violations.length ? "\n  " + violations.slice(0, 20).join("\n  ") : "none"}`);
process.exit(violations.length || unexpected.size ? 1 : 0);
