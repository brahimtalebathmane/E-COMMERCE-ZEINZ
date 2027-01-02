"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { createClient } from "@/lib/supabase/client";
import { keepChannelWhileVisible } from "@/lib/supabase/realtime-visible";
import { adminAr as a } from "@/locales/admin-ar";
import { buildTelLink } from "@/lib/whatsapp-inbox/wa-me";
import { useWaChatLink } from "@/components/admin/WaChatLink";
import {
  adSummary,
  conversationActionPatch,
  formatWaPhone,
  messageRowFromRealtime,
  modeState,
  serviceWindow,
  waClock,
  waDayKey,
  waDayLabel,
  WA_CONVERSATION_SELECT,
  WA_MESSAGE_SELECT,
  type ConversationAction,
  type WaConversationRow,
  type WaMessageRow,
  type WaMessageView,
} from "@/lib/whatsapp-inbox/view";
import { formatDateTimeAr } from "@/lib/format-date";
import { ZeinaLoader } from "@/components/ZeinaLoader";
import {
  ArrowDownIcon,
  ArrowIcon,
  BotIcon,
  ChatIcon,
  CheckIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  MoreIcon,
  OrdersIcon,
  PhoneIcon,
  ReplyIcon,
  SaleIcon,
} from "@/components/admin/AdminIcons";
import { updateConversationAction } from "../../actions";
import { Avatar } from "../chat-ui";
import { loadOlderMessagesAction } from "./message-actions";
import { backToList, isPlainClick } from "@/lib/whatsapp-inbox/chat-nav";
import { createUploadUrlAction, sendMessageAction, sendTemplateAction, signMediaAction, type MediaKind } from "./send-actions";
import { MessageBubble, messageSummary, type DisplayMessage, type QuoteInfo } from "./MessageBubble";
import { Composer, type ReplyTarget } from "./Composer";
import { uploadWithProgress, type PreparedFile } from "./chat-media";
import type { RecordedVoice } from "./useVoiceRecorder";
import type { ViewerItem } from "./MediaViewer";
import type { WaTemplateInfo } from "@/lib/whatsapp/wa-send-client";

const MediaViewer = dynamic(() => import("./MediaViewer").then((m) => m.MediaViewer), { ssr: false });
const TemplatePicker = dynamic(() => import("./TemplatePicker").then((m) => m.TemplatePicker), { ssr: false });
const WhatsAppSaleForm = dynamic(() => import("../../../orders/WhatsAppSaleForm").then((m) => m.WhatsAppSaleForm), { ssr: false });

const t = a.whatsappChat;
const ti = a.whatsappInbox;
const GROUP_GAP_MS = 10 * 60 * 1000;
const AT_BOTTOM_PX = 120;

export type LinkedOrder = { id: string; short_code: string | null; status: string };

/**
 * Newer data for a chat shown from the device cache (ChatPane): the newest
 * page (merged, or replacing the copy when the two do not overlap), the
 * conversation row and order, or signed media links.
 */
export type IncomingUpdate = {
  seq: number;
  messages: WaMessageView[];
  conversation: WaConversationRow | null;
  truncated: boolean;
  replace: boolean;
  order?: LinkedOrder | null;
  urls?: Record<string, string>;
  /** When the links in `urls` were signed (ms), 0 if none. */
  signedAt: number;
};

/** What ChatPane keeps on the device for this chat. */
export type ChatSnapshot = {
  conversation: WaConversationRow;
  messages: WaMessageView[];
  truncated: boolean;
  order: LinkedOrder | null;
  signedAt: number;
};

/** Messages read again after the tab was hidden / the network came back. */
const CATCH_UP_PAGE = 30;

/** A reply being sent: shown at once, replaced by the recorded row when it arrives. */
type Pending = {
  clientId: string;
  createdAt: string;
  kind: "text" | MediaKind | "template";
  text: string | null;
  previewUrl: string | null;
  blob: Blob | null;
  mime: string | null;
  path: string | null;
  durationSec: number | null;
  replyToWamid: string | null;
  template: { name: string; language: string; params: string[] } | null;
  state: "sending" | "failed" | "sent";
  progress: number | null;
  error: string | null;
};

/** Keeps the earliest signing time of the media links shown (their expiry decides the cache's). */
function markSigned(ref: { current: number }, at: number) {
  if (at && (!ref.current || at < ref.current)) ref.current = at;
}

function sortBySent(list: WaMessageView[]): WaMessageView[] {
  return [...list].sort((x, y) => Date.parse(x.sent_at) - Date.parse(y.sent_at) || x.id.localeCompare(y.id));
}

function mergeMessages(prev: WaMessageView[], incoming: WaMessageView[]): WaMessageView[] {
  const byId = new Map(prev.map((m) => [m.id, m]));
  for (const m of incoming) {
    const old = byId.get(m.id);
    byId.set(m.id, old ? { ...old, ...m, media_url: m.media_url ?? (old.media_path === m.media_path ? old.media_url : null) } : m);
  }
  return sortBySent([...byId.values()]);
}

function pendingToDisplay(p: Pending, selfId: string | null): DisplayMessage {
  return {
    id: `local:${p.clientId}`,
    conversation_id: "",
    direction: "out",
    sender: "staff",
    type: p.kind,
    text: p.text,
    media_path: p.path,
    media_mime: p.mime,
    media_status: p.previewUrl ? "stored" : null,
    media_url: p.previewUrl,
    status: p.state === "sent" ? "accepted" : null,
    error: p.error,
    is_history: false,
    sent_at: p.createdAt,
    wamid: null,
    reply_to_wamid: p.replyToWamid,
    sent_by: selfId,
    raw_duration: p.durationSec,
    raw_template: p.template?.name ?? null,
    local: p.state === "sent" ? null : { clientId: p.clientId, state: p.state, progress: p.progress, error: p.error },
  };
}

export function ConversationView({
  conversation,
  messages,
  truncated,
  canReply,
  canRecordSale,
  staffNames,
  selfId,
  order: initialOrder,
  incoming = null,
  refreshing = false,
  onSnapshot,
}: {
  conversation: WaConversationRow;
  messages: WaMessageView[];
  truncated: boolean;
  canReply: boolean;
  canRecordSale: boolean;
  staffNames: Record<string, string>;
  selfId: string | null;
  order: LinkedOrder | null;
  incoming?: IncomingUpdate | null;
  /** Shown from the device cache while newer messages are read. */
  refreshing?: boolean;
  onSnapshot?: (s: ChatSnapshot) => void;
}) {
  const [order, setOrder] = useState<LinkedOrder | null>(initialOrder);
  const [conv, setConv] = useState(conversation);
  const [msgs, setMsgs] = useState<WaMessageView[]>(() => sortBySent(messages));
  const [pending, setPending] = useState<Pending[]>([]);
  const [hasOlder, setHasOlder] = useState(truncated);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [fresh, setFresh] = useState<ReadonlySet<string>>(() => new Set());
  const [newCount, setNewCount] = useState(0);
  const [atBottom, setAtBottom] = useState(true);
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null);
  const [menu, setMenu] = useState<{ m: DisplayMessage; x: number; y: number } | null>(null);
  const [viewer, setViewer] = useState<{ items: ViewerItem[]; index: number } | null>(null);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [dialog, setDialog] = useState<"ad" | "reason" | null>(null);
  const [saleOpen, setSaleOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const anchorRef = useRef<{ height: number; top: number } | null>(null);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const msgsRef = useRef(msgs);
  msgsRef.current = msgs;
  /** Earliest signing time of the media links on screen (0: none signed in this view). */
  const signedAtRef = useRef(0);

  // Newer data from ChatPane (background refresh of a cached chat, signed links).
  const appliedSeq = useRef(0);
  useEffect(() => {
    if (!incoming || incoming.seq <= appliedSeq.current) return;
    appliedSeq.current = incoming.seq;
    const urls = incoming.urls;
    if (urls && Object.keys(urls).length) {
      markSigned(signedAtRef, incoming.signedAt);
      setMsgs((prev) => prev.map((m) => (urls[m.id] ? { ...m, media_url: urls[m.id] } : m)));
    }
    if (incoming.messages.length) {
      if (incoming.replace) {
        setMsgs(sortBySent(incoming.messages));
        setHasOlder(incoming.truncated);
      } else {
        setMsgs((prev) => mergeMessages(prev, incoming.messages));
        if (incoming.truncated) setHasOlder(true);
      }
    }
    if (incoming.conversation) setConv((prev) => ({ ...prev, ...(incoming.conversation as WaConversationRow) }));
    if (incoming.order !== undefined) setOrder(incoming.order);
  }, [incoming]);

  // Keeps the device copy up to date (debounced: a burst of statuses writes once).
  const snapshotRef = useRef(onSnapshot);
  snapshotRef.current = onSnapshot;
  useEffect(() => {
    if (!snapshotRef.current) return;
    const id = window.setTimeout(() => {
      snapshotRef.current?.({ conversation: conv, messages: msgs, truncated: hasOlder, order, signedAt: signedAtRef.current });
    }, 500);
    return () => window.clearTimeout(id);
  }, [conv, msgs, hasOlder, order]);

  const phone = formatWaPhone(conv.wa_id);
  const name = conv.customer_name ?? phone ?? ti.unknownCustomer;
  const win = serviceWindow(conv, nowMs);
  const mode = modeState(conv, nowMs);
  const { href: waMe, newTab: waNewTab } = useWaChatLink(conv.wa_id);
  const tel = buildTelLink(conv);
  const ad = adSummary(conv.ad_source);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // ---- scrolling -----------------------------------------------------------

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  }, []);

  // Opens on the newest message.
  useLayoutEffect(() => {
    scrollToBottom();
  }, [scrollToBottom]);

  // Images / players change height after loading: stay pinned to the bottom when there.
  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (anchorRef.current) return;
      if (atBottomRef.current) scrollToBottom();
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [scrollToBottom]);

  const onScroll = () => {
    const el = scrollerRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < AT_BOTTOM_PX;
    atBottomRef.current = bottom;
    if (bottom !== atBottom) setAtBottom(bottom);
    if (bottom && newCount) setNewCount(0);
  };

  // Older messages keep the reading position.
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const el = scrollerRef.current;
    if (!anchor || !el) return;
    el.scrollTop = anchor.top + (el.scrollHeight - anchor.height);
    anchorRef.current = null;
  }, [msgs]);

  const loadOlder = useCallback(async () => {
    if (loadingOlder || !hasOlder) return;
    const oldest = msgs[0]?.sent_at;
    if (!oldest) return;
    setLoadingOlder(true);
    try {
      const res = await loadOlderMessagesAction(conv.id, oldest);
      if (res.error) {
        toast.error(ti.actionFailed);
        return;
      }
      const el = scrollerRef.current;
      if (el) anchorRef.current = { height: el.scrollHeight, top: el.scrollTop };
      setMsgs((prev) => mergeMessages(prev, res.messages));
      setHasOlder(res.more);
    } catch {
      toast.error(ti.actionFailed);
    } finally {
      setLoadingOlder(false);
    }
  }, [conv.id, hasOlder, loadingOlder, msgs]);

  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;
  useEffect(() => {
    const el = topRef.current;
    const root = scrollerRef.current;
    if (!el || !root || !hasOlder) return;
    let armed = false;
    const arm = window.setTimeout(() => (armed = true), 600);
    const io = new IntersectionObserver((entries) => {
      if (armed && entries.some((e) => e.isIntersecting)) void loadOlderRef.current();
    }, { root, rootMargin: "300px 0px 0px 0px" });
    io.observe(el);
    return () => {
      window.clearTimeout(arm);
      io.disconnect();
    };
  }, [hasOlder]);

  // ---- realtime ------------------------------------------------------------

  const markFresh = useCallback((id: string) => {
    setFresh((prev) => new Set(prev).add(id));
    window.setTimeout(() => setFresh((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    }), 600);
  }, []);

  const signNew = useCallback(async (ids: string[]) => {
    if (!ids.length) return;
    const at = Date.now();
    const urls = await signMediaAction(ids).catch(() => ({} as Record<string, string>));
    if (!Object.keys(urls).length) return;
    markSigned(signedAtRef, at);
    setMsgs((prev) => prev.map((m) => (urls[m.id] ? { ...m, media_url: urls[m.id] } : m)));
  }, []);

  const acceptRow = useCallback(
    (row: WaMessageRow, isInsert: boolean) => {
      const view: WaMessageView = { ...row, media_url: null };
      let known = false;
      setMsgs((prev) => {
        known = prev.some((m) => m.id === row.id);
        return mergeMessages(prev, [view]);
      });
      if (row.raw_client) {
        const match = pendingRef.current.find((p) => p.clientId === row.raw_client);
        if (match) {
          setPending((prev) => prev.filter((p) => p.clientId !== row.raw_client));
          if (match.previewUrl) window.setTimeout(() => URL.revokeObjectURL(match.previewUrl as string), 30_000);
        }
      }
      if (row.media_status === "stored" && row.media_path) void signNew([row.id]);
      if (isInsert && !known) {
        markFresh(row.id);
        if (!atBottomRef.current && row.direction === "in") setNewCount((n) => n + 1);
        else if (atBottomRef.current) window.requestAnimationFrame(() => scrollToBottom(true));
      }
    },
    [markFresh, scrollToBottom, signNew],
  );

  useEffect(() => {
    const supabase = createClient();
    const convId = conv.id;
    // Missed while the tab was hidden (the channel is closed then): the newest
    // messages and the conversation row, applied like live events.
    const catchUp = async () => {
      // Straight from Supabase (no Next.js round trip): the newest light rows
      // and the conversation row; links are signed only for media not shown yet.
      const [res, row] = await Promise.all([
        supabase
          .from("wa_messages")
          .select(WA_MESSAGE_SELECT)
          .eq("conversation_id", convId)
          .order("sent_at", { ascending: false })
          .limit(CATCH_UP_PAGE),
        supabase.from("wa_conversations").select(WA_CONVERSATION_SELECT).eq("id", convId).maybeSingle(),
      ]);
      const known = new Map(msgsRef.current.map((m) => [m.id, m]));
      const rows = ((res.data ?? []) as unknown as WaMessageRow[]).reverse();
      const toSign: string[] = [];
      for (const r of rows) {
        const old = known.get(r.id);
        if (!old) {
          acceptRow(r, true);
          continue;
        }
        if (r.media_status === "stored" && r.media_path && !(old.media_url && old.media_path === r.media_path)) toSign.push(r.id);
      }
      const changed = rows.filter((r) => known.has(r.id)).map((r) => ({ ...r, media_url: null }) as WaMessageView);
      if (changed.length) setMsgs((prev) => mergeMessages(prev, changed));
      if (toSign.length) void signNew(toSign);
      if (row.data) setConv((prev) => ({ ...prev, ...(row.data as WaConversationRow) }));
    };
    return keepChannelWhileVisible(supabase, {
      build: (onStatus) =>
        supabase
          .channel(`admin-wa-chat-${convId}`)
          .on("postgres_changes", { event: "INSERT", schema: "public", table: "wa_messages", filter: `conversation_id=eq.${convId}` }, (payload) =>
            acceptRow(messageRowFromRealtime(payload.new as Record<string, unknown>), true),
          )
          .on("postgres_changes", { event: "UPDATE", schema: "public", table: "wa_messages", filter: `conversation_id=eq.${convId}` }, (payload) =>
            acceptRow(messageRowFromRealtime(payload.new as Record<string, unknown>), false),
          )
          .on("postgres_changes", { event: "UPDATE", schema: "public", table: "wa_conversations", filter: `id=eq.${convId}` }, (payload) =>
            setConv((prev) => ({ ...prev, ...(payload.new as WaConversationRow) })),
          )
          .subscribe(onStatus),
      onSubscribed: (first) => {
        if (!first) void catchUp();
      },
    });
  }, [conv.id, acceptRow, signNew]);

  // ---- sending -------------------------------------------------------------

  const patchPending = (clientId: string, patch: Partial<Pending>) =>
    setPending((prev) => prev.map((p) => (p.clientId === clientId ? { ...p, ...patch } : p)));

  const runSend = useCallback(
    async (p: Pending) => {
      patchPending(p.clientId, { state: "sending", error: null });
      try {
        let path = p.path;
        if (p.blob && !path && p.kind !== "text" && p.kind !== "template") {
          const up = await createUploadUrlAction(conv.id, p.kind, p.mime ?? "", p.blob.size);
          if (!up.ok) {
            patchPending(p.clientId, { state: "failed", error: up.error });
            return;
          }
          try {
            await uploadWithProgress(up.signedUrl, p.blob, p.mime ?? "application/octet-stream", (progress) => patchPending(p.clientId, { progress }));
          } catch {
            patchPending(p.clientId, { state: "failed", error: t.errUpload });
            return;
          }
          path = up.path;
          patchPending(p.clientId, { path, progress: 1 });
        }
        const res =
          p.kind === "template" && p.template
            ? await sendTemplateAction(conv.id, p.template.name, p.template.language, p.template.params, p.clientId)
            : await sendMessageAction(conv.id, {
                text: p.kind === "text" ? p.text : null,
                media:
                  p.kind !== "text" && p.kind !== "template" && path
                    ? { kind: p.kind, path, caption: p.kind === "audio" ? null : p.text, durationSec: p.durationSec }
                    : null,
                replyToWamid: p.replyToWamid,
                clientId: p.clientId,
              });
        if (!res.ok) {
          patchPending(p.clientId, { state: "failed", error: res.error });
          return;
        }
        if (res.message) {
          const message = { ...res.message, media_url: res.message.media_url ?? p.previewUrl };
          setMsgs((prev) => mergeMessages(prev, [message]));
          setPending((prev) => prev.filter((x) => x.clientId !== p.clientId));
        } else {
          patchPending(p.clientId, { state: "sent" });
        }
      } catch {
        patchPending(p.clientId, { state: "failed", error: t.errSend });
      }
    },
    [conv.id],
  );

  const enqueue = useCallback(
    (items: Pending[]) => {
      setPending((prev) => [...prev, ...items]);
      atBottomRef.current = true;
      window.requestAnimationFrame(() => scrollToBottom(true));
      for (const item of items) queueRef.current = queueRef.current.then(() => runSend(item));
    },
    [runSend, scrollToBottom],
  );

  const base = (kind: Pending["kind"]): Pending => ({
    clientId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    kind,
    text: null,
    previewUrl: null,
    blob: null,
    mime: null,
    path: null,
    durationSec: null,
    replyToWamid: replyTo?.wamid ?? null,
    template: null,
    state: "sending",
    progress: null,
    error: null,
  });

  const sendText = (text: string) => {
    enqueue([{ ...base("text"), text }]);
    setReplyTo(null);
  };

  const sendFiles = (files: PreparedFile[]) => {
    enqueue(
      files.map((f, i) => ({
        ...base(f.kind),
        createdAt: new Date(Date.now() + i).toISOString(),
        text: f.caption.trim() || null,
        previewUrl: f.url,
        blob: f.blob,
        mime: f.mime,
        replyToWamid: i === 0 ? replyTo?.wamid ?? null : null,
      })),
    );
    setReplyTo(null);
  };

  const sendVoice = (v: RecordedVoice) => {
    enqueue([{ ...base("audio"), previewUrl: v.url, blob: v.blob, mime: "audio/ogg", durationSec: Math.round(v.durationSec) }]);
    setReplyTo(null);
  };

  const sendTemplate = (tpl: WaTemplateInfo, params: string[], preview: string) => {
    setTemplatesOpen(false);
    enqueue([{ ...base("template"), text: preview, replyToWamid: null, template: { name: tpl.name, language: tpl.language, params } }]);
  };

  const retry = useCallback(
    (clientId: string) => {
      // Only a failed item, once: a double tap must not queue the same voice note twice.
      const p = pendingRef.current.find((x) => x.clientId === clientId);
      if (!p || p.state !== "failed") return;
      const queued = { ...p, state: "sending" as const, error: null };
      pendingRef.current = pendingRef.current.map((x) => (x.clientId === clientId ? queued : x));
      patchPending(clientId, { state: "sending", error: null });
      queueRef.current = queueRef.current.then(() => {
        // Latest copy: an upload that already succeeded keeps its path, so it is not uploaded again.
        const latest = pendingRef.current.find((x) => x.clientId === clientId);
        return latest ? runSend(latest) : undefined;
      });
    },
    [runSend],
  );

  // ---- conversation actions ---------------------------------------------------

  const runAction = async (action: ConversationAction) => {
    const before = conv;
    const patch = conversationActionPatch(action) as Partial<WaConversationRow>;
    setConv((prev) => ({ ...prev, ...patch }));
    window.dispatchEvent(new CustomEvent("wa-conversation-patch", { detail: { id: conv.id, ...patch } }));
    setBusy(true);
    const res = await updateConversationAction(conv.id, action).catch(() => ({ ok: false as const, error: ti.actionFailed }));
    setBusy(false);
    if (!res.ok) {
      setConv(before);
      window.dispatchEvent(new CustomEvent("wa-conversation-patch", { detail: before }));
      toast.error(res.error || ti.actionFailed);
    }
  };

  // ---- display list ------------------------------------------------------------

  const all: DisplayMessage[] = useMemo(
    () => [...msgs, ...pending.map((p) => pendingToDisplay(p, selfId))],
    [msgs, pending, selfId],
  );

  const view = useMemo(() => {
    const byWamid = new Map<string, DisplayMessage>();
    for (const m of all) if (m.wamid) byWamid.set(m.wamid, m);
    const reactions = new Map<string, Map<string, string>>();
    const deleted = new Set<string>();
    const edits = new Map<string, string>();
    const hidden = new Set<string>();
    for (const m of all) {
      if (m.type === "reaction") {
        const target = m.raw_reaction?.message_id;
        if (target && byWamid.has(target)) {
          const per = reactions.get(target) ?? new Map<string, string>();
          per.set(m.direction, (m.raw_reaction?.emoji ?? m.text ?? "").trim());
          reactions.set(target, per);
        }
        hidden.add(m.id);
      } else if (m.type === "revoke") {
        const target = m.raw_revoke?.originalMessageId;
        if (target && byWamid.has(target)) {
          deleted.add(target);
          hidden.add(m.id);
        }
      } else if (m.type === "edit") {
        const target = m.raw_edit?.originalMessageId;
        const body = m.raw_edit?.message?.text?.body ?? m.text;
        if (target && byWamid.has(target) && body) {
          edits.set(target, body);
          hidden.add(m.id);
        }
      }
    }

    type Item =
      | { kind: "day"; key: string; label: string }
      | { kind: "msg"; key: string; m: DisplayMessage; tail: boolean; senderLabel: string | null; quote: QuoteInfo | null; reactions: string[]; deleted: boolean; editedText: string | null };
    const items: Item[] = [];
    let lastDay = "";
    let prev: DisplayMessage | null = null;
    const senderName = (m: DisplayMessage): string =>
      m.direction === "in"
        ? name
        : m.sender === "bot"
          ? t.senderBot
          : m.sender === "system"
            ? t.senderSystem
            : (m.sent_by && staffNames[m.sent_by]) || t.senderStaff;
    for (const m of all) {
      if (hidden.has(m.id)) continue;
      const day = waDayKey(m.sent_at);
      if (day !== lastDay) {
        items.push({ kind: "day", key: `day:${day}`, label: waDayLabel(day, nowMs, t.today, t.yesterday) });
        lastDay = day;
        prev = null;
      }
      const sameGroup =
        prev !== null &&
        prev.direction === m.direction &&
        prev.sender === m.sender &&
        (prev.sent_by ?? null) === (m.sent_by ?? null) &&
        Date.parse(m.sent_at) - Date.parse(prev.sent_at) < GROUP_GAP_MS;
      const target = m.reply_to_wamid ? byWamid.get(m.reply_to_wamid) : undefined;
      items.push({
        kind: "msg",
        key: m.id,
        m,
        tail: !sameGroup,
        senderLabel: m.direction === "out" && !sameGroup ? senderName(m) : null,
        quote: target
          ? { found: true, wamid: target.wamid as string, who: target.direction === "in" ? name : senderName(target), text: messageSummary(target) }
          : null,
        reactions: m.wamid ? [...(reactions.get(m.wamid)?.values() ?? [])].filter(Boolean) : [],
        deleted: Boolean(m.wamid && deleted.has(m.wamid)),
        editedText: m.wamid ? edits.get(m.wamid) ?? null : null,
      });
      prev = m;
    }
    return items;
  }, [all, name, nowMs, staffNames]);

  const viewerItems = useMemo<ViewerItem[]>(
    () =>
      all
        .filter((m) => (m.type === "image" || m.type === "video") && m.media_url)
        .map((m) => ({ id: m.id, type: m.type as "image" | "video", url: m.media_url as string, caption: m.text?.trim() || null })),
    [all],
  );

  const openMedia = useCallback(
    (id: string) => {
      const index = viewerItems.findIndex((v) => v.id === id);
      if (index >= 0) setViewer({ items: viewerItems, index });
    },
    [viewerItems],
  );

  const jumpTo = useCallback((wamid: string) => {
    const el = scrollerRef.current?.querySelector<HTMLElement>(`[data-wamid="${CSS.escape(wamid)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.remove("wa-flash");
    void el.offsetWidth;
    el.classList.add("wa-flash");
  }, []);

  const reply = useCallback(
    (m: DisplayMessage) => {
      if (!canReply || !m.wamid) return;
      setReplyTo({
        wamid: m.wamid,
        who: m.direction === "in" ? name : t.you,
        text: messageSummary(m),
      });
    },
    [canReply, name],
  );

  const openMenu = useCallback((m: DisplayMessage, x: number, y: number) => setMenu({ m, x, y }), []);

  const incomingAvatar = useMemo(() => <Avatar name={conv.customer_name} waId={conv.wa_id} seed={conv.wa_id ?? conv.id} size={34} />, [conv.customer_name, conv.wa_id, conv.id]);

  // ---- render ------------------------------------------------------------------

  return (
    <div className="wa-slide-in flex h-full min-h-0 flex-col bg-[var(--chat-bg)]">
      {/* Header + toolbar: fixed, never scroll away. */}
      <header className="shrink-0 border-b border-[var(--chat-divider)] bg-[var(--chat-bar)] pt-[env(safe-area-inset-top)]">
        <div className="flex min-h-[56px] items-center gap-2 px-2">
          <Link
            href="/admin/whatsapp"
            aria-label={t.back}
            onClick={(e) => {
              if (!isPlainClick(e)) return;
              e.preventDefault();
              backToList();
            }}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-ink hover:bg-fill lg:hidden"
          >
            <ArrowIcon size={22} className="-scale-x-100" />
          </Link>
          <Avatar name={conv.customer_name} waId={conv.wa_id} seed={conv.wa_id ?? conv.wa_user_id ?? conv.id} size={40} />
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-[16px] font-semibold text-ink">{name}</h1>
            <p className="truncate text-[12px] text-muted">
              {phone ? <span dir="ltr">{phone}</span> : ti.noPhone}
              {" · "}
              {refreshing ? <span className="text-[var(--chat-brand)]">{t.refreshing} · </span> : null}
              <span className={win.open ? "text-[var(--chat-brand)]" : ""}>
                {win.open ? t.windowOpenUntil.replace("{time}", waClock(win.until)) : win.never ? t.windowNever : t.windowClosed}
              </span>
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 px-2 pb-2">
          {conv.needs_attention ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction("mark_handled")}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full bg-[var(--chat-brand)] px-4 text-[14px] font-semibold text-white disabled:opacity-60"
            >
              <CheckIcon size={18} />
              {t.handled}
            </button>
          ) : (
            <span className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full bg-fill px-4 text-[14px] font-semibold text-muted" aria-disabled="true">
              <CheckIcon size={18} />
              {t.handledDone}
            </span>
          )}
          {waMe ? (
            <a
              href={waMe}
              {...(waNewTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full bg-[var(--chat-panel)] px-4 text-[14px] font-semibold text-ink ring-1 ring-[var(--chat-divider)]"
            >
              <ChatIcon size={18} className="text-[var(--chat-brand)]" />
              {t.openWhatsApp}
            </a>
          ) : null}
          <button
            type="button"
            disabled={busy}
            aria-pressed={mode.kind === "bot"}
            title={mode.kind === "bot" ? t.botOnHint : t.botOffHint}
            onClick={() => void runAction(mode.kind === "bot" ? "stop_bot" : "return_to_bot")}
            className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-full px-4 text-[14px] font-semibold ring-1 disabled:opacity-60 ${
              mode.kind === "bot"
                ? "bg-[var(--hue-sky-bg)] text-[var(--hue-sky-fg)] ring-transparent"
                : "bg-[var(--chat-panel)] text-muted ring-[var(--chat-divider)]"
            }`}
          >
            <BotIcon size={18} />
            {mode.kind === "bot" ? t.botOn : t.botOff}
          </button>
          <div className="relative">
            <button
              type="button"
              onClick={() => setMoreOpen((v) => !v)}
              aria-label={t.more}
              aria-expanded={moreOpen}
              aria-haspopup="menu"
              className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--chat-panel)] text-ink ring-1 ring-[var(--chat-divider)]"
            >
              <MoreIcon size={20} />
            </button>
            {moreOpen ? (
              <>
                <button type="button" aria-hidden tabIndex={-1} className="fixed inset-0 z-30 cursor-default" onClick={() => setMoreOpen(false)} />
                <div role="menu" className="absolute end-0 top-12 z-40 w-64 overflow-hidden rounded-2xl bg-[var(--chat-panel)] py-1 shadow-xl ring-1 ring-[var(--chat-divider)]">
                  {tel ? (
                    <a role="menuitem" href={tel} className="flex min-h-[48px] items-center gap-3 px-4 text-[15px] hover:bg-[var(--chat-row-hover)]">
                      <PhoneIcon size={20} />
                      {t.call}
                    </a>
                  ) : null}
                  {canRecordSale ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        setSaleOpen(true);
                      }}
                      className="flex min-h-[48px] w-full items-center gap-3 px-4 text-start text-[15px] hover:bg-[var(--chat-row-hover)]"
                    >
                      <SaleIcon size={20} />
                      {t.recordSale}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      setDialog("ad");
                    }}
                    className="flex min-h-[48px] w-full items-center gap-3 px-4 text-start text-[15px] hover:bg-[var(--chat-row-hover)]"
                  >
                    <MoreIcon size={20} />
                    {t.adInfo}
                  </button>
                  {conv.attention_reason ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        setDialog("reason");
                      }}
                      className="flex min-h-[48px] w-full items-center gap-3 px-4 text-start text-[15px] hover:bg-[var(--chat-row-hover)]"
                    >
                      <MoreIcon size={20} />
                      {t.attentionReason}
                    </button>
                  ) : null}
                </div>
              </>
            ) : null}
          </div>
        </div>
        {order ? (
          <div className="px-2 pb-2">
            <Link
              href={`/admin/orders?open=${order.id}`}
              className="inline-flex min-h-[32px] items-center gap-1.5 rounded-full bg-[var(--accent-muted)] px-3 text-[13px] font-semibold text-brand"
            >
              <OrdersIcon size={16} />
              {(order.short_code ? t.orderChip.replace("{code}", order.short_code) : t.orderChipNoCode).replace(
                "{status}",
                (a.orderStatus as Record<string, string>)[order.status] ?? order.status,
              )}
            </Link>
          </div>
        ) : null}
      </header>

      {/* Messages: the only scrolling part. */}
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollerRef}
          onScroll={onScroll}
          className="wa-chat-bg h-full overflow-y-auto overscroll-contain"
          role="log"
          aria-live="polite"
          aria-label={t.messagesLog}
        >
          <div ref={contentRef} className="pb-3 pt-2">
            {hasOlder ? (
              <div ref={topRef} className="flex justify-center py-3">
                {loadingOlder ? (
                  <ZeinaLoader size="sm" block={false} delayMs={0} />
                ) : (
                  <button type="button" onClick={() => void loadOlder()} className="rounded-full bg-[var(--chat-day)] px-3 py-1 text-[12px] text-muted shadow-sm">
                    {a.orders.loadMore}
                  </button>
                )}
              </div>
            ) : null}
            {view.length === 0 ? (
              <p className="mx-auto mt-10 w-fit rounded-lg bg-[var(--chat-day)] px-3 py-1.5 text-[13px] text-muted">{ti.noMessages}</p>
            ) : null}
            {view.map((item) =>
              item.kind === "day" ? (
                <div key={item.key} className="sticky top-1 z-[1] my-2 flex justify-center">
                  <span className="rounded-lg bg-[var(--chat-day)] px-3 py-1 text-[12.5px] text-muted shadow-sm">{item.label}</span>
                </div>
              ) : (
                <MessageBubble
                  key={item.key}
                  m={item.m}
                  tail={item.tail}
                  senderLabel={item.senderLabel}
                  reactions={item.reactions}
                  deleted={item.deleted}
                  editedText={item.editedText}
                  quote={item.quote}
                  fresh={fresh.has(item.m.id) || Boolean(item.m.local && item.m.local.state === "sending" && item.m.local.progress == null)}
                  incomingAvatar={item.m.direction === "in" && item.m.type === "audio" ? incomingAvatar : null}
                  onOpenMedia={openMedia}
                  onReply={reply}
                  onMenu={openMenu}
                  onJump={jumpTo}
                  onRetry={retry}
                />
              ),
            )}
          </div>
        </div>
        {!atBottom ? (
          <button
            type="button"
            onClick={() => {
              setNewCount(0);
              scrollToBottom(true);
            }}
            aria-label={newCount ? t.newMessages.replace("{count}", String(newCount)) : t.scrollDown}
            className="absolute bottom-3 start-3 flex h-11 w-11 items-center justify-center rounded-full bg-[var(--chat-panel)] text-muted shadow-lg"
          >
            <ArrowDownIcon size={20} />
            {newCount ? (
              <span className="absolute -top-1.5 -end-1.5 min-w-[20px] rounded-full bg-[var(--chat-brand)] px-1 text-center text-[11px] font-bold leading-5 text-white">
                {newCount}
              </span>
            ) : null}
          </button>
        ) : null}
      </div>

      <Composer
        draftKey={conv.id}
        canReply={canReply}
        windowOpen={win.open}
        replyTo={replyTo}
        onCancelReply={() => setReplyTo(null)}
        onSendText={sendText}
        onSendFiles={sendFiles}
        onSendVoice={sendVoice}
        onOpenTemplates={() => setTemplatesOpen(true)}
      />

      {menu ? <MessageMenu menu={menu} canReply={canReply && win.open} onClose={() => setMenu(null)} onReply={reply} /> : null}
      {viewer ? <MediaViewer items={viewer.items} index={viewer.index} onClose={() => setViewer(null)} /> : null}
      {templatesOpen ? <TemplatePicker onClose={() => setTemplatesOpen(false)} onSend={sendTemplate} /> : null}
      {saleOpen ? <WhatsAppSaleForm open onClose={() => setSaleOpen(false)} initialPhone={conv.wa_id ? `+${conv.wa_id}` : null} /> : null}
      {dialog ? (
        <InfoDialog title={dialog === "ad" ? t.adInfo : t.attentionReason} onClose={() => setDialog(null)}>
          {dialog === "ad" ? (
            conv.ctwa_clid ? (
              <div className="space-y-1 text-[14px]">
                <p>{ti.adClick}</p>
                {ad?.headline ? <p className="font-semibold" dir="auto">{ad.headline}</p> : null}
                {ad?.sourceId ? <p className="text-muted" dir="ltr">{ad.sourceId}</p> : null}
                {ad?.sourceUrl ? (
                  <a href={ad.sourceUrl} target="_blank" rel="noopener noreferrer" className="block break-all text-info underline" dir="ltr">
                    {ad.sourceUrl}
                  </a>
                ) : null}
                {conv.ad_referral_at ? <p className="text-muted">{formatDateTimeAr(conv.ad_referral_at)}</p> : null}
              </div>
            ) : (
              <p className="text-[14px] text-muted">{ti.adNoClick}</p>
            )
          ) : (
            <p className="whitespace-pre-wrap text-[14px]" dir="auto">{conv.attention_reason}</p>
          )}
        </InfoDialog>
      ) : null}
    </div>
  );
}

function InfoDialog({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[120] flex items-end justify-center bg-[var(--overlay)] sm:items-center sm:p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="w-full max-w-md rounded-t-2xl bg-[var(--chat-panel)] p-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] text-ink sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-[17px] font-bold">{title}</h2>
          <button type="button" onClick={onClose} aria-label={t.close} className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-[var(--chat-bar)]" autoFocus>
            <CloseIcon size={20} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** Long press / right click on a message: reply, copy, download. */
function MessageMenu({
  menu,
  canReply,
  onClose,
  onReply,
}: {
  menu: { m: DisplayMessage; x: number; y: number };
  canReply: boolean;
  onClose: () => void;
  onReply: (m: DisplayMessage) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: menu.x, top: menu.y });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    setPos({
      left: Math.min(Math.max(8, menu.x - w / 2), window.innerWidth - w - 8),
      top: Math.min(Math.max(8, menu.y), window.innerHeight - h - 8),
    });
    el.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, [menu.x, menu.y]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const m = menu.m;
  const text = m.text?.trim();
  const item = "flex min-h-[48px] w-full items-center gap-3 px-4 text-start text-[15px] hover:bg-[var(--chat-row-hover)] focus:bg-[var(--chat-row-hover)] outline-none";
  return (
    <>
      <button type="button" aria-hidden tabIndex={-1} className="fixed inset-0 z-[90] cursor-default bg-black/10" onClick={onClose} />
      <div ref={ref} role="menu" aria-label={t.messageActions} className="fixed z-[95] w-52 overflow-hidden rounded-2xl bg-[var(--chat-panel)] py-1 text-ink shadow-2xl ring-1 ring-[var(--chat-divider)]" style={pos}>
        {canReply && m.wamid ? (
          <button
            type="button"
            role="menuitem"
            className={item}
            onClick={() => {
              onReply(m);
              onClose();
            }}
          >
            <ReplyIcon size={20} />
            {t.reply}
          </button>
        ) : null}
        {text ? (
          <button
            type="button"
            role="menuitem"
            className={item}
            onClick={() => {
              void navigator.clipboard?.writeText(text).then(() => toast.success(t.copied));
              onClose();
            }}
          >
            <CopyIcon size={20} />
            {t.copy}
          </button>
        ) : null}
        {m.media_url ? (
          <a role="menuitem" className={item} href={m.media_url} download target="_blank" rel="noreferrer" onClick={onClose}>
            <DownloadIcon size={20} />
            {t.download}
          </a>
        ) : null}
        <button type="button" role="menuitem" className={item} onClick={onClose}>
          <CloseIcon size={20} />
          {t.close}
        </button>
      </div>
    </>
  );
}
