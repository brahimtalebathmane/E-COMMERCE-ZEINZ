import "server-only";
import { normalizeEnv } from "@/lib/supabase/service";

/** Server-side client for the `wa-bot` Edge Function (admin test chat, health check). */

export type WaBotTestTurn = { role: "customer" | "bot"; text: string };

export type WaBotTestResult = {
  ok: true;
  reply: string;
  images: Array<{ url: string; caption: string }>;
  handoff: string | null;
  /** no_reply: the bot chose to send nothing (089 engine). */
  noReply?: string | null;
  /** notify_team lines. */
  notices?: string[];
  order: { total: number | null } | null;
  toolCalls: Array<{ name: string; input: unknown; ok: boolean; result: string }>;
  modelCalls: number;
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number };
  costUsd: number;
  error: string | null;
};

export type WaBotHealth = { app: { ok: boolean; status: number; detail?: string }; missingSecrets: string[] };

export async function callWaBot<T>(body: Record<string, unknown>, timeoutMs = 90_000): Promise<T> {
  const base = normalizeEnv(process.env.NEXT_PUBLIC_SUPABASE_URL).replace(/\/$/, "");
  const key = normalizeEnv(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!base || !key) throw new Error("wa-bot not configured (Supabase URL or service key missing)");
  const res = await fetch(`${base}/functions/v1/wa-bot`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const missing = Array.isArray(json.missingSecrets) && json.missingSecrets.length ? ` (${json.missingSecrets.join(", ")})` : "";
    throw new Error(`${typeof json.error === "string" ? json.error : `wa-bot returned ${res.status}`}${missing}`);
  }
  return json as T;
}
