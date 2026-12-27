import { errText, log } from "../lib/errors";
import type { Route } from "../lib/http";
import { subscribe } from "../lib/redis";
import { loadFor, loadLive, liveView, type LiveOrder } from "./orders";

const encoder = new TextEncoder();
const TICK_MS = 10_000;
const BUFFER = 64 * 1024;

type Client = { send: (chunk: Uint8Array, droppable: boolean) => void; end: () => void };
const isFinal = (status: string) => status === "DELIVERED" || status === "CANCELLED";

const frame = (type: string, live: LiveOrder) => {
  const view = liveView(live);
  const data = { type, ...view, final: isFinal(view.status), at: new Date().toISOString() };
  // No `event:` line, so EventSource.onmessage receives everything; `type` says what happened.
  return encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
};

/**
 * One hub per watched order per process, however many people watch. It listens to the order's
 * channel, and to the rider's channel once there is a rider, so location pings publish to
 * `rider:<id>` without having to know who is watching.
 */
class Hub {
  clients = new Set<Client>();
  live!: LiveOrder;
  private riderId: string | null = null;
  private stops: { order?: () => void; rider?: () => void } = {};
  private timer?: ReturnType<typeof setInterval>;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(readonly orderId: string) {}

  async open(): Promise<void> {
    // Subscribe before reading, so nothing can slip in between.
    this.stops.order = await subscribe(`order:${this.orderId}`, () => void this.refresh());
    // Changes that arrive during this first read queue up behind it.
    await (this.chain = this.load());
    // Keeps the ETA honest between pings, and repairs any missed message.
    this.timer = setInterval(() => void this.refresh(), TICK_MS);
  }

  private async load(): Promise<void> {
    const live = await loadLive(this.orderId);
    if (!live) return;
    this.live = live;
    const riderId = isFinal(live.row.status) ? null : live.row.rider_id;
    if (riderId === this.riderId) return;
    this.riderId = riderId;
    this.stops.rider?.();
    this.stops.rider = undefined;
    if (!riderId) return;
    const stop = await subscribe(`rider:${riderId}`, (m) => {
      if (m.type === "route") return void this.refresh();
      if (this.riderId !== riderId || (this.live.location?.seenAt ?? 0) > m.seenAt) return;
      this.live = { ...this.live, location: { lat: m.lat, lng: m.lng, seenAt: m.seenAt, online: true } };
      this.broadcast("location");
    });
    if (this.closed) stop();
    else this.stops.rider = stop;
  }

  /** Runs one at a time, in order, and names the event after what actually changed. */
  refresh(): Promise<void> {
    return (this.chain = this.chain.then(async () => {
      if (this.closed || !this.live) return;
      try {
        const before = this.live.row;
        await this.load();
        const after = this.live.row;
        this.broadcast(before.status !== after.status ? "status" : before.rider_id !== after.rider_id ? (after.rider_id ? "rider_assigned" : "rider_released") : "eta");
        if (isFinal(after.status)) for (const c of [...this.clients]) c.end();
      } catch (e) {
        log("warn", "tracking refresh failed", { order_id: this.orderId, error: errText(e) });
      }
    }));
  }

  private broadcast(type: string): void {
    const chunk = frame(type, this.live);
    const droppable = type === "location" || type === "eta";
    for (const c of this.clients) c.send(chunk, droppable);
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.stops.order?.();
    this.stops.rider?.();
  }
}

const hubs = new Map<string, { hub: Hub; ready: Promise<void> }>();

export const openStreams = () => [...hubs.values()].reduce((n, h) => n + h.hub.clients.size, 0);
export const closeAllStreams = () => hubs.forEach(({ hub }) => [...hub.clients].forEach((c) => c.end()));

export const trackingRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/orders/:id/track",
    tag: "Tracking",
    summary: "Live order tracking (Server-Sent Events)",
    description:
      "The first message is a snapshot. Then a message for every rider ping, status change and rider assignment, plus an ETA refresh every 10 s. Each `data:` line is a full JSON state: type (snapshot | status | rider_assigned | rider_released | location | eta), order_id, status, rider_location, eta_seconds, eta_at, final. The server closes the stream after the message with final: true; clients should close too. EventSource cannot send headers, so ?token= is accepted here.",
    auth: ["customer", "restaurant", "rider", "admin"],
    tokenInQuery: true,
    query: [{ name: "token", description: "JWT, when the Authorization header cannot be set" }],
    errors: [403, 404],
    handler: async ({ params, auth, req, server }) => {
      const orderId = params.id!;
      await loadFor(orderId, auth);
      server.timeout?.(req, 0);

      let entry = hubs.get(orderId);
      if (!entry) {
        const hub = new Hub(orderId);
        entry = { hub, ready: hub.open() };
        hubs.set(orderId, entry);
      }
      const { hub, ready } = entry;
      let heartbeat: ReturnType<typeof setInterval>;
      let client: Client;
      const leave = () => {
        clearInterval(heartbeat);
        hub.clients.delete(client);
        if (!hub.clients.size && hubs.get(orderId)?.hub === hub) {
          hubs.delete(orderId);
          hub.close();
        }
      };
      const stream = new ReadableStream<Uint8Array>(
        {
          async start(controller) {
            const end = () => {
              if (!hub.clients.has(client)) return;
              leave();
              try {
                controller.close();
              } catch {}
            };
            client = {
              end,
              send(chunk, droppable) {
                const room = controller.desiredSize ?? 0;
                // A slow phone skips positions that are already out of date, never a status change.
                if (room <= 0 && droppable) return;
                if (room < -BUFFER * 4) return end();
                try {
                  controller.enqueue(chunk);
                } catch {
                  leave();
                }
              },
            };
            // Joined before waiting, so another client leaving cannot close the hub under us.
            hub.clients.add(client);
            try {
              await ready;
            } catch (e) {
              log("error", "tracking could not start", { order_id: orderId, error: errText(e) });
              return end();
            }
            controller.enqueue(encoder.encode("retry: 3000\n\n"));
            client.send(frame("snapshot", hub.live), false);
            if (isFinal(hub.live.row.status)) return end();
            heartbeat = setInterval(() => client.send(encoder.encode(": keep-alive\n\n"), true), 15_000);
          },
          cancel: () => leave(),
        },
        new ByteLengthQueuingStrategy({ highWaterMark: BUFFER }),
      );
      return new Response(stream, {
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" },
      });
    },
  },
];
