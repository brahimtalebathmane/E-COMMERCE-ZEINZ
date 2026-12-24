"use client";

import { createPortal } from "react-dom";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { CloseIcon } from "@/components/admin/AdminIcons";

/* ---------------------------------------------------------------------------
 * Page scroll lock shared by every sheet. Counted, so a sheet opened over
 * another one (details → edit) keeps the page locked until the last closes.
 * position:fixed on <body> is the only lock iOS Safari honours for touch.
 * ------------------------------------------------------------------------- */
let lockCount = 0;
let savedScrollY = 0;
let savedStyle: { position: string; top: string; width: string; overflow: string } | null = null;

function lockPage() {
  lockCount += 1;
  if (lockCount > 1 || typeof document === "undefined") return;
  const body = document.body;
  savedScrollY = window.scrollY;
  savedStyle = {
    position: body.style.position,
    top: body.style.top,
    width: body.style.width,
    overflow: body.style.overflow,
  };
  body.style.position = "fixed";
  body.style.top = `-${savedScrollY}px`;
  body.style.width = "100%";
  body.style.overflow = "hidden";
}

function unlockPage() {
  lockCount = Math.max(0, lockCount - 1);
  if (lockCount > 0 || typeof document === "undefined" || !savedStyle) return;
  const body = document.body;
  body.style.position = savedStyle.position;
  body.style.top = savedStyle.top;
  body.style.width = savedStyle.width;
  body.style.overflow = savedStyle.overflow;
  savedStyle = null;
  window.scrollTo(0, savedScrollY);
}

/* ---------------------------------------------------------------------------
 * Keyboard height. Android resizes the page (interactive-widget=resizes-content
 * in the admin layout); iOS only shrinks the visual viewport, so the sheet is
 * lifted by the part of the layout viewport the keyboard covers.
 * ------------------------------------------------------------------------- */
type Viewport = { height: number; keyboard: number };

function readViewport(): Viewport {
  if (typeof window === "undefined") return { height: 0, keyboard: 0 };
  const vv = window.visualViewport;
  if (!vv) return { height: window.innerHeight, keyboard: 0 };
  const keyboard = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
  return { height: Math.round(vv.height), keyboard };
}

function useVisualViewport(active: boolean): Viewport {
  const [vp, setVp] = useState<Viewport>({ height: 0, keyboard: 0 });
  useEffect(() => {
    if (!active) return;
    const update = () => setVp(readViewport());
    update();
    const vv = window.visualViewport;
    vv?.addEventListener("resize", update);
    vv?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      vv?.removeEventListener("resize", update);
      vv?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [active]);
  return vp;
}

/** True on screens of 768px and wider (Tailwind `md`). False on the server. */
export function useIsDesktop(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mq = window.matchMedia("(min-width: 768px)");
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    },
    () => window.matchMedia("(min-width: 768px)").matches,
    () => false,
  );
}

const mountSubscribe = () => () => {};

/**
 * The one dialog of the admin: a bottom sheet on the phone (< 768px), full
 * width, at most 90dvh, title and close fixed on top, the content scrolling,
 * and the footer (the confirm button) fixed at the bottom and always visible,
 * also above the keyboard. A centred dialog on wider screens.
 *
 * Rendered into <body>: the admin <main> keeps a transform from its fade-in
 * animation, and a `fixed` element inside a transformed parent is placed
 * against that parent instead of the screen.
 */
export function AdminSheet({
  open = true,
  title,
  subtitle,
  onClose,
  busy = false,
  closeLabel = "إغلاق",
  footer,
  children,
  size = "md",
  tone = "card",
  role = "dialog",
  zIndex = 100,
}: {
  open?: boolean;
  title: ReactNode;
  subtitle?: ReactNode;
  onClose: () => void;
  /** While true, the sheet cannot be closed (a save is running). */
  busy?: boolean;
  closeLabel?: string;
  /** Pinned under the scrolling content: the actions. */
  footer?: ReactNode;
  children: ReactNode;
  size?: "md" | "lg" | "xl";
  /** card: the panel is a card; plain: page background with card sections inside. */
  tone?: "card" | "plain";
  role?: "dialog" | "alertdialog";
  zIndex?: number;
}) {
  const mounted = useSyncExternalStore(mountSubscribe, () => true, () => false);
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(busy);
  const closeRef = useRef(onClose);
  const vp = useVisualViewport(open && mounted);

  useEffect(() => {
    busyRef.current = busy;
    closeRef.current = onClose;
  });

  useEffect(() => {
    if (!open) return;
    lockPage();
    const previous = document.activeElement as HTMLElement | null;
    panelRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busyRef.current) closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      unlockPage();
      previous?.focus?.({ preventScroll: true });
    };
  }, [open]);

  // The focused field stays in view when the keyboard opens or the sheet shrinks.
  useEffect(() => {
    const body = bodyRef.current;
    if (!open || !body) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reveal = (el: Element | null) => {
      if (!(el instanceof HTMLElement) || !body.contains(el)) return;
      if (!el.matches("input, select, textarea, [contenteditable='true']")) return;
      clearTimeout(timer);
      timer = setTimeout(() => el.scrollIntoView({ block: "center", behavior: "smooth" }), 280);
    };
    const onFocus = (e: FocusEvent) => reveal(e.target as Element);
    body.addEventListener("focusin", onFocus);
    reveal(document.activeElement);
    return () => {
      clearTimeout(timer);
      body.removeEventListener("focusin", onFocus);
    };
  }, [open, vp.height]);

  if (!open || !mounted) return null;

  const width = size === "xl" ? "md:max-w-2xl" : size === "lg" ? "md:max-w-xl" : "md:max-w-md";
  const panelBg = tone === "plain" ? "bg-[var(--background)]" : "bg-[var(--card)]";
  const maxHeight = vp.height > 0 ? `min(90dvh, ${Math.max(vp.height - 12, 240)}px)` : "90dvh";

  return createPortal(
    <div
      className="admin-shell fixed inset-0 flex items-end justify-center md:items-center md:p-4"
      style={{ zIndex, paddingBottom: vp.keyboard || undefined }}
      dir="rtl"
      lang="ar"
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label={closeLabel}
        className="absolute inset-0 bg-[var(--overlay)] md:backdrop-blur-[2px]"
        onClick={() => (busy ? null : onClose())}
      />
      <div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={{ maxHeight }}
        className={`relative flex w-full min-w-0 flex-col overflow-hidden rounded-t-[22px] ${panelBg} shadow-[var(--admin-shadow-lg)] outline-none md:rounded-2xl ${width}`}
      >
        <div className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-[var(--admin-border-strong)] md:hidden" aria-hidden />
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--admin-border)] px-4 pb-3 pt-2 md:px-5 md:pt-4">
          <div className="min-w-0 flex-1 pt-2">
            <h2 id={titleId} className="break-words text-base font-semibold text-[var(--foreground)]">
              {title}
            </h2>
            {subtitle ? <div className="mt-0.5 break-words text-xs text-[var(--muted)]">{subtitle}</div> : null}
          </div>
          <button
            type="button"
            aria-label={closeLabel}
            disabled={busy}
            onClick={onClose}
            className="-me-2 inline-flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full text-[var(--muted)] transition hover:bg-[var(--fill)] hover:text-[var(--foreground)] disabled:opacity-50"
          >
            <CloseIcon size={20} />
          </button>
        </div>

        <div
          ref={bodyRef}
          className={`min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-4 md:px-5 ${
            footer ? "" : "pb-[max(env(safe-area-inset-bottom),1rem)]"
          }`}
        >
          {children}
        </div>

        {footer ? (
          <div
            className={`shrink-0 border-t border-[var(--admin-border)] px-4 pt-3 md:px-5 md:pb-4 ${
              vp.keyboard > 0 ? "pb-3" : "pb-[max(env(safe-area-inset-bottom),0.75rem)]"
            }`}
          >
            {footer}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

/** The usual footer: cancel and confirm side by side, full width on the phone. */
export function AdminSheetActions({ children }: { children: ReactNode }) {
  return <div className="flex gap-2 [&>*]:min-w-0 [&>*]:flex-1 md:justify-end md:[&>*]:flex-none">{children}</div>;
}
