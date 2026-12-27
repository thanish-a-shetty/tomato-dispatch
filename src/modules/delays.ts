import { config } from "../config";
import { sql, textArray } from "../lib/db";
import { travelS } from "./eta";
import { liveView, type LiveOrder } from "./orders";

export const DELAY_REASONS = {
  PAYMENT_PENDING: "The payment has not been confirmed yet",
  RESTAURANT_SLOW: "The restaurant is taking longer than planned to prepare the food",
  NO_RIDER_AVAILABLE: "No rider nearby was free when the food was ready",
  RIDERS_NOT_ACCEPTING: "Riders were offered the order but did not take it, so it moved on to others",
  RIDER_OFFLINE: "The assigned rider's app has stopped sending its location",
  RIDER_SLOW_TO_PICKUP: "The rider is taking longer than planned to reach the restaurant",
  BATCHED_ROUTE: "The rider is delivering another order on the same trip",
  SLOW_IN_TRANSIT: "The trip from the restaurant is taking longer than planned",
} as const;
export type DelayReason = keyof typeof DELAY_REASONS;

export type DelayReport = {
  is_late: boolean;
  late_by_minutes: number;
  /** The stage that overran most. Set even if the order may still arrive on time. */
  reason: DelayReason | null;
  explanation: string | null;
  stages: { stage: string; took_seconds: number; planned_seconds: number; over_by_seconds: number }[];
};

type OfferStats = { missed: number; batched: boolean };

/** Rules over recorded timestamps, so the same order always gets the same, explainable label. */
export function analyseDelay(live: LiveOrder, offers: OfferStats, now = Date.now()): DelayReport {
  const { row, location, legs } = live;
  const view = liveView(live);
  const ms = (d: Date | null) => (d ? +new Date(d) : null);
  const end = ms(row.delivered_at) ?? ms(row.cancelled_at) ?? now;
  const at = { placed: ms(row.created_at)!, accepted: ms(row.accepted_at), ready: ms(row.ready_at), assigned: ms(row.assigned_at), picked: ms(row.picked_up_at) };
  const trip = travelS({ lat: row.pickup_lat, lng: row.pickup_lng }, { lat: row.drop_lat, lng: row.drop_lng });

  const stages: DelayReport["stages"] = [];
  const stage = (name: string, from: number | null, to: number | null, planned: number) => {
    if (from === null) return;
    const took = Math.max(0, Math.round(((to ?? end) - from) / 1000));
    stages.push({ stage: name, took_seconds: took, planned_seconds: Math.round(planned), over_by_seconds: Math.max(0, took - Math.round(planned)) });
  };
  stage("payment", at.placed, at.accepted, 120);
  stage("preparation", at.accepted, at.ready, row.prep_minutes * 60);
  stage("finding_rider", at.ready, at.assigned, 60);
  stage("rider_to_restaurant", at.assigned, at.picked, 420);
  stage("delivery", at.picked, null, trip + 120);

  const worst = stages.reduce<(typeof stages)[number] | null>((w, s) => (s.over_by_seconds > (w?.over_by_seconds ?? 30) ? s : w), null);
  const active = row.status !== "DELIVERED" && row.status !== "CANCELLED";
  const promised = ms(row.promised_at);
  const arrival = row.status === "DELIVERED" ? end : view.eta_seconds === null ? null : now + view.eta_seconds * 1000;
  const lateMs = promised && arrival ? arrival - promised : 0;
  const riderSilent = active && row.rider_id !== null && (!location || now - location.seenAt > config.riderOfflineMs);
  const shared = offers.batched || legs.length > 1;

  let reason: DelayReason | null = null;
  if (riderSilent && (lateMs > 0 || worst)) reason = "RIDER_OFFLINE";
  else
    switch (worst?.stage) {
      case "payment": reason = "PAYMENT_PENDING"; break;
      case "preparation": reason = "RESTAURANT_SLOW"; break;
      case "finding_rider": reason = offers.missed > 0 ? "RIDERS_NOT_ACCEPTING" : "NO_RIDER_AVAILABLE"; break;
      case "rider_to_restaurant": reason = shared ? "BATCHED_ROUTE" : "RIDER_SLOW_TO_PICKUP"; break;
      case "delivery": reason = shared ? "BATCHED_ROUTE" : "SLOW_IN_TRANSIT"; break;
      default: if (lateMs > 0) reason = shared ? "BATCHED_ROUTE" : null;
    }
  return {
    is_late: lateMs > 0,
    late_by_minutes: Math.max(0, Math.ceil(lateMs / 60_000)),
    reason,
    explanation: reason && DELAY_REASONS[reason],
    stages,
  };
}

export async function offerStats(orderIds: string[]): Promise<Map<string, OfferStats>> {
  if (!orderIds.length) return new Map();
  const rows = await sql`SELECT order_id, count(*) FILTER (WHERE state IN ('EXPIRED','DECLINED'))::int AS missed,
      bool_or(batched AND state = 'ACCEPTED') AS batched
    FROM offers WHERE order_id = ANY(${textArray(orderIds)}) GROUP BY order_id`;
  return new Map(rows.map((r: any) => [r.order_id, { missed: r.missed, batched: r.batched }]));
}

export const delayFor = async (live: LiveOrder): Promise<DelayReport> =>
  analyseDelay(live, (await offerStats([live.row.id])).get(live.row.id) ?? { missed: 0, batched: false });
