"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { AdminButton, AdminCard } from "@/components/admin/ui";
import type { PromoFollowupRow } from "./data";
import { markPromoFollowupCalledAction } from "./actions";

const NUM = new Intl.NumberFormat("ar-u-nu-latn");

function when(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("ar-u-nu-latn", { timeZone: "Africa/Nouakchott", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/**
 * 149: «ضغط اطلب ولم يكمل» — people who tapped «اطلب الآن» 21 h ago or more and
 * recorded no order for the product since. A row leaves the list on «تم الاتصال»
 * (who and when are saved), and by itself on an order, «لست مهتمًا» or a stop.
 */
export function FollowupList({ rows }: { rows: PromoFollowupRow[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<Set<string>>(new Set());
  const visible = rows.filter((r) => !done.has(r.recipientId));

  async function markCalled(id: string) {
    setBusy(id);
    try {
      const r = await markPromoFollowupCalledAction(id);
      if (!r.ok) {
        toast.error(r.error);
        return;
      }
      setDone((prev) => new Set(prev).add(id));
      toast.success("سُجّل الاتصال.");
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  return (
    <AdminCard className="space-y-3">
      <div className="flex items-center gap-2">
        <h2 className="text-base font-semibold text-ink">ضغط «اطلب الآن» ولم يكمل</h2>
        <span className="rounded-full bg-fill px-2 py-0.5 text-xs font-semibold tabular-nums text-ink">{NUM.format(visible.length)}</span>
      </div>
      <p className="text-xs text-muted">
        من ضغط «اطلب الآن» في حملة ومرّت 21 ساعة دون أن يسجّل طلبًا لهذا المنتج. يخرج من القائمة إذا سجّل طلبًا أو رفض أو أوقف العروض، أو بعد «تم الاتصال».
      </p>
      {visible.length === 0 ? (
        <p className="text-sm text-muted">لا أحد في القائمة الآن.</p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {visible.map((r) => (
            <li key={r.recipientId} className="space-y-1.5 py-2.5">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
                <span className="font-semibold text-ink">{r.customerName || "بدون اسم"}</span>
                <span dir="ltr" className="tabular-nums text-muted">
                  +{r.phone}
                </span>
                <span className="text-ink">{r.productName ?? "—"}</span>
                {r.promoPrice ? <span className="tabular-nums text-success">{NUM.format(r.promoPrice)} أوقية</span> : null}
              </div>
              <p className="text-[12px] text-muted">
                ضغط {when(r.tappedAt)} · الحملة <span dir="ltr">{r.campaignTemplate ?? "—"}</span> ({when(r.campaignCreatedAt)})
              </p>
              <div className="flex flex-wrap gap-2">
                <a href={`tel:+${r.phone}`} className="admin-btn-secondary !min-h-[36px] !px-3 !text-[13px] !text-brand">
                  اتصال
                </a>
                {r.conversationId ? (
                  <Link href={`/admin/whatsapp/${r.conversationId}`} className="admin-btn-secondary !min-h-[36px] !px-3 !text-[13px]">
                    فتح المحادثة
                  </Link>
                ) : null}
                <AdminButton variant="sm-ghost" disabled={busy === r.recipientId} onClick={() => void markCalled(r.recipientId)}>
                  {busy === r.recipientId ? "جارٍ الحفظ…" : "تم الاتصال"}
                </AdminButton>
              </div>
            </li>
          ))}
        </ul>
      )}
    </AdminCard>
  );
}
