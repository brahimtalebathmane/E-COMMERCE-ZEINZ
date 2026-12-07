import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { WhatsAppTabs } from "../../WhatsAppTabs";
import { BotProductsView, type BotProductRow } from "./BotProductsView";

export const dynamic = "force-dynamic";

export default async function BotProductsPage() {
  await assertPermission(PERMISSIONS.manage_whatsapp_bot);
  const supabase = createServiceClient();
  const { data: countries } = await supabase.from("countries").select("id").eq("has_local_operations", true);
  const countryIds = (countries ?? []).map((c) => String(c.id));
  const { data, error } = countryIds.length
    ? await supabase
        .from("products")
        .select("id, name_ar, price, discount_price, currency, description_ar, media_type, media_url, bot_enabled, bot_notes, bot_image_url, bot_sort_order, bot_last_price")
        .in("country_id", countryIds)
        .eq("fulfillment_type", "owned")
        .is("deleted_at", null)
        .order("bot_enabled", { ascending: false })
        .order("bot_sort_order", { ascending: true })
        .order("name_ar", { ascending: true })
    : { data: [], error: null };
  // 106: the usage video, read apart so the page works before the migration (null = not available yet).
  const ids = (data ?? []).map((r) => String(r.id));
  const videos = ids.length
    ? await supabase.from("products").select("id, usage_video_url, usage_video_bytes").in("id", ids)
    : { data: [], error: null };
  const videoById = videos.error ? null : new Map((videos.data ?? []).map((v) => [String(v.id), v]));
  // 111: interior transport fee + quantity prices (product_quantity_prices, service role only).
  const [feesRes, qtyRes] = ids.length
    ? await Promise.all([
        supabase.from("products").select("id, interior_transport_fee").in("id", ids),
        supabase.from("product_quantity_prices").select("product_id, quantity, total_price").in("product_id", ids).order("quantity"),
      ])
    : [{ data: [] }, { data: [] }];
  const feeById = new Map((feesRes.data ?? []).map((f) => [String(f.id), Number(f.interior_transport_fee ?? 0) || 0]));
  const qtyById = new Map<string, Array<{ quantity: number; total_price: number }>>();
  for (const q of qtyRes.data ?? []) {
    const list = qtyById.get(String(q.product_id)) ?? [];
    list.push({ quantity: Number(q.quantity), total_price: Number(q.total_price) });
    qtyById.set(String(q.product_id), list);
  }
  const rows = (data ?? []).map((r) => ({
    ...r,
    interior_transport_fee: feeById.get(String(r.id)) ?? 0,
    quantity_prices: qtyById.get(String(r.id)) ?? [],
    usage_video_url: videoById ? (videoById.get(String(r.id))?.usage_video_url ?? null) : undefined,
    usage_video_bytes: videoById ? (videoById.get(String(r.id))?.usage_video_bytes ?? null) : undefined,
  }));

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="منتجات البوت"
        subtitle="اختر المنتجات التي يعرضها البوت وأضف ملاحظات البيع. الاسم والسعر والوصف تُعدَّل من صفحة المنتج."
      />
      <WhatsAppTabs active="products" />
      {error ? (
        <AdminCard>
          <p className="text-sm text-[var(--danger)]">تعذّر تحميل المنتجات.</p>
        </AdminCard>
      ) : (
        <BotProductsView rows={rows as BotProductRow[]} />
      )}
    </div>
  );
}
