"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { AdminActionMenu, AdminBadge, AdminButton, AdminCard, AdminEmptyState } from "@/components/admin/ui";
import { ChatIcon, PhoneIcon } from "@/components/admin/AdminIcons";
import { buildTelLink, buildWaMeLink } from "@/lib/whatsapp-inbox/wa-me";
import { markBotOrderNoAnswerAction, setBotOrderStatusAction } from "./actions";

export type BotOrderRow = {
  id: string;
  created_at: string;
  status: string;
  customer_name: string | null;
  phone: string | null;
  quantity: number;
  total_price: number | string;
  currency: string;
  delivery_area: string | null;
  delivery_address: string | null;
  call_outcome: string | null;
  call_attempts: number;
  last_call_attempt_at: string | null;
  wa_conversation_id: string;
  /** The conversation's number, for «فتح في واتساب» / «اتصال». */
  wa_conversations?: { wa_id: string | null } | null;
  /** Items an accepted WhatsApp upsell added to this order (091). */
  upsell_items?: Array<{ name_ar?: string | null; quantity: number; unit_price: number }> | null;
  products: { name_ar: string | null } | null;
};

/** "+ حزام × 1" for each item an upsell added. */
function upsellLabel(row: { upsell_items?: BotOrderRow["upsell_items"] }): string {
  return (row.upsell_items ?? []).map((i) => ` + ${i.name_ar ?? "منتج"} × ${i.quantity}`).join("");
}

const STATUS_LABEL: Record<string, string> = {
  confirmed: "مؤكد",
  cancelled: "ملغى",
  shipped: "تم التسليم",
  delivered: "تم التوصيل",
  returned: "مرتجع",
};

const when = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace("T", " ");

function OrderCard({ row, canConfirm, canCancel }: { row: BotOrderRow; canConfirm: boolean; canCancel: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [notify, setNotify] = useState(true);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const run = (fn: () => Promise<{ ok: true; notice?: string } | { ok: false; error: string }>, confirmText?: string) =>
    start(async () => {
      if (confirmText && !window.confirm(confirmText)) return;
      const r = await fn();
      setMsg(r.ok ? { ok: true, text: r.notice ?? "تم." } : { ok: false, text: r.error });
      if (r.ok) router.refresh();
    });

  const waMe = buildWaMeLink({ wa_id: row.wa_conversations?.wa_id });
  const waTel = buildTelLink({ wa_id: row.wa_conversations?.wa_id });
  const price = `${Number(row.total_price)} ${row.currency}`;

  return (
    <article className="admin-card p-3.5 md:p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-[16px] font-semibold text-ink">{row.customer_name || "عميل"}</h3>
          <p className="mt-0.5 text-[13px] text-muted">
            {row.products?.name_ar ?? "منتج"} <span dir="ltr">× {row.quantity}</span>
            {upsellLabel(row)}
          </p>
        </div>
        <p className="shrink-0 text-[16px] font-bold tabular-nums" dir="ltr">{price}</p>
      </div>

      <p className="mt-2 line-clamp-2 text-[13px] text-muted">
        {row.delivery_area ?? "—"}
        {row.delivery_address ? ` — ${row.delivery_address}` : ""}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <AdminBadge size="sm" hue="sky">التوصيل مجاني</AdminBadge>
        {row.call_outcome === "no_answer" ? (
          <AdminBadge size="sm" hue="amber">
            لم يرد ({row.call_attempts}){row.last_call_attempt_at ? ` — ${when(row.last_call_attempt_at)}` : ""}
          </AdminBadge>
        ) : null}
        <span className="ms-auto font-mono text-[12px] text-muted" dir="ltr">{when(row.created_at)}</span>
      </div>

      <div className="mt-3 flex items-center gap-2">
        {row.phone ? (
          <a
            href={`tel:${row.phone}`}
            className="inline-flex min-h-[44px] min-w-0 flex-1 touch-manipulation items-center justify-center gap-2 rounded-xl bg-brand-soft px-3 text-[15px] font-semibold text-brand transition hover:brightness-105"
          >
            <PhoneIcon size={17} />
            <span className="truncate font-mono" dir="ltr">{row.phone}</span>
          </a>
        ) : (
          <span className="flex-1" />
        )}
        <Link
          href={`/admin/whatsapp/${row.wa_conversation_id}`}
          className="admin-icon-btn !h-11 !w-11 !rounded-xl text-brand"
          aria-label="المحادثة"
          title="المحادثة"
        >
          <ChatIcon size={19} />
        </Link>
        <AdminActionMenu
          label="خيارات الاتصال"
          title={row.customer_name || "عميل"}
          className="[&>button]:!h-11 [&>button]:!w-11 [&>button]:!rounded-xl"
          items={[
            { label: "فتح المحادثة", href: `/admin/whatsapp/${row.wa_conversation_id}` },
            { label: "فتح في واتساب", href: waMe ?? "#", external: true, hidden: !waMe },
            { label: "اتصال برقم المحادثة", href: waTel ?? "#", hidden: !waTel },
          ]}
        />
      </div>

      {canConfirm || canCancel ? (
        <div className="mt-3 border-t border-line pt-3">
          <div className="grid grid-cols-3 gap-2">
            {canConfirm ? (
              <AdminButton className="!min-h-[42px] !px-2" onClick={() => run(() => setBotOrderStatusAction(row.id, "confirmed"))} disabled={pending}>
                مؤكد
              </AdminButton>
            ) : null}
            {canConfirm ? (
              <AdminButton variant="secondary" className="!min-h-[42px] !px-2" onClick={() => run(() => markBotOrderNoAnswerAction(row.id, notify))} disabled={pending}>
                لم يرد
              </AdminButton>
            ) : null}
            {canCancel ? (
              <AdminButton variant="danger" className="!min-h-[42px] !px-2" onClick={() => run(() => setBotOrderStatusAction(row.id, "cancelled"), "إلغاء هذا الطلب؟")} disabled={pending}>
                ملغى
              </AdminButton>
            ) : null}
          </div>
          {canConfirm ? (
            <label className="mt-2 flex min-h-[32px] items-center gap-2 text-[13px] text-muted">
              <input type="checkbox" className="h-4 w-4 accent-[var(--accent)]" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
              عند «لم يرد»: أرسل له رسالة واتساب
            </label>
          ) : null}
        </div>
      ) : null}
      {msg ? <p className={`mt-2 text-[13px] ${msg.ok ? "text-muted" : "text-danger"}`}>{msg.text}</p> : null}
    </article>
  );
}

export function BotOrdersView({
  pending,
  recent,
  canConfirm,
  canCancel,
}: {
  pending: BotOrderRow[];
  recent: BotOrderRow[];
  canConfirm: boolean;
  canCancel: boolean;
}) {
  return (
    <div className="space-y-4">
      {pending.length === 0 ? (
        <AdminEmptyState title="لا توجد طلبات تنتظر التأكيد" description="تظهر هنا الطلبات التي يسجّلها البوت." />
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {pending.map((row) => <OrderCard key={row.id} row={row} canConfirm={canConfirm} canCancel={canCancel} />)}
        </div>
      )}
      {recent.length ? (
        <AdminCard title="آخر الطلبات المعالجة">
          <ul className="divide-y divide-line text-sm">
            {recent.map((row) => (
              <li key={row.id} className="flex flex-wrap items-center gap-2 py-2.5">
                <AdminBadge size="sm" hue={row.status === "cancelled" ? "red" : "emerald"}>
                  {STATUS_LABEL[row.status] ?? row.status}
                </AdminBadge>
                <span>{row.customer_name || "عميل"}</span>
                <span className="text-muted">
                  {row.products?.name_ar ?? "منتج"} × {row.quantity}{upsellLabel(row)} — {Number(row.total_price)} {row.currency}
                </span>
                <span className="text-muted" dir="ltr">{when(row.created_at)}</span>
              </li>
            ))}
          </ul>
        </AdminCard>
      ) : null}
    </div>
  );
}
