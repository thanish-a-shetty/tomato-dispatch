import { config } from "../config";
import { newId, sql, type Tx } from "../lib/db";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../lib/errors";
import { offset, type Point } from "../lib/geo";
import type { Route } from "../lib/http";
import { signToken } from "../lib/jwt";
import { lat, lng, point } from "../lib/schema";
import { recordPings } from "./locations";

export const rupees = (paise: number) => paise / 100;
export const paise = (amount: number) => Math.round(amount * 100);

async function insertUser(
  tx: Tx,
  u: { id: string; role: string; name: string; at?: Point | null; email?: string; hash?: string; capacity?: number; prep?: number },
) {
  await tx`INSERT INTO users (id, role, name, email, password_hash, lat, lng, prep_minutes)
    VALUES (${u.id}, ${u.role}, ${u.name}, ${u.email ?? null}, ${u.hash ?? null}, ${u.at?.lat ?? null}, ${u.at?.lng ?? null}, ${u.prep ?? 15})`;
  if (u.role === "rider") await tx`INSERT INTO riders (id, capacity) VALUES (${u.id}, ${u.capacity ?? 2})`;
}

/** Creates or refreshes the admin named in the environment. There is no public way to become one. */
export async function seedAdmin(): Promise<void> {
  if (!config.adminEmail || !config.adminPassword) return;
  const hash = await Bun.password.hash(config.adminPassword);
  await sql`INSERT INTO users (id, role, name, email, password_hash)
    VALUES (${newId("adm")}, 'admin', 'Admin', ${config.adminEmail.toLowerCase()}, ${hash})
    ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash WHERE users.role = 'admin'`;
}

const credentials = {
  email: { type: "string", pattern: "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", maxLength: 200, example: "asha@example.com" },
  password: { type: "string", minLength: 8, maxLength: 200, example: "correct-horse" },
} as const;

const MENU = [
  ["Paneer Tikka Bowl", 24900],
  ["Tomato Basil Pasta", 29900],
  ["Masala Fries", 12900],
] as const;

const menuOf = async (restaurantId: string) =>
  (await sql`SELECT id, name, price_paise FROM menu_items WHERE restaurant_id = ${restaurantId} ORDER BY name`).map((m: any) => ({
    id: m.id,
    name: m.name,
    price: rupees(m.price_paise),
  }));

export const userRoutes: Route[] = [
  {
    method: "POST",
    path: "/api/auth/register",
    tag: "Auth",
    summary: "Create a customer, restaurant or rider account",
    auth: "public",
    limit: { name: "auth", max: 30, windowS: 60 },
    status: 201,
    errors: [400, 409, 429],
    body: {
      type: "object",
      required: ["role", "name", "email", "password"],
      properties: {
        role: { type: "string", enum: ["customer", "restaurant", "rider"] },
        name: { type: "string", minLength: 1, maxLength: 100, example: "Asha" },
        ...credentials,
        location: { ...point, description: "Required for restaurants. Default drop-off for customers." },
        capacity: { type: "integer", minimum: 1, maximum: 10, description: "Riders only. Default 2." },
        prep_minutes: { type: "integer", minimum: 1, maximum: 120, description: "Restaurants only. Default 15." },
      },
    },
    handler: async ({ body }) => {
      if (body.role === "restaurant" && !body.location)
        throw badRequest("Request validation failed", [{ path: "body.location", message: "is required for restaurants" }]);
      const id = newId({ customer: "cus", restaurant: "res", rider: "rid" }[body.role as string]!);
      const hash = await Bun.password.hash(body.password);
      try {
        await sql.begin((tx: Tx) =>
          insertUser(tx, { id, role: body.role, name: body.name.trim(), email: body.email.toLowerCase(), hash, at: body.location, capacity: body.capacity, prep: body.prep_minutes }),
        );
      } catch (e: any) {
        if (String(e?.errno) === "23505") throw conflict("EMAIL_TAKEN", "An account with this email already exists");
        throw e;
      }
      return { id, role: body.role, token: signToken({ id, role: body.role }) };
    },
  },
  {
    method: "POST",
    path: "/api/auth/login",
    tag: "Auth",
    summary: "Exchange email and password for a JWT",
    auth: "public",
    limit: { name: "auth", max: 30, windowS: 60 },
    errors: [400, 401, 429],
    body: { type: "object", required: ["email", "password"], properties: { email: credentials.email, password: { type: "string", minLength: 1, maxLength: 200 } } },
    handler: async ({ body }) => {
      const [u] = await sql`SELECT id, role, password_hash FROM users WHERE email = ${body.email.toLowerCase()}`;
      if (!u?.password_hash || !(await Bun.password.verify(body.password, u.password_hash)))
        throw new ApiError(401, "BAD_CREDENTIALS", "Email or password is incorrect");
      return { id: u.id, role: u.role, token: signToken({ id: u.id, role: u.role }) };
    },
  },
  {
    method: "GET",
    path: "/api/restaurants/:id/menu",
    tag: "Restaurants",
    summary: "List a restaurant's menu",
    auth: ["customer", "restaurant", "rider", "admin"],
    errors: [404],
    handler: async ({ params }) => {
      const [r] = await sql`SELECT id FROM users WHERE id = ${params.id!} AND role = 'restaurant'`;
      if (!r) throw notFound("Restaurant");
      return { items: await menuOf(params.id!) };
    },
  },
  {
    method: "POST",
    path: "/api/restaurants/:id/menu",
    tag: "Restaurants",
    summary: "Add menu items to your own restaurant",
    auth: ["restaurant", "admin"],
    status: 201,
    errors: [400, 403, 404],
    body: {
      type: "object",
      required: ["items"],
      properties: {
        items: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: {
            type: "object",
            required: ["name", "price"],
            properties: { name: { type: "string", minLength: 1, maxLength: 120 }, price: { type: "number", minimum: 1, maximum: 100000 } },
          },
        },
      },
    },
    handler: async ({ params, body, auth }) => {
      if (auth.role !== "admin" && auth.id !== params.id) throw forbidden();
      const [r] = await sql`SELECT id FROM users WHERE id = ${params.id!} AND role = 'restaurant'`;
      if (!r) throw notFound("Restaurant");
      await sql.begin(async (tx: Tx) => {
        for (const i of body.items)
          await tx`INSERT INTO menu_items (id, restaurant_id, name, price_paise) VALUES (${newId("itm")}, ${params.id!}, ${i.name}, ${paise(i.price)})`;
      });
      return { items: await menuOf(params.id!) };
    },
  },
];

const count = { type: "integer", minimum: 0, maximum: 2000 } as const;

export const evalRoutes: Route[] = [
  {
    method: "POST",
    path: "/api/eval/actors",
    tag: "Eval hooks",
    summary: "Create test actors with tokens (only when EVAL_HOOKS=true)",
    description:
      "Restaurants are placed at `near`, customers within 2 km. Riders start online on a ring 1.5-2.5 km out, so any rider that pings closer wins the first offer; they go offline after 60 s without a ping.",
    auth: "public",
    errors: [400],
    body: {
      type: "object",
      properties: {
        riders: { ...count, example: 3 },
        restaurants: { ...count, example: 1 },
        customers: { ...count, example: 1 },
        near: { type: "object", properties: { lat, lng }, required: ["lat", "lng"] },
        rider_capacity: { type: "integer", minimum: 1, maximum: 10, example: 2 },
      },
    },
    handler: async ({ body }) => {
      const near: Point = body.near ?? { lat: 28.6315, lng: 77.2167 };
      const capacity: number = body.rider_capacity ?? 2;
      const make = (n: number, prefix: string, role: "rider" | "restaurant" | "customer", min: number, max: number) =>
        Array.from({ length: n }, (_, i) => ({
          id: newId(prefix),
          role,
          name: `Eval ${role} ${i + 1}`,
          // The first actor of a zero-distance group sits exactly on `near`.
          at: offset(near, i === 0 && min === 0 ? 0 : min + Math.random() * (max - min), Math.random() * 2 * Math.PI),
        }));
      const riders = make(body.riders ?? 0, "rid", "rider", 1500, 2500);
      const restaurants = make(body.restaurants ?? 0, "res", "restaurant", 0, 50);
      const customers = make(body.customers ?? 0, "cus", "customer", 500, 2000);
      const users = [...riders, ...restaurants, ...customers].map((u) => ({ id: u.id, role: u.role, name: u.name, lat: u.at.lat, lng: u.at.lng }));
      const menu = restaurants.flatMap((r) => MENU.map(([name, price]) => ({ id: newId("itm"), restaurant_id: r.id, name, price_paise: price })));
      await sql.begin(async (tx: Tx) => {
        if (users.length) await tx`INSERT INTO users ${tx(users)}`;
        if (riders.length) await tx`INSERT INTO riders ${tx(riders.map((r) => ({ id: r.id, capacity })))}`;
        if (menu.length) await tx`INSERT INTO menu_items ${tx(menu)}`;
      });
      if (config.evalSeedRiderLocations) await recordPings(riders.map((r) => ({ riderId: r.id, ...r.at })));
      const out = (list: typeof riders | typeof restaurants | typeof customers) =>
        list.map((u) => ({ id: u.id, token: signToken({ id: u.id, role: u.role }) }));
      return { riders: out(riders).map((r) => ({ ...r, capacity })), restaurants: out(restaurants), customers: out(customers) };
    },
  },
];
