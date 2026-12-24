"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import { formatDateAr } from "@/lib/format-date";
import { AdminBadge, AdminButton, AdminInput, AdminSheet, AdminSheetActions } from "@/components/admin/ui";
import type { SettlementRow } from "@/lib/treasury/data";
import { voidSettlementAction } from "../../actions";

export function SettlementsList({ settlements, canVoid }: { settlements: SettlementRow[]; canVoid: boolean }) {
  const router = useRouter();
  const [voiding, setVoiding] = useState<SettlementRow | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);

  async function confirmVoid() {
    if (!voiding || busy || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const res = await voidSettlementAction(voiding.id, reason);
      if (!res.ok) throw new Error(res.error);
      toast.success(a.treasury.saved);
      setVoiding(null);
      setReason("");
      router.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  if (settlements.length === 0) return <p className="text-sm text-[var(--muted)]">—</p>;

  return (
    <>
      <ul className="divide-y divide-[var(--admin-border)]">
        {settlements.map((s) => (
          <li key={s.id} className={`flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm ${s.voidedAt ? "opacity-60" : ""}`}>
            <span className="min-w-0 break-words">
              <span className="font-semibold">{formatDateAr(s.settledOn)}</span>{" "}
              <span className="text-xs text-[var(--muted)]">
                {a.treasury.agentOrders.replace("{count}", String(s.orders))} · {s.accountName}
              </span>
              {s.voidedAt ? (
                <span className="ms-2">
                  <AdminBadge hue="red" size="sm">
                    {a.treasury.voided}
                  </AdminBadge>
                </span>
              ) : null}
            </span>
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs" dir="ltr">
              <span>{formatMoney(s.collected, "MRU")}</span>
              <span className="text-[var(--muted)]">− {formatMoney(s.fees, "MRU")}</span>
              <span className="font-bold">= {formatMoney(s.received, "MRU")}</span>
              {s.difference !== 0 ? <span className="text-[var(--warning)]">({formatMoney(s.difference, "MRU")})</span> : null}
            </span>
            {canVoid && !s.voidedAt ? (
              <button
                type="button"
                onClick={() => setVoiding(s)}
                className="inline-flex min-h-[44px] items-center text-xs font-semibold text-[var(--danger)] underline-offset-2 hover:underline md:min-h-0"
              >
                {a.treasury.voidSettlement}
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {voiding ? (
        <AdminSheet
          title={a.treasury.voidSettlement}
          onClose={() => setVoiding(null)}
          busy={busy}
          closeLabel={a.treasury.cancel}
          footer={
            <AdminSheetActions>
              <AdminButton variant="ghost" disabled={busy} onClick={() => setVoiding(null)}>
                {a.treasury.cancel}
              </AdminButton>
              <AdminButton variant="danger" disabled={busy || !reason.trim()} onClick={() => void confirmVoid()}>
                {busy ? a.treasury.saving : a.treasury.confirm}
              </AdminButton>
            </AdminSheetActions>
          }
        >
          <p className="text-xs text-[var(--muted)]">{a.treasury.voidHint}</p>
          <AdminInput label={a.treasury.reason} value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} />
        </AdminSheet>
      ) : null}
    </>
  );
}
