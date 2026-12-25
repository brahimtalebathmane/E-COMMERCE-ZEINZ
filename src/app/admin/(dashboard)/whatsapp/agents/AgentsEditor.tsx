"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { AdminBadge, AdminButton, AdminCard } from "@/components/admin/ui";
import type { AgentRow } from "@/lib/automation/agents";
import { agentLanguages, DELIVERY_LANGUAGES, LANGUAGE_LABEL, type DeliveryLanguage } from "@/lib/automation/logic";
import type { AgentCancelStats } from "@/lib/automation/cancel-rate";
import Link from "next/link";
import { createAgentPortalLinkAction, setAgentAvailableAction, updateAgentAction } from "./actions";
import { AgentCancelRate } from "./AgentCancelRate";

function AgentCard({ agent, stats }: { agent: AgentRow; stats: AgentCancelStats | null | undefined }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [phone, setPhone] = useState(agent.whatsapp_phone ? `+${agent.whatsapp_phone}` : "");
  const [fee, setFee] = useState(agent.default_delivery_fee === null ? "" : String(agent.default_delivery_fee));
  const [dispatch, setDispatch] = useState(agent.dispatch_enabled);
  const [languages, setLanguages] = useState<DeliveryLanguage[]>(agentLanguages(agent));
  const [portalUrl, setPortalUrl] = useState<string | null>(null);
  // At least one language stays checked: the last one cannot be unticked.
  const toggleLanguage = (l: DeliveryLanguage, on: boolean) =>
    setLanguages((cur) => {
      const next = on ? DELIVERY_LANGUAGES.filter((x) => x === l || cur.includes(x)) : cur.filter((x) => x !== l);
      return next.length ? next : cur;
    });

  const save = () =>
    start(async () => {
      const r = await updateAgentAction(agent.id, { whatsappPhone: phone, defaultDeliveryFee: fee, dispatchEnabled: dispatch, languages });
      if (r.ok) {
        toast.success("تم الحفظ.");
        router.refresh();
      } else toast.error(r.error);
    });
  const toggle = () =>
    start(async () => {
      const r = await setAgentAvailableAction(agent.id, !agent.is_available);
      if (r.ok) router.refresh();
      else toast.error(r.error);
    });

  const portal = () =>
    start(async () => {
      const r = await createAgentPortalLinkAction(agent.id);
      if (!r.ok) {
        toast.error(r.error);
        return;
      }
      setPortalUrl(r.url);
      try {
        await navigator.clipboard.writeText(r.url);
        toast.success("تم نسخ رابط البوابة. أرسله للمندوب بنفسك؛ الرابط القديم لم يعد يعمل.");
      } catch {
        toast.success("تم إنشاء رابط البوابة.");
      }
    });

  const input = "min-h-[40px] w-full rounded-xl border border-[var(--accent-muted)] bg-canvas px-3 py-2 text-sm";
  return (
    <AdminCard>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="font-semibold">{agent.name}</span>
        {!agent.is_active ? <AdminBadge hue="slate">مؤرشف</AdminBadge> : null}
        {agent.is_default_delivery_agent ? <AdminBadge hue="violet">الافتراضي</AdminBadge> : null}
        <AdminBadge hue={agent.is_available ? "emerald" : "slate"}>
          {agent.is_available ? `متاح منذ ${agent.available_since?.slice(11, 16) ?? ""}` : "غير متاح"}
        </AdminBadge>
        {agentLanguages(agent).map((l) => (
          <AdminBadge key={l} hue={l === "fr" ? "sky" : "slate"}>
            {LANGUAGE_LABEL[l]}
          </AdminBadge>
        ))}
      </div>
      {stats === undefined ? null : <AgentCancelRate stats={stats} />}
      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        <label className="block space-y-1 text-xs font-semibold">
          رقم واتساب
          <input dir="ltr" className={input} value={phone} placeholder="+222…" onChange={(e) => setPhone(e.target.value)} disabled={pending} />
        </label>
        <label className="block space-y-1 text-xs font-semibold">
          سعر التوصيل الافتراضي (أوقية)
          <input dir="ltr" inputMode="decimal" className={input} value={fee} onChange={(e) => setFee(e.target.value)} disabled={pending} />
        </label>
        <label className="flex items-center gap-2 pt-5 text-sm">
          <input type="checkbox" className="h-5 w-5" checked={dispatch} onChange={(e) => setDispatch(e.target.checked)} disabled={pending} />
          يستلم الطلبات على واتساب
        </label>
      </div>
      <fieldset className="mt-3 flex flex-wrap items-center gap-4 text-sm">
        <legend className="mb-1 text-xs font-semibold">لغات التوصيل (تصله فقط طلبات الزبائن بهذه اللغات)</legend>
        {DELIVERY_LANGUAGES.map((l) => (
          <label key={l} className="flex items-center gap-2">
            <input
              type="checkbox"
              className="h-5 w-5"
              checked={languages.includes(l)}
              disabled={pending || (languages.length === 1 && languages[0] === l)}
              onChange={(e) => toggleLanguage(l, e.target.checked)}
            />
            <span lang={l}>{LANGUAGE_LABEL[l]}</span>
          </label>
        ))}
      </fieldset>
      <div className="mt-3 flex flex-wrap gap-2">
        <AdminButton onClick={save} disabled={pending}>
          حفظ
        </AdminButton>
        <AdminButton variant="ghost" onClick={toggle} disabled={pending}>
          {agent.is_available ? "اجعله غير متاح" : "اجعله متاحاً اليوم"}
        </AdminButton>
        <AdminButton variant="ghost" onClick={portal} disabled={pending}>
          رابط بوابة المندوب
        </AdminButton>
        <Link href={`/admin/treasury/agents/${agent.id}`} className="inline-flex min-h-[40px] items-center rounded-xl px-3 text-sm font-semibold text-brand">
          حسابه في الخزينة
        </Link>
      </div>
      {portalUrl ? (
        <input dir="ltr" readOnly className={`${input} mt-2 text-xs`} value={portalUrl} onFocus={(e) => e.currentTarget.select()} aria-label="رابط بوابة المندوب" />
      ) : null}
    </AdminCard>
  );
}

export function AgentsEditor({ agents, stats }: { agents: AgentRow[]; stats: Record<string, AgentCancelStats> | null }) {
  if (!agents.length) {
    return (
      <AdminCard>
        <p className="text-sm text-muted">لا يوجد مندوب. أضف المندوبين من الخزينة (الأطراف) أولاً.</p>
      </AdminCard>
    );
  }
  return (
    <div className="space-y-3">
      {agents.map((a) => (
        <AgentCard key={a.id} agent={a} stats={stats ? (stats[a.id] ?? null) : undefined} />
      ))}
    </div>
  );
}
