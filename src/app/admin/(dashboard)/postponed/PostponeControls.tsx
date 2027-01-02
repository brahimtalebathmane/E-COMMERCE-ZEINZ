"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  confirmPostponedOrderAction,
  loadOrderPostponementAction,
  postponeCustomerOrderAction,
  postponementStaffAction,
  sendPostponeReminderNowAction,
} from "./actions";
import { CancelReasonPicker } from "@/components/admin/CancelReasonPicker";
import {
  DUE_KIND_LABEL,
  fmtAt,
  POSTPONE_REASONS,
  STAFF_DUE_KINDS,
  REASON_LABEL,
  reminderLine,
  RESPONSE_LABEL,
  tomorrowPicker,
  type OrderPostponementInfo,
} from "@/lib/orders/postponed";

const buttonClass =
  "min-h-[40px] touch-manipulation rounded-xl bg-fill px-3 text-[13px] font-semibold text-ink disabled:opacity-50";
const primaryClass =
  "min-h-[40px] touch-manipulation rounded-xl bg-brand px-3 text-[13px] font-semibold text-white disabled:opacity-50";

/**
 * «مؤجل» on an order not yet confirmed: a time (shortcut or exact date); the
 * reason is optional. ONE WhatsApp reminder goes at that time (08:00–22:00), in
 * the customer's language; 48 h after it the order is cancelled automatically
 * if the customer never writes.
 */
export function PostponeForm({
  orderId,
  onDone,
  openByDefault = false,
  closedButtonClass,
}: {
  orderId: string;
  onDone: () => void;
  openByDefault?: boolean;
  /** The look of the closed «مؤجل» button (the order modal uses a full-width one under «لا يرد»). */
  closedButtonClass?: string;
}) {
  const [open, setOpen] = useState(openByDefault);
  const [reason, setReason] = useState<string>("");
  const [kind, setKind] = useState<string>("tomorrow");
  const [picker, setPicker] = useState(() => tomorrowPicker(10));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  if (!open) {
    return (
      <button type="button" className={closedButtonClass ?? buttonClass} onClick={() => setOpen(true)}>
        مؤجل
      </button>
    );
  }

  async function save() {
    setBusy(true);
    const r = await postponeCustomerOrderAction({ orderId, reason, dueKind: kind, picker: kind === "exact" ? picker : null, note });
    setBusy(false);
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    toast.success(r.data.remindAt ? `مؤجل. تذكير واتساب واحد: ${fmtAt(r.data.remindAt)}` : "مؤجل.");
    setOpen(false);
    onDone();
  }

  return (
    <div className="space-y-2 rounded-xl bg-fill p-3">
      <p className="text-xs font-semibold text-muted">الموعد</p>
      <div className="flex flex-wrap gap-1.5">
        {STAFF_DUE_KINDS.map((k) => (
          <button
            key={k.key}
            type="button"
            aria-pressed={kind === k.key}
            disabled={busy}
            onClick={() => setKind(k.key)}
            className="min-h-[36px] touch-manipulation rounded-xl bg-surface px-3 text-[13px] font-semibold text-ink disabled:opacity-50 aria-pressed:bg-brand aria-pressed:text-white"
          >
            {k.label}
          </button>
        ))}
      </div>
      {kind === "exact" ? (
        <input
          type="datetime-local"
          dir="ltr"
          value={picker}
          disabled={busy}
          onChange={(e) => setPicker(e.target.value)}
          className="admin-input !min-h-[40px]"
        />
      ) : null}
      <label className="block text-xs text-muted">
        السبب (اختياري)
        <select className="admin-input mt-1 !min-h-[40px]" value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)}>
          <option value="">—</option>
          {POSTPONE_REASONS.map((r) => (
            <option key={r.key} value={r.key}>
              {r.label}
            </option>
          ))}
        </select>
      </label>
      <input
        type="text"
        maxLength={300}
        placeholder="ملاحظة (اختياري)"
        value={note}
        disabled={busy}
        onChange={(e) => setNote(e.target.value)}
        className="admin-input !min-h-[40px]"
      />
      <p className="text-xs text-muted">
        تذكير واتساب واحد فقط بين 08:00 و22:00 بتوقيت نواكشوط. إذا لم يرد الزبون خلال 48 ساعة من وصول التذكير يُلغى الطلب تلقائياً.
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={primaryClass} disabled={busy} onClick={() => void save()}>
          حفظ
        </button>
        <button type="button" className={buttonClass} disabled={busy} onClick={() => setOpen(false)}>
          رجوع
        </button>
      </div>
    </div>
  );
}

/** The buttons of a postponed order (modal and «المؤجلات»). No call button, on purpose. */
export function PostponedActions({
  orderId,
  postponementId,
  reminderStatus,
  onDone,
}: {
  orderId: string;
  postponementId: string;
  reminderStatus: string;
  onDone: (status?: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [picker, setPicker] = useState(() => tomorrowPicker(10));
  const [cancelling, setCancelling] = useState(false);
  const canRemind = reminderStatus === "scheduled" || reminderStatus === "waiting_template" || reminderStatus === "stopped" || reminderStatus === "cancelled";
  const canStop = reminderStatus === "scheduled" || reminderStatus === "waiting_template" || reminderStatus === "cancelled";

  async function run<T>(p: Promise<{ ok: true; data: T } | { ok: false; error: string }>, done: (data: T) => string, status?: string) {
    setBusy(true);
    const r = await p;
    setBusy(false);
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    toast.success(done(r.data));
    setPicking(false);
    setCancelling(false);
    onDone(status);
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <button type="button" className={primaryClass} disabled={busy} onClick={() => void run(confirmPostponedOrderAction(orderId), () => "تم تأكيد الطلب.", "confirmed")}>
          تأكيد
        </button>
        <button type="button" className={buttonClass} disabled={busy} onClick={() => setPicking((v) => !v)}>
          تغيير الموعد
        </button>
        {canRemind ? (
          <button
            type="button"
            className={buttonClass}
            disabled={busy}
            onClick={() => {
              if (!window.confirm("إرسال التذكير الآن؟ هذا هو التذكير الوحيد لهذا التأجيل.")) return;
              void run(sendPostponeReminderNowAction(postponementId), (d) =>
                d.status === "waiting_template" ? "النافذة مغلقة والقالب لم يُعتمد بعد: سيُرسل فور اعتماده." : "أُرسل التذكير.",
              );
            }}
          >
            إرسال التذكير الآن
          </button>
        ) : null}
        {canStop ? (
          <button type="button" className={buttonClass} disabled={busy} onClick={() => void run(postponementStaffAction(postponementId, "stop"), () => "أُوقف التذكير.")}>
            إيقاف التذكير
          </button>
        ) : null}
        <button type="button" className={buttonClass} disabled={busy} onClick={() => setCancelling((v) => !v)}>
          إلغاء الطلب
        </button>
      </div>
      {picking ? (
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="datetime-local"
            dir="ltr"
            value={picker}
            disabled={busy}
            onChange={(e) => setPicker(e.target.value)}
            className="admin-input !min-h-[40px]"
          />
          <button
            type="button"
            className={primaryClass}
            disabled={busy}
            onClick={() =>
              void run(postponementStaffAction(postponementId, "reschedule", picker), (d) =>
                d.reminderSent ? "تغيّر الموعد. التذكير أُرسل من قبل: لن يُرسل تذكير آخر." : "تغيّر موعد التذكير.",
              )
            }
          >
            حفظ الموعد
          </button>
        </div>
      ) : null}
      {cancelling ? (
        <CancelReasonPicker
          busy={busy}
          onClose={() => setCancelling(false)}
          onCancel={(reason, note) =>
            void run(postponementStaffAction(postponementId, "close", null, reason, note), () => "أُلغي الطلب.", "cancelled")
          }
        />
      ) : null}
    </div>
  );
}

/** The order modal's part: postpone an order not yet confirmed, act on a postponed one. */
export function OrderPostponePanel({
  orderId,
  status,
  mayEdit,
  onStatusChanged,
}: {
  orderId: string;
  status: string;
  mayEdit: boolean;
  onStatusChanged?: (status: string) => void;
}) {
  const [info, setInfo] = useState<OrderPostponementInfo | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let live = true;
    if (status === "customer_postponed") {
      void loadOrderPostponementAction(orderId).then((r) => {
        if (live && r.ok) setInfo(r.data);
      });
    }
    return () => {
      live = false;
    };
  }, [orderId, status, version]);

  const refresh = (next?: string) => {
    if (next) onStatusChanged?.(next);
    setVersion((v) => v + 1);
  };

  if (status === "pending" || status === "no_answer") {
    if (!mayEdit) return null;
    return (
      <div className="border-t border-line pt-3">
        <label className="text-[11px] font-semibold uppercase tracking-wide text-muted">مؤجل</label>
        <div className="mt-2">
          <PostponeForm orderId={orderId} onDone={() => refresh("customer_postponed")} />
        </div>
      </div>
    );
  }
  if (status !== "customer_postponed") return null;

  return (
    <div className="border-t border-line pt-3 text-sm">
      <label className="text-[11px] font-semibold uppercase tracking-wide text-muted">
        مؤجل
      </label>
      {info ? (
        <div className="mt-1 space-y-0.5">
          <p>
            السبب: {REASON_LABEL[info.reason] ?? info.reason}
            {info.reason_note ? ` — ${info.reason_note}` : ""}
          </p>
          <p>
            الموعد: {DUE_KIND_LABEL[info.due_kind] ?? info.due_kind}
            {info.due_at ? ` (${fmtAt(info.due_at)})` : ""}
          </p>
          <p>التذكير: {reminderLine(info)}</p>
          {info.response ? <p>رد الزبون: {RESPONSE_LABEL[info.response] ?? info.response}</p> : null}
          {info.source === "bot" ? <p className="text-xs text-muted">سجّله البوت من كلام الزبون.</p> : null}
        </div>
      ) : null}
      {mayEdit ? (
        <div className="mt-2">
          {status === "customer_postponed" && info && !info.ended_at ? (
            <PostponedActions orderId={orderId} postponementId={info.id} reminderStatus={info.reminder_status} onDone={refresh} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
