"use client";

import { memo } from "react";
import { adminAr as a } from "@/locales/admin-ar";
import { avatarHue, avatarInitials, modeState, type WaConversationRow } from "@/lib/whatsapp-inbox/view";
import { AlertIcon, BotIcon, CheckIcon, ClockIcon, DoubleCheckIcon, StaffIcon } from "@/components/admin/AdminIcons";

const t = a.whatsappChat;

/** Round avatar with the initials, in a colour fixed by the number. */
export const Avatar = memo(function Avatar({
  name,
  waId,
  seed,
  size = 48,
}: {
  name: string | null | undefined;
  waId: string | null | undefined;
  seed?: string | null;
  size?: number;
}) {
  const hue = avatarHue(seed ?? waId ?? name ?? "");
  return (
    <span
      aria-hidden
      className="flex shrink-0 select-none items-center justify-center rounded-full font-semibold text-white"
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.36),
        background: `hsl(${hue} 45% 42%)`,
      }}
    >
      {avatarInitials(name, waId)}
    </span>
  );
});

export type TickState = "sending" | "sent" | "delivered" | "read" | "failed" | null;

/** Our own send state ("sending" / "failed") or the WhatsApp status column. */
export function tickState(status: string | null | undefined, local?: "sending" | "failed" | null): TickState {
  if (local) return local;
  switch (status) {
    case "read":
      return "read";
    case "delivered":
      return "delivered";
    case "failed":
      return "failed";
    case "sent":
    case "accepted":
      return "sent";
    default:
      return status ? "sent" : null;
  }
}

/** WhatsApp ticks: clock, one tick, two grey ticks, two green ticks, red mark. */
export function StatusTicks({ state, size = 16 }: { state: TickState; size?: number }) {
  if (!state) return null;
  if (state === "sending") return <ClockIcon size={size - 3} aria-label={t.sending} role="img" className="text-[var(--bubble-meta)]" />;
  if (state === "failed") return <AlertIcon size={size - 2} aria-label={t.statusFailed} role="img" className="text-[var(--danger)]" />;
  if (state === "sent") return <CheckIcon size={size} aria-label={t.statusSent} role="img" className="text-[var(--bubble-meta)]" />;
  return (
    <DoubleCheckIcon
      size={size}
      role="img"
      aria-label={state === "read" ? t.statusRead : t.statusDelivered}
      className={state === "read" ? "text-[var(--chat-tick-read)]" : "text-[var(--bubble-meta)]"}
    />
  );
}

/** Small bot / staff chip, same logic as ModeBadge (a takeover whose end passed counts as bot). */
export function ModeChip({ row, nowMs }: { row: Pick<WaConversationRow, "mode" | "human_until">; nowMs: number }) {
  const state = modeState(row, nowMs);
  const bot = state.kind === "bot";
  return (
    <span
      className={`inline-flex items-center gap-0.5 rounded-full px-1.5 py-px text-[10px] font-semibold ${
        bot ? "bg-[var(--hue-sky-bg)] text-[var(--hue-sky-fg)]" : "bg-[var(--hue-violet-bg)] text-[var(--hue-violet-fg)]"
      }`}
      title={bot ? a.whatsappInbox.modeBot : state.kind === "human_stopped" ? a.whatsappInbox.modeHumanStopped : a.whatsappInbox.filters.human}
    >
      {bot ? <BotIcon size={11} /> : <StaffIcon size={11} />}
      {bot ? a.whatsappInbox.modeBot : a.whatsappInbox.filters.human}
    </span>
  );
}
