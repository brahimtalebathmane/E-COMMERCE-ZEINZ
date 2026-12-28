"use client";

/**
 * Opening a chat from the inbox list without a server round trip: the URL
 * changes with history.pushState (Next.js keeps usePathname in sync and
 * restores the entry on back/forward), and ChatShell renders the chat from
 * the pathname with ChatPane, which reads the data itself.
 */

const CHAT_PATH = /^\/admin\/whatsapp\/[0-9a-f-]{36}\/?$/i;
let openedFromList = false;

export function chatHref(id: string): string {
  return `/admin/whatsapp/${id}`;
}

export function openChat(id: string): void {
  const href = chatHref(id);
  if (window.location.pathname === href) return;
  const desktop = window.matchMedia("(min-width: 1024px)").matches;
  // Desktop, one chat to another: the list stays beside it, so no new history step.
  if (desktop && CHAT_PATH.test(window.location.pathname)) {
    window.history.replaceState(null, "", href);
    return;
  }
  openedFromList = !CHAT_PATH.test(window.location.pathname);
  window.history.pushState(null, "", href);
}

/** The chat's back arrow (phone): the list at the same scroll position. */
export function backToList(): void {
  if (openedFromList) {
    openedFromList = false;
    window.history.back();
    return;
  }
  window.history.pushState(null, "", "/admin/whatsapp");
}

/** Plain left click on a link (not a new tab / window). */
export function isPlainClick(e: React.MouseEvent): boolean {
  return !e.defaultPrevented && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}
