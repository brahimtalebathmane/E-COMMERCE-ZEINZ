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

/** Arabic words compared loosely: no "ال", final ة/ه and ى/ي unified, alef forms unified. */
function looseWords(text: string | null | undefined): string[] {
  return normalizeForMatch(text)
    .toLowerCase()
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .split(/[^\p{L}\p{N}]+/u)
    .map((w) => w.replace(/^(و|ف|ب)?ال(?=\p{L}{3})/u, "").replace(/[ةه]$/u, ""))
    .filter((w) => w.length >= 3);
}

/**
 * The catalog product an ad is about, read from its texts (welcome message,
 * headline, body). Each product name (catalog or message name) scores the share
 * of its words found in the ad (a word may carry a suffix: "سيارتك" ⊃ "سيار");
 * the best score wins if it is at least 0.6 and alone at the top. Null when unsure.
 * The ad body named the product in 8 chats where the bot asked "أي منتج شاهدت؟"
 * (the welcome text was Meta's generic "Welcome! Please fill out the form").
 */
export function adProductId(
  adTexts: Array<string | null | undefined>,
  products: Pick<BotProduct, "id" | "name_ar">[],
  messageNames: Map<string, string>,
): string | null {
  const words = looseWords(adTexts.filter(Boolean).join(" \n "));
  if (!words.length) return null;
  const scores = products.map((p) => {
    let best = 0;
    for (const name of [p.name_ar, messageNames.get(p.id)]) {
      const nameWords = looseWords(name);
      if (!nameWords.length) continue;
      const hit = nameWords.filter((n) => words.some((w) => w === n || (n.length >= 4 && w.startsWith(n)))).length;
      best = Math.max(best, hit / nameWords.length);
    }
    return { id: p.id, score: best };
  });
  scores.sort((a, b) => b.score - a.score);
  if (!scores.length || scores[0].score < 0.6) return null;
  if (scores.length > 1 && scores[1].score === scores[0].score) return null;
  return scores[0].id;
}

/** The text is nothing but a product's name (an ad's ready-made message): every word belongs to one name, and at least half of that name is there. */
export function isProductNameOnly(
  text: string | null | undefined,
  products: Pick<BotProduct, "id" | "name_ar">[],
  messageNames: Map<string, string>,
): boolean {
  const words = [...new Set(looseWords(text))];
  if (!words.length) return false;
  return products.some((p) =>
    [p.name_ar, messageNames.get(p.id)].some((name) => {
      const nameWords = new Set(looseWords(name));
      return words.every((w) => nameWords.has(w)) && words.length >= nameWords.size / 2;
    }),
  );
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
