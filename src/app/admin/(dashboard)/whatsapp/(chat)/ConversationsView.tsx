"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { prefetchChat } from "@/lib/whatsapp-inbox/chat-cache";
import { chatHref, isPlainClick, openChat } from "@/lib/whatsapp-inbox/chat-nav";
import { createClient } from "@/lib/supabase/client";
import { keepChannelWhileVisible } from "@/lib/supabase/realtime-visible";
import { adminAr as a } from "@/locales/admin-ar";
import { useAttentionSound } from "@/hooks/useAttentionSound";
import { ZeinaLoader } from "@/components/ZeinaLoader";
import { CameraIcon, CheckIcon, LocationIcon, MicIcon, SearchIcon, TemplateIcon, VideoIcon } from "@/components/admin/AdminIcons";
import {
  formatWaPhone,
  matchesInboxFilter,
  newlyNeedingAttention,
  previewKind,
  sortConversations,
  WA_CONVERSATION_SELECT,
  waListTime,
  type InboxFilter,
  type WaConversationRow,
} from "@/lib/whatsapp-inbox/view";
import { Avatar, ModeChip } from "./chat-ui";

/** Conversations per read (the inbox has 9,000+): newest first, more on scroll. */
const PAGE = 30;
const t = a.whatsappInbox;
const c = a.whatsappChat;
const FILTERS: InboxFilter[] = ["all", "attention", "bot", "human"];
const HIGHLIGHT_MS = 8000;
const UUID_IN_PATH = /\/admin\/whatsapp\/([0-9a-f-]{36})/i;

/** Touch on a row: the chat's data and (if not loaded yet) its code start downloading. */
function warmChat(id: string) {
  prefetchChat(id);
  void import("./ChatPane");
}

const chip = (active: boolean) =>
  `min-h-[32px] shrink-0 rounded-full px-3 py-1 text-[13px] font-medium transition ${
    active
      ? "bg-[var(--accent-muted)] text-brand"
      : "bg-[var(--chat-bar)] text-muted hover:text-ink"
  }`;

export function ConversationsView({
  initialRows,
  olderCursor = null,
  loadError = false,
  tabs,
  extra,
}: {
  initialRows: WaConversationRow[];
  /** last_message_at of the oldest row of the first page; null when that page was not full. */
  olderCursor?: string | null;
  loadError?: boolean;
  tabs?: React.ReactNode;
  extra?: React.ReactNode;
}) {
  const pathname = usePathname() || "";
  const activeId = UUID_IN_PATH.exec(pathname)?.[1] ?? null;
  const [rows, setRows] = useState<WaConversationRow[]>(initialRows);
  const [cursor, setCursor] = useState<string | null>(olderCursor);
  const [loadingMore, setLoadingMore] = useState(false);
  const sentinelRef = useRef<HTMLLIElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const savedScroll = useRef(0);
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [query, setQuery] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [highlighted, setHighlighted] = useState<ReadonlySet<string>>(() => new Set());
  const sound = useAttentionSound();
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const playRef = useRef(sound.play);
  playRef.current = sound.play;

  // Mode chips and row times depend on the clock.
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

  // Realtime rows go straight into the state: the chat moves up without a reload.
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
    const { data } = await createClient()
      .from("wa_conversations")
      .select(WA_CONVERSATION_SELECT)
      .order("last_message_at", { ascending: false, nullsFirst: false })
      .limit(PAGE);
    for (const row of (data ?? []) as WaConversationRow[]) {
      const before = rowsRef.current.find((r) => r.id === row.id);
      if (
        !before ||
        before.last_message_at !== row.last_message_at ||
        before.needs_attention !== row.needs_attention ||
        before.mode !== row.mode ||
        before.human_until !== row.human_until
      ) {
        upsert(row);
      }
    }
  }, [upsert]);

  useEffect(() => {
    const supabase = createClient();
    // Open only while the tab is visible; every join reconciles (the first
    // one, and after a hidden tab or an error), as the visible handler did.
    return keepChannelWhileVisible(supabase, {
      build: (onStatus) =>
        supabase
          .channel("admin-wa-inbox")
          .on("postgres_changes", { event: "INSERT", schema: "public", table: "wa_conversations" }, (payload) =>
            upsert(payload.new as WaConversationRow),
          )
          .on("postgres_changes", { event: "UPDATE", schema: "public", table: "wa_conversations" }, (payload) =>
            upsert(payload.new as WaConversationRow),
          )
          .subscribe(onStatus),
      onSubscribed: () => void reconcile(),
    });
  }, [upsert, reconcile]);

  // An action in the open chat (handled, bot on/off) updates its row at once.
  useEffect(() => {
    const onPatch = (e: Event) => {
      const detail = (e as CustomEvent<Partial<WaConversationRow> & { id: string }>).detail;
      if (!detail?.id) return;
      setRows((prev) => sortConversations(prev.map((r) => (r.id === detail.id ? { ...r, ...detail } : r))));
    };
    window.addEventListener("wa-conversation-patch", onPatch);
    return () => window.removeEventListener("wa-conversation-patch", onPatch);
  }, []);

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
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) void loadMore();
    }, { rootMargin: "600px 0px" });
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

  // Phone: the list is hidden (display: none) while a chat is open, which can
  // reset its scroll; it comes back at the same row.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && !activeId && savedScroll.current && el.scrollTop === 0) el.scrollTop = savedScroll.current;
  }, [activeId]);

  const visible = useMemo(() => rows.filter((r) => matchesInboxFilter(r, filter, query, nowMs)), [rows, filter, query, nowMs]);
  const attentionCount = rows.filter((r) => r.needs_attention).length;

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--chat-panel)]">
      <header className="shrink-0 space-y-2 border-b border-[var(--chat-divider)] px-3 pb-2 pt-[calc(env(safe-area-inset-top)+0.5rem)]">
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-[22px] font-bold text-ink">{t.title}</h1>
          <button
            type="button"
            aria-pressed={sound.enabled}
            onClick={sound.toggle}
            className={chip(sound.enabled)}
          >
            {sound.enabled ? t.soundOn : t.soundOff}
          </button>
        </div>
        {tabs}
        {extra}
        <label className="flex min-h-[40px] items-center gap-2 rounded-xl bg-[var(--chat-bar)] px-3">
          <SearchIcon size={18} className="shrink-0 text-muted" />
          <input
            type="search"
            className="min-w-0 flex-1 bg-transparent text-[15px] text-ink outline-none placeholder:text-muted"
            placeholder={t.searchPlaceholder}
            aria-label={t.searchPlaceholder}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5">
          {FILTERS.map((f) => (
            <button key={f} type="button" aria-pressed={filter === f} className={chip(filter === f)} onClick={() => setFilter(f)}>
              {t.filters[f]}
              {f === "attention" && attentionCount > 0 ? (
                <span className="ms-1 inline-flex min-w-[20px] items-center justify-center rounded-full bg-[var(--chat-brand)] px-1.5 text-[11px] font-bold leading-5 text-white tabular-nums">
                  {attentionCount}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      </header>

      <ul
        ref={listRef}
        onScroll={(e) => {
          const top = e.currentTarget.scrollTop;
          // A hidden list reports 0: keep the last real position.
          if (top > 0 || e.currentTarget.offsetParent) savedScroll.current = top;
        }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        aria-label={t.title}
      >
        {loadError ? (
          <li className="p-4"><p className="admin-alert-error text-center !text-sm">{t.loadError}</p></li>
        ) : rows.length === 0 ? (
          <li className="p-6 text-center text-sm text-muted">{t.empty}</li>
        ) : visible.length === 0 ? (
          <li className="p-6 text-center text-sm text-muted">{t.noMatch}</li>
        ) : (
          visible.map((row) => (
            <ConversationRow
              key={row.id}
              row={row}
              nowMs={nowMs}
              active={row.id === activeId}
              isHighlighted={highlighted.has(row.id)}
            />
          ))
        )}
        {cursor ? (
          <li ref={sentinelRef} className="flex flex-col items-center gap-2 p-3">
            {loadingMore ? <ZeinaLoader size="sm" block={false} delayMs={0} /> : null}
            <button
              type="button"
              className="text-xs font-semibold text-brand disabled:opacity-60"
              disabled={loadingMore}
              onClick={() => void loadMore()}
            >
              {loadingMore ? a.orders.loadingMore : a.orders.loadMore}
            </button>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

function PreviewIcon({ kind }: { kind: string }) {
  const cls = "inline shrink-0 align-[-2px]";
  if (kind === "audio") return <MicIcon size={15} className={cls} />;
  if (kind === "image" || kind === "sticker") return <CameraIcon size={15} className={cls} />;
  if (kind === "video") return <VideoIcon size={15} className={cls} />;
  if (kind === "location") return <LocationIcon size={15} className={cls} />;
  if (kind === "template") return <TemplateIcon size={15} className={cls} />;
  return null;
}

const KIND_LABEL: Record<string, string> = {
  audio: c.voiceNote,
  image: c.photo,
  sticker: c.sticker,
  video: c.video,
  location: c.location,
  document: c.document,
  contacts: c.contact,
  revoke: c.deleted,
  unsupported: c.unsupported,
};

/** One inbox row (~72px); memoized so a realtime update of another chat does not re-render every row. */
const ConversationRow = memo(function ConversationRow({
  row,
  nowMs,
  active,
  isHighlighted,
}: {
  row: WaConversationRow;
  nowMs: number;
  active: boolean;
  isHighlighted: boolean;
}) {
  const phone = formatWaPhone(row.wa_id);
  const name = row.customer_name ?? phone ?? t.unknownCustomer;
  const kind = previewKind(row.last_message_preview);
  const out = row.last_message_direction === "out";
  const prefix = out && row.last_message_sender === "bot" ? `${c.senderBot}: ` : "";
  return (
    <li className="wa-list-row">
      <Link
        href={chatHref(row.id)}
        prefetch={false}
        onPointerDown={() => warmChat(row.id)}
        onMouseEnter={() => warmChat(row.id)}
        onFocus={() => warmChat(row.id)}
        onClick={(e) => {
          if (!isPlainClick(e)) return;
          e.preventDefault();
          openChat(row.id);
        }}
        aria-current={active ? "page" : undefined}
        className={`flex min-h-[72px] items-center gap-3 px-3 transition-colors ${
          active ? "bg-[var(--chat-row-active)]" : "hover:bg-[var(--chat-row-hover)]"
        } ${isHighlighted && !active ? "wa-flash" : ""}`}
      >
        <Avatar name={row.customer_name} waId={row.wa_id} seed={row.wa_id ?? row.wa_user_id ?? row.id} size={48} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5 self-stretch justify-center border-b border-[var(--chat-divider)] py-2">
          <div className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate text-[16px] font-medium text-ink">{name}</span>
            <span
              className={`shrink-0 text-[12px] ${row.needs_attention ? "font-semibold text-[var(--chat-brand)]" : "text-muted"}`}
            >
              {waListTime(row.last_message_at, nowMs, c.yesterday)}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <p className="flex min-w-0 flex-1 items-center gap-1 truncate text-[14px] text-muted" dir="auto">
              {out ? <CheckIcon size={15} className="shrink-0" aria-hidden /> : null}
              {kind ? <PreviewIcon kind={kind} /> : null}
              <span className="truncate">
                {prefix}
                {kind ? KIND_LABEL[kind] ?? row.last_message_preview : row.last_message_preview ?? ""}
              </span>
            </p>
            <ModeChip row={row} nowMs={nowMs} />
            {row.needs_attention ? (
              <span className="h-3 w-3 shrink-0 rounded-full bg-[var(--chat-brand)]" role="img" aria-label={t.needsAttention} />
            ) : null}
          </div>
        </div>
      </Link>
    </li>
  );
});
