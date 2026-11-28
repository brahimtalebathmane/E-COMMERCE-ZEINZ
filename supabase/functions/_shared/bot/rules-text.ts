/**
 * Reading the shop's own rules text (bot_rules, edited by the team in the
 * admin): ready-made texts like "[نشوف]" and each product's message name
 * ("الاسم في الرسائل:" under the product in the rule "ملاحظات بيع المنتجات").
 * Nothing here is hard-coded shop wording except the markers themselves.
 */
import type { BotProduct, BotRule } from "./types.ts";

export const PRODUCT_NOTES_RULE = "ملاحظات بيع المنتجات";
export const MESSAGE_NAME_MARKER = "الاسم في الرسائل:";

/** "*نص*", emojis and extra spaces removed; for comparing our messages with the rules' texts. */
export function normalizeForMatch(text: string | null | undefined): string {
  return (text ?? "")
    .replace(/[*_~]/g, "")
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, "")
    .replace(/[\u064B-\u0652]/g, "") // harakat
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Ready-made texts: a line starting with "[label]", its text either on the
 * same line or on the following lines up to a blank line or the next label.
 */
export function parseTemplates(rules: Pick<BotRule, "content">[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const rule of rules) {
    const lines = rule.content.replace(/\r\n/g, "\n").split("\n");
    let label: string | null = null;
    let body: string[] = [];
    const flush = () => {
      if (label && body.join("").trim() && !out.has(label)) out.set(label, body.join("\n").trim());
      label = null;
      body = [];
    };
    for (const line of lines) {
      const m = /^\s*\[([^\]\n]{1,40})\]\s*(.*)$/.exec(line);
      if (m) {
        flush();
        label = m[1].trim();
        if (m[2].trim()) body.push(m[2].trim());
        continue;
      }
      if (!label) continue;
      if (!line.trim()) {
        if (body.length) flush();
        continue;
      }
      body.push(line.trim());
    }
    flush();
  }
  return out;
}

/** Product id → the name to use in messages (rule "ملاحظات بيع المنتجات"), when the team wrote one. */
export function productMessageNames(rules: Pick<BotRule, "title" | "content">[], products: Pick<BotProduct, "id" | "name_ar">[]): Map<string, string> {
  const out = new Map<string, string>();
  const rule = rules.find((r) => r.title.includes(PRODUCT_NOTES_RULE));
  if (!rule) return out;
  // Longest names first, so "ساعة ذكية برو" wins over "ساعة ذكية".
  const byLength = [...products].filter((p) => p.name_ar?.trim()).sort((a, b) => b.name_ar.length - a.name_ar.length);
  let current: string | null = null;
  for (const line of rule.content.replace(/\r\n/g, "\n").split("\n")) {
    const markerAt = line.indexOf(MESSAGE_NAME_MARKER);
    if (markerAt >= 0) {
      const name = normalizeForMatch(line.slice(markerAt + MESSAGE_NAME_MARKER.length)).replace(/^["«“]|["»”]$/g, "").trim();
      if (current && name && !out.has(current)) out.set(current, name);
      continue;
    }
    const hit = byLength.find((p) => normalizeForMatch(line).includes(normalizeForMatch(p.name_ar)));
    if (hit) current = hit.id;
  }
  return out;
}

/** The product a reply talks about: its catalog name or its message name appears in the text. */
export function productMentioned(
  text: string,
  products: Pick<BotProduct, "id" | "name_ar">[],
  messageNames: Map<string, string>,
): string | null {
  const t = normalizeForMatch(text);
  let best: { id: string; len: number } | null = null;
  for (const p of products) {
    for (const name of [p.name_ar, messageNames.get(p.id)]) {
      const n = normalizeForMatch(name);
      if (n.length >= 3 && t.includes(n) && (!best || n.length > best.len)) best = { id: p.id, len: n.length };
    }
  }
  return best?.id ?? null;
}
