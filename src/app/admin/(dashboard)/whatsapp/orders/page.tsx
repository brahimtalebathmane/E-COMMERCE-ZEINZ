import { assertAnyPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { WhatsAppTabs } from "../WhatsAppTabs";
import { BotOrdersView, type BotOrderRow } from "./BotOrdersView";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

const SELECT =
  "id, created_at, status, customer_name, phone, quantity, unit_price, total_price, currency, delivery_area, delivery_address, call_outcome, call_attempts, last_call_attempt_at, confirm_sent_at, confirm_state, auto_cancel_at, postponed_until, delivery_state, delivery_agent_id, wa_conversation_id, upsell_items, products(name_ar), wa_conversations!orders_wa_conversation_id_fkey(wa_id)";

export default async function BotOrdersPage() {
  await enforceAdminRoute();
  const session = await assertAnyPermission([PERMISSIONS.confirm_orders, PERMISSIONS.cancel_orders]);
  const supabase = createServiceClient();
  const [pending, recent] = await Promise.all([
    supabase
      .from("orders")
      .select(SELECT)
      .not("wa_conversation_id", "is", null)
      .in("status", ["pending", "no_answer"])
      .is("deleted_at", null)
      .order("created_at", { ascending: true })
      .limit(300),
    supabase
      .from("orders")
      .select(SELECT)
      .not("wa_conversation_id", "is", null)
      .not("status", "in", "(pending,no_answer)")
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(20),
  ]);
  // 160: the call list = the confirmation buttons got no answer (or the customer asked to
  // change the order), oldest first; «لا يرد» = called and no answer (cancelled 48 h after
  // the first mark unless the customer writes). Both keep the four buttons.
  type Row = BotOrderRow & { confirm_state?: string | null };
  const rows = (pending.data ?? []) as unknown as Row[];
  const waitFrom = (o: Row) => Date.parse(o.confirm_sent_at ?? o.created_at);
  const oldestFirst = (x: Row, y: Row) => waitFrom(x) - waitFrom(y);
  const callList = rows.filter((o) => o.status === "pending" && (o.confirm_state === "call_list" || o.confirm_state === "edit_requested")).sort(oldestFirst);
  const noAnswer = rows.filter((o) => o.status === "no_answer").sort(oldestFirst);
  const others = rows.filter((o) => o.status === "pending" && o.confirm_state !== "call_list" && o.confirm_state !== "edit_requested").sort(oldestFirst);
  const access = session.access;
  const can = (key: (typeof PERMISSIONS)[keyof typeof PERMISSIONS]) => access.isOwner || access.permissions.includes(key);

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="طلبات للتأكيد"
        subtitle="طلبات سجّلها بوت واتساب وتنتظر التأكيد. أربعة أزرار فقط: أكّد، مؤجل، لا يرد، رفض. «لا يرد» يُلغى تلقائياً بعد 48 ساعة إن لم يراسلنا الزبون."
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
                <p className="w-full text-[13px] text-muted">لم يضغط الزبون زر التأكيد بعد التذكيرين، اتصل به. الأقدم أولاً.</p>
              </div>
              <BotOrdersView
                pending={callList}
                recent={[]}
                canConfirm={can(PERMISSIONS.confirm_orders)}
                canCancel={can(PERMISSIONS.cancel_orders)}
              />
            </section>
          ) : null}
          {noAnswer.length ? (
            <section className="space-y-2">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <h2 className="admin-section-title">لا يرد</h2>
                <span className="rounded-full bg-[var(--hue-red-bg)] px-2 py-0.5 text-[12px] font-semibold text-[var(--hue-red-fg)]">{noAnswer.length}</span>
                <p className="w-full text-[13px] text-muted">اتصلنا ولم يرد. يُلغى الطلب تلقائياً بعد 48 ساعة من أول «لا يرد» إلا إذا راسلنا.</p>
              </div>
              <BotOrdersView
                pending={noAnswer}
                recent={[]}
                canConfirm={can(PERMISSIONS.confirm_orders)}
                canCancel={can(PERMISSIONS.cancel_orders)}
              />
            </section>
          ) : null}
          {callList.length || noAnswer.length ? <h2 className="admin-section-title">تنتظر التأكيد</h2> : null}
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
