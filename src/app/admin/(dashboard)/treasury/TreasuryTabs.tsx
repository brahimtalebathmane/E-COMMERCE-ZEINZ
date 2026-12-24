"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { adminAr as a } from "@/locales/admin-ar";

const TABS = [
  { href: "/admin/treasury", label: a.treasury.nav.dashboard, exact: true },
  { href: "/admin/treasury/transactions", label: a.treasury.nav.transactions },
  { href: "/admin/treasury/agents", label: a.treasury.nav.agents },
  { href: "/admin/treasury/settle", label: a.treasury.nav.settle },
  { href: "/admin/treasury/reconciliation", label: a.treasury.reconciliation.nav },
  { href: "/admin/treasury/setup", label: a.treasury.nav.setup },
];

export function TreasuryTabs() {
  const pathname = usePathname() ?? "";
  const navRef = useRef<HTMLElement>(null);
  // Phones: the tabs scroll sideways inside their own strip; keep the open one in view.
  useEffect(() => {
    const active = navRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    active?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [pathname]);
  return (
    <nav
      ref={navRef}
      className="-mx-4 mb-5 flex gap-2 overflow-x-auto overscroll-x-contain px-4 pb-1 [scrollbar-width:none] md:mx-0 md:flex-wrap md:overflow-visible md:px-0 md:pb-0 [&::-webkit-scrollbar]:hidden"
      aria-label={a.treasury.title}
    >
      {TABS.map((tab) => {
        const active = tab.exact ? pathname === tab.href : pathname.startsWith(tab.href);
        return (
          <Link
            key={tab.href}
            href={tab.href}
            prefetch
            aria-current={active ? "page" : undefined}
            className={`inline-flex min-h-[44px] shrink-0 items-center whitespace-nowrap rounded-xl border px-3 py-2 text-sm font-semibold transition md:min-h-[40px] ${
              active
                ? "border-[var(--accent)] bg-[var(--accent-muted)]/30 text-[var(--foreground)]"
                : "border-[var(--admin-border)] text-[var(--muted)] hover:text-[var(--foreground)]"
            }`}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
