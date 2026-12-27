const env = process.env;
const num = (name: string, fallback: number): number => {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got "${raw}"`);
  return n;
};
const flag = (name: string, fallback: boolean): boolean => {
  const raw = env[name];
  return raw === undefined || raw === "" ? fallback : /^(1|true|yes|on)$/i.test(raw);
};
const production = env.NODE_ENV === "production";
const secret = (name: string, devDefault: string): string => {
  const v = env[name];
  if (v) return v;
  if (production) throw new Error(`${name} must be set in production`);
  return devDefault;
};

const evalHooks = flag("EVAL_HOOKS", false);

export const config = {
  production,
  port: num("PORT", 3000),
  /** all = API + worker in one process; api / worker split them. */
  role: (env.ROLE ?? "all") as "all" | "api" | "worker",
  databaseUrl: env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/tomato",
  dbPool: num("DB_POOL", 20),
  redisUrl: env.REDIS_URL ?? "redis://127.0.0.1:6379",
  /** Prefix for every Redis key, so two environments can share one server. */
  redisPrefix: env.REDIS_PREFIX ?? "tomato:",

  jwtSecret: secret("JWT_SECRET", "dev-only-jwt-secret-change-me"),
  jwtTtlSeconds: num("JWT_TTL_SECONDS", 86_400),
  webhookSecret: secret("WEBHOOK_SECRET", "whsec_aiopen_r2_test"),
  webhookToleranceSeconds: num("WEBHOOK_TOLERANCE_SECONDS", 300),
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,

  evalHooks,
  /** Place eval riders on a ring 1.5-2.5 km from `near` so they are online before their first ping. */
  evalSeedRiderLocations: flag("EVAL_SEED_RIDER_LOCATIONS", true),
  /** Accept items that carry their own price instead of a menu_item_id. Only for test environments. */
  allowAdhocItems: flag("ALLOW_ADHOC_ITEMS", evalHooks || !production),
  /** Payment success moves PLACED to ACCEPTED. When false, the restaurant must accept a paid order. */
  autoAcceptOnPayment: flag("AUTO_ACCEPT_ON_PAYMENT", true),

  offerTimeoutMs: num("OFFER_TIMEOUT_MS", 30_000),
  riderOfflineMs: num("RIDER_OFFLINE_MS", 60_000),
  dispatchConcurrency: num("DISPATCH_CONCURRENCY", 8),
  baseRadiusM: num("DISPATCH_BASE_RADIUS_M", 5_000),
  maxRadiusM: num("DISPATCH_MAX_RADIUS_M", 10_000),
  retryExpiredMs: num("RETRY_EXPIRED_RIDER_MS", 15_000),
  retryDeclinedMs: num("RETRY_DECLINED_RIDER_MS", 120_000),
  batchBonusM: num("BATCH_BONUS_M", 800),
  batchPickupRadiusM: 300,
  batchDropRadiusM: 2_000,
  surgeRadiusM: 3_000,

  speedKmh: num("RIDER_SPEED_KMH", 22),
  roadFactor: 1.35,
  pickupHandoverS: 120,
  dropHandoverS: 60,

  rateLimits: flag("RATE_LIMITS", true),
  /** Gemini is used if its key is set, otherwise Claude, otherwise the server writes the answers. */
  geminiKey: env.GEMINI_API_KEY?.trim() || undefined,
  geminiUrl: env.GEMINI_BASE_URL ?? "https://generativelanguage.googleapis.com",
  anthropicKey: env.ANTHROPIC_API_KEY?.trim() || undefined,
  anthropicUrl: env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com",
  /** Optional, comma separated: models to try in order. */
  supportModels: (env.SUPPORT_MODEL || undefined)?.split(",").map((m) => m.trim()).filter(Boolean),
};
