import { config } from "../config";
import { distanceM, type Point } from "../lib/geo";

export type Leg = { orderId: string; pickup: Point; drop: Point; pickedUp: boolean };
export type Stop = { orderId: string; kind: "pickup" | "drop"; at: Point; etaS: number };

export const travelS = (a: Point, b: Point) =>
  (distanceM(a, b) * config.roadFactor) / ((config.speedKmh * 1000) / 3600);

/**
 * Quickest order of stops for a rider holding these orders, with each pickup before its
 * drop. Exact search up to 3 orders (90 routes); beyond that, always go to the nearest
 * legal stop next.
 */
export function planRoute(start: Point, legs: Leg[]): Stop[] {
  type Todo = { leg: Leg; kind: "pickup" | "drop" };
  const first: Todo[] = legs.map((leg) => ({ leg, kind: leg.pickedUp ? "drop" : "pickup" }));
  const exact = legs.length <= 3;
  let best: Stop[] = [];
  let bestCost = Infinity;

  const visit = (at: Point, clock: number, dropSum: number, todo: Todo[], done: Stop[]) => {
    if (!todo.length) {
      // Minimise the average customer's wait, not just the finish time.
      if (dropSum < bestCost) [best, bestCost] = [done, dropSum];
      return;
    }
    if (dropSum >= bestCost) return;
    const options = todo.map((t) => ({ t, at: t.kind === "pickup" ? t.leg.pickup : t.leg.drop })).map((o) => ({ ...o, s: travelS(at, o.at) }));
    options.sort((a, b) => a.s - b.s);
    for (const o of exact ? options : options.slice(0, 1)) {
      const arrive = clock + o.s;
      const isDrop = o.t.kind === "drop";
      // A second pickup at the same counter costs no extra handover time.
      const handover = isDrop ? config.dropHandoverS : done.at(-1)?.kind === "pickup" && o.s < 5 ? 0 : config.pickupHandoverS;
      const rest = todo.filter((t) => t !== o.t);
      if (!isDrop) rest.push({ leg: o.t.leg, kind: "drop" });
      visit(o.at, arrive + handover, dropSum + (isDrop ? arrive : 0), rest, [
        ...done,
        { orderId: o.t.leg.orderId, kind: o.t.kind, at: o.at, etaS: Math.round(arrive) },
      ]);
    }
  };
  visit(start, 0, 0, first, []);
  return best;
}

export type EtaInput = {
  id: string;
  status: string;
  pickup: Point;
  drop: Point;
  prepMinutes: number;
  acceptedAt: number | null;
  rider: Point | null;
  /** Every active order the assigned rider holds, this one included. */
  legs: Leg[];
};

const FIND_RIDER_S = 45;
const APPROACH_S = 240;

/** Seconds until delivery, and how many of the rider's stops come before this customer's. */
export function estimate(o: EtaInput, now = Date.now()): { seconds: number | null; stopsBefore: number } {
  const lastMile = travelS(o.pickup, o.drop);
  const ready = FIND_RIDER_S + APPROACH_S + config.pickupHandoverS + lastMile;
  switch (o.status) {
    case "DELIVERED":
      return { seconds: 0, stopsBefore: 0 };
    case "CANCELLED":
      return { seconds: null, stopsBefore: 0 };
    case "PLACED":
      return { seconds: Math.round(o.prepMinutes * 60 + ready), stopsBefore: 0 };
    case "ACCEPTED": {
      const left = o.prepMinutes * 60 - (now - (o.acceptedAt ?? now)) / 1000;
      // Once prep overruns, two more minutes is the honest guess until READY arrives.
      return { seconds: Math.round(Math.max(120, left) + ready), stopsBefore: 0 };
    }
  }
  if (!o.legs.length) return { seconds: Math.round(ready), stopsBefore: 0 };
  if (!o.rider)
    return { seconds: Math.round(o.status === "PICKED_UP" ? lastMile : APPROACH_S + config.pickupHandoverS + lastMile), stopsBefore: 0 };
  const route = planRoute(o.rider, o.legs);
  const i = route.findIndex((s) => s.orderId === o.id && s.kind === "drop");
  return { seconds: Math.max(0, route[i]!.etaS), stopsBefore: route.slice(0, i).filter((s) => s.orderId !== o.id).length };
}
