"use client";

import Link from "next/link";
import { buildTelLink, buildWaMeLink } from "@/lib/whatsapp-inbox/wa-me";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { toast } from "sonner";
import { createClient } from "@/lib/supabase/client";
import { adminAr as a } from "@/locales/admin-ar";
import { AdminBadge, AdminButton, AdminCard, AdminEmptyState } from "@/components/admin/ui";
import { formatDateTimeAr } from "@/lib/format-date";
import {
  adSummary,
  formatWaPhone,
  serviceWindow,
  type ConversationAction,
  type WaConversationRow,
  type WaMessageView,
} from "@/lib/whatsapp-inbox/view";
import { updateConversationAction } from "../actions";
import { loadOlderMessagesAction } from "./message-actions";
import { ZeinaLoader } from "@/components/ZeinaLoader";
import { ModeBadge } from "../ConversationsView";

const t = a.whatsappInbox;

const BUBBLE: Record<WaMessageView["sender"], string> = {
  customer: "bg-[var(--fill)] text-[var(--foreground)]",
  staff: "bg-[var(--hue-emerald-bg)] text-[var(--foreground)]",
  bot: "bg-[var(--hue-sky-bg)] text-[var(--foreground)]",
  system: "bg-[var(--hue-slate-bg)] text-[var(--foreground)]",
};

function MediaBlock({ m }: { m: WaMessageView }) {
  if (!m.media_status) return null;
  if (m.media_status !== "stored" || !m.media_url) {
    const label =
      m.media_status === "pending" ? t.mediaPending : m.media_status === "failed" ? t.mediaFailed : t.mediaSkipped;
    return <p className="text-xs text-[var(--muted)]">[{m.type === "audio" ? t.voiceNote : m.type}] {label}</p>;
  }
  if (m.type === "image" || m.type === "sticker") {
    return (
      <a href={m.media_url} target="_blank" rel="noreferrer">
        {/* eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL, not optimisable */}
        <img src={m.media_url} alt="" className="max-h-72 max-w-full rounded-lg" />
      </a>
    );
  }
  if (m.type === "audio") return <audio controls preload="none" src={m.media_url} className="max-w-full" />;
  if (m.type === "video") return <video controls preload="none" src={m.media_url} className="max-h-72 max-w-full rounded-lg" />;
  return (
    <a href={m.media_url} target="_blank" rel="noreferrer" className="text-sm font-semibold underline">
      {t.openFile}
    </a>
  );
}

export function ConversationView({
  conversation: c,
  messages,
  truncated,
}: {
  conversation: WaConversationRow;
  messages: WaMessageView[];
  truncated: boolean;
  /** Messages read per page (shown in the "older" line). */
  limit: number;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const bottomRef = useRef<HTMLDivElement>(null);
  // Older messages read on scroll up; kept across the page refreshes that
  // bring new messages (the server sends only the newest ones).
  const [older, setOlder] = useState<WaMessageView[]>([]);
  const [hasOlder, setHasOlder] = useState(truncated);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const topRef = useRef<HTMLDivElement>(null);
  const shown = (() => {
    const ids = new Set(messages.map((m) => m.id));
    return [...older.filter((m) => !ids.has(m.id)), ...messages];
  })();
  const oldestSentAt = shown[0]?.sent_at ?? null;

  const loadOlder = async () => {
    if (loadingOlder || !hasOlder || !oldestSentAt) return;
    setLoadingOlder(true);
    try {
      const res = await loadOlderMessagesAction(c.id, oldestSentAt);
      if (res.error) {
        toast.error(t.actionFailed);
        return;
      }
      setOlder((prev) => {
        const ids = new Set(prev.map((m) => m.id));
        return [...res.messages.filter((m) => !ids.has(m.id)), ...prev];
      });
      setHasOlder(res.more);
    } catch {
      toast.error(t.actionFailed);
    } finally {
      setLoadingOlder(false);
    }
  };
  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;

  useEffect(() => {
    const el = topRef.current;
    if (!el || !hasOlder) return;
    // Wait until the first scroll to the bottom happened, then load on reaching the top.
    let armed = false;
    const arm = window.setTimeout(() => {
      armed = true;
    }, 800);
    const observer = new IntersectionObserver((entries) => {
      if (armed && entries.some((e) => e.isIntersecting)) void loadOlderRef.current();
    });
    observer.observe(el);
    return () => {
      window.clearTimeout(arm);
      observer.disconnect();
    };
  }, [hasOlder]);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length]);

  // New messages / mode changes re-render the server page (it signs media URLs).
  useEffect(() => {
    const supabase = createClient();
    let channel: RealtimeChannel | null = null;
    let timer: number | undefined;
    const refresh = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => router.refresh(), 400);
    };
    channel = supabase
      .channel(`admin-wa-conversation-${c.id}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "wa_messages", filter: `conversation_id=eq.${c.id}` }, refresh)
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "wa_conversations", filter: `id=eq.${c.id}` }, refresh)
      .subscribe();
    return () => {
      window.clearTimeout(timer);
      channel?.unsubscribe();
    };
  }, [c.id, router]);

  const run = (action: ConversationAction) =>
    startTransition(async () => {
      const res = await updateConversationAction(c.id, action);
      if (res.ok) {
        toast.success(t.actionDone);
        router.refresh();
      } else {
        toast.error(res.error || t.actionFailed);
      }
    });

  const phone = formatWaPhone(c.wa_id);
  const waMeHref = buildWaMeLink(c);
  const telHref = buildTelLink(c);
  const win = serviceWindow(c, nowMs);
  const ad = adSummary(c.ad_source);

  return (
    <div className="space-y-4">
      <Link href="/admin/whatsapp" className="text-sm font-semibold text-[var(--accent)]">
        → {t.back}
      </Link>

      <AdminCard>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-2">
            <h1 className="admin-page-title truncate">{c.customer_name ?? phone ?? t.unknownCustomer}</h1>
            <div className="flex flex-wrap items-center gap-2 text-sm text-[var(--muted)]">
              {phone ? <span dir="ltr">{phone}</span> : <span>{t.noPhone}</span>}
              <ModeBadge row={c} nowMs={nowMs} />
              {c.needs_attention ? <AdminBadge hue="amber" size="sm">{t.needsAttention}</AdminBadge> : null}
            </div>
            {c.needs_attention && c.attention_reason ? (
              <p className="text-sm text-[var(--foreground)]">{t.attentionReason.replace("{reason}", c.attention_reason)}</p>
            ) : null}
            <p className="text-xs text-[var(--muted)]">
              {win.open
                ? t.windowOpen.replace("{time}", formatDateTimeAr(win.until))
                : win.never
                  ? t.windowNever
                  : t.windowClosed}
            </p>
            <p className="text-xs text-[var(--muted)]">
              {t.adTitle}:{" "}
              {c.ctwa_clid ? (
                <>
                  {t.adClick}
                  {ad?.headline ? ` — ${ad.headline}` : ""}
                  {ad?.sourceId ? <span dir="ltr"> ({ad.sourceId})</span> : null}
                  {c.ad_referral_at ? ` · ${formatDateTimeAr(c.ad_referral_at)}` : ""}
                </>
              ) : (
                t.adNoClick
              )}
            </p>
          </div>
          <div className="flex flex-wrap gap-2 sm:justify-end">
            {waMeHref ? (
              <>
                {telHref ? <a className="admin-btn-ghost" href={telHref}>{t.callCustomer}</a> : null}
                <a className="admin-btn-ghost" href={waMeHref} target="_blank" rel="noopener noreferrer">
                  {t.openWhatsApp}
                </a>
              </>
            ) : null}
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-2 border-t border-[var(--admin-border)] pt-4">
          <AdminButton variant="primary" disabled={pending} onClick={() => run("return_to_bot")}>
            {t.returnToBot}
          </AdminButton>
          <AdminButton variant="danger" disabled={pending} onClick={() => run("stop_bot")}>
            {t.stopBot}
          </AdminButton>
          <AdminButton variant="ghost" disabled={pending || !c.needs_attention} onClick={() => run("mark_handled")}>
            {t.markHandled}
          </AdminButton>
        </div>
      </AdminCard>

      <AdminCard noPadding>
        {hasOlder ? (
          <div ref={topRef} className="flex flex-col items-center gap-2 border-b border-[var(--admin-border)] px-4 py-2">
            {loadingOlder ? <ZeinaLoader size="sm" block={false} delayMs={0} /> : null}
            <button
              type="button"
              className="text-xs font-semibold text-[var(--accent)] disabled:opacity-60"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
            >
              {t.olderHidden.replace("{count}", String(shown.length))} {a.orders.loadMore}
            </button>
          </div>
        ) : null}
        {shown.length === 0 ? (
          <AdminEmptyState title={t.noMessages} />
        ) : (
          <ol className="space-y-3 p-4">
            {shown.map((m) => (
              <li key={m.id} className={`flex ${m.direction === "in" ? "justify-start" : "justify-end"}`}>
                <div className={`max-w-[85%] space-y-1.5 rounded-2xl px-3.5 py-2.5 ${BUBBLE[m.sender]}`}>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--muted)]">
                    <span className="font-semibold">{t.senders[m.sender]}</span>
                    <span>·</span>
                    <span>{formatDateTimeAr(m.sent_at)}</span>
                    {m.is_history ? <AdminBadge hue="slate" size="sm" dot={false}>{t.history}</AdminBadge> : null}
                    {m.direction === "out" && m.status ? <span dir="ltr">· {m.status}</span> : null}
                  </div>
                  <MediaBlock m={m} />
                  {m.text ? (
                    <p className="whitespace-pre-wrap break-words text-sm" dir="auto">{m.text}</p>
                  ) : !m.media_status ? (
                    <p className="text-xs text-[var(--muted)]">[{m.type}]</p>
                  ) : null}
                  {m.error && m.media_status !== "failed" ? (
                    <p className="text-[11px] text-[var(--danger)]" dir="ltr">{m.error}</p>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>
        )}
        <div ref={bottomRef} />
      </AdminCard>
    </div>
  );
}
