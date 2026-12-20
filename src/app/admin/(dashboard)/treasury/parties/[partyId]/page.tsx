import Link from "next/link";
import { notFound } from "next/navigation";
import { adminAr as a } from "@/locales/admin-ar";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { formatMoney } from "@/lib/currency";
import {
  loadAccounts,
  loadAgentBalances,
  loadCategories,
  loadParties,
  loadSettlements,
  loadTransactions,
  loadUnsettledOrders,
} from "@/lib/treasury/data";
import { monthBounds } from "@/lib/treasury/filters";
import { getTreasuryPageContext } from "../../context";
import { TreasuryTabs } from "../../TreasuryTabs";
import { TransactionsTable } from "../../TransactionsTable";
import { AgentBalanceSummary } from "../../AgentBalanceSummary";
import { SettlementsList } from "./SettlementsList";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

export default async function TreasuryPartyPage({
  params,
  searchParams,
}: {
  params: Promise<{ partyId: string }>;
  searchParams: Promise<{ month?: string | string[] }>;
}) {
  await enforceAdminRoute();
  const [{ partyId }, { month: monthParam }] = await Promise.all([params, searchParams]);
  const period = monthBounds(typeof monthParam === "string" ? monthParam : null);
  const month = period ? period.from.slice(0, 7) : "";
  const ctx = await getTreasuryPageContext();
  if (!ctx.ok || !ctx.goLive) {
    return (
      <div className="space-y-4">
        <AdminPageHeader title={a.treasury.statement} />
        <p className="admin-alert-error">{!ctx.ok ? a.treasury.onlyLocal : a.treasury.notLiveTitle}</p>
      </div>
    );
  }
  const parties = await loadParties(ctx.service, ctx.countryId);
  const party = parties.find((p) => p.id === partyId);
  if (!party) notFound();

  const isAgent = party.type === "delivery_agent";
  const [transactions, balances, settlements, unsettled, accounts, categories] = await Promise.all([
    loadTransactions(ctx.service, ctx.countryId, { partyId, ...period }),
    isAgent ? loadAgentBalances(ctx.service, ctx.countryId, period ?? {}) : Promise.resolve([]),
    isAgent ? loadSettlements(ctx.service, ctx.countryId, partyId) : Promise.resolve([]),
    isAgent ? loadUnsettledOrders(ctx.service, ctx.countryId) : Promise.resolve([]),
    ctx.isOwner ? loadAccounts(ctx.service, ctx.countryId) : Promise.resolve([]),
    ctx.isOwner ? loadCategories(ctx.service, ctx.countryId) : Promise.resolve([]),
  ]);
  const owed = unsettled.filter((o) => o.deliveryAgentId === partyId && o.kind === "sale");
  const owedTotal = owed.reduce((s, o) => s + o.totalPrice, 0);
  const interiorAwaiting = unsettled.filter((o) => o.deliveryAgentId === partyId && o.kind === "interior_payment");
  const interiorAwaitingTotal = interiorAwaiting.reduce((s, o) => s + o.totalPrice, 0);
  const net = transactions.sum;
  const balance = balances.find((b) => b.partyId === partyId);
  const allHref = `/admin/treasury/transactions?party=${partyId}${period ? `&from=${period.from}&to=${period.to}` : ""}`;

  return (
    <div className="space-y-5">
      <AdminPageHeader
        title={a.treasury.partyStatementTitle.replace("{name}", party.name)}
        subtitle={`${a.treasury.partyTypes[party.type]}${party.phone ? ` · ${party.phone}` : ""}`}
      />
      <TreasuryTabs />

      <form method="get" className="flex flex-wrap items-end gap-2">
        <label className="block space-y-1.5">
          <span className="text-xs font-semibold">{a.treasury.search.month}</span>
          <input type="month" name="month" defaultValue={month} dir="ltr" className="admin-input" />
        </label>
        <button type="submit" className="admin-btn-primary">
          {a.treasury.filters.apply}
        </button>
        <Link
          href={`/admin/treasury/parties/${partyId}`}
          aria-current={period ? undefined : "page"}
          className={period ? "admin-btn-ghost" : "admin-btn-ghost font-bold text-[var(--accent)]"}
        >
          {a.treasury.agentBalance.allPeriods}
        </Link>
      </form>

      {balance ? (
        <AdminCard title={`${a.treasury.agentBalance.title} · ${month || a.treasury.agentBalance.allPeriods}`}>
          <AgentBalanceSummary balance={balance} />
        </AdminCard>
      ) : null}

      {isAgent ? (
        <AdminCard title={a.treasury.agentsTitle}>
          <p className="text-sm">
            {a.treasury.agentOrders.replace("{count}", String(owed.length))} ·{" "}
            <span className="font-bold text-[var(--warning)]" dir="ltr">
              {formatMoney(owedTotal, "MRU")}
            </span>
          </p>
          {interiorAwaiting.length > 0 ? (
            <p className="mt-1 text-xs text-[var(--muted)]">
              {a.treasury.interiorAwaitingLine
                .replace("{count}", String(interiorAwaiting.length))
                .replace("{amount}", formatMoney(interiorAwaitingTotal, "MRU"))}
            </p>
          ) : null}
        </AdminCard>
      ) : null}

      {isAgent ? (
        <AdminCard title={a.treasury.settlementsTitle}>
          <SettlementsList settlements={settlements} canVoid={ctx.isOwner} />
        </AdminCard>
      ) : null}

      <AdminCard
        noPadding
        title={a.treasury.nav.transactions}
        action={
          <span className={`text-sm font-bold tabular-nums ${net < 0 ? "text-[var(--danger)]" : "text-[var(--success)]"}`} dir="ltr">
            {formatMoney(net, "MRU")}
          </span>
        }
      >
        {transactions.rows.length === 0 ? (
          <p className="p-4 text-sm text-[var(--muted)]">{a.treasury.statementEmpty}</p>
        ) : (
          <TransactionsTable
            rows={transactions.rows}
            canReverse={ctx.isOwner}
            owner={ctx.isOwner ? { accounts, categories, parties } : undefined}
          />
        )}
        {transactions.count > transactions.rows.length ? (
          <div className="p-4 text-center">
            <Link href={allHref} className="inline-flex min-h-[44px] items-center text-[15px] font-semibold text-[var(--accent)]">
              {a.treasury.viewAll} ({transactions.count})
            </Link>
          </div>
        ) : null}
      </AdminCard>
    </div>
  );
}
