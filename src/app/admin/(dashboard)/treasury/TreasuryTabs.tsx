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
    <nav ref={navRef} className="mb-5" aria-label={a.treasury.title}>
      <div className="admin-segmented">
        {TABS.map((tab) => {
          const active = tab.exact ? pathname === tab.href : pathname.startsWith(tab.href);
          return (
            <Link
              key={tab.href}
              href={tab.href}
              prefetch
              scroll={false}
              aria-current={active ? "page" : undefined}
              className="admin-segment"
              data-active={active ? "true" : "false"}
            >
              {tab.label}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
