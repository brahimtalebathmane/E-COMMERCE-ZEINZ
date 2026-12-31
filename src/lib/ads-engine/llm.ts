import "server-only";
import Anthropic from "@anthropic-ai/sdk";

/**
 * Small JSON-returning calls to Claude for the engine (phrasing, objections).
 * Only when ANTHROPIC_API_KEY is set; every failure returns null and the
 * caller keeps its fixed Arabic template. Model: Claude Sonnet 5.6 (the brief
 * names the latest Sonnet), low effort, server-side refusal fallback on.
 */
export const ENGINE_MODEL = "claude-sonnet-5-6";

export function llmAvailable(): boolean {
  return Boolean((process.env.ANTHROPIC_API_KEY ?? "").trim());
}

export async function llmJson<T>(params: { system: string; user: string; schema: Record<string, unknown>; maxTokens?: number }): Promise<T | null> {
  const apiKey = (process.env.ANTHROPIC_API_KEY ?? "").trim().replace(/^['"]|['"]$/g, "");
  if (!apiKey) return null;
  const client = new Anthropic({ apiKey, timeout: 40_000, maxRetries: 1 });
  try {
    const body = {
      model: ENGINE_MODEL,
      max_tokens: params.maxTokens ?? 4000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low", format: { type: "json_schema", schema: params.schema } },
      system: params.system,
      messages: [{ role: "user", content: params.user }],
    };
    const res = (await (client.beta.messages.create as unknown as (b: unknown) => Promise<{ stop_reason?: string; content: { type: string; text?: string }[] }>)(body));
    if (res.stop_reason !== "end_turn" && res.stop_reason !== "stop_sequence") return null;
    const text = res.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
    return JSON.parse(text) as T;
  } catch (e) {
    console.error("[ads-engine] Claude call failed", e instanceof Error ? e.message.slice(0, 300) : String(e));
    return null;
  }
}
