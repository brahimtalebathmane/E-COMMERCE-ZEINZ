"use client";

import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";

type Status = "SUBSCRIBED" | "TIMED_OUT" | "CLOSED" | "CHANNEL_ERROR" | `${string}`;

type Options = {
  /** Builds the channel and calls `.subscribe(onStatus)` on it. */
  build: (onStatus: (status: Status) => void) => RealtimeChannel;
  /** Each time the channel is joined (first join included). */
  onSubscribed?: (first: boolean) => void;
  /** Window focus while the tab stays visible (the channel is left as it is). */
  onFocus?: () => void;
  /** The channel was closed because the tab was hidden or the page left. */
  onClose?: () => void;
};

/**
 * One Realtime channel that is open only while the page is visible: it is
 * removed (not only unsubscribed) when the tab is hidden or the page is left,
 * opened again when the tab is shown, and never opened twice. Every
 * postgres_changes subscriber keeps the Realtime server polling the database,
 * so a hidden tab costs nothing now. The caller catches up in `onSubscribed`.
 * Returns the cleanup for useEffect.
 */
export function keepChannelWhileVisible(supabase: SupabaseClient, { build, onSubscribed, onFocus, onClose }: Options): () => void {
  let channel: RealtimeChannel | null = null;
  let disposed = false;
  let joinedOnce = false;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const close = () => {
    if (retry) {
      clearTimeout(retry);
      retry = null;
    }
    const c = channel;
    channel = null;
    if (c) void supabase.removeChannel(c);
  };

  const open = () => {
    if (disposed || channel || document.visibilityState === "hidden") return;
    let self: RealtimeChannel | null = null;
    self = build((status) => {
      if (disposed || channel !== self) return;
      if (status === "SUBSCRIBED") {
        const first = !joinedOnce;
        joinedOnce = true;
        onSubscribed?.(first);
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        close();
        retry = setTimeout(() => {
          retry = null;
          open();
        }, 2000);
      }
    });
    channel = self;
  };

  const hide = () => {
    if (channel) onClose?.();
    close();
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") hide();
    else open();
  };
  const onWindowFocus = () => {
    if (!channel) open();
    else onFocus?.();
  };
  const onPageHide = () => hide();
  const onPageShow = () => open();

  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("focus", onWindowFocus);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  open();

  return () => {
    disposed = true;
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("focus", onWindowFocus);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
    close();
  };
}
