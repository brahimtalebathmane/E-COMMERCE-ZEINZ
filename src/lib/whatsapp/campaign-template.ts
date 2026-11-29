/**
 * Rules for a campaign sent as an approved WhatsApp template. Shared by the
 * marketing page (live preview) and the server action (final check), so both
 * agree on what can be sent.
 */
import type { WaTemplateInfo } from "@/lib/whatsapp/wa-send-client";
import { NAME_FALLBACK_AR } from "@/lib/whatsapp/templates";

/** One body variable: the recipient's name, or a fixed text typed by the admin. */
export type ParamSpec = { kind: "customer_name" } | { kind: "text"; value: string };

export const MAX_PARAM_LENGTH = 200;

/** Only approved marketing templates can be used for campaigns. */
export function isCampaignTemplate(t: Pick<WaTemplateInfo, "category" | "status">): boolean {
  return t.category.toUpperCase() === "MARKETING" && t.status.toUpperCase() === "APPROVED";
}

/** Index of the first quick-reply button (the stop-promotions button of our templates), or null. */
export function stopButtonIndex(t: Pick<WaTemplateInfo, "buttons">): number | null {
  const i = t.buttons.findIndex((b) => b.type.toUpperCase() === "QUICK_REPLY");
  return i >= 0 ? i : null;
}

/** Default variables: {{1}} is the customer's name (as in our templates), the rest empty text. */
export function defaultParams(t: Pick<WaTemplateInfo, "bodyParamCount">): ParamSpec[] {
  return Array.from({ length: t.bodyParamCount }, (_, i) => (i === 0 ? { kind: "customer_name" } : { kind: "text", value: "" }));
}

/** The body as one recipient would read it ({{n}} replaced). */
export function renderTemplateBody(body: string | null, params: ParamSpec[], customerName = "عائشة"): string {
  return (body ?? "").replace(/\{\{\s*(\d+)\s*\}\}/g, (match, n: string) => {
    const spec = params[Number(n) - 1];
    if (!spec) return match;
    if (spec.kind === "customer_name") return customerName.trim() || NAME_FALLBACK_AR;
    return spec.value.trim() || match;
  });
}

/** Why this campaign cannot be sent, or null when it can. Messages are shown to the admin (Arabic). */
export function campaignTemplateIssue(
  t: WaTemplateInfo | null | undefined,
  params: ParamSpec[],
  headerImageUrl: string | null | undefined,
): string | null {
  if (!t) return "اختر قالباً معتمداً.";
  if (!isCampaignTemplate(t)) return "هذا القالب ليس قالباً تسويقياً معتمداً.";
  if (params.length !== t.bodyParamCount) return "عدد المتغيرات لا يطابق القالب.";
  for (const [i, p] of params.entries()) {
    if (p.kind === "text") {
      const v = p.value.trim();
      if (!v) return `المتغير {{${i + 1}}} فارغ.`;
      if (v.length > MAX_PARAM_LENGTH) return `المتغير {{${i + 1}}} أطول من ${MAX_PARAM_LENGTH} حرفاً.`;
      if (/[\r\n\t]/.test(v)) return `المتغير {{${i + 1}}} لا يقبل أسطراً جديدة.`;
    } else if (p.kind !== "customer_name") {
      return `المتغير {{${i + 1}}} غير صالح.`;
    }
  }
  const header = t.headerFormat?.toUpperCase() ?? null;
  if (header === "IMAGE") {
    if (!headerImageUrl || !/^https:\/\/\S+$/.test(headerImageUrl)) return "هذا القالب يحتاج صورة.";
  } else if (header && header !== "TEXT") {
    return "هذا النوع من رأس القالب غير مدعوم (الصورة فقط).";
  }
  return null;
}
