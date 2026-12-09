"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { AdminBadge, AdminButton, AdminCard, AdminEmptyState } from "@/components/admin/ui";
import { markBotOrderNoAnswerAction, setBotOrderStatusAction } from "./actions";
import { WaLinkButtons } from "../WaLinkButtons";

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

  return (
    <AdminCard>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-semibold">{row.customer_name || "عميل"}</h3>
          <span className="text-sm">
            {row.products?.name_ar ?? "منتج"} × {row.quantity}{upsellLabel(row)} — {Number(row.total_price)} {row.currency}
          </span>
          <AdminBadge size="sm" hue="sky">التوصيل مجاني</AdminBadge>
          {row.call_outcome === "no_answer" ? (
            <AdminBadge size="sm" hue="amber">
              لم يرد ({row.call_attempts}){row.last_call_attempt_at ? ` — ${when(row.last_call_attempt_at)}` : ""}
            </AdminBadge>
          ) : null}
        </div>
        <p className="text-sm text-[var(--muted)]">
          {row.delivery_area ?? "—"}
          {row.delivery_address ? ` — ${row.delivery_address}` : ""} · <span dir="ltr">{when(row.created_at)}</span>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {row.phone ? (
            <a href={`tel:${row.phone}`} className="admin-btn-primary" dir="ltr">
              📞 {row.phone}
            </a>
          ) : null}
          <Link href={`/admin/whatsapp/${row.wa_conversation_id}`} className="admin-btn-ghost">
            المحادثة
          </Link>
          <WaLinkButtons waId={row.wa_conversations?.wa_id} call />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canConfirm ? (
            <AdminButton onClick={() => run(() => setBotOrderStatusAction(row.id, "confirmed"))} disabled={pending}>
              مؤكد
            </AdminButton>
          ) : null}
          {canCancel ? (
            <AdminButton variant="danger" onClick={() => run(() => setBotOrderStatusAction(row.id, "cancelled"), "إلغاء هذا الطلب؟")} disabled={pending}>
              ملغى
            </AdminButton>
          ) : null}
          {canConfirm ? (
            <>
              <AdminButton variant="ghost" onClick={() => run(() => markBotOrderNoAnswerAction(row.id, notify))} disabled={pending}>
                لم يرد
              </AdminButton>
              <label className="flex items-center gap-1.5 text-xs text-[var(--muted)]">
                <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
                أرسل له رسالة واتساب
              </label>
            </>
          ) : null}
        </div>
        {msg ? <p className={`text-sm ${msg.ok ? "text-[var(--muted)]" : "text-[var(--danger)]"}`}>{msg.text}</p> : null}
      </div>
    </AdminCard>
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
        pending.map((row) => <OrderCard key={row.id} row={row} canConfirm={canConfirm} canCancel={canCancel} />)
      )}
      {recent.length ? (
        <AdminCard title="آخر الطلبات المعالجة">
          <ul className="divide-y divide-[var(--admin-border)] text-sm">
            {recent.map((row) => (
              <li key={row.id} className="flex flex-wrap items-center gap-2 py-2">
                <AdminBadge size="sm" hue={row.status === "cancelled" ? "red" : "emerald"}>
                  {STATUS_LABEL[row.status] ?? row.status}
                </AdminBadge>
                <span>{row.customer_name || "عميل"}</span>
                <span className="text-[var(--muted)]">
                  {row.products?.name_ar ?? "منتج"} × {row.quantity}{upsellLabel(row)} — {Number(row.total_price)} {row.currency}
                </span>
                <span className="text-[var(--muted)]" dir="ltr">{when(row.created_at)}</span>
              </li>
            ))}
          </ul>
        </AdminCard>
      ) : null}
    </div>
  );
}
