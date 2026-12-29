"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  confirmPostponedOrderAction,
  loadOrderPostponementAction,
  postponeCustomerOrderAction,
  postponementStaffAction,
  reopenOrderAction,
  sendPostponeReminderNowAction,
} from "./actions";
import {
  DUE_KIND_LABEL,
  fmtAt,
  POSTPONE_DUE_KINDS,
  POSTPONE_REASONS,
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

/** «تأجيل» on a pending order: the reason and the time (one WhatsApp reminder goes later). */
export function PostponeForm({ orderId, onDone }: { orderId: string; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<string>("call_later");
  const [kind, setKind] = useState<string>("unset");
  const [picker, setPicker] = useState(() => tomorrowPicker(10));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  if (!open) {
    return (
      <button type="button" className={buttonClass} onClick={() => setOpen(true)}>
        تأجيل (الزبون غير جاهز)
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
    toast.success(r.data.remindAt ? `تم التأجيل. تذكير واتساب واحد: ${fmtAt(r.data.remindAt)}` : "تم التأجيل.");
    setOpen(false);
    onDone();
  }

  return (
    <div className="space-y-2 rounded-xl bg-fill p-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="text-xs text-muted">
          السبب
          <select className="admin-input mt-1 !min-h-[40px]" value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)}>
            {POSTPONE_REASONS.map((r) => (
              <option key={r.key} value={r.key}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-muted">
          الموعد
          <select className="admin-input mt-1 !min-h-[40px]" value={kind} disabled={busy} onChange={(e) => setKind(e.target.value)}>
            {POSTPONE_DUE_KINDS.map((k) => (
              <option key={k.key} value={k.key}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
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
        تذكير واتساب واحد فقط، بين 08:00 و22:00 بتوقيت نواكشوط. دون موعد: بعد 20 ساعة من آخر رسالة للزبون. لا يُطلب من أحد الاتصال.
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={primaryClass} disabled={busy} onClick={() => void save()}>
          تأجيل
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
        <button
          type="button"
          className={buttonClass}
          disabled={busy}
          onClick={() => {
            if (!window.confirm("إغلاق الطلب «مغلق: لم يكتمل»؟ يمكن إعادة فتحه لاحقًا.")) return;
            void run(postponementStaffAction(postponementId, "close"), () => "أُغلق الطلب: لم يكتمل.", "closed_incomplete");
          }}
        >
          إغلاق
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
    </div>
  );
}

export function ReopenButton({ orderId, onDone }: { orderId: string; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={buttonClass}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        const r = await reopenOrderAction(orderId);
        setBusy(false);
        if (!r.ok) {
          toast.error(r.error);
          return;
        }
        toast.success("أُعيد فتح الطلب: قيد الانتظار.");
        onDone();
      }}
    >
      إعادة فتح الطلب
    </button>
  );
}

/** The order modal's part: postpone a pending order, act on a postponed one, reopen a closed one. */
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
    if (status === "customer_postponed" || status === "closed_incomplete") {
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

  if (status === "pending" || status === "requires_human_intervention") {
    if (!mayEdit) return null;
    return (
      <div className="border-t border-line pt-3">
        <label className="text-[11px] font-semibold uppercase tracking-wide text-muted">تأجيل من الزبون</label>
        <div className="mt-2">
          <PostponeForm orderId={orderId} onDone={() => refresh("customer_postponed")} />
        </div>
      </div>
    );
  }
  if (status !== "customer_postponed" && status !== "closed_incomplete") return null;

  return (
    <div className="border-t border-line pt-3 text-sm">
      <label className="text-[11px] font-semibold uppercase tracking-wide text-muted">
        {status === "customer_postponed" ? "مؤجل من الزبون" : "مغلق: لم يكتمل"}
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
          ) : status === "closed_incomplete" ? (
            <ReopenButton orderId={orderId} onDone={() => refresh("pending")} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
