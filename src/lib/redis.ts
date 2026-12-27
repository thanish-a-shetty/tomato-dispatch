import { RedisClient } from "bun";
import { config } from "../config";
import { errText, log } from "./errors";

const options = { enableOfflineQueue: false, autoReconnect: true, maxRetries: 1_000_000 };
const client = new RedisClient(config.redisUrl, options);

export const key = (name: string) => config.redisPrefix + name;

/** Commands issued in the same tick go out as one pipeline. */
export const redis = (cmd: string, ...args: (string | number)[]): Promise<any> =>
  client.send(cmd, args.map(String));

/** A dedicated connection, for commands that block (XREADGROUP). */
export async function blockingClient(): Promise<any> {
  const c = new RedisClient(config.redisUrl, options);
  await c.connect();
  return c;
}

export async function connectRedis(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await client.connect();
      await openSubscriber();
      return;
    } catch (e) {
      if (attempt >= 20) throw e;
      log("warn", "redis not ready, retrying", { attempt, error: errText(e) });
      await Bun.sleep(1500);
    }
  }
}

/** Best effort: subscribers also re-read state on a timer, so a lost message heals itself. */
export const publish = (channel: string, message: object): Promise<unknown> =>
  redis("PUBLISH", key(channel), JSON.stringify(message)).catch((e) =>
    log("warn", "publish failed", { channel, error: errText(e) }),
  );

type Listener = (message: any) => void;
const listeners = new Map<string, Set<Listener>>();
let subscriber: any;
let closing = false;

function deliver(raw: string, channel: string): void {
  let message: any;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  for (const listen of [...(listeners.get(channel) ?? [])])
    try {
      listen(message);
    } catch (e) {
      log("error", "subscriber failed", { channel, error: errText(e) });
    }
}

/** Opens the pub/sub connection. When it drops, opens a new one and restores every subscription. */
async function openSubscriber(): Promise<void> {
  const c: any = new RedisClient(config.redisUrl, { autoReconnect: false, enableOfflineQueue: false });
  await c.connect();
  let lost = false;
  c.onclose = async () => {
    if (lost || closing) return;
    lost = true;
    while (!closing) {
      await Bun.sleep(500);
      try {
        await openSubscriber();
        return log("info", "pub/sub restored", { channels: listeners.size });
      } catch {}
    }
  };
  for (const channel of listeners.keys()) await c.subscribe(channel, deliver);
  subscriber = c;
}

/** Any number of listeners may share a channel; it is dropped when the last one leaves. */
export async function subscribe(name: string, listen: Listener): Promise<() => void> {
  const channel = key(name);
  const existing = listeners.get(channel);
  if (existing) existing.add(listen);
  else {
    listeners.set(channel, new Set([listen]));
    // If the connection is down, reconnecting subscribes to everything in `listeners`.
    await Promise.resolve(subscriber.subscribe(channel, deliver)).catch((e: unknown) => log("warn", "subscribe deferred", { channel, error: errText(e) }));
  }
  return () => {
    const set = listeners.get(channel);
    if (!set?.delete(listen) || set.size) return;
    listeners.delete(channel);
    Promise.resolve(subscriber.unsubscribe(channel)).catch(() => {});
  };
}

export function closeRedis(): void {
  closing = true;
  client.close();
  subscriber.close();
}
