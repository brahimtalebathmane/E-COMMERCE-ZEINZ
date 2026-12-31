import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { llmAvailable, llmJson } from "./llm";

/**
 * Main customer objection per product, for conversations that did not reach
 * confirmation: from the messages (Claude, after removing names, phone
 * numbers, addresses, links) and from the orders' cancel_reason. Weekly.
 */
export const OBJECTIONS = ["price", "delivery_time", "trust", "specifications", "competitor", "unreachable", "other"] as const;
export const OBJECTION_LABELS: Record<string, string> = {
  price: "السعر",
  delivery_time: "وقت التوصيل",
  trust: "الثقة",
  specifications: "المواصفات",
  competitor: "منافس",
  unreachable: "لا يرد",
  other: "أخرى",
};

const PLACE_WORDS = /(حي|مقاطعة|قرب|عند|شارع|كارفور|carrefour|quartier|rue|près|ilot|إيلو|بلوك|بجانب|خلف|أمام)\s+\S+(\s+\S+){0,2}/gi;

export function redact(text: string, names: string[]): string {
  let t = text
    .replace(/https?:\/\/\S+/gi, "[رابط]")
    .replace(/\S+@\S+\.\S+/g, "[بريد]")
    .replace(/@\w+/g, "[حساب]")
    .replace(/[+]?\d[\d\s-]{5,}\d/g, "[رقم]")
    .replace(/\d{4,}/g, "[رقم]")
    .replace(PLACE_WORDS, "[مكان]");
  for (const n of names) {
    for (const part of n.split(/\s+/).filter((p) => p.length >= 3)) {
      t = t.split(part).join("[اسم]");
    }
  }
  return t;
}

const REASON_MAP: Record<string, string> = { price: "price", unreachable: "unreachable", refused: "other", changed_mind: "other", other: "other" };

export async function classifyObjections(db: SupabaseClient, productIds: string[], asOf: string): Promise<{ products: number; source: string }> {
  let done = 0;
  const useLlm = llmAvailable();
  for (const pid of productIds.slice(0, 10)) {
    const { data: last } = await db.from("engine_objections").select("created_at").eq("product_id", pid).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (last && Date.now() - Date.parse(String(last.created_at)) < 6.5 * 86_400_000) continue;
    const since = new Date(Date.parse(`${asOf}T00:00:00Z`) - 21 * 86_400_000).toISOString();
    const { data, error } = await db.rpc("ads_engine_objection_samples", { p_product: pid, p_since: since, p_limit: 40 });
    if (error) continue;
    const samples = (data ?? []) as { reason: string | null; name: string | null; area: string | null; texts: string[] }[];
    if (samples.length < 5) continue;
    const counts: Record<string, number> = Object.fromEntries(OBJECTIONS.map((o) => [o, 0]));
    for (const s of samples) if (s.reason) counts[REASON_MAP[s.reason] ?? "other"]++;
    let source = "cancel_reason";
    if (useLlm) {
      const convs = samples
        .map((s, i) => ({ i, text: redact(s.texts.join(" | "), [s.name ?? "", s.area ?? ""].filter(Boolean)).slice(0, 600) }))
        .filter((c) => c.text.trim().length > 0);
      const res = await llmJson<{ items: { i: number; objection: string }[] }>({
        system:
          "Classify why a WhatsApp shopper in Mauritania did not confirm an order. Messages are in Hassaniya, Arabic or French. Pick one label per conversation: price, delivery_time, trust, specifications, competitor, unreachable (no reply / stopped answering), other. Return JSON only.",
        user: JSON.stringify(convs),
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["items"],
          properties: {
            items: {
              type: "array",
              items: { type: "object", additionalProperties: false, required: ["i", "objection"], properties: { i: { type: "integer" }, objection: { type: "string", enum: [...OBJECTIONS] } } },
            },
          },
        },
      });
      if (res) {
        for (const k of Object.keys(counts)) counts[k] = 0;
        for (const it of res.items) if (it.objection in counts) counts[it.objection]++;
        source = "claude";
      }
    }
    const main = Object.entries(counts).filter(([k]) => k !== "other").sort((a, b) => b[1] - a[1])[0];
    await db.from("engine_objections").insert({
      product_id: pid,
      period_start: since.slice(0, 10),
      period_end: asOf,
      sample_size: samples.length,
      counts,
      main_objection: main && main[1] > 0 ? main[0] : "other",
      source,
    });
    done++;
  }
  return { products: done, source: useLlm ? "claude" : "cancel_reason" };
}
