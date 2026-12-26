import { assertAnyPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { WhatsAppTabs } from "../WhatsAppTabs";
import { BotOrdersView, type BotOrderRow } from "./BotOrdersView";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

const SELECT =
  "id, created_at, status, customer_name, phone, quantity, unit_price, total_price, currency, delivery_area, delivery_address, call_outcome, call_attempts, last_call_attempt_at, wa_conversation_id, upsell_items, products(name_ar), wa_conversations!orders_wa_conversation_id_fkey(wa_id)";

export default async function BotOrdersPage() {
  await enforceAdminRoute();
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
  // Automation A: orders whose confirmation buttons got no answer (call list), shown first.
  const callListRes = await supabase
    .from("orders")
    .select("id")
    .eq("confirm_state", "call_list")
    .eq("status", "pending")
    .is("deleted_at", null);
  const callIds = new Set(((callListRes.data ?? []) as Array<{ id: string }>).map((r) => r.id));
  const pendingRows = (pending.data ?? []) as unknown as BotOrderRow[];
  const callList = pendingRows.filter((o) => callIds.has(o.id));
  const others = pendingRows.filter((o) => !callIds.has(o.id));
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
          <p className="text-sm text-danger">تعذّر تحميل الطلبات.</p>
        </AdminCard>
      ) : (
        <>
          {callList.length ? (
            <section className="space-y-2">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <h2 className="admin-section-title">قائمة الاتصال</h2>
                <span className="rounded-full bg-[var(--hue-amber-bg)] px-2 py-0.5 text-[12px] font-semibold text-[var(--hue-amber-fg)]">{callList.length}</span>
                <p className="w-full text-[13px] text-muted">لم يضغط الزبون زر التأكيد بعد التذكيرين، اتصل به.</p>
              </div>
              <BotOrdersView
                pending={callList}
                recent={[]}
                canConfirm={can(PERMISSIONS.confirm_orders)}
                canCancel={can(PERMISSIONS.cancel_orders)}
              />
            </section>
          ) : null}
          {callList.length ? <h2 className="admin-section-title">تنتظر التأكيد</h2> : null}
          <BotOrdersView
            pending={others}
            recent={(recent.data ?? []) as unknown as BotOrderRow[]}
            canConfirm={can(PERMISSIONS.confirm_orders)}
            canCancel={can(PERMISSIONS.cancel_orders)}
          />
        </>
      )}
    </div>
  );
}
