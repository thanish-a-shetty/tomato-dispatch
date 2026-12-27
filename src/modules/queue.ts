import { hostname } from "node:os";
import { config } from "../config";
import { sql } from "../lib/db";
import { errText, log } from "../lib/errors";
import { blockingClient, key, redis } from "../lib/redis";
import { riderLocation } from "./locations";

/**
 * A Redis Stream with a consumer group: jobs are shared between workers, and a job whose
 * worker died is reclaimed by another. A job is only the hint "look at this order again".
 * Postgres decides what is still true, so duplicate jobs are harmless and lost ones are
 * re-created by the worker's sweep.
 */
const STREAM = key("dispatch:jobs");
const GROUP = "dispatchers";
const queuedKey = (orderId: string) => key(`dispatch:queued:${orderId}`);

export async function enqueueDispatch(orderId: string): Promise<void> {
  try {
    // Skip if this order is already queued. The TTL frees it if a worker died before clearing the mark.
    if ((await redis("SET", queuedKey(orderId), 1, "NX", "PX", 5000)) === null) return;
    await redis("XADD", STREAM, "MAXLEN", "~", 100_000, "*", "order", orderId);
  } catch (e) {
    log("warn", "enqueue failed, the sweep will retry", { order_id: orderId, error: errText(e) });
  }
}

/** Queues the longest-waiting orders around a rider who just became free. Best effort: the sweep covers misses. */
export async function wakeOldestNear(riderId: string): Promise<void> {
  try {
    const at = await riderLocation(riderId);
    if (!at?.online) return;
    const dLat = config.maxRadiusM / 111_320;
    const dLng = dLat / Math.max(0.01, Math.cos((at.lat * Math.PI) / 180));
    const rows = await sql`SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL
        AND pickup_lat BETWEEN ${at.lat - dLat} AND ${at.lat + dLat} AND pickup_lng BETWEEN ${at.lng - dLng} AND ${at.lng + dLng}
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.state = 'PENDING')
      ORDER BY ready_at LIMIT 3`;
    for (const r of rows) await enqueueDispatch(r.id);
  } catch (e) {
    log("warn", "wake failed, the sweep will retry", { rider_id: riderId, error: errText(e) });
  }
}

type Entry = [id: string, fields: string[]];
/** RESP3 returns a map keyed by stream, RESP2 a list of pairs. */
const entriesOf = (res: any): Entry[] => (!res ? [] : Array.isArray(res) ? (res[0]?.[1] ?? []) : (Object.values(res)[0] as Entry[]));

export async function startConsumer(handle: (orderId: string) => Promise<void>): Promise<() => Promise<void>> {
  const name = `${hostname()}-${process.pid}`;
  const ensureGroup = () =>
    redis("XGROUP", "CREATE", STREAM, GROUP, "0", "MKSTREAM").catch((e) => {
      if (!errText(e).includes("BUSYGROUP")) throw e;
    });
  await ensureGroup();
  let blocking = await blockingClient();
  let running = true;
  let active = 0;
  let slotFree = () => {};

  async function work([id, fields]: Entry): Promise<void> {
    const orderId = fields?.[1];
    try {
      if (orderId) {
        // Cleared before handling, so a change that lands meanwhile can queue the order again.
        await redis("DEL", queuedKey(orderId));
        await handle(orderId);
      }
    } catch (e) {
      log("error", "dispatch job failed, the sweep will retry", { order_id: orderId, error: errText(e) });
    } finally {
      await Promise.all([redis("XACK", STREAM, GROUP, id), redis("XDEL", STREAM, id)]).catch(() => {});
      active--;
      slotFree();
    }
  }
  const start = (entries: Entry[]) => entries.forEach((e) => (active++, void work(e)));

  const loop = (async () => {
    let reclaimAt = Date.now() + 10_000;
    while (running) {
      const room = config.dispatchConcurrency - active;
      if (room <= 0) {
        await new Promise<void>((r) => (slotFree = r));
        continue;
      }
      try {
        if (Date.now() >= reclaimAt) {
          reclaimAt = Date.now() + 10_000;
          const res = await redis("XAUTOCLAIM", STREAM, GROUP, name, 30_000, "0", "COUNT", room);
          start((res?.[1] ?? []).filter((e: any) => e?.[1]));
          continue;
        }
        start(entriesOf(await blocking.send("XREADGROUP", ["GROUP", GROUP, name, "COUNT", String(room), "BLOCK", "1000", "STREAMS", STREAM, ">"])));
      } catch (e) {
        if (!running) break;
        log("warn", "queue read failed", { error: errText(e) });
        await Bun.sleep(1000);
        // Redis may have restarted empty, or dropped the blocking connection.
        await ensureGroup().catch(() => {});
        if (!blocking.connected) blocking = await blockingClient().catch(() => blocking);
      }
    }
  })();

  return async () => {
    running = false;
    await loop;
    for (let i = 0; i < 50 && active > 0; i++) await Bun.sleep(100);
    blocking.close();
  };
}

export const queueDepth = async (): Promise<number> => Number(await redis("XLEN", STREAM));
