import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config";
import { newId, sql, type Tx } from "../lib/db";
import { ApiError, conflict, errText, forbidden, log, notFound } from "../lib/errors";
import type { Route } from "../lib/http";
import { acceptPaidOrder, announce, lockOrder, recordEvent } from "./orders";
import { paise, rupees } from "./users";

const digest = (t: string | number, rawBody: string) =>
  createHmac("sha256", config.webhookSecret).update(`${t}.${rawBody}`).digest();

export const signWebhook = (rawBody: string, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${digest(t, rawBody).toString("hex")}`;

/** Checks the signature over the exact bytes received, then the timestamp, so old captures cannot be replayed. */
export function verifyWebhook(header: string | null, rawBody: string, now = Date.now()): void {
  const reject = (message: string) => new ApiError(401, "INVALID_SIGNATURE", message);
  if (!header) throw reject("X-Signature header is missing");
  const parts = header.split(",").map((p) => p.trim().split("=", 2) as [string, string]);
  const t = parts.find(([k]) => k === "t")?.[1];
  if (!t || !/^\d{1,12}$/.test(t)) throw reject("X-Signature has no valid timestamp");
  const want = digest(t, rawBody);
  const ok = parts.some(([k, v]) => k === "v1" && /^[0-9a-f]{64}$/i.test(v ?? "") && timingSafeEqual(Buffer.from(v, "hex"), want));
  if (!ok) throw reject("Signature does not match");
  if (Math.abs(now / 1000 - Number(t)) > config.webhookToleranceSeconds)
    throw reject(`Timestamp is more than ${config.webhookToleranceSeconds}s from now; replayed events are refused`);
}

/** Records the event and applies it in one transaction, so a crash can never leave it half done. */
async function applyPayment(event: { id: string; data: { order_id: string; amount: number } }) {
  const amount = paise(event.data.amount);
  const result = await sql.begin(async (tx: Tx) => {
    const order = await lockOrder(tx, event.data.order_id);
    if (!order) throw notFound("Order");
    const [seen] = await tx`SELECT order_id, outcome FROM payment_events WHERE id = ${event.id}`;
    if (seen) return { outcome: seen.outcome, duplicate: true, orderId: seen.order_id };
    if (amount !== order.total_paise)
      throw new ApiError(422, "AMOUNT_MISMATCH", "Paid amount does not match the order total", { expected: rupees(order.total_paise), received: event.data.amount });

    const outcome =
      order.payment_status !== "PENDING" ? "already_paid" : order.status === "CANCELLED" ? "refund_pending" : "paid";
    const [stored] = await tx`INSERT INTO payment_events (id, order_id, type, amount_paise, outcome)
      VALUES (${event.id}, ${order.id}, 'payment.succeeded', ${amount}, ${outcome}) ON CONFLICT DO NOTHING RETURNING id`;
    // Same event id racing on another order: the primary key decides, the loser changes nothing.
    if (!stored) return { outcome: "duplicate", duplicate: true, orderId: order.id };
    if (outcome === "refund_pending") await tx`UPDATE orders SET payment_status = 'REFUND_PENDING', updated_at = now() WHERE id = ${order.id}`;
    if (outcome === "paid") {
      await tx`UPDATE orders SET payment_status = 'PAID', updated_at = now() WHERE id = ${order.id}`;
      await recordEvent(tx, order.id, "PAID", "system", event.id);
      if (config.autoAcceptOnPayment) await acceptPaidOrder(tx, order, "system", event.id);
    }
    return { outcome, duplicate: false, orderId: order.id };
  });
  if (!result.duplicate) announce(result.orderId);
  return { received: true, ...result, orderId: undefined, order_id: result.orderId };
}

export const paymentRoutes: Route[] = [
  {
    method: "POST",
    path: "/api/payments/webhook",
    tag: "Payments",
    summary: "Payment provider webhook",
    description:
      "Signed with X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, \"<t>.<raw body>\")>. Forged, altered or older than 5 minutes: 401. The same event id again: 200 with duplicate: true and no effect. Success marks the order paid and accepts it.",
    auth: "public",
    errors: [400, 401, 404, 422],
    headers: [{ name: "X-Signature", description: "t=<unix seconds>,v1=<hex hmac>", required: true }],
    handler: async ({ req, rawBody }) => {
      verifyWebhook(req.headers.get("x-signature"), rawBody);
      let event: any;
      try {
        event = JSON.parse(rawBody);
      } catch {
        throw new ApiError(400, "VALIDATION_ERROR", "Body must be valid JSON");
      }
      if (typeof event?.id !== "string" || !event.id || typeof event.type !== "string")
        throw new ApiError(400, "VALIDATION_ERROR", "Event needs a string id and type");
      if (event.type !== "payment.succeeded") return { received: true, ignored: true };
      const amount = event.data?.amount;
      if (typeof event.data?.order_id !== "string" || typeof amount !== "number" || !(amount > 0 && amount < 2e7))
        throw new ApiError(400, "VALIDATION_ERROR", "data.order_id and a positive data.amount are required");
      return applyPayment(event);
    },
  },
  {
    method: "POST",
    path: "/api/payments/mock/charge",
    tag: "Payments",
    summary: "Pay for your order with the mock provider",
    description: "Returns at once. The mock provider then signs an event and calls the webhook over HTTP, as a real one would.",
    auth: ["customer"],
    status: 202,
    errors: [400, 403, 404, 409],
    body: { type: "object", required: ["order_id"], properties: { order_id: { type: "string", minLength: 1, maxLength: 100 } } },
    handler: async ({ body, auth }) => {
      const [o] = await sql`SELECT customer_id, total_paise, payment_status, status FROM orders WHERE id = ${body.order_id}`;
      if (!o) throw notFound("Order");
      if (o.customer_id !== auth.id) throw forbidden("This is not your order");
      if (o.payment_status !== "PENDING" || o.status !== "PLACED") throw conflict("NOT_PAYABLE", "This order is not waiting for payment");
      const id = newId("evt");
      const raw = JSON.stringify({ id, type: "payment.succeeded", data: { order_id: body.order_id, amount: rupees(o.total_paise) } });
      setTimeout(async () => {
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            const res = await fetch(`http://127.0.0.1:${config.port}/api/payments/webhook`, {
              method: "POST",
              headers: { "content-type": "application/json", "x-signature": signWebhook(raw) },
              body: raw,
            });
            if (res.status < 500) return;
          } catch (e) {
            log("warn", "mock provider could not reach the webhook", { error: errText(e) });
          }
          await Bun.sleep(500 * 2 ** attempt);
        }
      }, 200);
      return { event_id: id, message: "Payment is processing" };
    },
  },
];
