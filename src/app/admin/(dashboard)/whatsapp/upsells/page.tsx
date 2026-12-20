import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { upsellStats, type UpsellEventRow } from "@/lib/whatsapp/upsell-admin";
import { WhatsAppTabs } from "../WhatsAppTabs";
import { UpsellsView, type UpsellOfferView, type UpsellProduct } from "./UpsellsView";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

export default async function UpsellsPage() {
  await enforceAdminRoute();
  await assertPermission(PERMISSIONS.manage_whatsapp_bot);
  const supabase = createServiceClient();
  const [offers, events, products] = await Promise.all([
    supabase
      .from("wa_upsell_offers")
      .select("id, name, image_url, message, offer_product_id, special_price, trigger_product_ids, is_active, updated_at")
      .order("updated_at", { ascending: false }),
    supabase.from("wa_upsell_events").select("offer_id, status, added_revenue"),
    supabase
      .from("products")
      .select("id, name_ar, price, discount_price, currency, media_type, media_url, bot_image_url, countries!inner(has_local_operations)")
      .eq("bot_enabled", true)
      .eq("fulfillment_type", "owned")
      .is("deleted_at", null)
      .eq("countries.has_local_operations", true)
      .order("bot_sort_order", { ascending: true })
      .order("name_ar", { ascending: true }),
  ]);
  const error = offers.error || events.error || products.error;
  const stats = upsellStats((events.data ?? []) as UpsellEventRow[]);
  const productRows: UpsellProduct[] = (products.data ?? []).map((p) => ({
    id: String(p.id),
    name_ar: String(p.name_ar),
    price: Number(p.discount_price ?? p.price),
    currency: String(p.currency),
    image_url: (p.bot_image_url as string | null)?.trim() || (p.media_type === "image" ? (p.media_url as string | null)?.trim() || null : null),
  }));
  const offerRows: UpsellOfferView[] = (offers.data ?? []).map((o) => ({
    id: String(o.id),
    name: String(o.name),
    image_url: (o.image_url as string | null) ?? null,
    message: String(o.message),
    offer_product_id: String(o.offer_product_id),
    special_price: o.special_price === null ? null : Number(o.special_price),
    trigger_product_ids: ((o.trigger_product_ids as string[] | null) ?? []).map(String),
    is_active: o.is_active === true,
    stats: stats.get(String(o.id)) ?? { sent: 0, accepted: 0, declined: 0, conversionPct: 0, addedRevenue: 0 },
  }));

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="العروض التكميلية"
        subtitle="بعد أن يغيّر الموظف حالة طلب واتساب إلى «مؤكد»، يرسل البوت عرضاً واحداً (صورة ثم نص بالسعر والتوصيل المجاني). إن قبل، يُضاف المنتج إلى الطلب نفسه."
      />
      <WhatsAppTabs active="upsells" />
      {error ? (
        <AdminCard>
          <p className="text-sm text-[var(--danger)]">تعذّر تحميل العروض.</p>
        </AdminCard>
      ) : (
        <UpsellsView offers={offerRows} products={productRows} />
      )}
    </div>
  );
}
