import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { llmAvailable, llmJson } from "./llm";

/**
 * One Arabic sentence per recommendation, written by Claude from the
 * structured record. Every number in the sentence must exist in the record
 * (after normalizing Arabic-Indic digits, separators and ٪); otherwise the
 * fixed template stays.
 */

const DIGITS: Record<string, string> = {
  "٠": "0", "١": "1", "٢": "2", "٣": "3", "٤": "4", "٥": "5", "٦": "6", "٧": "7", "٨": "8", "٩": "9",
  "۰": "0", "۱": "1", "۲": "2", "۳": "3", "۴": "4", "۵": "5", "۶": "6", "۷": "7", "۸": "8", "۹": "9",
};

export function normalizeNumbers(text: string): string {
  return text
    .replace(/[٠-٩۰-۹]/g, (d) => DIGITS[d] ?? d)
    .replace(/٫/g, ".")
    .replace(/[٬،](?=\d{3}\b)/g, "")
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .replace(/٪/g, "%");
}

export function numbersIn(text: string): number[] {
  return (normalizeNumbers(text).match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
}

function recordNumbers(rec: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  const add = (n: number) => {
    if (!Number.isFinite(n)) return;
    for (const v of [n, Math.round(n), Math.round(n * 10) / 10, Math.abs(n), Math.round(Math.abs(n))]) out.add(String(v));
  };
  const walk = (v: unknown) => {
    if (typeof v === "number") add(v);
    else if (typeof v === "string") for (const n of numbersIn(v)) add(n);
    else if (v && typeof v === "object") for (const x of Object.values(v as Record<string, unknown>)) walk(x);
  };
  walk(rec);
  return out;
}

export function numbersVerified(text: string, rec: Record<string, unknown>): boolean {
  const allowed = recordNumbers(rec);
  return numbersIn(text).every((n) => allowed.has(String(n)) || allowed.has(String(Math.round(n))));
}

export async function phraseRun(db: SupabaseClient, runId: number, limit = 40): Promise<{ phrased: number; kept_template: number; skipped?: string }> {
  if (!llmAvailable()) return { phrased: 0, kept_template: 0, skipped: "ANTHROPIC_API_KEY not set" };
  const { data } = await db
    .from("engine_recommendations")
    .select("id, rule, action, reason, would_change, review_date, impact_mru_day, confidence, text_ar")
    .eq("run_id", runId)
    .eq("text_source", "template")
    .in("status", ["open", "withheld"])
    .order("impact_mru_day", { ascending: false })
    .limit(limit);
  const recs = data ?? [];
  let phrased = 0;
  let kept = 0;
  for (let i = 0; i < recs.length; i += 10) {
    const batch = recs.slice(i, i + 10);
    const payload = batch.map((r) => ({ id: r.id, action: r.action, template: r.text_ar, numbers: r.reason }));
    const res = await llmJson<{ items: { id: number; sentence: string }[] }>({
      system:
        "You rewrite short Arabic explanations (Modern Standard Arabic) of ad recommendations for an e-commerce owner in Mauritania. For each item, rewrite `template` as one clear, natural sentence that also states the action. Keep the exact meaning of every number as the template states it (a threshold stays a threshold, a share stays a share); add no fact, cause or number that is not in the template, the action or the numbers. Western digits, amounts in أوقية. No greeting, no emoji. Return JSON only.",
      user: `Items:\n${JSON.stringify(payload)}`,
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["items"],
        properties: {
          items: {
            type: "array",
            items: { type: "object", additionalProperties: false, required: ["id", "sentence"], properties: { id: { type: "integer" }, sentence: { type: "string" } } },
          },
        },
      },
    });
    if (!res) {
      kept += batch.length;
      continue;
    }
    for (const r of batch) {
      const hit = res.items.find((x) => Number(x.id) === Number(r.id));
      const sentence = hit?.sentence?.trim();
      const record = { action: r.action, reason: r.reason, template: r.text_ar };
      if (sentence && sentence.length <= 400 && numbersVerified(sentence, record)) {
        await db.from("engine_recommendations").update({ text_ar: sentence, text_source: "claude" }).eq("id", r.id);
        phrased++;
      } else kept++;
    }
  }
  return { phrased, kept_template: kept };
}
