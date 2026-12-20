"use client";

import { useSelectedLayoutSegment } from "next/navigation";

/**
 * Two panes, WhatsApp Web style. The open chat is the [id] segment.
 * Phone (< lg): only one pane at a time, each full screen (the shell hides
 * its header; an open chat also hides the bottom tab bar, the list leaves
 * room for it). Desktop: list ~380px + chat, full height.
 */
export function ChatShell({ list, children }: { list: React.ReactNode; children: React.ReactNode }) {
  const segment = useSelectedLayoutSegment();
  const open = Boolean(segment && segment !== "__PAGE__");
  return (
    <div className="flex h-full min-h-0 w-full overflow-hidden bg-[var(--chat-panel)]">
      <section
        aria-label="المحادثات"
        className={`${open ? "hidden lg:flex" : "flex"} h-full min-h-0 w-full flex-col border-[var(--chat-divider)] pb-[calc(54px+env(safe-area-inset-bottom))] lg:w-[380px] lg:shrink-0 lg:border-e lg:pb-0`}
      >
        {list}
      </section>
      <section className={`${open ? "flex" : "hidden lg:flex"} h-full min-h-0 min-w-0 flex-1 flex-col`}>{children}</section>
    </div>
  );
}
