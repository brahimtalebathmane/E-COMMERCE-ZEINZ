/**
 * send_transport_list (owner brief 2026-12-04, section 6): for an interior
 * order, the bot sends the wilaya's transport companies as a WhatsApp list
 * (table transport_companies, active rows by sort_order) plus a last row
 * «شركة نقل مختلفة». The customer's tap comes back as an ordinary message
 * whose text is the row title (row ids "tc:…" are not automation payloads), so
 * the bot reads it like a typed answer.
 */
import type Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import { interiorPlaces, interiorWilaya, placeNameFor } from "../automation/logic.ts";
import type { InteractiveSpec } from "../provider/types.ts";

/** name_fr (optional column): the company's French name for French chats; else the built-in French spelling, else name_ar. */
export type TransportCompany = { wilaya: string; name_ar: string; name_fr?: string | null; sort_order: number | null };

export const TRANSPORT_TOOL: Anthropic.Tool = {
  name: "send_transport_list",
  description:
    "Interior order: send the customer the list of transport companies serving their wilaya, to pick one. Call it when you need the transport company (the shop rules say when). Your text reply becomes the list's message. If the customer picks «شركة نقل مختلفة» / «Autre compagnie», ask them for the company's name.",
  input_schema: {
    type: "object",
    properties: { wilaya: { type: "string", description: "The customer's wilaya (or interior town) as they wrote it." } },
    required: ["wilaya"],
    additionalProperties: false,
  },
};

const LIST_TEXT = {
  ar: { button: "اختر شركة النقل", other: "شركة نقل مختلفة", section: "شركات النقل" },
  fr: { button: "Choisir la compagnie", other: "Autre compagnie", section: "Compagnies" },
} as const;

/** A wilaya name for loose comparison: no «داخلت», spaces, leading «ال»/«ا»/«ل», hamzas; ة / ه / final ا alike. */
export function wilayaKey(raw: string | null | undefined): string {
  let s = (raw ?? "")
    .normalize("NFC")
    .replace(/[ً-ْـ]/g, "")
    .replace(/داخلت|ولاية/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[گڭ]/g, "ك")
    .replace(/ڤ/g, "ف")
    .replace(/(^|\s)ال/g, "$1")
    .replace(/[\s\-_.،,]+/g, "")
    .toLowerCase();
  // «الترارزة» / «اترارزة», «لعصابة» / «العصابة», «لبراكنة» / «البراكنة».
  s = s.replace(/^(ال|ا|ل)/, "");
  return s.replace(/ا$/, "ه");
}

/** The table's wilaya for what the customer wrote (a wilaya, or a town of the interior list), else null. */
export function matchWilaya(input: string, wilayas: string[]): string | null {
  const byKey = new Map(wilayas.map((w) => [wilayaKey(w), w]));
  const direct = byKey.get(wilayaKey(input));
  if (direct) return direct;
  // Spelling variants («انشيري» / «إينشيري»): the consonants only, when that is unambiguous.
  const bare = (k: string) => k.replace(/[اويه]/g, "");
  const want = bare(wilayaKey(input));
  const hits = want.length >= 3 ? wilayas.filter((w) => bare(wilayaKey(w)) === want) : [];
  if (hits.length === 1) return hits[0];
  // A town («كيفة», «روصو»…) → its wilaya, then the same loose match.
  const w = interiorWilaya(input, interiorPlaces([]));
  return w ? byKey.get(wilayaKey(w)) ?? null : null;
}

/** The list (without its body) for a wilaya's companies, in the chat language. At most 9 companies + «other». */
export function transportListSpec(companies: TransportCompany[], lang: "ar" | "fr"): InteractiveSpec {
  const x = LIST_TEXT[lang];
  const rows = [...companies]
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
    .slice(0, 9)
    .map((c, i) => ({ id: `tc:${i + 1}`, title: companyName(c, lang).slice(0, 24) }));
  rows.push({ id: "tc:other", title: x.other });
  return { type: "list", button: x.button, sectionTitle: x.section, rows };
}

/** A company's name in the chat language. */
export function companyName(c: Pick<TransportCompany, "name_ar" | "name_fr">, lang: "ar" | "fr"): string {
  if (lang === "fr") return c.name_fr?.trim() || placeNameFor(c.name_ar, "fr");
  return c.name_ar;
}
