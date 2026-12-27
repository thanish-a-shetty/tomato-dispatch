import { Client } from "../scripts/client";

export type Server = { api: Client; port: number; proc: any; stop: () => Promise<void>; kill: () => Promise<void> };

export async function until<T>(what: string, fn: () => Promise<T | undefined | false | null>, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(40);
  }
}

/** Runs the real server as its own process, against the Postgres and Redis in the environment. */
export async function startServer(port: number, env: Record<string, string> = {}): Promise<Server> {
  const proc = Bun.spawn(["bun", "src/main.ts"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env,
      PORT: String(port),
      EVAL_HOOKS: "true",
      WEBHOOK_SECRET: "whsec_aiopen_r2_test",
      ADMIN_EMAIL: "admin@test.local",
      ADMIN_PASSWORD: "admin-password",
      ANTHROPIC_API_KEY: "",
      GEMINI_API_KEY: "",
      SUPPORT_MODEL: "",
      REDIS_PREFIX: `test:${port}:`,
      ...env,
    },
    stdout: process.env.TEST_LOGS ? "inherit" : "ignore",
    stderr: "inherit",
  });
  const api = new Client(`http://127.0.0.1:${port}`, "whsec_aiopen_r2_test");
  if (env.ROLE !== "worker") await until("server start", async () => (await api.call("GET", "/healthz").catch(() => null))?.status === 200, 20_000);
  const end = async (signal: number | string) => {
    proc.kill(signal as any);
    await proc.exited;
  };
  return { api, port, proc, stop: () => end("SIGTERM"), kill: () => end("SIGKILL") };
}

let zone = 0;
const session = Math.random() * 40;
/** Each test gets its own town, ~50 km from the next, so riders never leak between tests. */
export const town = () => ({ lat: 5 + session, lng: -100 + session + ++zone * 0.6 });
/** A point `m` metres north of p. */
export const north = (p: { lat: number; lng: number }, m: number) => ({ lat: p.lat + m / 111_320, lng: p.lng });
