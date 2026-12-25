"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { AdminBadge, AdminButton, AdminCard, AdminInput } from "@/components/admin/ui";
import { AUTOMATION_SWITCHES, REPORT_THRESHOLDS, type AutomationSettingsRow, type AutomationSwitch } from "@/lib/automation/settings";
import { NOTIFY_KINDS, notifyOn } from "@/lib/automation/logic";
import { saveAutomationSettingsAction } from "./actions";

const TEMPLATE_STATUS: Record<string, string> = { APPROVED: "معتمد ✅", PENDING: "قيد المراجعة", REJECTED: "مرفوض", PAUSED: "موقوف مؤقتاً", DISABLED: "معطّل" };

export function AutomationSettingsForm({ settings, whitelist }: { settings: AutomationSettingsRow; whitelist: string[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [switches, setSwitches] = useState<Record<AutomationSwitch, boolean>>(
    Object.fromEntries(AUTOMATION_SWITCHES.filter((s) => s.key in settings).map((s) => [s.key, settings[s.key] === true])) as Record<AutomationSwitch, boolean>,
  );
  const [testMode, setTestMode] = useState(settings.test_mode);
  const [nums, setNums] = useState({
    confirm_reminder_1_minutes: String(settings.confirm_reminder_1_minutes),
    confirm_reminder_2_minutes: String(settings.confirm_reminder_2_minutes),
    confirm_call_list_minutes: String(settings.confirm_call_list_minutes),
    interior_station_fee: String(settings.interior_station_fee),
    dispatch_timeout_minutes: String(settings.dispatch_timeout_minutes),
    upsell_delay_minutes: String(settings.upsell_delay_minutes ?? 5),
    invoice_delay_minutes: String(settings.invoice_delay_minutes ?? 10),
    invoice_interior_delay_minutes: String(settings.invoice_interior_delay_minutes ?? 1440),
    max_open_orders_per_agent: settings.max_open_orders_per_agent == null ? "" : String(settings.max_open_orders_per_agent),
    daily_report_hour: String(settings.daily_report_hour),
    owner_report_phone: settings.owner_report_phone ?? "",
  });

  // 105: absent before the migration — then these two sections are hidden (nothing to save into).
  const has105 = settings.notify_kinds !== undefined && settings.report_thresholds !== undefined;
  const [kinds, setKinds] = useState<Record<string, boolean>>(
    Object.fromEntries(NOTIFY_KINDS.map((k) => [k.kind, notifyOn(settings.notify_kinds ?? {}, k.kind)])),
  );
  const [thresholds, setThresholds] = useState<Record<string, string>>(
    Object.fromEntries(REPORT_THRESHOLDS.map((t) => [t.key, String(settings.report_thresholds?.[t.key] ?? t.def)])),
  );

  const save = () =>
    start(async () => {
      const r = await saveAutomationSettingsAction({
        ...switches,
        test_mode: testMode,
        confirm_reminder_1_minutes: Number(nums.confirm_reminder_1_minutes),
        confirm_reminder_2_minutes: Number(nums.confirm_reminder_2_minutes),
        confirm_call_list_minutes: Number(nums.confirm_call_list_minutes),
        interior_station_fee: Number(nums.interior_station_fee),
        dispatch_timeout_minutes: Number(nums.dispatch_timeout_minutes),
        // 117: absent before the migration — not sent then (nothing to save into).
        ...(settings.upsell_delay_minutes !== undefined ? { upsell_delay_minutes: Number(nums.upsell_delay_minutes) } : {}),
        // 118: the same.
        ...(settings.invoice_delay_minutes !== undefined
          ? {
              invoice_delay_minutes: Number(nums.invoice_delay_minutes),
              invoice_interior_delay_minutes: Number(nums.invoice_interior_delay_minutes),
            }
          : {}),
        max_open_orders_per_agent: nums.max_open_orders_per_agent.trim() || null,
        daily_report_hour: Number(nums.daily_report_hour),
        owner_report_phone: nums.owner_report_phone,
        ...(has105 ? { notify_kinds: kinds, report_thresholds: thresholds } : {}),
      });
      setMessage(r.ok ? { ok: true, text: "تم الحفظ." } : { ok: false, text: r.error });
      if (r.ok) router.refresh();
    });

  const num = (key: keyof typeof nums, label: string, hint?: string) => (
    <AdminInput
      label={label}
      hint={hint}
      inputMode="numeric"
      value={nums[key]}
      onChange={(e) => setNums((n) => ({ ...n, [key]: e.target.value }))}
    />
  );

  return (
    <div className="space-y-4">
      <AdminCard>
        <label className="flex cursor-pointer items-start justify-between gap-4">
          <span className="min-w-0">
            <span className="font-semibold">وضع الاختبار</span>{" "}
            <AdminBadge hue={testMode ? "amber" : "emerald"}>{testMode ? "مفعّل" : "متوقف"}</AdminBadge>
            <span className="mt-1 block text-sm text-muted">
              لا يُرسل أي سلوك جديد إلا لأرقام القائمة البيضاء للبوت: {whitelist.length ? whitelist.join("، ") : "لا يوجد رقم بعد"}. أوقفه فقط بعد التجربة.
            </span>
          </span>
          <input type="checkbox" role="switch" className="admin-switch mt-0.5" checked={testMode} onChange={(e) => setTestMode(e.target.checked)} />
        </label>
      </AdminCard>

      <AdminCard>
        <h2 className="mb-3 font-semibold">المفاتيح (فعّلها واحداً واحداً: A ثم D ثم E/F ثم إلغاء الزبون ثم C ثم الفيديو ثم G)</h2>
        <div className="divide-y divide-line">
          {AUTOMATION_SWITCHES.filter((s) => s.key in settings).map((s) => (
            <label key={s.key} className="flex cursor-pointer items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
              <span className="min-w-0">
                <span className="font-semibold">{s.label}</span>
                <span className="block text-sm text-muted">{s.hint}</span>
              </span>
              <input
                type="checkbox"
                role="switch"
                className="admin-switch mt-0.5"
                checked={switches[s.key]}
                onChange={(e) => setSwitches((x) => ({ ...x, [s.key]: e.target.checked }))}
              />
            </label>
          ))}
        </div>
      </AdminCard>

      <AdminCard>
        <h2 className="mb-3 font-semibold">الأرقام</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {num("confirm_reminder_1_minutes", "التذكير الأول (دقائق)")}
          {num("confirm_reminder_2_minutes", "التذكير الثاني (دقائق)")}
          {num("confirm_call_list_minutes", "قائمة الاتصال بعد (دقائق)")}
          {num("interior_station_fee", "رسوم المحطة (أوقية)")}
          {num("dispatch_timeout_minutes", "مهلة قبول المندوب (دقائق)")}
          {settings.upsell_delay_minutes !== undefined
            ? num("upsell_delay_minutes", "تأخير العرض التكميلي بعد تأكيد الطلب (دقائق)", "يُرسل العرض بعد هذه المدة من تأكيد الطلب (0 = في الدقيقة التالية). الافتراضي 5.")
            : null}
          {num("max_open_orders_per_agent", "حد الطلبات المفتوحة للمندوب", "فارغ = بلا حد (الافتراضي). رقم = حد اختياري: المندوب الذي بلغه لا تصله عروض جديدة.")}
          {num("daily_report_hour", "ساعة التقرير اليومي (0–23)")}
          {num("owner_report_phone", "رقم واتساب المالك للتقرير", "8 أرقام أو بالمفتاح الدولي")}
        </div>
      </AdminCard>

      {settings.invoice_delay_minutes !== undefined ? (
        <AdminCard>
          <h2 className="mb-1 font-semibold">الفاتورة ورسالة المتابعة</h2>
          <p className="mb-3 text-sm text-muted">
            {settings.invoice_enabled_at
              ? `تشمل فقط الطلبات المسلَّمة بعد ${settings.invoice_enabled_at.slice(0, 16).replace("T", " ")}.`
              : "لم تُفعَّل بعد. عند أول تفعيل للمفتاح أعلاه تبدأ من تلك اللحظة، ولا يصل شيء للطلبات المسلَّمة قبلها."}
            {" القالب للنافذة المغلقة: "}
            {(["ar", "fr"] as const)
              .map((l) => `${l === "ar" ? "العربي" : "الفرنسي"} ${TEMPLATE_STATUS[settings.invoice_template_status?.[l] ?? ""] ?? settings.invoice_template_status?.[l] ?? "غير مقدَّم"}`)
              .join("، ")}
            .
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            {num("invoice_delay_minutes", "الإرسال بعد التسليم في نواكشوط (دقائق)", "الافتراضي 10.")}
            {num("invoice_interior_delay_minutes", "الإرسال بعد التسليم في الداخل (دقائق)", "الافتراضي 1440 (يوم): «تم التسليم» في الداخل تعني أن الطلب في المحطة.")}
          </div>
        </AdminCard>
      ) : null}

      {has105 ? (
        <>
          <AdminCard>
            <h2 className="mb-1 font-semibold">الإشعارات</h2>
            <p className="mb-3 text-sm text-muted">كل إشعار يفتح طلبه أو محادثته. ما لم يُذكر هنا لا يُرسل.</p>
            <div className="grid gap-2 sm:grid-cols-2">
              {NOTIFY_KINDS.map((k) => (
                <label key={k.kind} className="flex min-h-[48px] cursor-pointer items-center justify-between gap-3 rounded-xl bg-fill px-3.5 py-2 text-sm">
                  <span className="min-w-0">{k.label}</span>
                  <input
                    type="checkbox"
                    role="switch"
                    className="admin-switch"
                    checked={kinds[k.kind] === true}
                    onChange={(e) => setKinds((x) => ({ ...x, [k.kind]: e.target.checked }))}
                  />
                </label>
              ))}
            </div>
          </AdminCard>

          <AdminCard>
            <h2 className="mb-3 font-semibold">حدود أخطاء الفريق في التقرير اليومي</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              {REPORT_THRESHOLDS.map((t) => (
                <AdminInput
                  key={t.key}
                  label={t.label}
                  hint={`الافتراضي ${t.def}`}
                  inputMode="numeric"
                  value={thresholds[t.key]}
                  onChange={(e) => setThresholds((x) => ({ ...x, [t.key]: e.target.value }))}
                />
              ))}
            </div>
          </AdminCard>
        </>
      ) : null}

      <div className="admin-sticky-actions flex items-center gap-3">
        <AdminButton onClick={save} disabled={pending}>
          {pending ? "جارٍ الحفظ…" : "حفظ"}
        </AdminButton>
        {message ? <span className={`text-sm ${message.ok ? "text-success" : "text-danger"}`}>{message.text}</span> : null}
      </div>
    </div>
  );
}
