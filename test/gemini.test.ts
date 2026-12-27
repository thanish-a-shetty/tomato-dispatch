import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Client } from "../scripts/client";
import { startServer, town, type Server } from "./server";

/** A stand-in for the Gemini API. The first model in the list is always rate limited. */
let say = "";
let down = false;
let seen: { model: string; key: string | null; body: any }[] = [];
const fake = Bun.serve({
  port: 4398,
  async fetch(req: Request) {
    const model = new URL(req.url).pathname.match(/^\/v1beta\/models\/(.+):generateContent$/)?.[1] ?? "";
    const body: any = await req.json();
    seen.push({ model, key: req.headers.get("x-goog-api-key"), body });
    if (down || model === "gemini-3.5-flash-lite") return Response.json({ error: { code: 429, message: "quota" } }, { status: 429 });
    const parts =
      body.contents.length === 1
        ? [{ functionCall: { id: "c1", name: "get_order", args: {} }, thoughtSignature: "sig" }, { functionCall: { id: "c2", name: "get_delay_report", args: {} } }]
        : [{ text: "private reasoning", thought: true }, { text: say }];
    return Response.json({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] });
  },
});

let s: Server;
let api: Client;
let ask: () => Promise<any>;
let orderId = "";
beforeAll(async () => {
  s = await startServer(4302, { GEMINI_API_KEY: "g-key", GEMINI_BASE_URL: "http://127.0.0.1:4398" });
  api = s.api;
  const a = await api.actors({ restaurants: 1, customers: 1, near: town() });
  orderId = (await api.paidOrder(a.customers[0]!, a.restaurants[0]!, false)).id;
  ask = async () => (await api.call("POST", "/api/support/ask", { token: a.customers[0]!.token, body: { question: "Where is my order?" } })).body;
});
afterAll(async () => {
  await s.stop();
  fake.stop(true);
});

test("answers through Gemini tool calls, moving past a rate-limited model", async () => {
  seen = [];
  say = "Your order is being prepared (status: ACCEPTED). It has not been picked up yet, and a rider has not been assigned.";
  const body = await ask();
  expect(body).toMatchObject({ answer: say, status: "ACCEPTED", answered_by: "gemini-3.8-flash" });
  expect(seen.map((x) => x.model)).toEqual(["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-3.8-flash"]);
  expect(seen.every((x) => x.key === "g-key")).toBe(true);
  const [, model, results] = seen[2]!.body.contents;
  expect(model.parts[0].thoughtSignature).toBe("sig"); // returned untouched
  expect(results.role).toBe("user");
  expect(results.parts.map((p: any) => p.functionResponse.id)).toEqual(["c1", "c2"]);
  expect(results.parts[0].functionResponse.response.result.order_id).toBe(orderId);
  expect(body.tool_calls.map((t: any) => t.name)).toEqual(["get_order", "get_delay_report"]);
});

test("an untrue Gemini answer is replaced", async () => {
  for (const lie of ["It has already been delivered (status: ACCEPTED).", "Not to worry, it has been picked up (status: ACCEPTED).", "A rider has been assigned (status: ACCEPTED)."]) {
    say = lie;
    const body = await ask();
    expect([lie, body.answered_by]).toEqual([lie, "rules"]);
    expect(body.answer).toContain("status: ACCEPTED");
  }
});

test("with every model down, the server still answers", async () => {
  down = true;
  expect(await ask()).toMatchObject({ status: "ACCEPTED", answered_by: "rules" });
  down = false;
});
