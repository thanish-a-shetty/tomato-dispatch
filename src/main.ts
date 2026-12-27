import { config } from "./config";
import { docsPage, openapi } from "./docs";
import { migrate, sql } from "./lib/db";
import { log } from "./lib/errors";
import { createHandler, type Route } from "./lib/http";
import { closeRedis, connectRedis } from "./lib/redis";
import { dispatchRoutes, startDispatchWorker } from "./modules/dispatch";
import { locationRoutes, startOfflineSweeper } from "./modules/locations";
import { supportModels } from "./modules/llm";
import { opsRoutes } from "./modules/ops";
import { orderRoutes } from "./modules/orders";
import { paymentRoutes } from "./modules/payments";
import { supportRoutes } from "./modules/support";
import { closeAllStreams, trackingRoutes } from "./modules/tracking";
import { evalRoutes, seedAdmin, userRoutes } from "./modules/users";

await migrate();
await connectRedis();
await seedAdmin();

const stops: (() => unknown)[] = [];
if (config.role !== "api") stops.push(await startDispatchWorker(), startOfflineSweeper());

if (config.role !== "worker") {
  const routes: Route[] = [
    ...userRoutes, ...orderRoutes, ...paymentRoutes, ...locationRoutes, ...dispatchRoutes, ...trackingRoutes, ...supportRoutes, ...opsRoutes,
    ...(config.evalHooks ? evalRoutes : []),
  ];
  const spec = openapi(routes);
  const page = docsPage(routes);
  const hidden = { tag: "Docs", summary: "", auth: "public" } as const;
  const docs: Route[] = [
    { ...hidden, method: "GET", path: "/openapi.json", handler: () => spec },
    { ...hidden, method: "GET", path: "/docs", handler: () => new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }) },
    { ...hidden, method: "GET", path: "/", handler: () => ({ service: "tomato-dispatch", docs: "/docs", openapi: "/openapi.json", health: "/healthz" }) },
  ];
  const server = Bun.serve({
    port: config.port,
    hostname: "0.0.0.0",
    idleTimeout: 60,
    maxRequestBodySize: 256 * 1024,
    fetch: createHandler([...routes, ...docs]),
  });
  stops.unshift(() => {
    closeAllStreams();
    return server.stop();
  });
}
log("info", "started", { role: config.role, port: config.port, eval_hooks: config.evalHooks, support: supportModels().join(", ") || "rules only" });

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log("info", "stopping", { signal });
  setTimeout(() => process.exit(1), 10_000).unref();
  for (const stop of stops) await stop();
  closeRedis();
  await sql.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
