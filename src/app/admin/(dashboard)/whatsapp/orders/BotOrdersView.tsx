"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { AdminActionMenu, AdminBadge, AdminButton, AdminCard, AdminEmptyState } from "@/components/admin/ui";
import { ChatIcon, PhoneIcon } from "@/components/admin/AdminIcons";
import { buildTelLink } from "@/lib/whatsapp-inbox/wa-me";
import { useWaChatLink } from "@/components/admin/WaChatLink";
import { markBotOrderNoAnswerAction, setBotOrderStatusAction } from "./actions";
import { PostponeForm } from "../../postponed/PostponeControls";
import { CancelReasonPicker } from "@/components/admin/CancelReasonPicker";
import { OrderStatusBadge } from "@/components/admin/OrderStatusBadge";
import { durationAr } from "@/lib/orders/display-status";
import { extraLinesCount, mainUnitPrice, parseExtraItems } from "@/lib/orders/order-lines";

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
  /** 160: since when it waits (the confirmation message, else the order), and the automatic cancel. */
  confirm_sent_at?: string | null;
  auto_cancel_at?: string | null;
  postponed_until?: string | null;
  wa_conversation_id: string;
  /** The conversation's number, for «فتح في واتساب» / «اتصال». */
  wa_conversations?: { wa_id: string | null } | null;
  /** The main line's unit price (140). */
  unit_price?: number | string | null;
  /** The order's other products: asked for in the chat or added by an accepted upsell (091, 140). */
  upsell_items?: unknown;
  products: { name_ar: string | null } | null;
};

/** "+ حزام × 1" for each other product of the order; with prices: "+ حزام × 1 (490)". */
function upsellLabel(row: { upsell_items?: unknown }, withPrices = false): string {
  return parseExtraItems(row.upsell_items)
    .map((i) => {
      const q = Math.max(1, Number(i.quantity ?? 1) || 1);
      const total = Math.round(Number(i.unit_price ?? 0) * q * 100) / 100;
      return ` + ${String(i.name_ar ?? "").trim() || "منتج"} × ${q}${withPrices ? ` (${total})` : ""}`;
    })
    .join("");
}

/** The main product's line total, shown next to it only when the order has other products. */
function mainPrice(row: BotOrderRow): string {
  if (extraLinesCount(row.upsell_items) === 0) return "";
  const q = Math.max(1, Number(row.quantity) || 1);
  return ` (${Math.round(mainUnitPrice({ product_id: null, ...row }) * q * 100) / 100})`;
}

const STATUS_LABEL: Record<string, string> = {
  pending: "قيد الانتظار",
  no_answer: "لا يرد",
  customer_postponed: "مؤجل",
  confirmed: "مؤكد",
  cancelled: "ملغى",
  shipped: "تم التسليم",
  internal_return: "مرتجع",
};

const when = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace("T", " ");

function OrderCard({ row, canConfirm, canCancel }: { row: BotOrderRow; canConfirm: boolean; canCancel: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [refusing, setRefusing] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const run = (fn: () => Promise<{ ok: true; notice?: string } | { ok: false; error: string }>, confirmText?: string) =>
    start(async () => {
      if (confirmText && !window.confirm(confirmText)) return;
      const r = await fn();
      setMsg(r.ok ? { ok: true, text: r.notice ?? "تم." } : { ok: false, text: r.error });
      if (r.ok) router.refresh();
    });

  const { href: waMe, newTab: waNewTab } = useWaChatLink(row.wa_conversations?.wa_id);
  const waTel = buildTelLink({ wa_id: row.wa_conversations?.wa_id });
  const price = `${Number(row.total_price)} ${row.currency}`;

  return (
    <article className="admin-card p-3.5 md:p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-[16px] font-semibold text-ink">{row.customer_name || "عميل"}</h3>
          <p className="mt-0.5 text-[13px] text-muted">
            {row.products?.name_ar ?? "منتج"} <span dir="ltr">× {row.quantity}</span>
            {mainPrice(row)}
            {upsellLabel(row, true)}
          </p>
        </div>
        <p className="shrink-0 text-[16px] font-bold tabular-nums" dir="ltr">{price}</p>
      </div>

      <p className="mt-2 line-clamp-2 text-[13px] text-muted">
        {row.delivery_area ?? "—"}
        {row.delivery_address ? ` — ${row.delivery_address}` : ""}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <OrderStatusBadge order={row} />
        {row.call_attempts > 0 ? (
          <AdminBadge size="sm" hue="amber">
            محاولات الاتصال: {row.call_attempts}
            {row.last_call_attempt_at ? ` — ${when(row.last_call_attempt_at)}` : ""}
          </AdminBadge>
        ) : null}
        <span className="ms-auto text-[12px] font-semibold text-muted" suppressHydrationWarning>ينتظر منذ {durationAr(Date.now() - Date.parse(row.confirm_sent_at ?? row.created_at))}</span>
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
            { label: "فتح في واتساب", href: waMe ?? "#", external: waNewTab, hidden: !waMe },
            { label: "اتصال برقم المحادثة", href: waTel ?? "#", hidden: !waTel },
          ]}
        />
      </div>

      {canConfirm || canCancel ? (
        <div className="mt-3 space-y-2 border-t border-line pt-3">
          {/* 160: four results only; the order leaves the list through one of them. */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {canConfirm ? (
              <AdminButton className="!min-h-[42px] !px-2" onClick={() => run(() => setBotOrderStatusAction(row.id, "confirmed"))} disabled={pending}>
                أكّد
              </AdminButton>
            ) : null}
            {canConfirm ? (
              <AdminButton variant="secondary" className="!min-h-[42px] !px-2" onClick={() => run(() => markBotOrderNoAnswerAction(row.id, true))} disabled={pending}>
                لا يرد
              </AdminButton>
            ) : null}
            {canCancel ? (
              <AdminButton variant="danger" className="!min-h-[42px] !px-2" onClick={() => setRefusing((v) => !v)} disabled={pending}>
                رفض
              </AdminButton>
            ) : null}
          </div>
          {canConfirm ? <PostponeForm orderId={row.id} onDone={() => router.refresh()} /> : null}
          {refusing ? (
            <CancelReasonPicker
              busy={pending}
              label="رفض الطلب"
              onClose={() => setRefusing(false)}
              onCancel={(reason, note) => run(() => setBotOrderStatusAction(row.id, "cancelled", reason, note))}
            />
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
                <AdminBadge size="sm" hue={row.status === "cancelled" ? "red" : row.status === "no_answer" || row.status === "customer_postponed" ? "amber" : "emerald"}>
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
