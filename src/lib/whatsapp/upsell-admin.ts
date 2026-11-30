/**
 * "العروض التكميلية" (WhatsApp upsell offers, migration 091): validation of
 * the admin form and the per-offer stats. Pure, no server imports (tested).
 */

export type UpsellOfferInput = {
  name: string;
  imageUrl: string;
  message: string;
  offerProductId: string;
  /** Empty = the product's own price. */
  specialPrice: string;
  triggerProductIds: string[];
  isActive: boolean;
};

export type UpsellOfferRow = {
  name: string;
  image_url: string | null;
  message: string;
  offer_product_id: string;
  special_price: number | null;
  trigger_product_ids: string[];
  is_active: boolean;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The row to save, or an Arabic error. `sellable` = ids of the products the bot may sell. */
export function validateUpsellOffer(input: UpsellOfferInput, sellable: ReadonlySet<string>): UpsellOfferRow | string {
  const name = (input.name ?? "").replace(/\s+/g, " ").trim();
  if (!name) return "اكتب اسماً للعرض.";
  if (name.length > 120) return "الاسم طويل جداً (120 حرفاً على الأكثر).";
  const message = (input.message ?? "").replace(/\r\n/g, "\n").trim();
  if (!message) return "اكتب نص الرسالة.";
  if (message.length > 1000) return "نص الرسالة طويل جداً (1000 حرف على الأكثر).";
  const imageUrl = (input.imageUrl ?? "").trim();
  if (imageUrl && !/^https:\/\/\S+$/.test(imageUrl)) return "رابط الصورة يجب أن يبدأ بـ https://";
  if (!UUID.test(input.offerProductId ?? "")) return "اختر المنتج المعروض.";
  if (!sellable.has(input.offerProductId)) return "المنتج المعروض غير مفعّل للبوت.";
  const priceText = (input.specialPrice ?? "").trim();
  let specialPrice: number | null = null;
  if (priceText) {
    specialPrice = Number(priceText.replace(",", "."));
    if (!Number.isFinite(specialPrice) || specialPrice <= 0) return "السعر الخاص يجب أن يكون رقماً أكبر من صفر.";
    specialPrice = Math.round(specialPrice * 100) / 100;
  }
  const triggers = [...new Set((input.triggerProductIds ?? []).filter((id) => UUID.test(id)))];
  if (!triggers.length) return "اختر منتجاً واحداً على الأقل يُطلق العرض.";
  if (triggers.length > 200) return "عدد كبير جداً من المنتجات.";
  if (triggers.includes(input.offerProductId)) return "لا يمكن أن يكون المنتج المعروض من المنتجات التي تُطلق العرض.";
  return {
    name,
    image_url: imageUrl || null,
    message,
    offer_product_id: input.offerProductId,
    special_price: specialPrice,
    trigger_product_ids: triggers,
    is_active: input.isActive === true,
  };
}

export type UpsellEventRow = { offer_id: string | null; status: string; added_revenue: number | string };

export type UpsellStats = { sent: number; accepted: number; declined: number; conversionPct: number; addedRevenue: number };

/**
 * Per offer: sent (all offers sent), accepted, declined, conversion = accepted / sent, revenue added by acceptances.
 * Skips (status skipped_*, 097: window closed, opted out, no offer, cancelled) are not offers sent.
 */
export function upsellStats(events: UpsellEventRow[]): Map<string, UpsellStats> {
  const out = new Map<string, UpsellStats>();
  for (const e of events) {
    if (!e.offer_id || !["sent", "accepted", "declined"].includes(e.status)) continue;
    const s = out.get(e.offer_id) ?? { sent: 0, accepted: 0, declined: 0, conversionPct: 0, addedRevenue: 0 };
    s.sent += 1;
    if (e.status === "accepted") {
      s.accepted += 1;
      s.addedRevenue += Number(e.added_revenue) || 0;
    } else if (e.status === "declined") {
      s.declined += 1;
    }
    out.set(e.offer_id, s);
  }
  for (const s of out.values()) {
    s.conversionPct = s.sent ? Math.round((s.accepted / s.sent) * 1000) / 10 : 0;
    s.addedRevenue = Math.round(s.addedRevenue * 100) / 100;
  }
  return out;
}
