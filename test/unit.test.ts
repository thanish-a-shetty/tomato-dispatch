import { describe, expect, test } from "bun:test";
import { analyseDelay } from "../src/modules/delays";
import { surgeLevel } from "../src/modules/dispatch";
import { planRoute } from "../src/modules/eta";

const now = Date.UTC(2026, 0, 1, 12);
const ago = (min: number) => new Date(now - min * 60_000);
const base = {
  id: "o", status: "READY", rider_id: null, pickup_lat: 12, pickup_lng: 77, drop_lat: 12.02, drop_lng: 77, prep_minutes: 15,
  created_at: ago(50), accepted_at: ago(49), ready_at: null, assigned_at: null, picked_up_at: null, delivered_at: null, cancelled_at: null, promised_at: ago(5),
};
const at = { lat: 12, lng: 77, seenAt: now, online: true };
const leg = (id: string, pickedUp: boolean) => ({ orderId: id, pickup: { lat: 12, lng: 77 }, drop: { lat: 12.02, lng: 77 }, pickedUp });
const reason = (row: object, extra: { location?: any; legs?: any[]; missed?: number } = {}) =>
  analyseDelay({ row: { ...base, ...row }, location: extra.location ?? null, legs: extra.legs ?? [] }, { missed: extra.missed ?? 0, batched: false }, now).reason;

describe("delay reasons", () => {
  test("names the stage that overran most", () => {
    expect(reason({ status: "PLACED", accepted_at: null, promised_at: null })).toBe("PAYMENT_PENDING");
    expect(reason({ status: "ACCEPTED" })).toBe("RESTAURANT_SLOW");
    expect(reason({ ready_at: ago(35) })).toBe("NO_RIDER_AVAILABLE");
    expect(reason({ ready_at: ago(35) }, { missed: 3 })).toBe("RIDERS_NOT_ACCEPTING");
    const assigned = { rider_id: "r", ready_at: ago(35), assigned_at: ago(35) };
    expect(reason(assigned, { location: at, legs: [leg("o", false)] })).toBe("RIDER_SLOW_TO_PICKUP");
    expect(reason(assigned, { location: { ...at, seenAt: now - 90_000 }, legs: [leg("o", false)] })).toBe("RIDER_OFFLINE");
    const moving = { ...assigned, status: "PICKED_UP", picked_up_at: ago(33) };
    expect(reason(moving, { location: at, legs: [leg("o", true)] })).toBe("SLOW_IN_TRANSIT");
    expect(reason(moving, { location: at, legs: [leg("o", true), leg("p", true)] })).toBe("BATCHED_ROUTE");
  });
  test("an order on schedule has no reason", () => {
    expect(reason({ status: "ACCEPTED", created_at: ago(3), accepted_at: ago(2), promised_at: new Date(now + 40 * 60_000) })).toBeNull();
  });
});

test("routes never drop before pickup, for any number of orders", () => {
  for (const n of [1, 2, 3, 6]) {
    const legs = Array.from({ length: n }, (_, i) => ({ orderId: `o${i}`, pickup: { lat: 12 + i / 200, lng: 77 }, drop: { lat: 12 + ((i * 7) % 5) / 300, lng: 77.01 }, pickedUp: false }));
    const stops = planRoute({ lat: 12, lng: 77 }, legs);
    expect(stops.length).toBe(2 * n);
    for (const l of legs) {
      const kinds = stops.filter((s) => s.orderId === l.orderId).map((s) => s.kind);
      expect(kinds).toEqual(["pickup", "drop"]);
    }
  }
});

test("surge rises with scarcity and is capped", () => {
  expect(surgeLevel(3, 5)).toBe(1);
  expect(surgeLevel(6, 2)).toBe(1.5);
  expect(surgeLevel(100, 0)).toBe(2);
});
