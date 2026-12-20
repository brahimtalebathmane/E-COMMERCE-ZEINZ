"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { AdminBadge } from "@/components/admin/ui";
import { useAdminAccess } from "@/components/admin/AdminPermissionsContext";
import { canEditOrderDetails } from "@/lib/auth/permissions";
import { loadOrderInvoiceAction, resendInvoiceAction, type OrderInvoiceInfo } from "./invoice-actions";
import { takePrefetchedInvoice } from "./order-prefetch";

type Hue = "amber" | "emerald" | "red" | "slate";

const STATUS: Record<string, { label: string; hue: Hue }> = {
  scheduled: { label: "مجدولة", hue: "slate" },
  sending: { label: "جارٍ الإرسال", hue: "slate" },
  sent: { label: "أُرسلت", hue: "emerald" },
  waiting_template: { label: "بانتظار اعتماد القالب", hue: "amber" },
  failed: { label: "فشل الإرسال", hue: "red" },
  skipped: { label: "لم تُرسل", hue: "amber" },
};

const LOG: Record<string, string> = {
  "invoice scheduled": "جُدولت الفاتورة",
  "invoice manual send": "طلب إرسال يدوي",
  "invoice sent": "أُرسلت الفاتورة",
  "invoice waiting template": "بانتظار اعتماد القالب",
  "invoice failed": "فشل الإرسال",
  "invoice skipped": "لم تُرسل",
  "invoice retry": "تعذّر الإنشاء، إعادة المحاولة بعد 5 دقائق",
  "feedback satisfied": "الزبون: راضٍ عن الخدمة 👍",
  "feedback problem": "الزبون: عندي مشكلة ⚠️",
};

const when = (iso: string | null | undefined) => (iso ? iso.slice(0, 16).replace("T", " ") : "—");

/** 118: the invoice and the feedback of a delivered order. Loads its own data; hidden where the feature does not apply. */
export function OrderInvoicePanel({ orderId }: { orderId: string }) {
  const mayResend = canEditOrderDetails(useAdminAccess());
  const [info, setInfo] = useState<OrderInvoiceInfo | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await loadOrderInvoiceAction(orderId);
    return r.ok ? r.data : null;
  }, [orderId]);

  useEffect(() => {
    let live = true;
    const prefetched = takePrefetchedInvoice(orderId);
    void (prefetched ? prefetched.then((r) => (r.ok ? r.data : null)) : load()).then((d) => {
      if (live) setInfo(d);
    });
    return () => {
      live = false;
    };
  }, [load, orderId]);

  if (!info) return null;

  async function resend() {
    setBusy(true);
    const r = await resendInvoiceAction(orderId);
    setBusy(false);
    if (r.ok) toast.success("أُرسلت الفاتورة للزبون.");
    else toast.error(r.error);
    const again = await load();
    if (again) setInfo(again);
  }

  const status = info.status ? STATUS[info.status] : null;
  const buttonClass =
    "inline-flex min-h-[40px] items-center rounded-xl border px-3 py-2 text-xs font-semibold transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60";

  return (
    <section className="rounded-xl border border-[var(--accent-muted)] bg-[var(--card)]/40 p-4">
      <h3 className="text-sm font-semibold">الفاتورة ورأي الزبون</h3>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
        {status ? <AdminBadge hue={status.hue}>{status.label}</AdminBadge> : <span className="text-[var(--muted)]">لم تُجدول فاتورة لهذا الطلب.</span>}
        {info.number ? (
          <span className="font-mono text-xs" dir="ltr">
            {info.number}
          </span>
        ) : null}
        {info.feedback ? (
          <AdminBadge hue={info.feedback === "problem" ? "red" : "emerald"}>
            {info.feedback === "problem" ? "الزبون لديه مشكلة" : "الزبون راضٍ"} · {when(info.feedbackAt)}
          </AdminBadge>
        ) : null}
      </div>
      {info.status === "scheduled" && info.dueAt ? <p className="mt-1 text-xs text-[var(--muted)]">موعد الإرسال: {when(info.dueAt)}</p> : null}
      {info.sentAt ? <p className="mt-1 text-xs text-[var(--muted)]">آخر إرسال: {when(info.sentAt)}</p> : null}
      {info.error ? <p className="mt-1 text-xs text-[var(--danger)]">السبب: {info.error}</p> : null}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {info.url ? (
          <a href={info.url} target="_blank" rel="noopener noreferrer" className={`${buttonClass} border-[var(--accent-muted)]`}>
            عرض الفاتورة
          </a>
        ) : null}
        {mayResend && info.canSend ? (
          <button
            type="button"
            disabled={busy || info.status === "sending"}
            onClick={() => void resend()}
            className={`${buttonClass} border-[var(--accent)] bg-[var(--accent)] text-white`}
          >
            {busy ? "جارٍ الإرسال…" : info.sentAt ? "إعادة إرسال الفاتورة" : "إرسال الفاتورة الآن"}
          </button>
        ) : null}
      </div>
      {info.blockedReason ? <p className="mt-2 text-xs text-[var(--muted)]">{info.blockedReason}</p> : null}

      {info.log.length ? (
        <ul className="mt-3 space-y-0.5 border-t border-[var(--accent-muted)] pt-2 text-xs text-[var(--muted)]">
          {info.log.map((l, i) => (
            <li key={i}>
              {when(l.at)} · {LOG[l.label] ?? l.label}
              {l.by ? ` (${l.by})` : ""}
              {l.error ? ` — ${l.error}` : ""}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
