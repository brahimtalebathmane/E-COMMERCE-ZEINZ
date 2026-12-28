"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { useAdminAccess } from "@/components/admin/AdminPermissionsContext";
import { canEditOrderDetails } from "@/lib/auth/permissions";
import { agentSpeaks, canResendToAgents, LANGUAGE_LABEL, type DeliveryLanguage } from "@/lib/automation/logic";
import { dispatchAvailabilityAction, resendToAgentsAction, type DispatchAvailability } from "./automation-actions";

export { canResendToAgents };

// One availability read shared by every button on the page (refreshed every 30 s while shown).
const TTL_MS = 30_000;
let snapshot: DispatchAvailability | null = null;
let fetchedAt = 0;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function refresh(force = false): void {
  if (inflight || (!force && snapshot && Date.now() - fetchedAt < TTL_MS)) return;
  inflight = dispatchAvailabilityAction()
    .then((r) => {
      if (r.ok) snapshot = r.data;
      fetchedAt = Date.now();
    })
    .catch(() => {
      fetchedAt = Date.now();
    })
    .finally(() => {
      inflight = null;
      for (const l of listeners) l();
    });
}

let timer: ReturnType<typeof setInterval> | null = null;

function subscribe(l: () => void) {
  listeners.add(l);
  refresh();
  // Hidden tab: no reads (the next visible tick refreshes).
  timer ??= setInterval(() => {
    if (!document.hidden) refresh();
  }, TTL_MS);
  return () => {
    listeners.delete(l);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

function useAvailability(): DispatchAvailability | null {
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => null,
  );
}

/**
 * «إعادة الإرسال للمندوبين»: offers the order again to every available agent.
 * When an agent holds it, the staff member confirms first; the order is then
 * withdrawn from him (he is told on WhatsApp).
 */
export function ResendToAgentsButton({
  orderId,
  agentId,
  agentName,
  language = "ar",
  onResent,
  compact = false,
}: {
  orderId: string;
  agentId: string | null;
  agentName: string | null;
  /** 109: the order's customer_language (only agents who speak it count). */
  language?: DeliveryLanguage;
  onResent?: () => void;
  compact?: boolean;
}) {
  const access = useAdminAccess();
  const availability = useAvailability();
  const [busy, setBusy] = useState(false);
  const [cooldown, setCooldown] = useState(false);

  useEffect(() => {
    if (!cooldown) return;
    const t = setTimeout(() => setCooldown(false), 60_000);
    return () => clearTimeout(t);
  }, [cooldown]);

  const { speaking: count, others } = availability
    ? resendCounts(availability.agents, agentId, language)
    : { speaking: null, others: 0 };
  const off = availability !== null && !availability.enabled;
  const none = availability !== null && (off || count === 0);
  const disabled = busy || cooldown || availability === null || none;
  // Nobody speaks the order's language but other agents are available: a second, explicit choice.
  const canOverride = !off && count === 0 && others > 0 && !busy && !cooldown;

  async function resend(ignoreLanguage: boolean) {
    if (ignoreLanguage ? !canOverride : disabled) return;
    if (ignoreLanguage) {
      const msg = `لا يوجد مندوب متاح يتحدث ${LANGUAGE_LABEL[language]}. سيُرسل الطلب إلى ${others} مندوبين لا يتحدثونها${agentId ? ` وسيُسحب من ${agentName ?? "المندوب"}` : ""}. متابعة؟`;
      if (!window.confirm(msg)) return;
    } else if (agentId && !window.confirm(`سيُسحب الطلب من ${agentName ?? "المندوب"} ويُعرض على الجميع. متابعة؟`)) return;
    setBusy(true);
    const r = await resendToAgentsAction(orderId, agentId, ignoreLanguage);
    setBusy(false);
    refresh(true);
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    setCooldown(true);
    toast.success(`أُرسل إلى ${r.data.sent} مندوبين`);
    onResent?.();
  }

  if (!canEditOrderDetails(access)) return null;

  const label = none
    ? off
      ? "توزيع المندوبين متوقف"
      : others > 0
        ? `لا يوجد مندوب متاح يتحدث ${LANGUAGE_LABEL[language]}`
        : "لا يوجد مندوب متاح الآن"
    : busy
      ? "جارٍ الإرسال…"
      : "إعادة الإرسال للمندوبين";

  return (
    <span className="inline-flex flex-wrap items-center gap-2" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => void resend(false)}
        title={cooldown ? "يمكن إعادة الإرسال بعد دقيقة" : undefined}
        className={`${compact ? "min-h-[36px] bg-fill px-3 py-1.5 text-[13px] text-brand hover:bg-fill-strong" : "min-h-[44px] bg-brand px-4 py-2 text-[14px] text-on-brand hover:brightness-110"} inline-flex touch-manipulation items-center gap-1.5 rounded-xl font-semibold transition disabled:cursor-not-allowed disabled:bg-fill disabled:text-muted`}
      >
        🛵 {label}
      </button>
      {!none && count !== null ? (
        <span className="text-[12px] text-muted">
          {count} متاح الآن يتحدث {LANGUAGE_LABEL[language]}
        </span>
      ) : null}
      {canOverride ? (
        <button
          type="button"
          onClick={() => void resend(true)}
          className={`${compact ? "min-h-[36px] px-3 py-1.5 text-[13px]" : "min-h-[44px] px-4 py-2 text-[14px]"} rounded-xl bg-[var(--hue-red-bg)] font-semibold text-danger transition hover:brightness-110`}
        >
          إرسال لكل المندوبين رغم اللغة ({others})
        </button>
      ) : null}
    </span>
  );
}

/** 109: agents speaking the order's language, and the other available ones (the holder excluded). */
export function resendCounts(
  agents: Array<{ id: string; languages: readonly string[] }>,
  holderId: string | null,
  language: DeliveryLanguage,
): { speaking: number; others: number } {
  const list = agents.filter((a) => a.id !== holderId);
  const speaking = list.filter((a) => agentSpeaks({ delivery_languages: [...a.languages] }, language)).length;
  return { speaking, others: list.length - speaking };
}
