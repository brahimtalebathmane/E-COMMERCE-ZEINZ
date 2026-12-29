"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { takePrefetchedAutomation } from "./order-prefetch";
import {
  confirmWalletPaymentAction,
  loadOrderAutomationAction,
  postponeOrderAction,
  setOrderCustomerLanguageAction,
  setOrderFinalPriceAction,
  type OrderAutomationInfo,
} from "./automation-actions";
import { canResendToAgents, ResendToAgentsButton } from "./ResendToAgentsButton";
import { useAdminAccess } from "@/components/admin/AdminPermissionsContext";
import { canEditOrderDetails } from "@/lib/auth/permissions";
import { DELIVERY_LANGUAGES, LANGUAGE_LABEL, type DeliveryLanguage } from "@/lib/automation/logic";
import { OrderPostponePanel } from "../postponed/PostponeControls";
import { tomorrowPicker } from "@/lib/orders/postponed";

/** 109: the customer's language as a small badge (FR stands out: fewer agents speak it). */
export function CustomerLanguageBadge({ language }: { language: DeliveryLanguage }) {
  return (
    <span
      title={`لغة الزبون: ${LANGUAGE_LABEL[language]}`}
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${
        language === "fr" ? "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-200" : "bg-fill text-muted"
      }`}
    >
      {language === "fr" ? "FR" : "ع"} · {LANGUAGE_LABEL[language]}
    </span>
  );
}

export const DELIVERY_STATE_LABEL: Record<string, string> = {
  offered: "معروض على المندوبين",
  accepted: "قيد التوصيل",
  no_answer: "الزبون لم يرد",
  postponed: "مؤجل",
  delivered: "تم التسليم",
  cancelled: "ملغي",
};

const CONFIRM_STATE_LABEL: Record<string, string> = {
  awaiting: "أُرسلت أزرار التأكيد",
  reminded_1: "تذكير أول",
  reminded_2: "تذكير ثانٍ",
  call_list: "قائمة الاتصال",
  confirmed: "أكّده الزبون بالزر",
  edit_requested: "طلب الزبون التعديل",
};

const CANCEL_REASON_LABEL: Record<string, string> = {
  refused: "رفض الاستلام",
  price: "السعر",
  changed_mind: "غيّر رأيه",
  unreachable: "لا يرد نهائياً",
  wrong_number: "رقم خاطئ",
  other: "أخرى",
};

const SOURCE_LABEL: Record<string, string> = { admin: "موظف", agent: "مندوب", bot: "البوت" };

const CANCEL_SOURCE_LABEL: Record<string, string> = { customer: "الزبون عبر واتساب", agent: "المندوب" };

// 153b: before confirmation the customer's postponement (reason + one reminder) is OrderPostponePanel;
// this date picker stays for a confirmed order (the agent's postponement, default tomorrow 09:00).
const OPEN_STATUSES = ["confirmed"];

/**
 * Final sale price (B, always on), interior wallet payment (D), and the
 * automation state of the order (A, F). Loads its own data when opened.
 */
export function OrderAutomationPanel({
  orderId,
  onPriceSaved,
  onResent,
  onLanguageChanged,
  onStatusChanged,
}: {
  orderId: string;
  onPriceSaved: (total: number) => void;
  /** 108: the order went back on offer (the list shows it unassigned). */
  onResent?: () => void;
  /** 109: the staff member changed the customer's language. */
  onLanguageChanged?: (language: DeliveryLanguage) => void;
  /** 153b: postponed / closed / reopened from the panel. */
  onStatusChanged?: (status: string) => void;
}) {
  const mayEdit = canEditOrderDetails(useAdminAccess());
  const [info, setInfo] = useState<OrderAutomationInfo | null>(null);
  const [draft, setDraft] = useState("");
  const [account, setAccount] = useState("");
  const [busy, setBusy] = useState(false);
  const [when, setWhen] = useState(() => tomorrowPicker(9));

  useEffect(() => {
    let live = true;
    void (takePrefetchedAutomation(orderId) ?? loadOrderAutomationAction(orderId)).then((r) => {
      if (!live || !r.ok) return;
      setInfo(r.data);
      setDraft(String(r.data.totalPrice));
    });
    return () => {
      live = false;
    };
  }, [orderId]);

  if (!info) return null;

  async function savePrice() {
    const total = Number(draft.trim());
    if (!Number.isFinite(total) || total <= 0) {
      toast.error("أدخل مبلغاً أكبر من صفر.");
      return;
    }
    if (info && total === info.totalPrice) return;
    setBusy(true);
    const r = await setOrderFinalPriceAction(orderId, total);
    setBusy(false);
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    toast.success("تم حفظ السعر النهائي.");
    if (r.data.notice) toast.message(r.data.notice);
    onPriceSaved(r.data.total);
    const again = await loadOrderAutomationAction(orderId);
    if (again.ok) setInfo(again.data);
  }

  async function confirmPayment() {
    if (!account) {
      toast.error("اختر الحساب الذي وصله المبلغ.");
      return;
    }
    setBusy(true);
    const r = await confirmWalletPaymentAction(orderId, account);
    setBusy(false);
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    toast.success("تم تأكيد الدفع وتسجيله في الخزينة.");
    const again = await loadOrderAutomationAction(orderId);
    if (again.ok) setInfo(again.data);
  }

  async function changeLanguage(value: string) {
    if (!info || value === info.customerLanguage) return;
    setBusy(true);
    const r = await setOrderCustomerLanguageAction(orderId, value);
    setBusy(false);
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    toast.success(`لغة الزبون: ${LANGUAGE_LABEL[r.data.language]}`);
    setInfo({ ...info, customerLanguage: r.data.language });
    onLanguageChanged?.(r.data.language);
  }

  async function postpone() {
    if (!when) {
      toast.error("اختر التاريخ والوقت.");
      return;
    }
    setBusy(true);
    const r = await postponeOrderAction(orderId, when);
    setBusy(false);
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    toast.success("تم التأجيل، سيصلك تنبيه في موعده.");
    setWhen(tomorrowPicker(9));
    const again = await loadOrderAutomationAction(orderId);
    if (again.ok) setInfo(again.data);
  }

  const inputClass =
    "admin-input max-w-[10rem] !min-h-[40px] tabular-nums disabled:opacity-60";
  const buttonClass =
    "min-h-[40px] shrink-0 rounded-xl border border-[var(--accent)] bg-brand px-3 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60";

  return (
    <div className="space-y-3">
      {info.shortCode ? <p className="text-sm font-semibold">رمز الطلب: #{info.shortCode}</p> : null}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-muted">لغة الزبون</span>
        <CustomerLanguageBadge language={info.customerLanguage} />
        {mayEdit ? (
          <select
            aria-label="تغيير لغة الزبون"
            value={info.customerLanguage}
            disabled={busy}
            onChange={(e) => void changeLanguage(e.target.value)}
            className="min-h-[36px] rounded-xl border border-line bg-canvas px-2 py-1 text-xs"
          >
            {DELIVERY_LANGUAGES.map((l) => (
              <option key={l} value={l}>
                {LANGUAGE_LABEL[l]}
              </option>
            ))}
          </select>
        ) : null}
        <span className="basis-full text-xs text-muted">يُعرض الطلب فقط على المندوبين الذين يتحدثون هذه اللغة.</span>
      </div>
      <div>
        <label className="text-[11px] font-semibold uppercase tracking-wide text-muted">السعر النهائي (المجموع)</label>
        <div className="mt-2 flex items-center gap-2">
          <input
            type="number"
            min={0}
            step="1"
            inputMode="decimal"
            dir="ltr"
            disabled={busy}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void savePrice();
              }
            }}
            className={inputClass}
          />
          <button type="button" disabled={busy} onClick={() => void savePrice()} className={buttonClass}>
            حفظ
          </button>
        </div>
        {info.stationFee ? <p className="mt-1 text-xs text-muted">رسوم المحطة {info.stationFee} علينا (داخل البلاد): ضمن تكلفة التوصيل، لا يدفعها الزبون.</p> : null}
        {info.priceChanges.length ? (
          <ul className="mt-2 space-y-0.5 text-xs text-muted">
            {info.priceChanges.map((c, i) => (
              <li key={i}>
                {c.old_total} ← {c.new_total} · {SOURCE_LABEL[c.source] ?? c.source} · {c.created_at.slice(0, 16).replace("T", " ")}
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {info.paymentState ? (
        <div className="border-t border-line pt-3">
          <label className="text-[11px] font-semibold uppercase tracking-wide text-muted">الدفع بالمحفظة (طلب داخل)</label>
          {info.paymentState === "paid" ? (
            <p className="mt-1 text-sm">✅ مدفوع{info.paymentAccountName ? ` — ${info.paymentAccountName}` : ""}</p>
          ) : (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span className="text-sm">⏳ بانتظار الدفع</span>
              <select
                value={account}
                onChange={(e) => setAccount(e.target.value)}
                disabled={busy}
                className="admin-input !w-auto !min-h-[40px]"
              >
                <option value="">الحساب…</option>
                {info.accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
              <button type="button" disabled={busy} onClick={() => void confirmPayment()} className={buttonClass}>
                تأكيد الدفع
              </button>
            </div>
          )}
        </div>
      ) : null}

      {info.confirmState || info.deliveryState || info.automationAlert ? (
        <div className="border-t border-line pt-3 text-sm">
          <label className="text-[11px] font-semibold uppercase tracking-wide text-muted">الأتمتة</label>
          {info.confirmState ? <p className="mt-1">التأكيد: {CONFIRM_STATE_LABEL[info.confirmState] ?? info.confirmState}</p> : null}
          {info.deliveryState ? (
            <p className="mt-1">
              التوصيل: {DELIVERY_STATE_LABEL[info.deliveryState] ?? info.deliveryState}
              {info.agentName ? ` — ${info.agentName}` : ""}
              {info.postponedUntil && info.deliveryState === "postponed" ? ` (حتى ${info.postponedUntil.slice(0, 16).replace("T", " ")})` : ""}
              {info.cancelReason ? ` (${CANCEL_REASON_LABEL[info.cancelReason] ?? info.cancelReason})` : ""}
            </p>
          ) : null}
          {info.automationAlert ? <p className="mt-1 text-danger">⚠️ {info.automationAlert}</p> : null}
        </div>
      ) : null}

      {canResendToAgents(info.status, info.deliveryState) ? (
        <div className="border-t border-line pt-3">
          <label className="text-[11px] font-semibold uppercase tracking-wide text-muted">المندوبون</label>
          <div className="mt-2">
            <ResendToAgentsButton
              orderId={orderId}
              agentId={info.agentId}
              agentName={info.agentName}
              language={info.customerLanguage}
              onResent={() => {
                void loadOrderAutomationAction(orderId).then((again) => {
                  if (again.ok) setInfo(again.data);
                });
                onResent?.();
              }}
            />
          </div>
        </div>
      ) : null}

      {info.status === "cancelled" && (info.cancelSource || info.cancelNote || info.cancelReason) ? (
        <div className="border-t border-line pt-3 text-sm">
          <label className="text-[11px] font-semibold uppercase tracking-wide text-muted">الإلغاء</label>
          {info.cancelSource ? <p className="mt-1">ألغاه: {CANCEL_SOURCE_LABEL[info.cancelSource] ?? info.cancelSource}</p> : null}
          {info.cancelReason ? <p className="mt-1">السبب: {CANCEL_REASON_LABEL[info.cancelReason] ?? info.cancelReason}</p> : null}
          <p className="mt-1">الملاحظة: {info.cancelNote ?? <span className="text-danger">بلا ملاحظة</span>}</p>
        </div>
      ) : null}

      <OrderPostponePanel
        orderId={orderId}
        status={info.status}
        mayEdit={mayEdit}
        onStatusChanged={(status) => {
          setInfo({ ...info, status });
          onStatusChanged?.(status);
        }}
      />

      {OPEN_STATUSES.includes(info.status) ? (
        <div className="border-t border-line pt-3">
          <label className="text-[11px] font-semibold uppercase tracking-wide text-muted">تأجيل الطلب</label>
          {info.postponedUntil ? (
            <p className="mt-1 text-xs text-muted">مؤجل حالياً إلى {info.postponedUntil.slice(0, 16).replace("T", " ")}</p>
          ) : null}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input
              type="datetime-local"
              dir="ltr"
              value={when}
              disabled={busy}
              onChange={(e) => setWhen(e.target.value)}
              className="admin-input !min-h-[40px]"
            />
            <button type="button" disabled={busy} onClick={() => void postpone()} className={buttonClass}>
              تأجيل
            </button>
          </div>
          <p className="mt-1 text-xs text-muted">بتوقيت نواكشوط (مقترح: غدًا 09:00 إن لم يحدد الزبون موعدًا). يصلك والمندوبَ تنبيه «حان موعد الطلب المؤجل» مرة واحدة في موعده، ولا يُرسل للزبون شيء.</p>
        </div>
      ) : null}
    </div>
  );
}
