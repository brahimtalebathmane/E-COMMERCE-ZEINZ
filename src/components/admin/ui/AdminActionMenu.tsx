"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ConfirmDialog } from "@/components/admin/ConfirmDialog";
import { AdminSheet, useIsDesktop } from "./AdminSheet";

export type AdminMenuItem = {
  label: string;
  /** Either an action or a link. */
  onSelect?: () => void;
  href?: string;
  external?: boolean;
  icon?: ReactNode;
  /** Red, and listed last after a divider. */
  tone?: "danger";
  disabled?: boolean;
  /** Asked before onSelect runs (every destructive action should have one). */
  confirm?: { title: string; message: string; confirmLabel?: string };
  hidden?: boolean;
};

function DotsIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <circle cx="5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="19" cy="12" r="1.8" />
    </svg>
  );
}

/**
 * The secondary actions of a card or row (redesign 2026-12-25): one quiet
 * «⋯» button. A popover on a computer, a bottom sheet on the phone.
 * Destructive actions sit last, in red, behind a confirmation.
 * Clicks never reach the card underneath (cards open on tap).
 */
export function AdminActionMenu({
  items,
  label = "إجراءات أخرى",
  title,
  trigger,
  className = "",
  align = "end",
}: {
  items: AdminMenuItem[];
  label?: string;
  /** Sheet title on the phone. */
  title?: ReactNode;
  /** Custom trigger content (default: ⋯ icon). */
  trigger?: ReactNode;
  className?: string;
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<AdminMenuItem | null>(null);
  const desktop = useIsDesktop();
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [popStyle, setPopStyle] = useState<CSSProperties | null>(null);
  const menuId = useId();
  const visible = items.filter((i) => !i.hidden);
  const normal = visible.filter((i) => i.tone !== "danger");
  const danger = visible.filter((i) => i.tone === "danger");

  // Computer: the popover is drawn in <body> at the button's place, so a card
  // with overflow hidden (tables) never clips it. It opens upwards near the bottom.
  useEffect(() => {
    if (!open || !desktop) return;
    const place = () => {
      const r = buttonRef.current?.getBoundingClientRect();
      if (!r) return;
      const rtl = getComputedStyle(buttonRef.current as Element).direction === "rtl";
      const style: CSSProperties = { position: "fixed", zIndex: 120 };
      const alignLeft = (align === "end") === rtl;
      if (alignLeft) style.left = Math.max(8, r.left);
      else style.right = Math.max(8, window.innerWidth - r.right);
      if (r.bottom + 260 > window.innerHeight && r.top > 260) style.bottom = window.innerHeight - r.top + 6;
      else style.top = r.bottom + 6;
      setPopStyle(style);
    };
    place();
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (wrapRef.current?.contains(t) || popRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onScroll = () => setOpen(false);
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [open, desktop, align]);

  if (visible.length === 0) return null;

  function choose(item: AdminMenuItem) {
    if (item.disabled) return;
    setOpen(false);
    if (item.href) return;
    if (item.confirm) {
      setPending(item);
      return;
    }
    item.onSelect?.();
  }

  const rowClass = (item: AdminMenuItem) =>
    `flex min-h-[48px] w-full touch-manipulation items-center gap-3 px-4 text-start text-[16px] transition-colors hover:bg-fill disabled:opacity-50 md:min-h-[40px] md:rounded-lg md:px-3 md:text-[14px] ${
      item.tone === "danger" ? "text-danger" : "text-ink"
    }`;

  const renderItem = (item: AdminMenuItem) =>
    item.href && !item.href.startsWith("/") ? (
      // Absolute / app links (wa.me, intent://, whatsapp-smb://): a plain link so the tap opens it directly.
      <a
        key={item.label}
        href={item.href}
        target={item.external ? "_blank" : undefined}
        rel={item.external ? "noopener noreferrer" : undefined}
        role="menuitem"
        className={rowClass(item)}
        onClick={() => setOpen(false)}
      >
        {item.icon ? <span className="shrink-0 opacity-80">{item.icon}</span> : null}
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
      </a>
    ) : item.href ? (
      <Link
        key={item.label}
        href={item.href}
        target={item.external ? "_blank" : undefined}
        rel={item.external ? "noopener noreferrer" : undefined}
        role="menuitem"
        className={rowClass(item)}
        onClick={() => setOpen(false)}
      >
        {item.icon ? <span className="shrink-0 opacity-80">{item.icon}</span> : null}
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
      </Link>
    ) : (
      <button
        key={item.label}
        type="button"
        role="menuitem"
        disabled={item.disabled}
        className={rowClass(item)}
        onClick={() => choose(item)}
      >
        {item.icon ? <span className="shrink-0 opacity-80">{item.icon}</span> : null}
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
      </button>
    );

  const list = (
    <>
      {normal.map(renderItem)}
      {normal.length > 0 && danger.length > 0 ? <div className="my-1 h-px bg-[var(--admin-border)]" role="separator" /> : null}
      {danger.map(renderItem)}
    </>
  );

  return (
    <div
      ref={wrapRef}
      className={`relative inline-flex ${className}`}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
        className={trigger ? "admin-btn-secondary !min-h-[40px] !px-3 !text-[14px]" : "admin-icon-btn"}
      >
        {trigger ?? <DotsIcon />}
      </button>

      {open && desktop && popStyle
        ? createPortal(
            <div className="admin-shell" dir="rtl" lang="ar">
              <div
                ref={popRef}
                id={menuId}
                role="menu"
                style={popStyle}
                className="min-w-[13rem] max-w-[18rem] rounded-xl border border-line bg-[var(--admin-elevated)] p-1.5 shadow-[var(--admin-shadow-lg)]"
                onClick={(e) => e.stopPropagation()}
              >
                {list}
              </div>
            </div>,
            document.body,
          )
        : null}

      {open && !desktop ? (
        <AdminSheet title={title ?? label} onClose={() => setOpen(false)}>
          <div id={menuId} role="menu" className="-mx-4 -my-4 divide-y divide-line">
            {normal.map(renderItem)}
            {danger.map(renderItem)}
          </div>
        </AdminSheet>
      ) : null}

      <ConfirmDialog
        open={pending !== null}
        title={pending?.confirm?.title ?? ""}
        message={pending?.confirm?.message ?? ""}
        confirmLabel={pending?.confirm?.confirmLabel ?? pending?.label ?? "تأكيد"}
        cancelLabel="إلغاء"
        tone={pending?.tone === "danger" ? "danger" : "default"}
        onConfirm={() => {
          const item = pending;
          setPending(null);
          item?.onSelect?.();
        }}
        onCancel={() => setPending(null)}
      />
    </div>
  );
}
