/**
 * The last look at the model's text before it goes to WhatsApp (v6 rules):
 * markdown bold becomes WhatsApp bold, blank lines are squeezed, and replies
 * that break the shop's hard rules (English in an Arabic chat, promises the
 * shop does not make, the customer's WhatsApp profile name) are caught so the
 * engine can ask the model once more.
 */
import type { BotLanguage, BotProduct } from "./types.ts";

/** Phrases the shop never wants in a reply (promises it does not make, English boilerplate). */
export const BANNED_PHRASES = ["24 ساعة", "24h", "معاينة", "تجربته قبل", "Thanks for reaching out"];

/** History tags the model must never copy into a reply. */
const HISTORY_TAGS = ["[موظف]", "[رسالة آلية]"]; // [موظف], [رسالة آلية]
/** Template names of the shop rules (they must not reach the customer). */
const TEMPLATE_NAMES = ["الرد الأول", "سطر الطلب", "التأكيد في"]; // الرد الأول, سطر الطلب, التأكيد في
/** "عنوان:" — the label of a template in the shop rules. */
const TITLE_LABEL = "عنوان:";

/**
 * WhatsApp formatting: **x** → *x*, no runs of blank lines, no trailing spaces.
 * A template label the model copied at the start of a line ("[السعر]",
 * "[الاعتراض]", "[موقع]", "عنوان: …" — 8 replies on 2026-11-27/28) is removed;
 * « » marks are dropped (their text stays).
 */
export function cleanReply(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !line.trim().startsWith(TITLE_LABEL))
    .map((line) => (HISTORY_TAGS.some((t) => line.includes(t)) ? line : line.replace(/^(\s*)\[[^\]\n]{1,30}\]\s*/, "$1")))
    .join("\n")
    .replace(/[«»]/g, "")
    .replace(/\*\*([^*\n]+?)\*\*/g, "*$1*")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Latin words that name products (model names like "X8 Pro") are not "English". */
function modelWords(products: Pick<BotProduct, "name_ar" | "name_fr">[]): Set<string> {
  const out = new Set<string>();
  for (const p of products) {
    for (const w of `${p.name_ar ?? ""} ${p.name_fr ?? ""}`.toLowerCase().match(/[a-z0-9]+/g) ?? []) out.add(w);
  }
  return out;
}

/** Three or more English-looking words in a row (Latin letters only, not a model name). */
function hasEnglishRun(text: string, skip: Set<string>): boolean {
  let run = 0;
  for (const token of text.split(/[\s,.!?؟،:;()"'«»*_-]+/)) {
    if (!token) continue;
    const t = token.toLowerCase();
    if (/^[a-z]+$/.test(t) && !skip.has(t)) {
      run += 1;
      if (run >= 3) return true;
    } else {
      run = 0;
    }
  }
  return false;
}

/** What is wrong with a reply, in one line for the model; null when it may be sent. */
export function replyProblem(
  text: string,
  opts: { language: BotLanguage; customerName?: string | null; products: Pick<BotProduct, "name_ar" | "name_fr">[] },
): string | null {
  if (!text.trim()) return "it was empty (only a template label)";
  if (HISTORY_TAGS.some((t) => text.includes(t))) return "it copies the conversation's [team] tags and lines; write your own reply";
  if (/[[\]«»]/.test(text)) return "it contains brackets [ ] or « », which the shop rules forbid";
  if (text.includes(TITLE_LABEL) || TEMPLATE_NAMES.some((n) => text.includes(n))) return "it contains a template name or the word عنوان:, which the shop rules forbid";
  const lower = text.toLowerCase();
  const phrase = BANNED_PHRASES.find((p) => lower.includes(p.toLowerCase()));
  if (phrase) return `it contains "${phrase}", which the shop rules do not allow`;
  const name = opts.customerName?.trim();
  if (name && name.length >= 3 && text.includes(name)) {
    return "it uses the customer's WhatsApp profile name, which the shop rules forbid";
  }
  if (opts.language === "ar" && hasEnglishRun(text, modelWords(opts.products))) {
    return "it contains English words; write only in Arabic as the shop rules say";
  }
  return null;
}
