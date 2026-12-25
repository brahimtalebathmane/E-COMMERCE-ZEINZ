"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { AdminButton, AdminCard, AdminInput, AdminSelect, AdminTextarea } from "@/components/admin/ui";
import type { BotSettingsRow } from "@/lib/whatsapp/bot-admin";
import { saveBotSettingsAction, setBotEnabledAction } from "./actions";

function formatWhitelist(numbers: string[]): string {
  return numbers.map((n) => `+${n}`).join("\n");
}

export function BotSettingsForm({ settings }: { settings: BotSettingsRow }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [form, setForm] = useState({
    enabled: settings.enabled,
    whitelistMode: settings.whitelist_mode,
    whitelist: formatWhitelist(settings.whitelist_numbers),
    model: settings.model as string,
    effort: settings.effort as string,
    humanTakeoverHours: settings.human_takeover_hours,
    debounceSeconds: settings.debounce_seconds,
    maxHistoryMessages: settings.max_history_messages,
    handoffAr: settings.handoff_message_ar,
    handoffFr: settings.handoff_message_fr,
    fallbackAr: settings.fallback_message_ar,
    fallbackFr: settings.fallback_message_fr,
    voiceAr: settings.voice_note_message_ar,
    voiceFr: settings.voice_note_message_fr,
    nightAr: settings.handoff_message_night_ar ?? "",
    nightFr: settings.handoff_message_night_fr ?? "",
    followupsEnabled: settings.followups_enabled === true,
  });
  // Migration 089 adds the night texts and the follow-up switch; before it, the form leaves them out.
  const has089 = settings.handoff_message_night_ar !== undefined;
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => setForm((f) => ({ ...f, [key]: value }));

  const save = () =>
    start(async () => {
      const { nightAr, nightFr, followupsEnabled, ...rest } = form;
      const r = await saveBotSettingsAction(has089 ? { ...rest, nightAr, nightFr, followupsEnabled } : rest);
      setMessage(r.ok ? { ok: true, text: "تم الحفظ." } : { ok: false, text: r.error });
      if (r.ok) router.refresh();
    });

  const toggle = () =>
    start(async () => {
      const next = !settings.enabled;
      if (!next && !window.confirm("إيقاف البوت؟ لن يرد على أي عميل حتى تشغيله من جديد.")) return;
      const r = await setBotEnabledAction(next);
      setMessage(r.ok ? { ok: true, text: next ? "البوت يعمل." : "البوت متوقف." } : { ok: false, text: r.error });
      if (r.ok) {
        set("enabled", next);
        router.refresh();
      }
    });

  return (
    <AdminCard
      title="الإعدادات"
      action={
        <AdminButton variant={settings.enabled ? "danger" : "primary"} onClick={toggle} disabled={pending}>
          {settings.enabled ? "إيقاف البوت فوراً" : "تشغيل البوت"}
        </AdminButton>
      }
    >
      <div className="space-y-5">
        <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl bg-fill px-3.5 py-3 text-sm">
          <span className="min-w-0">
            <span className="font-semibold">وضع التجربة: الرد على الأرقام المسموح بها فقط</span>
            <span className="block text-muted">أوقفه للرد على كل العملاء (الإطلاق).</span>
          </span>
          <input type="checkbox" role="switch" className="admin-switch mt-0.5" checked={form.whitelistMode} onChange={(e) => set("whitelistMode", e.target.checked)} />
        </label>
        <AdminTextarea
          label="الأرقام المسموح بها (رقم في كل سطر)"
          hint="مثال: +222 36 12 34 56 أو 36123456"
          dir="ltr"
          value={form.whitelist}
          onChange={(e) => set("whitelist", e.target.value)}
        />

        <div className="grid gap-4 sm:grid-cols-2">
          <AdminSelect label="النموذج" value={form.model} onChange={(e) => set("model", e.target.value)}>
            <option value="claude-haiku-5-5">Claude Haiku 5.5 (الأرخص)</option>
            <option value="claude-sonnet-5-5">Claude Sonnet 5.5 (أذكى، أغلى بنحو 20 مرة)</option>
          </AdminSelect>
          <AdminSelect label="مستوى التفكير" value={form.effort} onChange={(e) => set("effort", e.target.value)}>
            <option value="low">منخفض (موصى به)</option>
            <option value="medium">متوسط</option>
            <option value="high">مرتفع</option>
          </AdminSelect>
          <AdminInput
            label="مدة توقف البوت بعد رد موظف (ساعات)"
            type="number"
            min={0}
            max={168}
            value={form.humanTakeoverHours}
            onChange={(e) => set("humanTakeoverHours", Number(e.target.value))}
          />
          <AdminInput
            label="انتظار رسائل العميل المتتالية (ثوانٍ)"
            type="number"
            min={0}
            max={60}
            value={form.debounceSeconds}
            onChange={(e) => set("debounceSeconds", Number(e.target.value))}
          />
          <AdminInput
            label="عدد الرسائل التي يقرؤها البوت من المحادثة"
            type="number"
            min={4}
            max={60}
            value={form.maxHistoryMessages}
            onChange={(e) => set("maxHistoryMessages", Number(e.target.value))}
          />
        </div>

        <details className="group rounded-xl bg-fill px-3.5 py-3">
          <summary className="flex cursor-pointer list-none items-center justify-between text-sm font-semibold">
            رسائل البوت الجاهزة (التحويل، الخطأ، الصوت، الليل)
            <span aria-hidden className="text-muted transition group-open:rotate-180">⌄</span>
          </summary>
        <div className="mt-3 grid gap-4 sm:grid-cols-2">
          <AdminTextarea label="رسالة التحويل إلى موظف (عربي)" value={form.handoffAr} onChange={(e) => set("handoffAr", e.target.value)} />
          <AdminTextarea label="Message de transfert (français)" dir="ltr" value={form.handoffFr} onChange={(e) => set("handoffFr", e.target.value)} />
          <AdminTextarea label="رسالة الخطأ (عربي)" value={form.fallbackAr} onChange={(e) => set("fallbackAr", e.target.value)} />
          <AdminTextarea label="Message d'erreur (français)" dir="ltr" value={form.fallbackFr} onChange={(e) => set("fallbackFr", e.target.value)} />
          <AdminTextarea label="رد الرسالة الصوتية (عربي)" value={form.voiceAr} onChange={(e) => set("voiceAr", e.target.value)} />
          <AdminTextarea label="Réponse au message vocal (français)" dir="ltr" value={form.voiceFr} onChange={(e) => set("voiceFr", e.target.value)} />
          {has089 ? (
            <>
              <AdminTextarea label="رسالة التحويل ليلاً، 22:00–08:00 (عربي)" value={form.nightAr} onChange={(e) => set("nightAr", e.target.value)} />
              <AdminTextarea label="Message de transfert la nuit, 22:00–08:00 (français)" dir="ltr" value={form.nightFr} onChange={(e) => set("nightFr", e.target.value)} />
            </>
          ) : null}
        </div>
        </details>

        {has089 ? (
          <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl bg-fill px-3.5 py-3 text-sm">
            <span className="min-w-0">
              المتابعة التلقائية: تذكير من سكت بعد ردنا (حتى تذكيرين في كل مرحلة، من 08:00 إلى 22:00، داخل نافذة واتساب 24 ساعة)
            </span>
            <input type="checkbox" role="switch" className="admin-switch mt-0.5" checked={form.followupsEnabled} onChange={(e) => set("followupsEnabled", e.target.checked)} />
          </label>
        ) : null}

        <div className="admin-sticky-actions flex flex-wrap items-center gap-3">
          <AdminButton onClick={save} disabled={pending}>
            {pending ? "جارٍ الحفظ…" : "حفظ الإعدادات"}
          </AdminButton>
          {message ? (
            <span className={`text-sm ${message.ok ? "text-muted" : "text-danger"}`}>{message.text}</span>
          ) : null}
        </div>
      </div>
    </AdminCard>
  );
}
