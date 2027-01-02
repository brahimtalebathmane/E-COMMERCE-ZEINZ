import Link from "next/link";
import { OrderStatusBadge } from "@/components/admin/OrderStatusBadge";
import type { ReactNode } from "react";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import type { OrderStatus } from "@/types";
import {
  AlertIcon,
  AnalyticsIcon,
  BoltIcon,
  CalendarIcon,
  CashIcon,
  CheckCircleIcon,
  ChevronIcon,
  ClockIcon,
  InboxIcon,
  OrdersIcon,
  PlusIcon,
  ProductsIcon,
  TreasuryIcon,
  TrendUpIcon,
  TruckIcon,
} from "@/components/admin/AdminIcons";
import { AdminEmptyState, AdminKpiTile } from "@/components/admin/ui";

export type DashboardDay = {
  key: string;
  total: number;
  shipped: number;
  confirmed: number;
  pending: number;
  cancelled: number;
  other: number;
};

export type DashboardData = {
  userName: string | null;
  grossRevenue: number;
  netProfit: number;
  totalOrders: number;
  ordersToday: number;
  pendingOrders: number;
  activeProducts: number;
  pipeline: {
    research: number;
    winner: number;
    failed: number;
  };
  recentOrders: {
    id: string;
    productName: string;
    phone: string | null;
    status: OrderStatus;
    total: number;
    orderedAt: string;
    /** 160: for the shown status («لا يرد» / «مؤجل» + «مؤكد»). */
    postponed_until?: string | null;
    delivery_state?: string | null;
    delivery_agent_id?: string | null;
    call_outcome?: string | null;
    auto_cancel_at?: string | null;
  }[];
  /** Owned products with revenue but no cost price — netProfit above is
   *  overstated by an unknown amount when this is > 0. See A9/C1. */
  productsMissingCost: number;
  /** Treasury operating expenses already subtracted from netProfit (null: treasury off or not live). */
  opexSince: { amount: number; date: string } | null;
  /** Orders per day over the last 14 days, oldest first (null: no view_orders). */
  daily: DashboardDay[] | null;
  /** «المؤكدة» / «المؤجلة» queues (null: no view_orders). */
  queues: { confirmed: number; postponed: number; overdue: number } | null;
  /** Open problems in today's report (Mauritania, view_orders); null when not read. */
  openTasks: number | null;
  /** Treasury snapshot (null: no treasury permission, not local or not live). */
  treasury: { total: number; cashHeld: number; agentsHolding: number } | null;
};

const TIME_FORMATTER = new Intl.DateTimeFormat("ar", {
  timeZone: "Africa/Nouakchott",
  hour: "2-digit",
  minute: "2-digit",
});
const DAY_FORMATTER = new Intl.DateTimeFormat("ar", { timeZone: "UTC", day: "numeric", month: "short" });
const WEEKDAY_FORMATTER = new Intl.DateTimeFormat("ar", { timeZone: "UTC", weekday: "narrow" });
const TODAY_FORMATTER = new Intl.DateTimeFormat("ar", {
  timeZone: "Africa/Nouakchott",
  weekday: "long",
  day: "numeric",
  month: "long",
});

function greeting(): string {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Nouakchott", hour: "2-digit", hour12: false }).format(new Date()));
  if (hour < 12) return "صباح الخير";
  if (hour < 18) return "مساء الخير";
  return "مساء النور";
}

function pctChange(now: number, before: number): { label: string; direction: "up" | "down" | "flat" } | null {
  if (before <= 0 && now <= 0) return null;
  if (before <= 0) return { label: "جديد", direction: "up" };
  const change = Math.round(((now - before) / before) * 100);
  if (change === 0) return { label: "0%", direction: "flat" };
  return { label: `${change > 0 ? "+" : ""}${change}%`, direction: change > 0 ? "up" : "down" };
}

export type DashboardVisibility = {
  analytics: boolean;
  orders: boolean;
  products: boolean;
};

const ACTION_TONE: Record<"amber" | "sky" | "red" | "emerald" | "violet", string> = {
  amber: "bg-[var(--hue-amber-bg)] text-[var(--hue-amber-fg)]",
  sky: "bg-[var(--hue-sky-bg)] text-[var(--hue-sky-fg)]",
  red: "bg-[var(--hue-red-bg)] text-[var(--hue-red-fg)]",
  emerald: "bg-[var(--hue-emerald-bg)] text-[var(--hue-emerald-fg)]",
  violet: "bg-[var(--hue-violet-bg)] text-[var(--hue-violet-fg)]",
};

/** One «needs you» tile: a count with what to do about it. */
function ActionTile({
  href,
  icon,
  tone,
  count,
  label,
  hint,
}: {
  href: string;
  icon: ReactNode;
  tone: "amber" | "sky" | "red" | "emerald" | "violet";
  count: number;
  label: string;
  hint: string;
}) {
  const quiet = count === 0;
  return (
    <Link
      href={href}
      className={`admin-card admin-pressable flex min-w-[10.5rem] flex-1 items-center gap-3 p-3.5 md:min-w-0 ${quiet ? "opacity-70" : ""}`}
    >
      <span
        className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
          quiet ? "bg-fill text-muted" : ACTION_TONE[tone]
        }`}
        aria-hidden
      >
        {icon}
      </span>
      <span className="min-w-0">
        <span className="flex items-baseline gap-1.5">
          <span className="text-[20px] font-bold leading-none tabular-nums" dir="ltr">{count}</span>
          <span className="truncate text-[14px] font-semibold">{label}</span>
        </span>
        <span className="mt-1 block truncate text-[12px] text-muted">{hint}</span>
      </span>
    </Link>
  );
}

/** 14 days of orders as stacked bars: delivered, confirmed, waiting, cancelled. Plain HTML, no chart library. */
function OrdersChart({ days }: { days: DashboardDay[] }) {
  const max = Math.max(1, ...days.map((d) => d.total));
  const total = days.reduce((s, d) => s + d.total, 0);
  const shipped = days.reduce((s, d) => s + d.shipped, 0);
  const cancelled = days.reduce((s, d) => s + d.cancelled, 0);
  const closed = shipped + cancelled;
  const deliveryRate = closed > 0 ? Math.round((shipped / closed) * 100) : null;
  const legend = [
    { key: "shipped", label: a.orderStatus.shipped, cls: "bg-[var(--status-emerald)]" },
    { key: "confirmed", label: a.orderStatus.confirmed, cls: "bg-[var(--status-sky)]" },
    { key: "pending", label: a.orderStatus.pending, cls: "bg-[var(--status-amber)]" },
    { key: "cancelled", label: a.orderStatus.cancelled, cls: "bg-[var(--hue-slate-dot)]" },
  ] as const;

  return (
    <section className="admin-card p-4 md:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="admin-section-title">الطلبات في آخر 14 يوماً</h2>
          <p className="mt-0.5 text-[13px] text-muted">
            <span className="font-semibold text-ink tabular-nums" dir="ltr">{total}</span> طلب
            {deliveryRate != null ? (
              <>
                {" · "}نسبة التسليم <span className="font-semibold text-ink tabular-nums" dir="ltr">{deliveryRate}%</span>
              </>
            ) : null}
          </p>
        </div>
        <ul className="flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-muted">
          {legend.map((l) => (
            <li key={l.key} className="flex items-center gap-1.5">
              <span className={`h-2 w-2 rounded-sm ${l.cls}`} aria-hidden />
              {l.label}
            </li>
          ))}
        </ul>
      </div>

      <div className="mt-5 flex h-40 items-end gap-1 md:h-48 md:gap-2" role="img" aria-label={`الطلبات اليومية لآخر 14 يوماً: ${total} طلب`}>
        {days.map((d, i) => {
          const h = (d.total / max) * 100;
          const isToday = i === days.length - 1;
          const seg = (n: number) => (d.total > 0 ? `${(n / d.total) * 100}%` : "0%");
          return (
            <div key={d.key} className="group relative flex h-full min-w-0 flex-1 flex-col items-center justify-end">
              <span className="mb-1 text-[10px] font-semibold tabular-nums text-muted opacity-0 transition-opacity group-hover:opacity-100 md:text-[11px]" dir="ltr">
                {d.total}
              </span>
              <div
                className={`flex w-full max-w-[28px] flex-col-reverse overflow-hidden rounded-[6px] ${d.total === 0 ? "bg-fill" : ""} ${isToday ? "ring-2 ring-[var(--admin-ring)] ring-offset-1 ring-offset-[var(--card)]" : ""}`}
                style={{ height: d.total === 0 ? "4px" : `${Math.max(h, 4)}%` }}
                title={`${DAY_FORMATTER.format(new Date(`${d.key}T00:00:00Z`))}: ${d.total}`}
              >
                <span className="block w-full bg-[var(--status-emerald)]" style={{ height: seg(d.shipped) }} />
                <span className="block w-full bg-[var(--status-sky)]" style={{ height: seg(d.confirmed) }} />
                <span className="block w-full bg-[var(--status-amber)]" style={{ height: seg(d.pending + d.other) }} />
                <span className="block w-full bg-[var(--hue-slate-dot)]" style={{ height: seg(d.cancelled) }} />
              </div>
            </div>
          );
        })}
      </div>
      <div className="mt-2 flex gap-1 md:gap-2" aria-hidden>
        {days.map((d, i) => (
          <span key={d.key} className={`min-w-0 flex-1 text-center text-[10px] md:text-[11px] ${i === days.length - 1 ? "font-bold text-ink" : "text-muted"}`}>
            {i === days.length - 1 ? "اليوم" : WEEKDAY_FORMATTER.format(new Date(`${d.key}T00:00:00Z`))}
          </span>
        ))}
      </div>
    </section>
  );
}

function PipelineBar({ pipeline }: { pipeline: DashboardData["pipeline"] }) {
  const total = pipeline.research + pipeline.winner + pipeline.failed;
  const parts = [
    { key: "winner", label: a.productStatus.winner, value: pipeline.winner, cls: "bg-[var(--status-emerald)]" },
    { key: "research", label: a.productStatus.research, value: pipeline.research, cls: "bg-[var(--status-sky)]" },
    { key: "failed", label: a.productStatus.failed, value: pipeline.failed, cls: "bg-[var(--status-red)]" },
  ];
  return (
    <section className="admin-card p-4 md:p-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="admin-section-title">{a.dashboard.pipelineTitle}</h2>
        <Link href="/admin/products" className="text-[13px] font-semibold text-brand hover:underline">
          {a.nav.products}
        </Link>
      </div>
      <div className="mt-4 flex h-2.5 overflow-hidden rounded-full bg-fill">
        {total > 0
          ? parts.map((p) => <span key={p.key} className={p.cls} style={{ width: `${(p.value / total) * 100}%` }} />)
          : null}
      </div>
      <ul className="mt-4 grid grid-cols-3 gap-2">
        {parts.map((p) => (
          <li key={p.key} className="rounded-xl bg-fill px-3 py-2.5">
            <span className="flex items-center gap-1.5 text-[12px] text-muted">
              <span className={`h-2 w-2 rounded-full ${p.cls}`} aria-hidden />
              {p.label}
            </span>
            <span className="mt-0.5 block text-[18px] font-bold tabular-nums" dir="ltr">{p.value}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function DashboardHome({
  data,
  visibility,
  currency,
  countryAutofills = 0,
  health = null,
  shortcuts = [],
}: {
  /** Strategy 2026-12-28: up to four pages this member uses most, by role. */
  shortcuts?: Array<{ href: string; label: string; hint: string }>;
  /** Owner only: the system health card, under the title. */
  health?: ReactNode;
  data: DashboardData;
  visibility: DashboardVisibility;
  /** Currency of the admin's currently-selected country — all figures here are scoped to that one country. */
  currency: string;
  /** Owner only: orders created after the Phase A deploy that arrived without country_id. Expected 0. */
  countryAutofills?: number;
}) {
  const days = data.daily;
  const today = days?.[days.length - 1]?.total ?? data.ordersToday;
  const yesterday = days?.[days.length - 2]?.total ?? 0;
  const last7 = days ? days.slice(-7).reduce((s, d) => s + d.total, 0) : 0;
  const prev7 = days ? days.slice(0, 7).reduce((s, d) => s + d.total, 0) : 0;
  const shipped7 = days ? days.slice(-7).reduce((s, d) => s + d.shipped, 0) : 0;

  return (
    <div className="space-y-5 md:space-y-6">
      {/* Greeting */}
      <header className="flex flex-col gap-1 md:flex-row md:items-end md:justify-between">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-[13px] text-muted">
            <CalendarIcon size={14} />
            {TODAY_FORMATTER.format(new Date())}
          </p>
          <h1 className="admin-page-title mt-1 break-words">
            {greeting()}
            {data.userName ? `، ${data.userName}` : ""}
          </h1>
        </div>
        {visibility.orders ? (
          <p className="text-[14px] text-muted">
            <span className="font-semibold text-ink tabular-nums" dir="ltr">{today}</span> طلب اليوم
          </p>
        ) : null}
      </header>

      {shortcuts.length > 0 ? (
        <nav aria-label="اختصاراتك" className="grid grid-cols-2 gap-2 md:grid-cols-4">
          {shortcuts.map((sc) => (
            <Link
              key={sc.href}
              href={sc.href}
              prefetch
              className="admin-card admin-pressable flex min-h-[56px] flex-col justify-center px-3.5 py-2.5"
            >
              <span className="flex items-center justify-between gap-2">
                <span className="truncate text-[15px] font-bold">{sc.label}</span>
                <ChevronIcon size={15} className="shrink-0 text-muted opacity-60 rtl:-scale-x-100" />
              </span>
              <span className="mt-0.5 block truncate text-[12px] text-muted">{sc.hint}</span>
            </Link>
          ))}
        </nav>
      ) : null}

      {health}

      {countryAutofills > 0 ? (
        <p className="admin-alert-error" role="alert">
          {a.dashboard.countryAutofillWarning.replace("{count}", String(countryAutofills))}
        </p>
      ) : null}

      {/* What needs attention now */}
      {visibility.orders ? (
        <section aria-label="يحتاج انتباهك">
          <h2 className="admin-eyebrow mb-2 flex items-center gap-1.5">
            <BoltIcon size={13} />
            يحتاج انتباهك الآن
          </h2>
          <div className="-mx-4 flex gap-2.5 overflow-x-auto px-4 pb-1 [scrollbar-width:none] md:mx-0 md:grid md:grid-cols-4 md:overflow-visible md:px-0 [&::-webkit-scrollbar]:hidden">
            <ActionTile
              href="/admin/whatsapp/orders"
              icon={<InboxIcon size={20} />}
              tone="amber"
              count={data.pendingOrders}
              label="للتأكيد"
              hint="طلبات تنتظر المكالمة"
            />
            <ActionTile
              href="/admin/orders"
              icon={<TruckIcon size={20} />}
              tone="sky"
              count={data.queues?.confirmed ?? 0}
              label="مؤكدة"
              hint="تنتظر التوصيل"
            />
            <ActionTile
              href="/admin/orders"
              icon={<ClockIcon size={20} />}
              tone={data.queues && data.queues.overdue > 0 ? "red" : "violet"}
              count={data.queues?.postponed ?? 0}
              label="مؤجلة"
              hint={data.queues && data.queues.overdue > 0 ? `${data.queues.overdue} متأخرة عن موعدها` : "في موعدها"}
            />
            {data.treasury ? (
              <ActionTile
                href="/admin/treasury/agents"
                icon={<CashIcon size={20} />}
                tone="emerald"
                count={data.treasury.agentsHolding}
                label="مندوب معه نقد"
                hint={formatMoney(data.treasury.cashHeld, "MRU")}
              />
            ) : (
              <ActionTile
                href="/admin/orders"
                icon={<CheckCircleIcon size={20} />}
                tone="emerald"
                count={shipped7}
                label="سُلّمت"
                hint="في آخر 7 أيام"
              />
            )}
          </div>
          {data.openTasks != null ? (
            <Link
              href="/admin/tasks"
              className="admin-card admin-pressable mt-2.5 flex min-h-[48px] items-center gap-3 px-3.5 py-2.5"
            >
              <span
                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                  data.openTasks > 0 ? ACTION_TONE.red : "bg-fill text-muted"
                }`}
                aria-hidden
              >
                <AlertIcon size={17} />
              </span>
              <span className="min-w-0 flex-1 text-[14px]">
                {data.openTasks > 0 ? (
                  <>
                    <span className="font-bold tabular-nums" dir="ltr">{data.openTasks}</span>{" "}
                    <span className="font-semibold">مهمة تنتظر الفريق</span>
                    <span className="block truncate text-[12px] text-muted">محادثات تنتظر، مكالمات، طلبات بلا مندوب، مؤجلة، دفع معلّق</span>
                  </>
                ) : (
                  <span className="font-semibold">لا مهام تنتظر الفريق</span>
                )}
              </span>
              <ChevronIcon size={16} className="shrink-0 text-muted opacity-60 rtl:-scale-x-100" />
            </Link>
          ) : null}
        </section>
      ) : null}

      {/* Key figures */}
      {(visibility.analytics || visibility.orders || data.treasury) && (
        <section className="grid grid-cols-2 gap-2.5 md:gap-4 lg:grid-cols-4" aria-label="الأرقام الرئيسية">
          {visibility.analytics ? (
            <>
              <AdminKpiTile
                label={a.dashboard.kpiRevenue}
                value={formatMoney(data.grossRevenue, currency)}
                icon={<TrendUpIcon size={17} />}
                tone="emerald"
                href="/admin/analytics"
              />
              <AdminKpiTile
                label={a.dashboard.kpiNetProfit}
                value={formatMoney(data.netProfit, currency)}
                icon={<AnalyticsIcon size={17} />}
                tone="sky"
                emphasize
                href="/admin/analytics"
                hint={
                  data.opexSince
                    ? a.treasury.opex.homeCaption
                        .replace("{amount}", formatMoney(data.opexSince.amount, currency))
                        .replace("{date}", data.opexSince.date)
                    : undefined
                }
              />
            </>
          ) : null}
          {visibility.orders ? (
            <>
              <AdminKpiTile
                label={a.dashboard.kpiOrdersToday}
                value={String(today)}
                icon={<OrdersIcon size={17} />}
                tone="violet"
                delta={days ? pctChange(today, yesterday) : null}
                hint={days ? "مقارنة بالأمس" : undefined}
                href="/admin/orders"
              />
              <AdminKpiTile
                label="طلبات آخر 7 أيام"
                value={String(days ? last7 : data.totalOrders)}
                icon={<CalendarIcon size={17} />}
                tone="amber"
                delta={days ? pctChange(last7, prev7) : null}
                hint={days ? "مقارنة بالأسبوع السابق" : undefined}
                href="/admin/orders"
              />
            </>
          ) : null}
          {data.treasury && !visibility.analytics ? (
            <AdminKpiTile
              label="رصيد الخزينة"
              value={formatMoney(data.treasury.total, "MRU")}
              icon={<TreasuryIcon size={17} />}
              tone="emerald"
              href="/admin/treasury"
            />
          ) : null}
        </section>
      )}

      {data.productsMissingCost > 0 && visibility.analytics ? (
        <Link href="/admin/analytics" className="admin-alert-warn flex items-center gap-2 text-[14px] font-medium">
          <AlertIcon size={18} className="shrink-0" />
          {a.dashboard.kpiMissingCostWarning.replace("{count}", String(data.productsMissingCost))}
        </Link>
      ) : null}

      <div className="grid gap-5 md:gap-6 lg:grid-cols-5">
        <div className="space-y-5 md:space-y-6 lg:col-span-3">
          {days ? <OrdersChart days={days} /> : null}

          {visibility.orders ? (
            <section className="admin-card overflow-hidden">
              <div className="flex items-center justify-between gap-3 px-4 pb-2 pt-4 md:px-5">
                <h2 className="admin-section-title">{a.dashboard.recentTitle}</h2>
                <Link href="/admin/orders" className="text-[13px] font-semibold text-brand hover:underline">
                  {a.dashboard.recentViewAll}
                </Link>
              </div>
              {data.recentOrders.length === 0 ? (
                <AdminEmptyState title={a.dashboard.recentEmpty} />
              ) : (
                <ul className="divide-y divide-line">
                  {data.recentOrders.map((o) => (
                    <li key={o.id}>
                      <Link
                        href={`/admin/orders?open=${o.id}`}
                        className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-fill md:px-5"
                      >
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-fill text-muted" aria-hidden>
                          <ProductsIcon size={17} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[15px] font-medium text-ink">{o.productName}</p>
                          <p className="mt-0.5 truncate text-[12px] text-muted" dir="ltr">
                            {TIME_FORMATTER.format(new Date(o.orderedAt))} · {o.phone ?? "—"}
                          </p>
                        </div>
                        <div className="flex shrink-0 flex-col items-end gap-1">
                          <span className="text-[14px] font-bold tabular-nums text-ink" dir="ltr">
                            {formatMoney(o.total, currency)}
                          </span>
                          <OrderStatusBadge order={o} sub={false} />
                        </div>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ) : null}
        </div>

        <div className="space-y-5 md:space-y-6 lg:col-span-2">
          {data.treasury ? (
            <Link href="/admin/treasury" className="admin-pressable relative block overflow-hidden rounded-2xl p-5 text-white shadow-[var(--admin-shadow-md)]" style={{ background: "var(--admin-hero)" }}>
              <span className="pointer-events-none absolute -end-8 -top-10 h-36 w-36 rounded-full bg-white/10 blur-2xl" aria-hidden />
              <span className="flex items-center gap-2 text-[13px] text-white/75">
                <TreasuryIcon size={16} />
                رصيد الخزينة
              </span>
              <span className="mt-2 block text-[30px] font-bold leading-tight tabular-nums" dir="ltr">
                {formatMoney(data.treasury.total, "MRU")}
              </span>
              <span className="mt-3 flex items-center justify-between gap-2 text-[13px] text-white/80">
                <span>
                  نقد عند المندوبين: <span className="font-semibold tabular-nums text-white" dir="ltr">{formatMoney(data.treasury.cashHeld, "MRU")}</span>
                </span>
                <span aria-hidden>←</span>
              </span>
            </Link>
          ) : null}

          {visibility.products ? <PipelineBar pipeline={data.pipeline} /> : null}

          <section className="admin-card p-4 md:p-5">
            <h2 className="admin-section-title">{a.dashboard.quickActions}</h2>
            <div className="mt-3 grid grid-cols-2 gap-2">
              {visibility.orders ? (
                <QuickLink href="/admin/whatsapp/orders" icon={<InboxIcon size={20} />} label="تأكيد الطلبات" />
              ) : null}
              {visibility.orders ? (
                <QuickLink href="/admin/orders" icon={<OrdersIcon size={20} />} label={a.dashboard.quickOrders} />
              ) : null}
              {data.treasury ? <QuickLink href="/admin/treasury/settle" icon={<CashIcon size={20} />} label="استلام النقد" /> : null}
              {visibility.products ? (
                <QuickLink href="/admin/products/new" icon={<PlusIcon size={20} />} label={a.dashboard.quickNewProduct} />
              ) : null}
              {visibility.analytics ? (
                <QuickLink href="/admin/analytics" icon={<AnalyticsIcon size={20} />} label={a.dashboard.quickAnalytics} />
              ) : null}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function QuickLink({ href, icon, label }: { href: string; icon: ReactNode; label: string }) {
  return (
    <Link
      href={href}
      className="admin-pressable flex min-h-[72px] flex-col items-start justify-between gap-2 rounded-xl bg-fill p-3 text-[14px] font-semibold text-ink hover:bg-fill-strong"
    >
      <span className="text-brand">{icon}</span>
      {label}
    </Link>
  );
}
