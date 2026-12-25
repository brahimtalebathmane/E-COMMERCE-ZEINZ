import Link from "next/link";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import type { OrderStatus } from "@/types";
import {
  AnalyticsIcon,
  ArrowIcon,
  OrdersIcon,
  PlusIcon,
} from "@/components/admin/AdminIcons";
import {
  AdminBadge,
  AdminCard,
  AdminEmptyState,
  AdminKpiTile,
  AdminLinkButton,
  AdminPageHeader,
  KPI_ACCENT,
  orderStatusHue,
} from "@/components/admin/ui";

export type DashboardData = {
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
  }[];
  /** Owned products with revenue but no cost price — netProfit above is
   *  overstated by an unknown amount when this is > 0. See A9/C1. */
  productsMissingCost: number;
  /** Treasury operating expenses already subtracted from netProfit (null: treasury off or not live). */
  opexSince: { amount: number; date: string } | null;
};

const TIME_FORMATTER = new Intl.DateTimeFormat("ar", {
  timeZone: "Africa/Nouakchott",
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

function PipelineStat({ label, value, tone }: { label: string; value: number; tone: string }) {
  return (
    <div className="flex items-center justify-between rounded-xl bg-fill px-4 py-3">
      <span className="flex items-center gap-2 text-sm text-ink">
        <span className={`h-2.5 w-2.5 rounded-full ${tone}`} aria-hidden />
        {label}
      </span>
      <span className="text-base font-bold tabular-nums text-ink" dir="ltr">
        {value}
      </span>
    </div>
  );
}

export type DashboardVisibility = {
  analytics: boolean;
  orders: boolean;
  products: boolean;
};

export function DashboardHome({
  data,
  visibility,
  currency,
  countryAutofills = 0,
  health = null,
}: {
  /** Owner only: the system health card, under the title. */
  health?: React.ReactNode;
  data: DashboardData;
  visibility: DashboardVisibility;
  /** Currency of the admin's currently-selected country — all figures here are scoped to that one country. */
  currency: string;
  /** Owner only: orders created after the Phase A deploy that arrived without country_id. Expected 0. */
  countryAutofills?: number;
}) {
  return (
    <div className="space-y-6">
      <AdminPageHeader title={a.dashboard.title} subtitle={a.dashboard.subtitle} />
      {health}

      {countryAutofills > 0 ? (
        <p className="admin-alert-error" role="alert">
          {a.dashboard.countryAutofillWarning.replace("{count}", String(countryAutofills))}
        </p>
      ) : null}

      {(visibility.analytics || visibility.orders) && (
        <section className="grid grid-cols-2 gap-2.5 md:gap-4 lg:grid-cols-3">
          {visibility.analytics ? (
            <>
              <AdminKpiTile
                label={a.dashboard.kpiRevenue}
                value={formatMoney(data.grossRevenue, currency)}
                accent={KPI_ACCENT.revenue}
              />
              <div className="min-w-0">
                <AdminKpiTile
                  label={a.dashboard.kpiNetProfit}
                  value={formatMoney(data.netProfit, currency)}
                  accent={KPI_ACCENT.profit}
                  emphasize
                />
                {data.opexSince ? (
                  <p className="mt-1 text-[11px] text-muted">
                    {a.treasury.opex.homeCaption
                      .replace("{amount}", formatMoney(data.opexSince.amount, currency))
                      .replace("{date}", data.opexSince.date)}
                  </p>
                ) : null}
                {data.productsMissingCost > 0 ? (
                  <Link
                    href="/admin/analytics"
                    className="mt-1 block text-[11px] font-semibold text-warning underline-offset-2 hover:underline"
                  >
                    {a.dashboard.kpiMissingCostWarning.replace(
                      "{count}",
                      String(data.productsMissingCost),
                    )}
                  </Link>
                ) : null}
              </div>
            </>
          ) : null}
          {visibility.orders ? (
            <>
              <AdminKpiTile
                label={a.dashboard.kpiOrders}
                value={String(data.totalOrders)}
                accent={KPI_ACCENT.orders}
              />
              <AdminKpiTile
                label={a.dashboard.kpiOrdersToday}
                value={String(data.ordersToday)}
                accent={KPI_ACCENT.today}
              />
              <AdminKpiTile
                label={a.dashboard.kpiPending}
                value={String(data.pendingOrders)}
                accent={KPI_ACCENT.pending}
              />
            </>
          ) : null}
          {visibility.products ? (
            <AdminKpiTile
              label={a.dashboard.kpiActiveProducts}
              value={String(data.activeProducts)}
              accent={KPI_ACCENT.products}
            />
          ) : null}
        </section>
      )}

      <div className="grid gap-6 lg:grid-cols-5">
        {visibility.orders ? (
          <AdminCard
            title={a.dashboard.recentTitle}
            noPadding
            className="lg:col-span-3"
            action={
              <Link
                href="/admin/orders"
                className="inline-flex items-center gap-1 text-xs font-semibold text-brand transition hover:brightness-110"
              >
                {a.dashboard.recentViewAll}
                <ArrowIcon size={14} className="rtl:rotate-180" />
              </Link>
            }
          >
            {data.recentOrders.length === 0 ? (
              <AdminEmptyState title={a.dashboard.recentEmpty} />
            ) : (
              <ul className="divide-y divide-line">
                {data.recentOrders.map((o) => (
                  <li key={o.id}>
                  <Link
                    href={`/admin/orders?open=${o.id}`}
                    className="flex items-center gap-3 px-4 py-3 transition hover:bg-fill md:px-5"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-sm font-medium text-ink">
                        {o.productName}
                      </p>
                      <p className="mt-0.5 truncate font-mono text-xs text-muted" dir="ltr">
                        {o.phone ?? "—"} · {TIME_FORMATTER.format(new Date(o.orderedAt))}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      <span
                        className="text-sm font-bold tabular-nums text-ink"
                        dir="ltr"
                      >
                        {formatMoney(o.total, currency)}
                      </span>
                      <AdminBadge hue={orderStatusHue(o.status)} size="sm">
                        {a.orderStatus[o.status]}
                      </AdminBadge>
                    </div>
                  </Link>
                  </li>
                ))}
              </ul>
            )}
          </AdminCard>
        ) : null}

        {(visibility.products || visibility.orders || visibility.analytics) && (
          <div className="space-y-6 lg:col-span-2">
            {visibility.products ? (
              <AdminCard title={a.dashboard.pipelineTitle}>
                <div className="space-y-2">
                  <PipelineStat
                    label={a.productStatus.research}
                    value={data.pipeline.research}
                    tone="bg-[var(--hue-slate-dot)]"
                  />
                  <PipelineStat
                    label={a.productStatus.winner}
                    value={data.pipeline.winner}
                    tone="bg-[var(--hue-emerald-dot)]"
                  />
                  <PipelineStat
                    label={a.productStatus.failed}
                    value={data.pipeline.failed}
                    tone="bg-[var(--hue-red-dot)]"
                  />
                </div>
              </AdminCard>
            ) : null}

            <AdminCard title={a.dashboard.quickActions}>
              <div className="grid gap-2">
                {visibility.products ? (
                  <AdminLinkButton href="/admin/products/new" className="w-full !justify-start">
                    <PlusIcon size={18} />
                    {a.dashboard.quickNewProduct}
                  </AdminLinkButton>
                ) : null}
                {visibility.orders ? (
                  <AdminLinkButton href="/admin/orders" variant="secondary" className="w-full !justify-start">
                    <OrdersIcon size={18} />
                    {a.dashboard.quickOrders}
                  </AdminLinkButton>
                ) : null}
                {visibility.analytics ? (
                  <AdminLinkButton href="/admin/analytics" variant="secondary" className="w-full !justify-start">
                    <AnalyticsIcon size={18} />
                    {a.dashboard.quickAnalytics}
                  </AdminLinkButton>
                ) : null}
              </div>
            </AdminCard>
          </div>
        )}
      </div>
    </div>
  );
}
