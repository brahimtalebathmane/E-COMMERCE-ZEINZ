"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { useAdminAccess } from "@/components/admin/AdminPermissionsContext";
import { canEditOrderDetails } from "@/lib/auth/permissions";
import { canResendToAgents } from "@/lib/automation/logic";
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
  timer ??= setInterval(() => refresh(), TTL_MS);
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
  onResent,
  compact = false,
}: {
  orderId: string;
  agentId: string | null;
  agentName: string | null;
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

  const count = availability ? availability.agentIds.filter((id) => id !== agentId).length : null;
  const none = availability !== null && (!availability.enabled || count === 0);
  const disabled = busy || cooldown || availability === null || none;

  async function resend() {
    if (disabled) return;
    if (agentId && !window.confirm(`سيُسحب الطلب من ${agentName ?? "المندوب"} ويُعرض على الجميع. متابعة؟`)) return;
    setBusy(true);
    const r = await resendToAgentsAction(orderId, agentId);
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
    ? availability && !availability.enabled
      ? "توزيع المندوبين متوقف"
      : "لا يوجد مندوب متاح الآن"
    : busy
      ? "جارٍ الإرسال…"
      : "إعادة الإرسال للمندوبين";

  return (
    <span className="inline-flex flex-wrap items-center gap-2" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => void resend()}
        title={cooldown ? "يمكن إعادة الإرسال بعد دقيقة" : undefined}
        className={`${compact ? "min-h-[32px] px-2.5 py-1 text-[11px]" : "min-h-[40px] px-3 py-2 text-xs"} rounded-xl border border-[var(--accent)] bg-[var(--accent)] font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:border-[var(--accent-muted)] disabled:bg-[var(--fill)] disabled:text-[var(--muted)]`}
      >
        🛵 {label}
      </button>
      {!none && count !== null ? (
        <span className="text-[11px] text-[var(--muted)]">{count} متاح الآن</span>
      ) : null}
    </span>
  );
}
