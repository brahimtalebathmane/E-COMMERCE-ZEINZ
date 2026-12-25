import Link from "next/link";
import type { ReactNode } from "react";

export type AdminTabItem = {
  href: string;
  label: ReactNode;
  active?: boolean;
  count?: number | null;
  /** Count shown in red (needs attention). */
  alert?: boolean;
};

/**
 * Page tabs (redesign 2026-12-25): a segmented control on a computer, a
 * scrolling row of pills on the phone. Plain links, so it works in server
 * components.
 */
export function AdminTabs({
  items,
  className = "",
  label,
  compact = false,
}: {
  items: AdminTabItem[];
  className?: string;
  label?: string;
  /** Inside a narrow panel (the inbox list): pills only, no outer margin. */
  compact?: boolean;
}) {
  return (
    <nav aria-label={label} className={`${compact ? "" : "mb-5"} ${className}`}>
      <div className={compact ? "-mx-3 flex gap-1.5 overflow-x-auto px-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>a]:!bg-fill [&>a[data-active=true]]:!bg-[var(--foreground)] [&>a[data-active=true]]:!text-[var(--background)] [&>a]:!shadow-none" : "admin-segmented"}>
        {items.map((t) => (
          <Link
            key={t.href}
            href={t.href}
            prefetch
            scroll={false}
            className="admin-segment"
            data-active={t.active ? "true" : "false"}
            aria-current={t.active ? "page" : undefined}
          >
            {t.label}
            {t.count != null && t.count > 0 ? (
              <span
                className={`rounded-full px-1.5 text-[11px] font-semibold tabular-nums ${
                  t.alert ? "bg-[var(--hue-red-dot)] text-white" : "bg-[color-mix(in_srgb,currentColor_14%,transparent)]"
                }`}
              >
                {t.count}
              </span>
            ) : null}
          </Link>
        ))}
      </div>
    </nav>
  );
}
