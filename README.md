# Tomato dispatch

Backend for food orders, rider dispatch, live tracking, payments and support. TypeScript on Bun, with Postgres and Redis. There are no npm dependencies to install.

```
docker compose up --build        # API on http://localhost:3000, docs at /docs
```

Without Docker, start Postgres and Redis, copy `.env.example` to `.env`, then run `bun run start`. Tables are created on boot.

## How it fits together

```
 clients ──► Order API ──► Postgres  (orders, offers, rider load, payments: the truth)
                │ READY
                ▼
          Redis Stream ──► dispatch worker ──► offer ──► rider accepts
                                │ nearest riders
 rider pings ──► Redis GEO ◄────┘
        │
        └──► Redis pub/sub ──► tracking gateway ──► SSE to customers
```

It runs as one process. `ROLE=api` and `ROLE=worker` split it, and any number of each can share the same Postgres and Redis.

| Module (`src/modules`) | Job |
|---|---|
| `orders.ts` | State machine, idempotent creation |
| `payments.ts` | Webhook verification, mock provider |
| `locations.ts` | Pings, nearest riders, offline detection |
| `queue.ts`, `dispatch.ts` | Stream consumer, rider choice, offers, accept, expiry |
| `eta.ts`, `tracking.ts` | Route planning and ETA, SSE |
| `delays.ts`, `support.ts`, `llm.ts` | Delay reasons, grounded answers, Gemini and Claude calls |
| `ops.ts`, `users.ts` | Metrics, accounts, eval hooks |

## The three walkthrough questions

### How is double assignment prevented?

Only `tryOffer()` gives an order to a rider. In one Postgres transaction it:

1. Locks the order row, so two workers cannot decide on the same order at once.
2. Takes a slot with `UPDATE riders SET load = load + 1 WHERE id = … AND load < capacity`. Two orders racing for the last slot: one gets it, the other tries the next rider.
3. Inserts the offer.

Postgres also enforces both rules by itself, so a bug in the code cannot break them:

- `UNIQUE (order_id) WHERE state IN ('PENDING','ACCEPTED')`: one live offer per order.
- `CHECK (load <= capacity)`: no overloaded rider.

The slot is taken when the offer is made, not when it is accepted, so a rider is never shown an offer they have no room for. Redis takes no part in this guarantee. Its data can be stale or duplicated and the worst result is a wasted lookup.

### What if a rider accepts after the timeout?

They get `409 OFFER_EXPIRED`. Accept locks the order and compares the deadline with the database clock, so it is refused even if the expiry timer has not run yet. Expiry takes the same lock, so exactly one of the two wins. The order is queued again straight away and the rider who missed it goes behind everyone who has not been asked. Retrying an accept that did succeed returns 200 again.

### How do location writes scale?

- A ping never touches Postgres. It is a `GEOADD` and a last-seen `ZADD` in Redis.
- While one write is in flight, new pings collect into the next, so many pings become one command. When idle this adds no delay.
- Pings publish to `rider:<id>` without looking up who is watching.
- 3,000 riders pinging every 5 s is 600 pings/s. A test on two CPU cores, shared with the load generator, Postgres and Redis, sustained about 14,000/s.
- After that: more API processes, then one GEO key per city. Riders are only ever searched within one city.

## Behaviour worth knowing

**Order states**

| From | To | Who |
|---|---|---|
| PLACED | ACCEPTED | Payment webhook |
| ACCEPTED | READY | Restaurant |
| READY | PICKED_UP | Assigned rider |
| PICKED_UP | DELIVERED | Assigned rider |
| PLACED, ACCEPTED | CANCELLED | Customer, restaurant |
| READY | CANCELLED | Restaurant |

Admins can make any legal move. Anything else is `409 ILLEGAL_TRANSITION`. After payment, the restaurant's first `ACCEPTED` returns 200 and is recorded as its confirmation. Set `AUTO_ACCEPT_ON_PAYMENT=false` to make the restaurant accept paid orders itself. Cancelling a paid order sets `payment_status` to `REFUND_PENDING`; no refund is sent.

**Payments.** The signature is checked over the raw bytes. Forged, altered or more than 5 minutes old: 401. Same event id again: 200 with `duplicate: true` and no effect. Wrong amount: 422. `amount` and `total` are both in rupees.

**Choosing a rider.** Nearest rider with room, within 5 km, widening by 1 km per 15 s to 10 km. Riders silent for 60 s are skipped at query time.

**Tracking.** `GET /api/orders/:id/track` is SSE. Every message is the full state, so a reconnect needs no replay. Browsers' `EventSource` cannot send headers, so this route also takes `?token=`:

```js
const es = new EventSource(`/api/orders/${id}/track?token=${jwt}`);
es.onmessage = (e) => { const s = JSON.parse(e.data); show(s); if (s.final) es.close(); };
```

**ETA.** Remaining prep time, distance × 1.35 for roads at 22 km/h, handover time, and the rider's other stops first. It has no traffic data.

**Support.** With `GEMINI_API_KEY` (or `ANTHROPIC_API_KEY`, for Claude), the model calls `get_order` and `get_delay_report`, then writes the answer. The server checks that text against the tool results. If it names another status, an invented cause, time, rider or refund, the customer gets a server-written answer from the same data. Without a key, all answers are server-written. `answered_by` says which. If one Gemini model is unavailable or rate limited, the next is tried; `SUPPORT_MODEL` overrides the list. Google may use free-tier requests to improve its products. The model never chooses the order id.

**If something fails.** Redis down: orders and payments keep working, pings return 503, dispatch resumes when it returns. Worker killed: the stream hands its jobs to another, and a sweep of Postgres re-queues anything lost.

## Bonus features

- **Batching:** a rider already collecting from the same place, with a drop within 2 km, is preferred by 800 m. `GET /api/riders/:id/route` gives the best stop order, and ETAs count earlier stops.
- **Surge:** when waiting orders outnumber free riders within 3 km, the search goes straight to 10 km, batching counts for more and the payout on the offer rises up to 2×. See `GET /api/surge?lat=&lng=`.
- **Rate limits:** per caller, shared through Redis. Support allows 60 a minute.

## Tests and simulator

```
bun run test                                             # needs DATABASE_URL and REDIS_URL
bun run simulate                                         # 200 orders, 100 moving riders
bun run simulate --orders 300 --seconds 120 --url https://your-app
```

The dispatch tests run two or three full servers against one database: 60 orders racing for 20 slots, accepts at the exact deadline, cancel against accept, and a server killed mid-flight. The simulator audits from the riders' side and exits 1 on any violation. `GET /api/ops/summary` (admin) runs the same audit in SQL.

## Deploying

`render.yaml` creates the app, Postgres and Redis: in Render choose New > Blueprint and pick this repo. Any host that runs a container works with the variables in `.env.example`.

- Free Render services sleep when idle, and dispatch sleeps with them. Wake the app before a test, or use a paid plan.
- `EVAL_HOOKS=true` lets anyone create accounts with tokens and set their own item prices. Turn it off when testing ends.

## Known limits

- One city per deployment.
- Tables are created on boot, but there is no migration tool for changing them later.
- Login tokens last 24 hours and cannot be revoked early.
- If a rider accepts and vanishes before pickup, an admin has to call `POST /api/orders/:id/release`.
