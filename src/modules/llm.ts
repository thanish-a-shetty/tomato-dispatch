import { config } from "../config";
import { errText, log } from "../lib/errors";

/**
 * One question, answered by Gemini or Claude with tool calls. Neither gets any say over which
 * order is read: tools take no arguments, and the caller fixes the order id.
 */
export type Tool = { name: string; description: string };
type Ask = { system: string; question: string; tools: Tool[]; call: (name: string) => Promise<unknown> };
type Turn = { calls: { id?: string; name: string }[]; text: string };

const MAX_TURNS = 4;

async function post(url: string, headers: Record<string, string>, body: object, signal: AbortSignal): Promise<any> {
  const res = await fetch(url, { method: "POST", signal, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).replace(/\s+/g, " ").slice(0, 200)}`);
  return res.json();
}

async function askGemini(model: string, { system, question, tools, call }: Ask, signal: AbortSignal): Promise<string> {
  const contents: any[] = [{ role: "user", parts: [{ text: question }] }];
  for (let i = 0; i < MAX_TURNS; i++) {
    const out = await post(
      `${config.geminiUrl}/v1beta/models/${model}:generateContent`,
      { "x-goog-api-key": config.geminiKey! },
      { systemInstruction: { parts: [{ text: system }] }, contents, tools: [{ functionDeclarations: tools }], generationConfig: { maxOutputTokens: 2048 } },
      signal,
    );
    const content = out.candidates?.[0]?.content;
    const parts: any[] = content?.parts ?? [];
    const turn: Turn = {
      calls: parts.filter((p) => p.functionCall).map((p) => p.functionCall),
      text: parts.filter((p) => p.text && !p.thought).map((p) => p.text).join(" ").trim(),
    };
    if (!turn.calls.length) return turn.text;
    const results = [];
    for (const c of turn.calls)
      results.push({ functionResponse: { ...(c.id && { id: c.id }), name: c.name, response: { result: await call(c.name) } } });
    // The model's turn goes back untouched: Gemini 3 needs the thought signatures inside it.
    contents.push(content, { role: "user", parts: results });
  }
  throw new Error(`no answer within ${MAX_TURNS} turns`);
}

async function askClaude(model: string, { system, question, tools, call }: Ask, signal: AbortSignal): Promise<string> {
  const messages: any[] = [{ role: "user", content: question }];
  for (let i = 0; i < MAX_TURNS; i++) {
    const out = await post(
      `${config.anthropicUrl}/v1/messages`,
      { "x-api-key": config.anthropicKey!, "anthropic-version": "2023-06-01" },
      { model, max_tokens: 2048, system, tools: tools.map((t) => ({ ...t, input_schema: { type: "object", properties: {} } })), messages },
      signal,
    );
    if (out.stop_reason !== "tool_use") return out.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join(" ").trim();
    const results = [];
    for (const b of out.content)
      if (b.type === "tool_use") results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(await call(b.name)) });
    messages.push({ role: "assistant", content: out.content }, { role: "user", content: results });
  }
  throw new Error(`no answer within ${MAX_TURNS} turns`);
}

/** Models to try, in order. Empty when no key is set. */
export const supportModels = (): string[] =>
  config.supportModels ?? (config.geminiKey ? ["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-3.1-flash-lite"] : config.anthropicKey ? ["claude-haiku-5-5"] : []);

/** Tries each model until one answers. Null means none did, and the caller answers by itself. */
export async function askModel(ask: Ask): Promise<{ text: string; model: string } | null> {
  const provider = config.geminiKey ? askGemini : askClaude;
  const deadline = AbortSignal.timeout(20_000);
  for (const model of supportModels()) {
    try {
      const text = await provider(model, ask, AbortSignal.any([deadline, AbortSignal.timeout(10_000)]));
      if (text) return { text, model };
      log("warn", "support model gave an empty answer", { model });
    } catch (e) {
      // Retired, rate limited or slow: the next model may still work.
      log("warn", "support model unavailable", { model, error: errText(e) });
    }
    if (deadline.aborted) break;
  }
  return null;
}
