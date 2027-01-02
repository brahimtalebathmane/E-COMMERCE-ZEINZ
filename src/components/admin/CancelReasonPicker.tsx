"use client";

import { useState } from "react";
import { CANCEL_REASON_LABELS, STAFF_CANCEL_REASONS, type StaffCancelReason } from "@/lib/orders/cancel-reasons";

const chip =
  "min-h-[36px] touch-manipulation rounded-xl bg-fill px-3 text-[13px] font-semibold text-ink disabled:opacity-50 aria-pressed:bg-red-600 aria-pressed:text-white";
const danger =
  "min-h-[40px] touch-manipulation rounded-xl bg-red-600 px-3 text-[13px] font-semibold text-white disabled:opacity-50";
const plain =
  "min-h-[40px] touch-manipulation rounded-xl bg-fill px-3 text-[13px] font-semibold text-ink disabled:opacity-50";

/**
 * 160: every staff cancel needs a reason (one tap) and an optional note. The
 * server refuses a cancel without one, so this is the only way to cancel.
 */
export function CancelReasonPicker({
  busy = false,
  label = "إلغاء الطلب",
  onCancel,
  onClose,
}: {
  busy?: boolean;
  label?: string;
  onCancel: (reason: StaffCancelReason, note: string | null) => void | Promise<void>;
  onClose?: () => void;
}) {
  const [reason, setReason] = useState<StaffCancelReason | null>(null);
  const [note, setNote] = useState("");
  return (
    <div className="space-y-2 rounded-xl border border-red-200 bg-red-50/40 p-3 dark:border-red-900/40 dark:bg-red-950/20">
      <p className="text-xs font-semibold text-muted">سبب الإلغاء</p>
      <div className="flex flex-wrap gap-1.5">
        {STAFF_CANCEL_REASONS.map((r) => (
          <button key={r} type="button" className={chip} aria-pressed={reason === r} disabled={busy} onClick={() => setReason(r)}>
            {CANCEL_REASON_LABELS[r] ?? r}
          </button>
        ))}
      </div>
      <input
        type="text"
        maxLength={300}
        placeholder="ملاحظة (اختياري)"
        value={note}
        disabled={busy}
        onChange={(e) => setNote(e.target.value)}
        className="admin-input !min-h-[40px]"
      />
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={danger}
          disabled={busy || !reason}
          onClick={() => reason && void onCancel(reason, note.trim() || null)}
        >
          {label}
        </button>
        {onClose ? (
          <button type="button" className={plain} disabled={busy} onClick={onClose}>
            رجوع
          </button>
        ) : null}
      </div>
    </div>
  );
}
