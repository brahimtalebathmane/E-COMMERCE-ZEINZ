import { assertAnyPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { WhatsAppTabs } from "../WhatsAppTabs";
import { BotOrdersView, type BotOrderRow } from "./BotOrdersView";

export const dynamic = "force-dynamic";

const SELECT =
  "id, created_at, status, customer_name, phone, quantity, total_price, currency, delivery_area, delivery_address, call_outcome, call_attempts, last_call_attempt_at, wa_conversation_id, upsell_items, products(name_ar)";

export default async function BotOrdersPage() {
  const session = await assertAnyPermission([PERMISSIONS.confirm_orders, PERMISSIONS.cancel_orders]);
  const supabase = createServiceClient();
  const [pending, recent] = await Promise.all([
    supabase
      .from("orders")
      .select(SELECT)
      .not("wa_conversation_id", "is", null)
      .eq("status", "pending")
      .is("deleted_at", null)
      .order("created_at", { ascending: true })
      .limit(200),
    supabase
      .from("orders")
      .select(SELECT)
      .not("wa_conversation_id", "is", null)
      .neq("status", "pending")
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(20),
  ]);
  const access = session.access;
  const can = (key: (typeof PERMISSIONS)[keyof typeof PERMISSIONS]) => access.isOwner || access.permissions.includes(key);

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="طلبات للتأكيد"
        subtitle="طلبات سجّلها بوت واتساب وتنتظر مكالمة التأكيد. «مؤكد» يرسل حدث الشراء إلى Meta، و«لم يرد» يبقي الطلب معلّقاً."
      />
      <WhatsAppTabs active="orders" />
      {pending.error || recent.error ? (
        <AdminCard>
          <p className="text-sm text-[var(--danger)]">تعذّر تحميل الطلبات.</p>
        </AdminCard>
      ) : (
        <BotOrdersView
          pending={(pending.data ?? []) as unknown as BotOrderRow[]}
          recent={(recent.data ?? []) as unknown as BotOrderRow[]}
          canConfirm={can(PERMISSIONS.confirm_orders)}
          canCancel={can(PERMISSIONS.cancel_orders)}
        />
      )}
    </div>
  );
}
