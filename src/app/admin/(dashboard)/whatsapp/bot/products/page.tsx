import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { WhatsAppTabs } from "../../WhatsAppTabs";
import { BotProductsView, type BotProductRow } from "./BotProductsView";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

export default async function BotProductsPage() {
  await enforceAdminRoute();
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
  const rows = (data ?? []).map((r) => ({
    ...r,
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
