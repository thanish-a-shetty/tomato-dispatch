import { createHmac, randomUUID } from "node:crypto";

export type Res = { status: number; body: any; headers: Headers };
export type Actor = { id: string; token: string };
export type Actors = { riders: (Actor & { capacity: number })[]; restaurants: Actor[]; customers: Actor[] };

/** A thin API client shared by the tests and the simulator. */
export class Client {
  constructor(readonly base: string, readonly secret = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test") {}

  async call(method: string, path: string, opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}): Promise<Res> {
    const res = await fetch(this.base + path, {
      method,
      headers: { "content-type": "application/json", ...(opts.token && { authorization: `Bearer ${opts.token}` }), ...opts.headers },
      body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
    });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: res.status, body, headers: res.headers };
  }

  actors = async (body: object): Promise<Actors> => (await this.call("POST", "/api/eval/actors", { body })).body;

  order = (customer: Actor, restaurant: Actor, extra: { key?: string; body?: object } = {}) =>
    this.call("POST", "/api/orders", {
      token: customer.token,
      headers: { "idempotency-key": extra.key ?? randomUUID() },
      body: { restaurant_id: restaurant.id, items: [{ name: "Thali", price: 249, quantity: 1 }], ...extra.body },
    });

  sign(raw: string, t = Math.floor(Date.now() / 1000), secret = this.secret) {
    return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}`;
  }
  webhook(orderId: string, amount: number, opts: { id?: string; t?: number; secret?: string } = {}) {
    const raw = JSON.stringify({ id: opts.id ?? `evt_${randomUUID()}`, type: "payment.succeeded", data: { order_id: orderId, amount } });
    return this.call("POST", "/api/payments/webhook", { raw, headers: { "x-signature": this.sign(raw, opts.t, opts.secret) } });
  }

  status = (orderId: string, status: string, who: Actor) => this.call("POST", `/api/orders/${orderId}/status`, { token: who.token, body: { status } });
  get = async (orderId: string, who: Actor) => (await this.call("GET", `/api/orders/${orderId}`, { token: who.token })).body;
  ping = (rider: Actor, at: { lat: number; lng: number }) => this.call("POST", `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: at.lat, lng: at.lng } });
  offers = async (rider: Actor): Promise<{ offer_id: string; order_id: string }[]> =>
    (await this.call("GET", `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers;
  accept = (rider: Actor, offerId: string) => this.call("POST", `/api/riders/${rider.id}/offers/${offerId}/accept`, { token: rider.token });

  /** Places and pays for an order. With ready = true, also marks the food ready. */
  async paidOrder(customer: Actor, restaurant: Actor, ready = true, body?: object): Promise<{ id: string; total: number }> {
    const { body: o, status } = await this.order(customer, restaurant, { body });
    if (status !== 201) throw new Error(`order failed: ${status} ${JSON.stringify(o)}`);
    const paid = await this.webhook(o.id, o.total);
    if (paid.status !== 200) throw new Error(`webhook failed: ${paid.status} ${JSON.stringify(paid.body)}`);
    if (ready) await this.status(o.id, "READY", restaurant);
    return o;
  }
}

/** Reads an SSE stream into `events` until closed. */
export function track(base: string, orderId: string, token: string, onEvent: (e: any) => void = () => {}) {
  const abort = new AbortController();
  const events: any[] = [];
  const done = (async () => {
    const res = await fetch(`${base}/api/orders/${orderId}/track`, { headers: { authorization: `Bearer ${token}` }, signal: abort.signal });
    if (!res.ok) throw new Error(`track failed: ${res.status}`);
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of res.body as any) {
      buffer += decoder.decode(chunk, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop()!;
      for (const f of frames)
        if (f.startsWith("data: ")) {
          const e = JSON.parse(f.slice(6));
          events.push(e);
          onEvent(e);
        }
    }
  })().catch((e) => {
    if (!abort.signal.aborted) throw e;
  });
  return { events, done, close: () => abort.abort() };
}
