"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { adminAr as a } from "@/locales/admin-ar";
import {
  fetchChat,
  peekChat,
  readChat,
  URL_REUSE_MS,
  writeChat,
  type CachedChat,
  type FreshChat,
} from "@/lib/whatsapp-inbox/chat-cache";
import { backToList } from "@/lib/whatsapp-inbox/chat-nav";
import type { WaConversationRow, WaMessageView } from "@/lib/whatsapp-inbox/view";
import { ArrowIcon } from "@/components/admin/AdminIcons";
import { ConversationView, type IncomingUpdate } from "./[id]/ConversationView";
import { signMediaAction } from "./[id]/send-actions";
import { staffNamesAction } from "./[id]/message-actions";

const t = a.whatsappChat;

/** Staff names are the same in every chat: kept for the whole session. */
const knownNames: Record<string, string> = {};

export type ChatPermissions = { canReply: boolean; canRecordSale: boolean; selfId: string | null };

type State =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "failed" }
  | { kind: "ready"; chat: CachedChat; fromCache: boolean };

/**
 * The open chat, read in the browser: the cached copy first (instant), then
 * the newest messages from Supabase in the background. Media links and staff
 * names come after the messages are on screen. Keyed by the chat id in
 * ChatShell, so a late answer for another chat can never reach this one.
 */
export function ChatPane({ id, canReply, canRecordSale, selfId }: { id: string } & ChatPermissions) {
  const [state, setState] = useState<State>(() => {
    const hit = peekChat(id);
    return hit ? { kind: "ready", chat: hit, fromCache: true } : { kind: "loading" };
  });
  const [incoming, setIncoming] = useState<IncomingUpdate | null>(null);
  const [names, setNames] = useState<Record<string, string>>(() => ({ ...knownNames }));
  const [refreshing, setRefreshing] = useState(true);
  const seq = useRef(0);
  const alive = useRef(true);
  const snapshot = useRef<CachedChat | null>(state.kind === "ready" ? state.chat : null);

  const loadNames = useCallback(async (messages: Array<{ sent_by?: string | null }>) => {
    const missing = [
      ...new Set(messages.map((m) => m.sent_by).filter((v): v is string => typeof v === "string" && v.length > 0 && !(v in knownNames))),
    ];
    if (!missing.length && (!selfId || selfId in knownNames)) return;
    const res = await staffNamesAction(missing).catch(() => ({} as Record<string, string>));
    Object.assign(knownNames, res);
    if (alive.current) setNames({ ...knownNames });
  }, [selfId]);

  const signMissing = useCallback(async (messages: WaMessageView[]) => {
    const ids = messages.filter((m) => m.media_status === "stored" && m.media_path && !m.media_url).map((m) => m.id).slice(-50);
    if (!ids.length) return;
    const urls = await signMediaAction(ids).catch(() => ({} as Record<string, string>));
    if (!alive.current || !Object.keys(urls).length) return;
    seq.current += 1;
    setIncoming({ seq: seq.current, messages: [], conversation: null, truncated: false, replace: false, urls, signedAt: Date.now() });
  }, []);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    let cached = snapshot.current;
    if (!cached) {
      // After a reload: the copy kept on the device, while the network answers.
      const stored = await readChat(id);
      if (!alive.current) return;
      if (stored) {
        cached = stored;
        snapshot.current = stored;
        setState({ kind: "ready", chat: stored, fromCache: true });
      }
    }
    const fresh: FreshChat | null = await fetchChat(id);
    if (!alive.current) return;
    setRefreshing(false);
    if (!fresh) {
      if (!cached) setState({ kind: "failed" });
      return;
    }
    if (!fresh.conversation) {
      setState({ kind: "missing" });
      return;
    }
    const freshViews: WaMessageView[] = fresh.messages.map((m) => ({ ...m, media_url: null }));
    if (!cached) {
      const chat: CachedChat = {
        conversation: fresh.conversation,
        messages: freshViews,
        truncated: fresh.truncated,
        order: fresh.order,
        savedAt: Date.now(),
        urlsExpireAt: 0,
      };
      snapshot.current = chat;
      setState({ kind: "ready", chat, fromCache: false });
      writeChat(id, chat);
    } else {
      // The cached copy and the newest page do not overlap: start from the newest page
      // (older ones load on scroll), so no gap is left in the middle.
      const newestCached = cached.messages[cached.messages.length - 1]?.sent_at;
      const oldestFresh = freshViews[0]?.sent_at;
      const gap = Boolean(fresh.truncated && newestCached && oldestFresh && Date.parse(oldestFresh) > Date.parse(newestCached));
      seq.current += 1;
      setIncoming({
        seq: seq.current,
        messages: freshViews,
        conversation: fresh.conversation,
        truncated: fresh.truncated,
        replace: gap,
        order: fresh.order,
        signedAt: 0,
      });
    }
    void loadNames(fresh.messages);
    const known = new Map((cached?.messages ?? []).map((m) => [m.id, m]));
    const urlsValid = Boolean(cached && Date.now() < cached.urlsExpireAt);
    void signMissing(
      freshViews.map((m) => {
        const old = known.get(m.id);
        return urlsValid && old?.media_url && old.media_path === m.media_path ? { ...m, media_url: old.media_url } : m;
      }),
    );
  }, [id, loadNames, signMissing]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
    };
  }, [refresh]);

  const onSnapshot = useCallback(
    (s: { conversation: WaConversationRow; messages: WaMessageView[]; truncated: boolean; order: CachedChat["order"]; signedAt: number }) => {
      const prev = snapshot.current;
      const chat: CachedChat = {
        conversation: s.conversation,
        messages: s.messages,
        truncated: s.truncated,
        order: s.order,
        savedAt: Date.now(),
        urlsExpireAt: urlsExpiry(prev, s.signedAt),
      };
      snapshot.current = chat;
      writeChat(id, chat);
    },
    [id],
  );

  if (state.kind !== "ready") {
    return <PaneMessage kind={state.kind} onRetry={() => void refresh()} />;
  }
  const chat = state.chat;
  return (
    <ConversationView
      key={id}
      conversation={chat.conversation}
      messages={chat.messages}
      truncated={chat.truncated}
      canReply={canReply}
      canRecordSale={canRecordSale}
      staffNames={names}
      selfId={selfId}
      order={chat.order}
      incoming={incoming}
      refreshing={refreshing && state.fromCache}
      onSnapshot={onSnapshot}
    />
  );
}

/** The earliest expiry among the links still shown: the copy's own, or the ones signed now. */
function urlsExpiry(prev: CachedChat | null, signedAt: number): number {
  const fromNew = signedAt ? signedAt + URL_REUSE_MS : Infinity;
  const fromPrev = prev && prev.urlsExpireAt > Date.now() ? prev.urlsExpireAt : Infinity;
  const at = Math.min(fromNew, fromPrev);
  return Number.isFinite(at) ? at : 0;
}

/** Skeleton while a chat that was never opened on this device is read (no blank screen). */
function PaneMessage({ kind, onRetry }: { kind: "loading" | "missing" | "failed"; onRetry: () => void }) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--chat-bg)]">
      <header className="shrink-0 border-b border-[var(--chat-divider)] bg-[var(--chat-bar)] pt-[env(safe-area-inset-top)]">
        <div className="flex min-h-[56px] items-center gap-2 px-2">
          <button type="button" onClick={backToList} aria-label={t.back} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-ink lg:hidden">
            <ArrowIcon size={22} className="-scale-x-100" />
          </button>
          <span className="h-10 w-10 shrink-0 rounded-full bg-fill" />
          <span className="h-4 w-40 rounded bg-fill" />
        </div>
      </header>
      <div className="wa-chat-bg flex min-h-0 flex-1 flex-col justify-end gap-2 p-3" aria-busy={kind === "loading"}>
        {kind === "loading" ? (
          <>
            <span className="h-9 w-[55%] self-start rounded-lg bg-[var(--bubble-in)] opacity-70" />
            <span className="h-9 w-[45%] self-end rounded-lg bg-[var(--bubble-out)] opacity-70" />
            <span className="h-14 w-[62%] self-start rounded-lg bg-[var(--bubble-in)] opacity-70" />
            <span className="h-9 w-[38%] self-end rounded-lg bg-[var(--bubble-out)] opacity-70" />
          </>
        ) : (
          <div className="mx-auto mb-10 flex max-w-xs flex-col items-center gap-3 rounded-xl bg-[var(--chat-day)] p-4 text-center text-[14px] text-muted">
            <p>{kind === "missing" ? t.chatNotFound : t.chatLoadFailed}</p>
            {kind === "failed" ? (
              <button type="button" onClick={onRetry} className="min-h-[44px] rounded-full bg-[var(--chat-brand)] px-5 font-semibold text-white">
                {t.retry}
              </button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
