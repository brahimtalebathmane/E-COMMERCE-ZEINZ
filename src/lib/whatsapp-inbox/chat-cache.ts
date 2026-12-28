"use client";

import { createClient } from "@/lib/supabase/client";
import {
  WA_CONVERSATION_SELECT,
  WA_MESSAGE_SELECT,
  type WaConversationRow,
  type WaMessageRow,
  type WaMessageView,
} from "@/lib/whatsapp-inbox/view";

/**
 * Chats already opened on this device: shown at once from memory (or from
 * IndexedDB after a reload), then refreshed in the background. Kept per user:
 * a different account on the same device starts from an empty cache, and the
 * logout clears it (clearChatCache).
 */

export type LinkedOrder = { id: string; short_code: string | null; status: string };

export type CachedChat = {
  conversation: WaConversationRow;
  /** Oldest first. media_url is a signed URL, valid until urlsExpireAt. */
  messages: WaMessageView[];
  truncated: boolean;
  order: LinkedOrder | null;
  savedAt: number;
  /** When the signed media URLs in `messages` stop working (ms). */
  urlsExpireAt: number;
};

/** First read of a chat: the newest 30 messages (older ones on scroll up). */
export const FIRST_PAGE = 30;
/** Messages kept per cached chat. */
const KEEP_MESSAGES = 60;
/** Chats kept on the device. */
const KEEP_CHATS = 40;
/** Signed URLs are made for 1 hour; reused for 50 minutes. */
export const URL_REUSE_MS = 50 * 60 * 1000;

const DB_NAME = "zeinz-wa-chats";
const STORE = "chats";
const META_KEY = "__owner";

const memory = new Map<string, CachedChat>();
let ownerId: string | null = null;
let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(null);
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function idb<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | null> {
  return openDb().then(
    (db) =>
      new Promise<T | null>((resolve) => {
        if (!db) return resolve(null);
        try {
          const tx = db.transaction(STORE, mode);
          const req = run(tx.objectStore(STORE));
          tx.oncomplete = () => resolve(req ? (req.result as T) : null);
          tx.onerror = () => resolve(null);
          tx.onabort = () => resolve(null);
        } catch {
          resolve(null);
        }
      }),
  );
}

/**
 * Binds the cache to the signed-in user. Another user than the one who filled
 * it: everything is dropped first (memory and IndexedDB).
 */
export async function bindChatCache(userId: string | null): Promise<void> {
  if (!userId || ownerId === userId) return;
  const stored = await idb<string>("readonly", (s) => s.get(META_KEY));
  if (stored && stored !== userId) await clearChatCache();
  ownerId = userId;
  await idb("readwrite", (s) => s.put(userId, META_KEY));
}

/** Logout / account switch: nothing of the previous account stays on the device. */
export async function clearChatCache(): Promise<void> {
  memory.clear();
  inflight.clear();
  ownerId = null;
  await idb("readwrite", (s) => s.clear());
}

function stripExpired(entry: CachedChat): CachedChat {
  if (Date.now() < entry.urlsExpireAt) return entry;
  return { ...entry, messages: entry.messages.map((m) => (m.media_url ? { ...m, media_url: null } : m)) };
}

/** Memory only (synchronous): used for the first paint. */
export function peekChat(id: string): CachedChat | null {
  const hit = memory.get(id);
  return hit ? stripExpired(hit) : null;
}

/** Memory, then IndexedDB. */
export async function readChat(id: string): Promise<CachedChat | null> {
  const hit = peekChat(id);
  if (hit) return hit;
  if (!ownerId) return null;
  const stored = await idb<CachedChat>("readonly", (s) => s.get(id));
  if (!stored || !stored.conversation) return null;
  memory.set(id, stored);
  return stripExpired(stored);
}

let pruneTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePrune() {
  if (pruneTimer) return;
  pruneTimer = setTimeout(() => {
    pruneTimer = null;
    void idb<IDBValidKey[]>("readonly", (s) => s.getAllKeys()).then(async (keys) => {
      const ids = (keys ?? []).filter((k): k is string => typeof k === "string" && k !== META_KEY);
      if (ids.length <= KEEP_CHATS) return;
      const entries = await Promise.all(ids.map((id) => idb<CachedChat>("readonly", (s) => s.get(id)).then((e) => [id, e?.savedAt ?? 0] as const)));
      const drop = entries.sort((x, y) => x[1] - y[1]).slice(0, entries.length - KEEP_CHATS);
      await idb("readwrite", (s) => {
        for (const [id] of drop) s.delete(id);
      });
    });
  }, 5000);
}

/** Saves a chat (last KEEP_MESSAGES messages) in memory and, for the bound user, in IndexedDB. */
export function writeChat(id: string, entry: Omit<CachedChat, "savedAt">): void {
  const messages = entry.messages
    .filter((m) => !m.id.startsWith("local:"))
    .slice(-KEEP_MESSAGES);
  const value: CachedChat = {
    ...entry,
    messages,
    truncated: entry.truncated || entry.messages.length > messages.length,
    savedAt: Date.now(),
  };
  memory.set(id, value);
  if (memory.size > KEEP_CHATS) {
    const oldest = [...memory.entries()].sort((x, y) => x[1].savedAt - y[1].savedAt)[0];
    if (oldest) memory.delete(oldest[0]);
  }
  if (!ownerId) return;
  void idb("readwrite", (s) => s.put(value, id));
  schedulePrune();
}

export type FreshChat = {
  conversation: WaConversationRow | null;
  messages: WaMessageRow[];
  truncated: boolean;
  order: LinkedOrder | null;
};

const inflight = new Map<string, { at: number; promise: Promise<FreshChat | null> }>();

/**
 * Reads a chat straight from Supabase with the user's own session (RLS:
 * view_whatsapp_conversations), without going through the Next.js server:
 * the conversation row, the newest 30 messages and the latest linked order,
 * in parallel. Signed media URLs and staff names are fetched afterwards.
 * Calls within 4 s for the same chat share one request (touch prefetch + open).
 */
export function fetchChat(id: string): Promise<FreshChat | null> {
  const running = inflight.get(id);
  if (running && Date.now() - running.at < 4000) return running.promise;
  const promise = (async (): Promise<FreshChat | null> => {
    const supabase = createClient();
    const [conv, msgs, order] = await Promise.all([
      supabase.from("wa_conversations").select(WA_CONVERSATION_SELECT).eq("id", id).maybeSingle(),
      supabase
        .from("wa_messages")
        .select(WA_MESSAGE_SELECT)
        .eq("conversation_id", id)
        .order("sent_at", { ascending: false })
        .limit(FIRST_PAGE),
      supabase
        .from("orders")
        .select("id, short_code, status")
        .eq("wa_conversation_id", id)
        .is("deleted_at", null)
        .order("ordered_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);
    if (conv.error || msgs.error) return null;
    const rows = ((msgs.data ?? []) as unknown as WaMessageRow[]).reverse();
    return {
      conversation: (conv.data as WaConversationRow | null) ?? null,
      messages: rows,
      truncated: rows.length === FIRST_PAGE,
      order: (order.data as LinkedOrder | null) ?? null,
    };
  })().catch(() => null);
  inflight.set(id, { at: Date.now(), promise });
  return promise;
}

/** Touch / hover on a list row: start reading the chat before the tap ends. */
export function prefetchChat(id: string): void {
  const hit = memory.get(id);
  if (hit && Date.now() - hit.savedAt < 15_000) return;
  void fetchChat(id);
}
