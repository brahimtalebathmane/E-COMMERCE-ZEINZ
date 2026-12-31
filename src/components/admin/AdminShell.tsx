"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useState, type ComponentType } from "react";
import { createClient } from "@/lib/supabase/client";
import { adminAr as a } from "@/locales/admin-ar";
import { useAdminAssistant } from "./AdminAssistantContext";
import { useAdminAccess } from "./AdminPermissionsContext";
import { useAdminCountryScope } from "./AdminCountryContext";
import { NetworkStatus } from "./NetworkStatus";
import { setAdminCountryAction } from "@/lib/auth/country-scope-actions";
import { hasLocalOperations } from "@/lib/local-operations";
import {
  PERMISSIONS,
  type PermissionKey,
} from "@/lib/auth/permissions";
import {
  AnalyticsIcon,
  AssistantIcon,
  AuditIcon,
  BoltIcon,
  CashIcon,
  ChatIcon,
  ChevronIcon,
  ClockIcon,
  CloseIcon,
  GlobeIcon,
  HomeIcon,
  InboxIcon,
  InventoryIcon,
  TreasuryIcon,
  LogoutIcon,
  MetaIcon,
  MoreIcon,
  OrdersIcon,
  ProductsIcon,
  SaleIcon,
  SearchIcon,
  StaffIcon,
  StoreIcon,
} from "./AdminIcons";

// Loaded on first open only: the form (and its actions) never weighs on pages
// where nobody records a sale.
const GlobalSearch = dynamic(() => import("./GlobalSearch").then((m) => m.GlobalSearch), { ssr: false });

const WhatsAppSaleForm = dynamic(
  () => import("@/app/admin/(dashboard)/orders/WhatsAppSaleForm").then((m) => m.WhatsAppSaleForm),
  { ssr: false },
);

type NavItem = {
  href: string;
  label: string;
  icon: ComponentType<{ size?: number; className?: string }>;
  exact?: boolean;
  permission?: PermissionKey;
  /** Any one of these is enough (used when read and write permissions differ). */
  anyPermission?: PermissionKey[];
  ownerOnly?: boolean;
  /** Inventory/treasury: only while the local-operations market is selected. */
  localOperationsOnly?: boolean;
};

const ALL_NAV_ITEMS: NavItem[] = [
  { href: "/admin", label: a.nav.home, icon: HomeIcon, exact: true },
  {
    href: "/admin/orders",
    label: a.nav.orders,
    icon: OrdersIcon,
    permission: PERMISSIONS.view_orders,
  },
  {
    href: "/admin/tasks",
    label: a.nav.tasks,
    icon: BoltIcon,
    permission: PERMISSIONS.view_orders,
    localOperationsOnly: true,
  },
  // 153b: orders postponed by the customer (one reminder) and by agents.
  {
    href: "/admin/postponed",
    label: a.nav.postponed,
    icon: ClockIcon,
    permission: PERMISSIONS.view_orders,
    localOperationsOnly: true,
  },
  {
    href: "/admin/whatsapp",
    label: a.nav.whatsapp,
    icon: InboxIcon,
    permission: PERMISSIONS.view_whatsapp_conversations,
  },
  {
    href: "/admin/inventory",
    label: a.nav.inventory,
    icon: InventoryIcon,
    permission: PERMISSIONS.manage_inventory,
    localOperationsOnly: true,
  },
  {
    href: "/admin/treasury",
    label: a.nav.treasury,
    icon: TreasuryIcon,
    anyPermission: [PERMISSIONS.view_treasury, PERMISSIONS.manage_treasury],
    localOperationsOnly: true,
  },
  {
    href: "/admin/products",
    label: a.nav.products,
    icon: ProductsIcon,
    permission: PERMISSIONS.manage_products,
  },
  {
    href: "/admin/analytics",
    label: a.nav.analytics,
    icon: AnalyticsIcon,
    permission: PERMISSIONS.view_analytics,
  },
  {
    href: "/admin/ads-engine",
    label: a.nav.adsEngine,
    icon: BoltIcon,
    permission: PERMISSIONS.view_analytics,
  },
  {
    href: "/admin/meta",
    label: a.nav.meta,
    icon: MetaIcon,
    permission: PERMISSIONS.view_meta_monitoring,
  },
  {
    href: "/admin/marketing",
    label: a.nav.marketing,
    icon: ChatIcon,
    // 149: order staff open it for «ضغط اطلب ولم يكمل».
    anyPermission: [PERMISSIONS.marketing_messages, PERMISSIONS.confirm_orders, PERMISSIONS.cancel_orders],
  },
  // 155: staff balance (commission per delivered order they confirmed). Everyone; the owner sees all staff.
  {
    href: "/admin/commissions",
    label: a.nav.commissions,
    icon: CashIcon,
    localOperationsOnly: true,
  },
];

/**
 * Bottom tab bar on the phone (2026-12-25 review): Home, Orders, WhatsApp inbox,
 * Treasury, then More. The inbox is the most used screen, so it is one tap away.
 * A member without one of these permissions gets the next entry instead (WhatsApp
 * sale, Inventory, Products, Analytics). Every page stays reachable from More.
 */
const TAB_ORDER = ["/admin", "/admin/orders", "/admin/whatsapp", "/admin/treasury", "sale", "/admin/inventory", "/admin/products", "/admin/analytics"];
const TAB_SLOTS = 4;

/**
 * 122: the WhatsApp inbox and its chats run full screen, like WhatsApp: no
 * shell header (the list and the chat have their own), no padding, and on the
 * phone an open chat also hides the bottom tab bar.
 */
const WA_CHAT_ROUTE = /^\/admin\/whatsapp(?:\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\/?$/i;

function isActive(pathname: string, item: NavItem): boolean {
  if (item.exact) return pathname === item.href;
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

const ROW_ICON_TINT: Record<string, string> = {
  "/admin": "bg-[var(--hue-slate-bg)] text-[var(--hue-slate-fg)]",
  "/admin/orders": "bg-[var(--hue-sky-bg)] text-[var(--hue-sky-fg)]",
  "/admin/tasks": "bg-[var(--hue-red-bg)] text-[var(--hue-red-fg)]",
  "/admin/postponed": "bg-[var(--hue-amber-bg)] text-[var(--hue-amber-fg)]",
  "/admin/whatsapp": "bg-[var(--hue-emerald-bg)] text-[var(--hue-emerald-fg)]",
  "/admin/inventory": "bg-[var(--hue-violet-bg)] text-[var(--hue-violet-fg)]",
  "/admin/treasury": "bg-[var(--hue-emerald-bg)] text-[var(--hue-emerald-fg)]",
  "/admin/products": "bg-[var(--hue-amber-bg)] text-[var(--hue-amber-fg)]",
  "/admin/analytics": "bg-[var(--hue-emerald-bg)] text-[var(--hue-emerald-fg)]",
  "/admin/meta": "bg-[var(--hue-sky-bg)] text-[var(--hue-sky-fg)]",
  "/admin/ads-engine": "bg-[var(--hue-violet-bg)] text-[var(--hue-violet-fg)]",
  "/admin/marketing": "bg-[var(--hue-emerald-bg)] text-[var(--hue-emerald-fg)]",
  "/admin/commissions": "bg-[var(--hue-amber-bg)] text-[var(--hue-amber-fg)]",
};

/** One iOS-style list row: tinted icon, label, forward chevron. */
function SheetRow({
  icon: Icon,
  label,
  tint,
  active,
  danger,
}: {
  icon: ComponentType<{ size?: number; className?: string }>;
  label: string;
  tint: string;
  active?: boolean;
  danger?: boolean;
}) {
  return (
    <>
      <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${tint}`}>
        <Icon size={18} />
      </span>
      <span
        className={`min-w-0 flex-1 truncate text-[17px] ${danger ? "text-danger" : ""} ${
          active ? "font-semibold text-brand" : ""
        }`}
      >
        {label}
      </span>
      {danger ? null : <ChevronIcon size={16} className="shrink-0 text-muted opacity-60 rtl:-scale-x-100" />}
    </>
  );
}

const ROW_CLASS =
  "flex min-h-[48px] w-full touch-manipulation items-center gap-3 px-4 py-2 text-start transition-colors active:bg-fill disabled:opacity-60";

export function AdminShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() || "/admin";
  const waChat = WA_CHAT_ROUTE.test(pathname);
  const waChatOpen = waChat && pathname.replace(/\/$/, "") !== "/admin/whatsapp";
  const router = useRouter();
  const access = useAdminAccess();
  const { countries, selectedCountryId } = useAdminCountryScope();
  const { open: assistantOpen, openAssistant } = useAdminAssistant();
  const [moreOpen, setMoreOpen] = useState(false);
  const [saleOpen, setSaleOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  // Mounted on first open only, then kept (its code is loaded once).
  const [searchLoaded, setSearchLoaded] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [switchingCountry, setSwitchingCountry] = useState(false);
  // Phone bar: the brand at the top of a page, the section name once the
  // page title has scrolled away (the page H1 is the title on the first screen).
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 56);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [pathname]);

  async function onCountryChange(nextId: string) {
    if (!nextId || nextId === selectedCountryId || switchingCountry) return;
    setSwitchingCountry(true);
    try {
      await setAdminCountryAction(nextId);
    } finally {
      router.refresh();
      setSwitchingCountry(false);
    }
  }

  const selectedHasLocalOperations = hasLocalOperations(
    countries.find((c) => c.id === selectedCountryId),
  );

  const navItems = useMemo(() => {
    return ALL_NAV_ITEMS.map((item) =>
      item.href === "/admin/commissions" && access.isOwner ? { ...item, label: a.nav.commissionsOwner } : item,
    ).filter((item) => {
      if (item.localOperationsOnly && !selectedHasLocalOperations) return false;
      if (item.anyPermission) {
        return access.isOwner || item.anyPermission.some((p) => access.permissions.includes(p));
      }
      if (!item.permission) return true;
      return access.isOwner || access.permissions.includes(item.permission);
    });
  }, [access, selectedHasLocalOperations]);

  // Same rule as the orders page button: confirm_orders, local-operations market only.
  const canRecordSale = selectedHasLocalOperations && (access.isOwner || access.permissions.includes(PERMISSIONS.confirm_orders));

  const tabs = useMemo(() => {
    const out: (NavItem | "sale")[] = [];
    for (const key of TAB_ORDER) {
      if (out.length >= TAB_SLOTS) break;
      if (key === "sale") {
        if (canRecordSale) out.push("sale");
        continue;
      }
      const item = navItems.find((n) => n.href === key);
      if (item) out.push(item);
    }
    return out;
  }, [navItems, canRecordSale]);

  const tabHrefs = useMemo(
    () => new Set(tabs.filter((t): t is NavItem => t !== "sale").map((t) => t.href)),
    [tabs],
  );

  const activeItem = useMemo(() => {
    let best: NavItem | null = null;
    const candidates = [...navItems];
    if (access.isOwner) {
      candidates.push({ href: "/admin/staff", label: a.nav.staff, icon: StaffIcon });
      candidates.push({ href: "/admin/countries", label: a.nav.countries, icon: GlobeIcon });
      candidates.push({ href: "/admin/audit", label: a.owner.auditNav, icon: AuditIcon });
    }
    for (const item of candidates) {
      if (isActive(pathname, item)) {
        if (!best || item.href.length > best.href.length) best = item;
      }
    }
    return best;
  }, [pathname, navItems, access.isOwner]);

  const moreActive = assistantOpen || (activeItem !== null && !tabHrefs.has(activeItem.href));

  useEffect(() => {
    setMoreOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!moreOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);

  // Global search: Ctrl/⌘+K anywhere, "/" outside a text field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName));
      if ((k === "k" && (e.ctrlKey || e.metaKey)) || (k === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey)) {
        e.preventDefault();
        setSearchLoaded(true);
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const openSearch = () => {
    setMoreOpen(false);
    setSearchLoaded(true);
    setSearchOpen(true);
  };

  const searchPages = useMemo(() => {
    const out = navItems.map((n) => ({ href: n.href, label: n.label }));
    if (access.isOwner) out.push({ href: "/admin/countries", label: a.nav.countries });
    return out;
  }, [navItems, access.isOwner]);

  async function onLogout() {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      // Chats kept on this device belong to this account only.
      await Promise.all([
        createClient().auth.signOut(),
        import("@/lib/whatsapp-inbox/chat-cache").then((m) => m.clearChatCache()).catch(() => undefined),
      ]);
    } catch {
      // Best-effort: still send the admin to the login screen.
    }
    router.replace("/admin/login");
    router.refresh();
  }

  const countrySelect = (className: string) =>
    countries.length > 1 ? (
      <select
        aria-label={a.shell.countryScope}
        value={selectedCountryId}
        disabled={switchingCountry}
        onChange={(e) => void onCountryChange(e.target.value)}
        className={className}
      >
        {countries.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name_ar}
          </option>
        ))}
      </select>
    ) : null;

  const sidebar = (
    <div className="flex h-full flex-col">
      <Link href="/admin" className="flex h-16 shrink-0 items-center gap-2.5 border-b border-line px-5">
        <span className="sr-only">{a.nav.title}</span>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/icons/icon-192.png" alt="" width={32} height={32} className="h-8 w-8 rounded-[9px]" />
        <span className="min-w-0">
          <span className="block text-[15px] font-bold leading-tight">زينة</span>
          <span className="block text-[11px] leading-tight text-muted">{a.shell.brandTagline}</span>
        </span>
      </Link>

      <nav className="min-h-0 flex-1 space-y-5 overflow-y-auto px-3 py-4">
        <button
          type="button"
          onClick={openSearch}
          className="flex min-h-[40px] w-full items-center gap-2 rounded-xl bg-fill px-3 text-start text-[14px] text-muted transition hover:bg-fill-strong"
        >
          <SearchIcon size={17} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">بحث في النظام</span>
          <kbd className="rounded-md border border-line px-1.5 text-[11px]" dir="ltr">Ctrl K</kbd>
        </button>
        <div className="space-y-0.5">
          <p className="admin-eyebrow px-3 pb-1.5">{a.shell.sectionMain}</p>
          {navItems.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                prefetch
                className="admin-nav-link"
                data-active={activeItem?.href === item.href}
              >
                <Icon size={19} className="shrink-0" />
                <span className="truncate">{item.label}</span>
              </Link>
            );
          })}
          {canRecordSale ? (
            <button type="button" onClick={() => setSaleOpen(true)} className="admin-nav-link w-full justify-start text-start">
              <SaleIcon size={19} className="shrink-0" />
              <span className="truncate">{a.shell.saleTab}</span>
            </button>
          ) : null}
          {access.isOwner ? (
            <button
              type="button"
              onClick={openAssistant}
              className="admin-nav-link w-full justify-start text-start"
              data-active={assistantOpen}
            >
              <AssistantIcon size={19} className="shrink-0" />
              <span className="truncate">{a.nav.assistant}</span>
            </button>
          ) : null}
        </div>

        <div className="space-y-0.5">
          <p className="admin-eyebrow px-3 pb-1.5">{a.shell.sectionSettings}</p>
          {access.isOwner ? (
            <Link href="/admin/staff" prefetch className="admin-nav-link" data-active={pathname.startsWith("/admin/staff")}>
              <StaffIcon size={19} className="shrink-0" />
              <span className="truncate">{a.nav.staff}</span>
            </Link>
          ) : null}
          {access.isOwner ? (
            <Link href="/admin/countries" prefetch className="admin-nav-link" data-active={pathname.startsWith("/admin/countries")}>
              <GlobeIcon size={19} className="shrink-0" />
              <span className="truncate">{a.nav.countries}</span>
            </Link>
          ) : null}
          {access.isOwner ? (
            <Link href="/admin/audit" prefetch className="admin-nav-link" data-active={pathname.startsWith("/admin/audit")}>
              <AuditIcon size={19} className="shrink-0" />
              <span className="truncate">{a.owner.auditNav}</span>
            </Link>
          ) : null}
          <Link
            href="/"
            className="admin-nav-link"
            target="_blank"
            rel="noopener noreferrer"
            title="يفتح المتجر العام في تبويب جديد — لا توجد صفحة إعدادات متجر بعد"
          >
            <StoreIcon size={19} className="shrink-0" />
            <span className="truncate">{a.shell.viewStore}</span>
          </Link>
        </div>
      </nav>

      <div className="shrink-0 border-t border-line p-3">
        <div className="flex items-center gap-3 rounded-xl px-2 py-2">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-soft text-[14px] font-bold text-brand" aria-hidden>
            {(access.displayName || access.email || "؟").trim().charAt(0).toUpperCase()}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[14px] font-semibold">{access.displayName || access.email || a.shell.brandTagline}</p>
            {access.displayName && access.email ? (
              <p className="truncate text-[12px] text-muted" dir="ltr">{access.email}</p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={() => void onLogout()}
            disabled={loggingOut}
            title={loggingOut ? a.shell.loggingOut : a.shell.logout}
            aria-label={loggingOut ? a.shell.loggingOut : a.shell.logout}
            className="admin-icon-btn !h-9 !w-9 !bg-transparent text-danger hover:!bg-[var(--hue-red-bg)]"
          >
            <LogoutIcon size={18} />
          </button>
        </div>
      </div>
    </div>
  );

  const moreItems = navItems.filter((item) => !tabHrefs.has(item.href));

  const moreSheet = (
    <div className={`fixed inset-0 z-50 lg:hidden ${moreOpen ? "" : "pointer-events-none"}`} aria-hidden={!moreOpen}>
      <button
        type="button"
        aria-label={a.shell.closeMenu}
        tabIndex={moreOpen ? 0 : -1}
        onClick={() => setMoreOpen(false)}
        className={`absolute inset-0 bg-[var(--overlay)] transition-opacity duration-300 motion-reduce:transition-none ${
          moreOpen ? "opacity-100" : "opacity-0"
        }`}
      />
      <div
        className={`absolute inset-x-0 bottom-0 flex max-h-[88dvh] flex-col rounded-t-[22px] bg-canvas shadow-[var(--admin-shadow-lg)] transition-transform duration-300 ease-out motion-reduce:transition-none ${
          moreOpen ? "translate-y-0" : "translate-y-full"
        }`}
        role="dialog"
        aria-modal="true"
        aria-label={a.shell.moreNav}
      >
        <div className="flex shrink-0 flex-col items-center px-4 pt-2">
          <span className="h-[5px] w-9 rounded-full bg-fill-strong" aria-hidden />
          <div className="flex w-full items-center justify-between pt-2">
            <p className="text-[20px] font-bold">{a.shell.more}</p>
            <button
              type="button"
              onClick={() => setMoreOpen(false)}
              aria-label={a.shell.closeMenu}
              tabIndex={moreOpen ? 0 : -1}
              className="inline-flex h-11 w-11 touch-manipulation items-center justify-center"
            >
              <span className="flex h-[30px] w-[30px] items-center justify-center rounded-full bg-fill-strong text-muted">
                <CloseIcon size={14} />
              </span>
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain px-4 pb-[max(env(safe-area-inset-bottom),1rem)] pt-3">
          <section>
            <p className="px-4 pb-1.5 text-[13px] text-muted">{a.shell.account}</p>
            <div className="overflow-hidden rounded-[14px] bg-surface">
              <div className="flex min-h-[56px] items-center gap-3 border-b border-line px-4 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[17px]">{access.displayName || access.email || a.shell.brandTagline}</p>
                  {access.displayName && access.email ? (
                    <p className="truncate text-[13px] text-muted" dir="ltr">{access.email}</p>
                  ) : null}
                </div>
              </div>
              {countries.length > 1 ? (
                <label className="flex min-h-[48px] items-center gap-3 px-4">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--hue-sky-bg)] text-[var(--hue-sky-fg)]">
                    <GlobeIcon size={18} />
                  </span>
                  <span className="flex-1 text-[17px]">{a.shell.countryScope}</span>
                  {countrySelect(
                    "min-h-[44px] max-w-[45%] rounded-[10px] bg-transparent text-end text-base text-muted outline-none disabled:opacity-60",
                  )}
                </label>
              ) : null}
            </div>
          </section>

          <section>
            <p className="px-4 pb-1.5 text-[13px] text-muted">{a.shell.pages}</p>
            <div className="divide-y divide-line overflow-hidden rounded-[14px] bg-surface">
              {moreItems.map((item) => (
                <Link key={item.href} href={item.href} prefetch className={ROW_CLASS} onClick={() => setMoreOpen(false)}>
                  <SheetRow
                    icon={item.icon}
                    label={item.label}
                    tint={ROW_ICON_TINT[item.href] ?? "bg-fill"}
                    active={activeItem?.href === item.href}
                  />
                </Link>
              ))}
              {canRecordSale && !tabs.includes("sale") ? (
                <button
                  type="button"
                  className={ROW_CLASS}
                  onClick={() => {
                    setMoreOpen(false);
                    setSaleOpen(true);
                  }}
                >
                  <SheetRow icon={SaleIcon} label={a.shell.saleTab} tint="bg-[var(--hue-emerald-bg)] text-[var(--hue-emerald-fg)]" />
                </button>
              ) : null}
              {access.isOwner ? (
                <button
                  type="button"
                  className={ROW_CLASS}
                  onClick={() => {
                    setMoreOpen(false);
                    openAssistant();
                  }}
                >
                  <SheetRow icon={AssistantIcon} label={a.nav.assistant} tint="bg-[var(--hue-violet-bg)] text-[var(--hue-violet-fg)]" />
                </button>
              ) : null}
            </div>
          </section>

          <section>
            <p className="px-4 pb-1.5 text-[13px] text-muted">{a.shell.sectionSettings}</p>
            <div className="divide-y divide-line overflow-hidden rounded-[14px] bg-surface">
              {access.isOwner ? (
                <>
                  <Link href="/admin/staff" prefetch className={ROW_CLASS} onClick={() => setMoreOpen(false)}>
                    <SheetRow icon={StaffIcon} label={a.nav.staff} tint="bg-[var(--hue-slate-bg)] text-[var(--hue-slate-fg)]" active={pathname.startsWith("/admin/staff")} />
                  </Link>
                  <Link href="/admin/countries" prefetch className={ROW_CLASS} onClick={() => setMoreOpen(false)}>
                    <SheetRow icon={GlobeIcon} label={a.nav.countries} tint="bg-[var(--hue-sky-bg)] text-[var(--hue-sky-fg)]" active={pathname.startsWith("/admin/countries")} />
                  </Link>
                  <Link href="/admin/audit" prefetch className={ROW_CLASS} onClick={() => setMoreOpen(false)}>
                    <SheetRow icon={AuditIcon} label={a.owner.auditNav} tint="bg-[var(--hue-amber-bg)] text-[var(--hue-amber-fg)]" active={pathname.startsWith("/admin/audit")} />
                  </Link>
                </>
              ) : null}
              <Link
                href="/"
                target="_blank"
                rel="noopener noreferrer"
                className={ROW_CLASS}
                onClick={() => setMoreOpen(false)}
              >
                <SheetRow icon={StoreIcon} label={a.shell.viewStore} tint="bg-[var(--hue-amber-bg)] text-[var(--hue-amber-fg)]" />
              </Link>
            </div>
          </section>

          <div className="overflow-hidden rounded-[14px] bg-surface">
            <button type="button" onClick={() => void onLogout()} disabled={loggingOut} className={ROW_CLASS}>
              <SheetRow
                icon={LogoutIcon}
                label={loggingOut ? a.shell.loggingOut : a.shell.logout}
                tint="bg-[var(--hue-red-bg)] text-[var(--hue-red-fg)]"
                danger
              />
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-dvh lg:ps-[260px]">
      <aside className="fixed inset-y-0 start-0 z-30 hidden w-[260px] border-e border-line bg-surface lg:block">{sidebar}</aside>

      {moreSheet}

      {waChat ? null : (
      <header className="admin-glass sticky top-0 z-20 border-b pt-[env(safe-area-inset-top)]">
        <div className="mx-auto flex min-h-[48px] max-w-7xl items-center gap-3 px-4 py-1.5 lg:min-h-[60px] lg:px-8">
          {/* Phone: brand at the top, the section name once the page title scrolled away. */}
          <Link href="/admin" className="flex min-w-0 flex-1 items-center gap-2 lg:hidden" aria-label={a.nav.title}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/icons/icon-192.png" alt="" width={28} height={28} className="h-7 w-7 shrink-0 rounded-[8px]" />
            <span className="relative block h-6 min-w-0 flex-1 overflow-hidden">
              <span
                className={`absolute inset-0 truncate text-[16px] font-bold leading-6 transition-all duration-200 ${
                  scrolled ? "-translate-y-3 opacity-0" : "translate-y-0 opacity-100"
                }`}
              >
                زينة
              </span>
              <span
                className={`absolute inset-0 truncate text-[16px] font-semibold leading-6 transition-all duration-200 ${
                  scrolled ? "translate-y-0 opacity-100" : "translate-y-3 opacity-0"
                }`}
                aria-hidden={!scrolled}
              >
                {activeItem?.label ?? a.nav.title}
              </span>
            </span>
          </Link>
          {/* Computer: the section as a breadcrumb. */}
          <p className="hidden min-w-0 flex-1 items-center gap-2 text-[14px] lg:flex">
            <span className="text-muted">{a.shell.brandTagline}</span>
            <ChevronIcon size={14} className="shrink-0 text-muted opacity-60 rtl:-scale-x-100" />
            <span className="truncate font-semibold">{activeItem?.label ?? a.nav.title}</span>
          </p>
          <button
            type="button"
            onClick={openSearch}
            aria-label="بحث في النظام"
            className="inline-flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full text-ink transition active:bg-fill lg:hidden"
          >
            <SearchIcon size={21} />
          </button>
          {countries.length > 1 ? (
            <label className="relative inline-flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-full bg-fill ps-2.5 pe-2 text-[13px] font-semibold lg:min-h-[38px] lg:text-[14px]">
              <GlobeIcon size={15} className="shrink-0 text-muted" />
              {countrySelect(
                "min-h-[34px] max-w-[8.5rem] cursor-pointer truncate bg-transparent text-[13px] font-semibold text-ink outline-none disabled:opacity-60 lg:min-h-[38px] lg:max-w-none lg:text-[14px]",
              )}
            </label>
          ) : null}
          <Link
            href="/"
            target="_blank"
            rel="noopener noreferrer"
            className="hidden min-h-[38px] items-center gap-2 rounded-full bg-fill px-3.5 text-[14px] font-semibold text-brand transition hover:bg-fill-strong lg:inline-flex"
          >
            <StoreIcon size={16} />
            {a.shell.viewStore}
          </Link>
        </div>
      </header>
      )}

      {waChat ? (
        <main className="wa-main text-start" data-open={waChatOpen}>
          {children}
        </main>
      ) : (
        <main className="admin-fade-in mx-auto max-w-7xl px-4 pb-[calc(6rem+env(safe-area-inset-bottom))] pt-4 text-start md:pt-6 lg:px-8 lg:pb-12 lg:pt-8">
          {children}
        </main>
      )}

      <nav
        className={`admin-glass fixed inset-x-0 bottom-0 z-30 border-t pb-[env(safe-area-inset-bottom)] lg:hidden${waChatOpen ? " hidden" : ""}`}
        aria-label={a.shell.menu}
      >
        <div className="mx-auto flex max-w-md items-stretch px-1 pt-1.5">
          {tabs.map((tab) =>
            tab === "sale" ? (
              <button key="sale" type="button" onClick={() => setSaleOpen(true)} className="admin-bottom-link" data-active={saleOpen}>
                <span className="admin-bottom-icon"><SaleIcon size={22} /></span>
                <span className="max-w-[4.5rem] truncate">{a.shell.saleTab}</span>
              </button>
            ) : (
              <Link
                key={tab.href}
                href={tab.href}
                prefetch
                className="admin-bottom-link"
                data-active={!saleOpen && !moreOpen && activeItem?.href === tab.href}
                aria-current={activeItem?.href === tab.href ? "page" : undefined}
              >
                <span className="admin-bottom-icon"><tab.icon size={22} /></span>
                <span className="max-w-[4.5rem] truncate">{tab.label}</span>
              </Link>
            ),
          )}
          <button
            type="button"
            onClick={() => setMoreOpen(true)}
            className="admin-bottom-link"
            data-active={moreOpen || (!saleOpen && moreActive)}
            aria-haspopup="dialog"
            aria-expanded={moreOpen}
          >
            <span className="admin-bottom-icon"><MoreIcon size={22} /></span>
            <span className="max-w-[4.5rem] truncate">{a.shell.more}</span>
          </button>
        </div>
      </nav>

      <NetworkStatus />
      {searchLoaded ? (
        <GlobalSearch
          open={searchOpen}
          onClose={() => setSearchOpen(false)}
          pages={searchPages}
          onRecordSale={canRecordSale ? () => setSaleOpen(true) : undefined}
        />
      ) : null}

      {canRecordSale && saleOpen ? <WhatsAppSaleForm open={saleOpen} onClose={() => setSaleOpen(false)} /> : null}
    </div>
  );
}
