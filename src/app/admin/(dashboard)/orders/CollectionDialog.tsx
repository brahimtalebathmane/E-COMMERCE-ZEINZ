"use client";

import { ZeinaLoader } from "@/components/ZeinaLoader";
import { createPortal } from "react-dom";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { AdminButton } from "@/components/admin/ui";
import { formatMoney } from "@/lib/currency";
import { loadCollectionAction, recordCollectionAction, type CollectionInfo } from "./collection-actions";
import type { AdminOrderRow } from "./types";

/**
 * Owned order of the local market, confirmed or delivered without its money
 * in the treasury (`uncollected`, set by the orders page).
 */
export function canCollect(order: Pick<AdminOrderRow, "status" | "uncollected" | "products">): boolean {
  if (order.products?.fulfillment_type !== "owned") return false;
  return order.status === "confirmed" || (order.status === "shipped" && order.uncollected === true);
}

export function CollectButton({ status, onClick, compact = false }: { status: string; onClick: () => void; compact?: boolean }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      onKeyDown={(e) => e.stopPropagation()}
      className={`${compact ? "min-h-[36px] px-3 py-1.5 text-xs" : "min-h-[44px] w-full px-4 py-2 text-sm"} rounded-xl border border-emerald-600 bg-emerald-600 font-semibold text-white transition hover:opacity-90`}
    >
      {status === "shipped" ? "تسجيل التحصيل" : "تم التسليم / تسجيل التحصيل"}
    </button>
  );
}

/** Asks which treasury account received the money, then delivers the order and records it. */
export function CollectionDialog({
  orderId,
  onClose,
  onRecorded,
}: {
  /** Null = closed. */
  orderId: string | null;
  onClose: () => void;
  onRecorded: (orderId: string) => void;
}) {
  const titleId = useId();
  const [info, setInfo] = useState<CollectionInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!orderId) return;
    let live = true;
    setInfo(null);
    setError(null);
    setAccount(null);
    void loadCollectionAction(orderId)
      .then((r) => {
        if (!live) return;
        if (r.ok) setInfo(r.data);
        else setError(r.error);
      })
      .catch(() => live && setError("تعذّر التحميل، حاول مجدداً."));
    return () => {
      live = false;
    };
  }, [orderId]);

  useEffect(() => {
    if (!orderId) return;
    // Capture: Escape closes this dialog only, not the order window behind it.
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      if (!saving) onClose();
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [orderId, onClose, saving]);

  if (!orderId) return null;

  async function confirm() {
    if (!orderId || !account || saving) return;
    setSaving(true);
    try {
      const r = await recordCollectionAction(orderId, account);
      if (!r.ok) {
        toast.error(r.error);
        return;
      }
      if (r.data.unchanged) toast.message("التحصيل مسجّل سابقاً لهذا الطلب.");
      else toast.success(`تم التسليم ✅ ${formatMoney(r.data.amount, info?.currency ?? "MRU")} — ${r.data.account}`);
      onRecorded(orderId);
      onClose();
    } catch {
      toast.error("تعذّر تسجيل التحصيل، حاول مجدداً.");
    } finally {
      setSaving(false);
    }
  }

  return createPortal(
    <div className="admin-shell fixed inset-0 z-[110] flex items-center justify-center p-4" dir="rtl" lang="ar">
      <button
        type="button"
        className="absolute inset-0 bg-[var(--overlay)] md:backdrop-blur-[2px]"
        aria-label="إلغاء"
        disabled={saving}
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative z-10 max-h-[90dvh] w-full max-w-sm overflow-y-auto rounded-2xl border border-[var(--admin-border-strong)] bg-[var(--admin-elevated)] p-5 shadow-[0_24px_60px_-24px_rgba(0,0,0,0.85)]"
      >
        <h2 id={titleId} className="text-base font-semibold text-[var(--foreground)]">
          تسجيل التسليم والتحصيل{info ? ` — #${info.shortCode}` : ""}
        </h2>
        {error ? (
          <p className="mt-3 text-sm text-[var(--danger)]">{error}</p>
        ) : !info ? (
          <ZeinaLoader size="sm" />
        ) : (
          <>
            <p className="mt-2 text-sm text-[var(--muted)]">
              المبلغ: <strong className="text-[var(--foreground)]">{formatMoney(info.total, info.currency)}</strong>
              {info.agentName ? ` · المندوب: ${info.agentName}` : ""}
            </p>
            <fieldset className="mt-4 space-y-2" disabled={saving}>
              <legend className="mb-2 text-sm font-semibold">كيف دفع الزبون؟</legend>
              {info.accounts.length === 0 ? (
                <p className="text-sm text-[var(--danger)]">لا توجد حسابات مفعّلة في الخزينة.</p>
              ) : null}
              {info.accounts.map((x) => (
                <label
                  key={x.id}
                  className={`flex min-h-[44px] cursor-pointer items-center gap-3 rounded-xl border px-3 py-2 text-sm ${
                    account === x.id ? "border-[var(--accent)] bg-[var(--accent-muted)]" : "border-[var(--admin-border)]"
                  }`}
                >
                  <input
                    type="radio"
                    name="collection-account"
                    value={x.id}
                    checked={account === x.id}
                    onChange={() => setAccount(x.id)}
                  />
                  {x.name}
                </label>
              ))}
            </fieldset>
            <p className="mt-3 text-xs text-[var(--muted)]">يصبح الطلب «تم التسليم» ويُضاف المبلغ إلى الحساب المختار في الخزينة.</p>
          </>
        )}
        <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <AdminButton type="button" variant="ghost" className="sm:w-auto" disabled={saving} onClick={onClose}>
            إلغاء
          </AdminButton>
          <AdminButton type="button" variant="primary" className="sm:w-auto" disabled={saving || !account} onClick={() => void confirm()}>
            {saving ? "جارٍ التسجيل…" : "تأكيد التحصيل"}
          </AdminButton>
        </div>
      </div>
    </div>,
    document.body,
  );
}
