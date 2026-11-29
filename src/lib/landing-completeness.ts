/**
 * Is a product's landing page complete enough to be shown to customers?
 * Same rules as the backfill in migration 094 (keep them in sync) and as the
 * old product form, which used to refuse saving without them. Completeness
 * never blocks saving a product: it only decides whether the public page of a
 * landing_page product is published.
 */
export type LandingCompletenessInput = {
  name_ar?: string | null;
  hero_subtitle_ar?: string | null;
  cta_text_ar?: string | null;
  features_title_ar?: string | null;
  testimonials_title_ar?: string | null;
  media_caption_ar?: string | null;
  faq_title_ar?: string | null;
  contact_title_ar?: string | null;
  description_ar?: string | null;
  media_url?: string | null;
  price?: number | null;
  features_ar?: readonly (string | null)[] | null;
  testimonials_ar?: readonly ({ name?: string | null; quote?: string | null } | null)[] | null;
  faqs_ar?: readonly ({ q?: string | null; a?: string | null } | null)[] | null;
  stats_ar?: readonly (string | null)[] | null;
  contact_lines_ar?: readonly (string | null)[] | null;
};

/** Columns needed to compute completeness (for Supabase selects). */
export const LANDING_COMPLETENESS_COLUMNS =
  "name_ar, hero_subtitle_ar, cta_text_ar, features_title_ar, testimonials_title_ar, media_caption_ar, faq_title_ar, contact_title_ar, description_ar, media_url, price, features_ar, testimonials_ar, faqs_ar, stats_ar, contact_lines_ar";

const REQUIRED_TEXT = [
  "name_ar",
  "hero_subtitle_ar",
  "cta_text_ar",
  "features_title_ar",
  "testimonials_title_ar",
  "media_caption_ar",
  "faq_title_ar",
  "contact_title_ar",
  "description_ar",
  "media_url",
] as const;

export const LANDING_MIN_ITEMS = {
  features_ar: 4,
  testimonials_ar: 4,
  faqs_ar: 4,
  stats_ar: 3,
  contact_lines_ar: 3,
} as const;

const filled = (v: unknown) => typeof v === "string" && v.trim().length > 0;

function arr<T>(v: readonly T[] | null | undefined): readonly T[] {
  return Array.isArray(v) ? v : [];
}

function countLines(v: readonly (string | null)[] | null | undefined): number {
  return arr(v).filter(filled).length;
}

/** What is missing, in the form's Arabic labels; empty = complete. */
export function missingLandingParts(p: LandingCompletenessInput): string[] {
  const missing: string[] = [];
  const textMissing = REQUIRED_TEXT.filter((k) => !filled(p[k]));
  if (textMissing.includes("media_url")) missing.push("الصورة أو الفيديو الرئيسي");
  if (textMissing.some((k) => k !== "media_url")) missing.push("نصوص الأقسام العربية");
  if (!(typeof p.price === "number" && Number.isFinite(p.price) && p.price > 0)) missing.push("السعر");
  if (countLines(p.features_ar) < LANDING_MIN_ITEMS.features_ar) missing.push("4 مميزات");
  const testimonials = arr(p.testimonials_ar).filter((t) => filled(`${t?.name ?? ""} ${t?.quote ?? ""}`));
  if (testimonials.length < LANDING_MIN_ITEMS.testimonials_ar) missing.push("4 شهادات");
  const faqs = arr(p.faqs_ar).filter((f) => filled(`${f?.q ?? ""} ${f?.a ?? ""}`));
  if (faqs.length < LANDING_MIN_ITEMS.faqs_ar) missing.push("4 أسئلة شائعة");
  if (countLines(p.stats_ar) < LANDING_MIN_ITEMS.stats_ar) missing.push("3 إحصائيات");
  if (countLines(p.contact_lines_ar) < LANDING_MIN_ITEMS.contact_lines_ar) missing.push("3 أسطر تواصل");
  return missing;
}

export function isLandingPageComplete(p: LandingCompletenessInput): boolean {
  return missingLandingParts(p).length === 0;
}
