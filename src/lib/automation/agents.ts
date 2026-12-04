/** Delivery agent fields edited from «المندوبون» (treasury_parties, migration 099). Pure validation. */

export type AgentEditInput = {
  whatsappPhone: string;
  defaultDeliveryFee: string;
  dispatchEnabled: boolean;
  /** 109: languages he delivers in (العربية / Français), at least one. Absent = unchanged. */
  languages?: string[];
};

export type AgentRow = {
  id: string;
  name: string;
  phone: string | null;
  whatsapp_phone: string | null;
  default_delivery_fee: number | null;
  is_available: boolean;
  available_since: string | null;
  dispatch_enabled: boolean;
  is_active: boolean;
  is_default_delivery_agent: boolean;
  /** 109 */
  delivery_languages: string[];
};

/** WhatsApp number → E.164 digits without + ("36123456" → "22236123456"); "" = none. */
export function normalizeAgentPhone(raw: string): string | null | "invalid" {
  const d = raw.replace(/[٠-٩]/g, (c) => String("٠١٢٣٤٥٦٧٨٩".indexOf(c))).replace(/\D/g, "").replace(/^00/, "");
  if (!d) return null;
  const full = d.length === 8 ? `222${d}` : d;
  return /^[0-9]{8,15}$/.test(full) ? full : "invalid";
}

export type AgentEditRow = {
  whatsapp_phone: string | null;
  default_delivery_fee: number | null;
  dispatch_enabled: boolean;
  delivery_languages?: Array<"ar" | "fr">;
};

export function validateAgentEdit(input: AgentEditInput): AgentEditRow | string {
  let languages: Array<"ar" | "fr"> | undefined;
  if (input.languages !== undefined) {
    if (!Array.isArray(input.languages) || input.languages.some((l) => l !== "ar" && l !== "fr")) return "لغة غير صالحة.";
    languages = (["ar", "fr"] as const).filter((l) => input.languages!.includes(l));
    if (!languages.length) return "اختر لغة واحدة على الأقل للمندوب.";
  }
  const row = validateAgentBasics(input);
  if (typeof row === "string") return row;
  return languages ? { ...row, delivery_languages: languages } : row;
}

function validateAgentBasics(input: AgentEditInput): AgentEditRow | string {
  const phone = normalizeAgentPhone(input.whatsappPhone ?? "");
  if (phone === "invalid") return "رقم واتساب غير صالح.";
  const feeText = (input.defaultDeliveryFee ?? "").trim();
  let fee: number | null = null;
  if (feeText) {
    fee = Number(feeText);
    if (!Number.isFinite(fee) || fee < 0) return "سعر التوصيل يجب أن يكون رقماً موجباً.";
    fee = Math.round(fee * 100) / 100;
  }
  if (input.dispatchEnabled && !phone) return "أدخل رقم واتساب قبل تفعيل استلام الطلبات.";
  return { whatsapp_phone: phone, default_delivery_fee: fee, dispatch_enabled: input.dispatchEnabled === true };
}
