"use client";

import Link from "next/link";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";
import { adminAr as a } from "@/locales/admin-ar";
import { AdminBadge, AdminCard, AdminEmptyState } from "@/components/admin/ui";
import { formatDateTimeAr } from "@/lib/format-date";
import { useAttentionSound } from "@/hooks/useAttentionSound";
import { ZeinaLoader } from "@/components/ZeinaLoader";

/** Conversations per read (the inbox has 9,000+): newest first, more on scroll. */
const PAGE = 30;
import {
  formatWaPhone,
  matchesInboxFilter,
  modeState,
  newlyNeedingAttention,
  sortConversations,
  WA_CONVERSATION_SELECT,
  type InboxFilter,
  type WaConversationRow,
} from "@/lib/whatsapp-inbox/view";

const t = a.whatsappInbox;
const FILTERS: InboxFilter[] = ["all", "attention", "bot", "human"];
const HIGHLIGHT_MS = 8000;

const chip = (active: boolean) =>
  `min-h-[36px] rounded-full border px-3 py-1 text-xs font-semibold transition ${
    active
      ? "border-[var(--accent)] bg-[var(--accent-muted)]/30 text-[var(--foreground)]"
      : "border-[var(--admin-border)] text-[var(--muted)] hover:text-[var(--foreground)]"
  }`;

export function ModeBadge({ row, nowMs }: { row: Pick<WaConversationRow, "mode" | "human_until">; nowMs: number }) {
  const state = modeState(row, nowMs);
  if (state.kind === "bot") return <AdminBadge hue="sky" size="sm">{t.modeBot}</AdminBadge>;
  if (state.kind === "human_stopped") return <AdminBadge hue="amber" size="sm">{t.modeHumanStopped}</AdminBadge>;
  return (
    <AdminBadge hue="violet" size="sm">
      {t.modeHumanUntil.replace("{time}", formatDateTimeAr(state.until))}
    </AdminBadge>
  );
}

export function ConversationsView({
  initialRows,
  olderCursor = null,
}: {
  initialRows: WaConversationRow[];
  /** last_message_at of the oldest row of the first page; null when that page was not full. */
  olderCursor?: string | null;
}) {
  const [rows, setRows] = useState<WaConversationRow[]>(initialRows);
  const [cursor, setCursor] = useState<string | null>(olderCursor);
  const [loadingMore, setLoadingMore] = useState(false);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [query, setQuery] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [highlighted, setHighlighted] = useState<ReadonlySet<string>>(() => new Set());
  const sound = useAttentionSound();
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const playRef = useRef(sound.play);
  playRef.current = sound.play;

  // Mode badges ("staff until 07:02") and the 24h window depend on the clock.
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const highlight = useCallback((id: string) => {
    setHighlighted((prev) => new Set(prev).add(id));
    window.setTimeout(() => {
      setHighlighted((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }, HIGHLIGHT_MS);
  }, []);

  const upsert = useCallback(
    (incoming: WaConversationRow) => {
      const before = rowsRef.current.find((r) => r.id === incoming.id);
      if (newlyNeedingAttention(before, incoming)) {
        playRef.current();
        highlight(incoming.id);
      } else if (!before) {
        highlight(incoming.id);
      }
      setRows((prev) => sortConversations([incoming, ...prev.filter((r) => r.id !== incoming.id)]));
    },
    [highlight],
  );

  const reconcile = useCallback(async () => {
    const supabase = createClient();
    const { data } = await supabase
      .from("wa_conversations")
      .select(WA_CONVERSATION_SELECT)
      .order("last_message_at", { ascending: false, nullsFirst: false })
      .limit(PAGE);
    for (const row of (data ?? []) as WaConversationRow[]) {
      const before = rowsRef.current.find((r) => r.id === row.id);
      if (!before || before.last_message_at !== row.last_message_at || before.needs_attention !== row.needs_attention || before.mode !== row.mode || before.human_until !== row.human_until) {
        upsert(row);
      }
    }
  }, [upsert]);

  useEffect(() => {
    const supabase = createClient();
    let channel: RealtimeChannel | null = null;
    let disposed = false;

    const subscribe = () => {
      if (disposed) return;
      channel?.unsubscribe();
      channel = supabase
        .channel("admin-wa-inbox")
        .on("postgres_changes", { event: "INSERT", schema: "public", table: "wa_conversations" }, (payload) =>
          upsert(payload.new as WaConversationRow),
        )
        .on("postgres_changes", { event: "UPDATE", schema: "public", table: "wa_conversations" }, (payload) =>
          upsert(payload.new as WaConversationRow),
        )
        .subscribe((status) => {
          if (status === "SUBSCRIBED") void reconcile();
          if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") window.setTimeout(subscribe, 2000);
        });
    };
    subscribe();

    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      void reconcile();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisible);
      channel?.unsubscribe();
    };
  }, [upsert, reconcile]);

  // Older conversations, on scroll.
  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const { data, error } = await createClient()
        .from("wa_conversations")
        .select(WA_CONVERSATION_SELECT)
        .lt("last_message_at", cursor)
        .order("last_message_at", { ascending: false, nullsFirst: false })
        .limit(PAGE);
      if (error) return;
      const batch = (data ?? []) as WaConversationRow[];
      setRows((prev) => {
        const ids = new Set(prev.map((r) => r.id));
        return sortConversations([...prev, ...batch.filter((r) => !ids.has(r.id))]);
      });
      setCursor(batch.length === PAGE ? batch[batch.length - 1]?.last_message_at ?? null : null);
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, loadingMore]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !cursor) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadMore();
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [cursor, loadMore]);

  // The search also asks the server (name or number), so chats that are not
  // loaded yet are found too; results join the list.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) return;
    const id = window.setTimeout(() => {
      const safe = q.replace(/[%,()*\\:."']/g, " ").trim();
      const digits = q.replace(/\D/g, "");
      const parts: string[] = [];
      if (safe) parts.push(`customer_name.ilike.%${safe}%`);
      if (digits.length >= 3) parts.push(`wa_id.ilike.%${digits}%`);
      if (parts.length === 0) return;
      void createClient()
        .from("wa_conversations")
        .select(WA_CONVERSATION_SELECT)
        .or(parts.join(","))
        .order("last_message_at", { ascending: false, nullsFirst: false })
        .limit(50)
        .then(({ data }) => {
          const found = (data ?? []) as WaConversationRow[];
          if (found.length === 0) return;
          setRows((prev) => {
            const ids = new Set(prev.map((r) => r.id));
            const fresh = found.filter((r) => !ids.has(r.id));
            return fresh.length ? sortConversations([...prev, ...fresh]) : prev;
          });
        });
    }, 300);
    return () => window.clearTimeout(id);
  }, [query]);

  const visible = useMemo(
    () => rows.filter((r) => matchesInboxFilter(r, filter, query, nowMs)),
    [rows, filter, query, nowMs],
  );
  const attentionCount = rows.filter((r) => r.needs_attention).length;

  return (
    <AdminCard noPadding>
      <div className="flex flex-col gap-3 border-b border-[var(--admin-border)] p-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          {FILTERS.map((f) => (
            <button key={f} type="button" aria-pressed={filter === f} className={chip(filter === f)} onClick={() => setFilter(f)}>
              {t.filters[f]}
              {f === "attention" && attentionCount > 0 ? ` (${attentionCount})` : ""}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <input
            type="search"
            className="admin-input !min-h-[36px] sm:w-56"
            placeholder={t.searchPlaceholder}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button type="button" aria-pressed={sound.enabled} className={chip(sound.enabled)} onClick={sound.toggle}>
            {sound.enabled ? `🔔 ${t.soundOn}` : `🔕 ${t.soundOff}`}
          </button>
        </div>
      </div>

      {rows.length === 0 ? (
        <AdminEmptyState title={t.empty} description={t.emptyHint} />
      ) : visible.length === 0 ? (
        <AdminEmptyState title={t.noMatch} />
      ) : (
        <ul className="divide-y divide-[var(--admin-border)]">
          {visible.map((row) => (
            <ConversationRow key={row.id} row={row} nowMs={nowMs} isHighlighted={highlighted.has(row.id)} />
          ))}
        </ul>
      )}
      {cursor ? (
        <div ref={sentinelRef} className="flex flex-col items-center gap-2 border-t border-[var(--admin-border)] p-3">
          {loadingMore ? <ZeinaLoader size="sm" block={false} delayMs={0} /> : null}
          <button
            type="button"
            className="text-xs font-semibold text-[var(--accent)] disabled:opacity-60"
            disabled={loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore ? a.orders.loadingMore : a.orders.loadMore}
          </button>
        </div>
      ) : null}
    </AdminCard>
  );
}

/** One inbox row; memoized so typing in the search box or a realtime update
 *  of another conversation does not re-render every row. */
const ConversationRow = memo(function ConversationRow({
  row,
  nowMs,
  isHighlighted,
}: {
  row: WaConversationRow;
  nowMs: number;
  isHighlighted: boolean;
}) {
  const phone = formatWaPhone(row.wa_id);
  const name = row.customer_name ?? phone ?? t.unknownCustomer;
  return (
    <li className="cv-row">
      <Link
        href={`/admin/whatsapp/${row.id}`}
        prefetch={false}
        className={`flex items-start gap-3 px-4 py-3 transition hover:bg-[var(--fill)] ${
          row.needs_attention ? "bg-[var(--hue-amber-bg)]" : ""
        } ${isHighlighted ? "ring-2 ring-inset ring-[var(--accent)]" : ""}`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-semibold text-[var(--foreground)]">{name}</span>
            {row.customer_name && phone ? (
              <span className="text-xs text-[var(--muted)]" dir="ltr">{phone}</span>
            ) : null}
            {!row.wa_id ? <span className="text-xs text-[var(--muted)]">{t.noPhone}</span> : null}
            {row.needs_attention ? <AdminBadge hue="amber" size="sm">{t.needsAttention}</AdminBadge> : null}
            {row.ctwa_clid ? <AdminBadge hue="emerald" size="sm" dot={false}>{t.fromAd}</AdminBadge> : null}
            <ModeBadge row={row} nowMs={nowMs} />
          </div>
          <p className="mt-1 truncate text-sm text-[var(--muted)]" dir="auto">
            {row.last_message_sender && row.last_message_sender !== "customer"
              ? `${t.senders[row.last_message_sender]}: `
              : ""}
            {row.last_message_preview ?? ""}
          </p>
        </div>
        <span className="shrink-0 text-xs text-[var(--muted)]">{formatDateTimeAr(row.last_message_at)}</span>
      </Link>
    </li>
  );
});
