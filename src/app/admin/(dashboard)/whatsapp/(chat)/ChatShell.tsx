"use client";

import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { bindChatCache } from "@/lib/whatsapp-inbox/chat-cache";
import type { ChatPermissions } from "./ChatPane";

/** The chat code loads after the list (idle time, or on the first tap), not with it. */
const loadPane = () => import("./ChatPane").then((m) => m.ChatPane);
const ChatPane = dynamic(loadPane, { ssr: false, loading: () => <div className="wa-chat-bg h-full" /> });

const UUID_IN_PATH = /\/admin\/whatsapp\/([0-9a-f-]{36})\/?$/i;

/**
 * Two panes, WhatsApp Web style. The open chat comes from the URL
 * (/admin/whatsapp/<id>): opening one from the list only changes the URL
 * (history.pushState, see chat-nav.ts) and ChatPane reads the chat in the
 * browser, cache first, so no server page is waited for.
 * Phone (< lg): only one pane at a time, each full screen; both stay mounted,
 * so going back shows the list exactly where it was. Desktop: list ~380px + chat.
 */
export function ChatShell({
  list,
  children,
  chat,
}: {
  list: React.ReactNode;
  children: React.ReactNode;
  chat: ChatPermissions;
}) {
  const pathname = usePathname() || "";
  const openId = UUID_IN_PATH.exec(pathname)?.[1]?.toLowerCase() ?? null;
  const open = Boolean(openId);

  // The device cache belongs to the signed-in user (another account starts empty).
  useEffect(() => {
    void bindChatCache(chat.selfId);
  }, [chat.selfId]);

  // Fetch the chat code while the phone is idle, so the first tap opens at once.
  useEffect(() => {
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
    if (w.requestIdleCallback) w.requestIdleCallback(() => void loadPane(), { timeout: 3000 });
    else window.setTimeout(() => void loadPane(), 1500);
  }, []);

  // Keeps the composer above the keyboard on iOS (Android already resizes the page).
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const keyboard = window.innerHeight - vv.height > 80;
        if (keyboard) root.style.setProperty("--wa-vvh", `${Math.round(vv.height)}px`);
        else root.style.removeProperty("--wa-vvh");
      });
    };
    update();
    vv.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(frame);
      vv.removeEventListener("resize", update);
      root.style.removeProperty("--wa-vvh");
    };
  }, []);

  return (
    <div className="flex h-full min-h-0 w-full overflow-hidden bg-[var(--chat-panel)]">
      <section
        aria-label="المحادثات"
        className={`${open ? "hidden lg:flex" : "flex"} h-full min-h-0 w-full flex-col border-[var(--chat-divider)] pb-[calc(54px+env(safe-area-inset-bottom))] lg:w-[380px] lg:shrink-0 lg:border-e lg:pb-0`}
      >
        {list}
      </section>
      <section className={`${open ? "flex" : "hidden lg:flex"} h-full min-h-0 min-w-0 flex-1 flex-col`}>
        {openId ? <ChatPane key={openId} id={openId} {...chat} /> : children}
      </section>
    </div>
  );
}
