"use client";

/**
 * Global search (strategy 2026-12-28, phase 2): one box, from any admin page,
 * finds an order (code, phone, customer), a WhatsApp chat (name, number), a
 * product and a page. Opened by the search button in the shell, Ctrl/⌘+K or
 * "/". Loaded on first open only (next/dynamic in AdminShell).
 *
 * Reads go straight from the browser to Supabase with the member's own session,
 * so RLS decides what is returned exactly as on the orders page and the inbox;
 * a section is also skipped when the member lacks its permission. Orders and
 * products stay within the selected country. Read only: nothing is written.
 */

import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { createClient } from "@/lib/supabase/client";
import { PERMISSIONS, type PermissionKey } from "@/lib/auth/permissions";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import type { OrderStatus } from "@/types";
import { useAdminAccess } from "./AdminPermissionsContext";
import { useAdminCountryScope } from "./AdminCountryContext";
import { ChevronIcon, CloseIcon, InboxIcon, OrdersIcon, ProductsIcon, SearchIcon } from "./AdminIcons";

export type SearchPage = { href: string; label: string };

type Result = {
  key: string;
  kind: "order" | "chat" | "product" | "page" | "action";
  title: string;
  subtitle?: string;
  href?: string;
  run?: () => void;
};

type Extra = SearchPage & { permission?: PermissionKey; anyPermission?: PermissionKey[]; ownerOnly?: boolean; localOnly?: boolean };

/** Deeper pages, offered by name (the main sections come from the shell). */
const EXTRA_PAGES: Extra[] = [
  { href: "/admin/whatsapp/orders", label: "طلبات واتساب للتأكيد", anyPermission: [PERMISSIONS.confirm_orders, PERMISSIONS.cancel_orders] },
  { href: "/admin/whatsapp/report", label: "تقرير اليوم", permission: PERMISSIONS.view_orders },
  { href: "/admin/whatsapp/agents", label: "المناديب والتوصيل", anyPermission: [PERMISSIONS.manage_whatsapp_bot, PERMISSIONS.manage_treasury] },
  { href: "/admin/whatsapp/contacts", label: "جهات اتصال واتساب", permission: PERMISSIONS.marketing_messages },
  { href: "/admin/whatsapp/automation", label: "الرسائل الآلية", permission: PERMISSIONS.manage_whatsapp_bot },
  { href: "/admin/whatsapp/bot", label: "إعدادات البوت", permission: PERMISSIONS.manage_whatsapp_bot },
  { href: "/admin/whatsapp/bot/rules", label: "قواعد البوت", permission: PERMISSIONS.manage_whatsapp_bot },
  { href: "/admin/whatsapp/upsells", label: "العروض الإضافية", permission: PERMISSIONS.manage_whatsapp_bot },
  { href: "/admin/orders/deleted", label: "الطلبات المحذوفة", permission: PERMISSIONS.cancel_orders },
  { href: "/admin/treasury/transactions", label: "معاملات الخزينة", anyPermission: [PERMISSIONS.view_treasury, PERMISSIONS.manage_treasury], localOnly: true },
  { href: "/admin/treasury/agents", label: "حسابات المناديب", anyPermission: [PERMISSIONS.view_treasury, PERMISSIONS.manage_treasury], localOnly: true },
  { href: "/admin/treasury/settle", label: "تسوية مع مندوب", permission: PERMISSIONS.manage_treasury, localOnly: true },
  { href: "/admin/treasury/reconciliation", label: "مطابقة الأرباح والنقد", anyPermission: [PERMISSIONS.view_treasury, PERMISSIONS.manage_treasury], localOnly: true },
  { href: "/admin/inventory/restock", label: "شراء مخزون", permission: PERMISSIONS.manage_inventory, localOnly: true },
  { href: "/admin/products/new", label: "منتج جديد", permission: PERMISSIONS.manage_products },
  { href: "/admin/staff", label: "الموظفون والصلاحيات", ownerOnly: true },
  { href: "/admin/audit", label: "سجل التعديلات", ownerOnly: true },
];

const RECENT_MAX = 6;
const recentKey = (userId: string) => `zeinz:search-recent:${userId}`;

/** Arabic letters folded the way people type them (أ إ آ → ا, ة → ه, ى → ي), digits kept. */
function fold(s: string): string {
  return s
    .toLowerCase()
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[\u064B-\u0652]/g, "")
    .trim();
}

function readRecent(userId: string): Result[] {
  try {
    const raw = sessionStorage.getItem(recentKey(userId));
    const list = raw ? (JSON.parse(raw) as Result[]) : [];
    return Array.isArray(list) ? list.filter((r) => typeof r?.href === "string").slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

function saveRecent(userId: string, r: Result) {
  if (!r.href) return;
  try {
    const keep = { key: r.key, kind: r.kind, title: r.title, subtitle: r.subtitle, href: r.href };
    const next = [keep, ...readRecent(userId).filter((x) => x.key !== r.key)].slice(0, RECENT_MAX);
    sessionStorage.setItem(recentKey(userId), JSON.stringify(next));
  } catch {
    // Private mode / full storage: recent items are a convenience only.
  }
}

const KIND_ICON: Record<Result["kind"], ComponentType<{ size?: number; className?: string }>> = {
  order: OrdersIcon,
  chat: InboxIcon,
  product: ProductsIcon,
  page: ChevronIcon,
  action: ChevronIcon,
};

const SECTION_LABEL: Record<Result["kind"], string> = {
  action: "إجراءات",
  page: "الصفحات",
  order: "الطلبات",
  chat: "محادثات واتساب",
  product: "المنتجات",
};

export function GlobalSearch({
  open,
  onClose,
  pages,
  onRecordSale,
}: {
  open: boolean;
  onClose: () => void;
  pages: SearchPage[];
  onRecordSale?: () => void;
}) {
  const router = useRouter();
  const access = useAdminAccess();
  const { countries, selectedCountryId } = useAdminCountryScope();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [remote, setRemote] = useState<Result[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [active, setActive] = useState(0);
  const [recent, setRecent] = useState<Result[]>([]);

  const can = useCallback(
    (p: PermissionKey) => access.isOwner || access.permissions.includes(p),
    [access],
  );
  const localOps = countries.find((c) => c.id === selectedCountryId)?.has_local_operations === true;
  const currency = countries.find((c) => c.id === selectedCountryId)?.currency ?? "MRU";

  useEffect(() => {
    if (!open) return;
    setRecent(readRecent(access.userId));
    setActive(0);
    const t = window.setTimeout(() => inputRef.current?.focus(), 30);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.clearTimeout(t);
      document.body.style.overflow = prev;
    };
  }, [open, access.userId]);

  // Pages and actions: matched on the device, instantly.
  const local = useMemo<Result[]>(() => {
    const q = fold(query);
    const all: Result[] = [];
    if (onRecordSale) all.push({ key: "action:sale", kind: "action", title: a.shell.saleTab, run: onRecordSale });
    const seen = new Set<string>();
    for (const p of pages) {
      seen.add(p.href);
      all.push({ key: `page:${p.href}`, kind: "page", title: p.label, href: p.href });
    }
    for (const p of EXTRA_PAGES) {
      if (seen.has(p.href)) continue;
      if (p.ownerOnly && !access.isOwner) continue;
      if (p.localOnly && !localOps) continue;
      if (p.permission && !can(p.permission)) continue;
      if (p.anyPermission && !p.anyPermission.some(can)) continue;
      all.push({ key: `page:${p.href}`, kind: "page", title: p.label, href: p.href });
    }
    if (!q) return [];
    return all.filter((r) => fold(r.title).includes(q)).slice(0, 6);
  }, [query, pages, onRecordSale, access.isOwner, localOps, can]);

  // Orders, chats, products: asked from the database, 300 ms after typing stops.
  useEffect(() => {
    const q = query.trim();
    const safe = q.replace(/[%,()*\\:."'#]/g, " ").replace(/\s+/g, " ").trim();
    const digits = q.replace(/\D/g, "");
    if (!open || (safe.length < 2 && digits.length < 3)) {
      setRemote([]);
      setLoading(false);
      setFailed(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    const id = window.setTimeout(async () => {
      const supabase = createClient();
      const jobs: Promise<Result[]>[] = [];

      if (can(PERMISSIONS.view_orders)) {
        const parts: string[] = [];
        if (safe.length >= 2) parts.push(`customer_name.ilike.%${safe}%`);
        if (safe && !safe.includes(" ") && safe.length <= 12) parts.push(`short_code.ilike.%${safe}%`);
        if (digits.length >= 3) parts.push(`phone.ilike.%${digits}%`);
        if (parts.length) {
          jobs.push(
            Promise.resolve(
              supabase
                .from("orders")
                .select("id, short_code, customer_name, phone, status, total_price, ordered_at, products!inner(name_ar, country_id)")
                .eq("products.country_id", selectedCountryId)
                .is("deleted_at", null)
                .or(parts.join(","))
                .order("ordered_at", { ascending: false })
                .limit(8)
                .abortSignal(controller.signal),
            ).then(({ data, error }) => {
              if (error) throw error;
              return (data ?? []).map((o) => {
                const row = o as unknown as {
                  id: string;
                  short_code: string | null;
                  customer_name: string | null;
                  status: OrderStatus;
                  total_price: number | null;
                  products: { name_ar: string | null } | null;
                };
                const code = row.short_code ? `#${row.short_code}` : `#${row.id.slice(0, 6).toUpperCase()}`;
                const status = a.orderStatus[row.status as keyof typeof a.orderStatus] ?? row.status;
                const money = row.total_price != null ? formatMoney(Number(row.total_price), currency) : "";
                return {
                  key: `order:${row.id}`,
                  kind: "order" as const,
                  title: `${code} · ${row.customer_name || "بدون اسم"}`,
                  subtitle: [row.products?.name_ar, status, money].filter(Boolean).join(" · "),
                  href: `/admin/orders?open=${row.id}`,
                };
              });
            }),
          );
        }
      }

      if (can(PERMISSIONS.view_whatsapp_conversations)) {
        const parts: string[] = [];
        if (safe.length >= 2) parts.push(`customer_name.ilike.%${safe}%`);
        if (digits.length >= 3) parts.push(`wa_id.ilike.%${digits}%`);
        if (parts.length) {
          jobs.push(
            Promise.resolve(
              supabase
                .from("wa_conversations")
                .select("id, customer_name, wa_id, last_message_at")
                .or(parts.join(","))
                .order("last_message_at", { ascending: false, nullsFirst: false })
                .limit(6)
                .abortSignal(controller.signal),
            ).then(({ data, error }) => {
              if (error) throw error;
              return (data ?? []).map((c) => ({
                key: `chat:${c.id}`,
                kind: "chat" as const,
                title: c.customer_name || (c.wa_id ? `+${c.wa_id}` : "محادثة"),
                subtitle: c.customer_name && c.wa_id ? `+${c.wa_id}` : undefined,
                href: `/admin/whatsapp/${c.id}`,
              }));
            }),
          );
        }
      }

      if (can(PERMISSIONS.manage_products) && safe.length >= 2) {
        jobs.push(
          Promise.resolve(
            supabase
              .from("products")
              .select("id, name_ar, name_fr")
              .eq("country_id", selectedCountryId)
              .or(`name_ar.ilike.%${safe}%,name_fr.ilike.%${safe}%`)
              .order("name_ar")
              .limit(5)
              .abortSignal(controller.signal),
          ).then(({ data, error }) => {
            if (error) throw error;
            return (data ?? []).map((p) => ({
              key: `product:${p.id}`,
              kind: "product" as const,
              title: p.name_ar || p.name_fr || "منتج",
              subtitle: p.name_ar && p.name_fr ? p.name_fr : undefined,
              href: `/admin/products/${p.id}/edit`,
            }));
          }),
        );
      }

      const settled = await Promise.allSettled(jobs);
      if (controller.signal.aborted) return;
      const out: Result[] = [];
      let anyFailed = false;
      for (const s of settled) {
        if (s.status === "fulfilled") out.push(...s.value);
        else anyFailed = true;
      }
      setRemote(out);
      setFailed(anyFailed && out.length === 0);
      setLoading(false);
    }, 300);
    return () => {
      controller.abort();
      window.clearTimeout(id);
    };
  }, [query, open, can, selectedCountryId, currency]);

  const results = useMemo(() => (query.trim() ? [...local, ...remote] : recent), [query, local, remote, recent]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  const choose = useCallback(
    (r: Result) => {
      onClose();
      setQuery("");
      if (r.run) {
        r.run();
        return;
      }
      if (r.href) {
        saveRecent(access.userId, r);
        router.push(r.href);
      }
    },
    [onClose, router, access.userId],
  );

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(i + 1, Math.max(results.length - 1, 0)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      const r = results[active];
      if (r) {
        e.preventDefault();
        choose(r);
      }
    }
  };

  if (!open || typeof document === "undefined") return null;

  const q = query.trim();
  let lastKind: Result["kind"] | null = null;

  return createPortal(
    <div className="fixed inset-0 z-[70]" role="dialog" aria-modal="true" aria-label="البحث في النظام" dir="rtl">
      <button type="button" aria-label="إغلاق البحث" onClick={onClose} className="absolute inset-0 bg-[var(--overlay)]" />
      <div className="absolute inset-x-0 top-0 flex max-h-[100dvh] flex-col bg-canvas pt-[env(safe-area-inset-top)] md:inset-x-auto md:left-1/2 md:top-[10vh] md:max-h-[75vh] md:w-[640px] md:-translate-x-1/2 md:rounded-[18px] md:border md:border-line md:pt-0">
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
          <SearchIcon size={20} className="shrink-0 text-muted" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="ابحث برقم الطلب أو الهاتف أو الاسم أو المنتج أو الصفحة"
            className="min-h-[44px] min-w-0 flex-1 bg-transparent text-base text-ink outline-none placeholder:text-muted"
            enterKeyHint="search"
            autoComplete="off"
            spellCheck={false}
            aria-label="البحث"
          />
          {loading ? <span className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-line border-t-brand" aria-hidden /> : null}
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center"
            aria-label="إغلاق"
          >
            <span className="flex h-[30px] w-[30px] items-center justify-center rounded-full bg-fill-strong text-muted">
              <CloseIcon size={14} />
            </span>
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[max(env(safe-area-inset-bottom),0.5rem)]">
          {results.length === 0 ? (
            <p className="px-4 py-6 text-center text-[14px] text-muted">
              {!q
                ? "اكتب رقم طلب مثل A652، أو آخر أرقام الهاتف، أو اسم العميل أو المنتج."
                : loading
                  ? "جارٍ البحث…"
                  : failed
                    ? "تعذر البحث الآن. تحقق من الاتصال ثم أعد المحاولة."
                    : "لا نتائج."}
            </p>
          ) : (
            <ul className="py-1" role="listbox" aria-label="النتائج">
              {!q ? <li className="admin-eyebrow px-4 pb-1 pt-2">آخر ما فتحته</li> : null}
              {results.map((r, i) => {
                const Icon = KIND_ICON[r.kind];
                const header = q && r.kind !== lastKind ? SECTION_LABEL[r.kind] : null;
                lastKind = r.kind;
                return (
                  <li key={r.key} role="presentation">
                    {header ? <p className="admin-eyebrow px-4 pb-1 pt-3">{header}</p> : null}
                    <button
                      type="button"
                      role="option"
                      aria-selected={i === active}
                      onMouseEnter={() => setActive(i)}
                      onClick={() => choose(r)}
                      className={`flex min-h-[52px] w-full touch-manipulation items-center gap-3 px-4 py-2 text-start ${
                        i === active ? "bg-fill" : ""
                      } active:bg-fill`}
                    >
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-fill text-muted">
                        <Icon size={17} className={r.kind === "page" || r.kind === "action" ? "rtl:-scale-x-100" : ""} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[15px] font-semibold text-ink">{r.title}</span>
                        {r.subtitle ? (
                          <span className="block truncate text-[13px] text-muted" dir="auto">
                            {r.subtitle}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <p className="hidden shrink-0 border-t border-line px-4 py-2 text-[12px] text-muted md:block">
          ↑ ↓ للتنقل · Enter للفتح · Esc للإغلاق · Ctrl+K أو / لفتح البحث من أي صفحة
        </p>
      </div>
    </div>,
    document.body,
  );
}
