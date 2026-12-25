import { notFound } from "next/navigation";
import { adminAr as a } from "@/locales/admin-ar";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { todayKeyNouakchott } from "@/lib/format-date";
import {
  loadAccounts,
  loadAgentBalances,
  loadAgentStatement,
  loadParties,
  loadSettlements,
  loadUnsettledOrders,
} from "@/lib/treasury/data";
import { monthBounds } from "@/lib/treasury/filters";
import { getTreasuryPageContext } from "../../context";
import { TreasuryTabs } from "../../TreasuryTabs";
import { AgentAccountView } from "./AgentAccountView";
import { SettlementsList } from "../../parties/[partyId]/SettlementsList";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

const t = a.treasury.agentAccount;

/** 127: one delivery agent's running account. */
export default async function TreasuryAgentPage({
  params,
  searchParams,
}: {
  params: Promise<{ partyId: string }>;
  searchParams: Promise<{ month?: string | string[] }>;
}) {
  await enforceAdminRoute();
  const [{ partyId }, { month: monthParam }] = await Promise.all([params, searchParams]);
  const period = monthBounds(typeof monthParam === "string" ? monthParam : null);
  const ctx = await getTreasuryPageContext();
  if (!ctx.ok || !ctx.goLive) {
    return (
      <div className="space-y-4">
        <AdminPageHeader title={t.title} />
        <p className="admin-alert-error">{!ctx.ok ? a.treasury.onlyLocal : a.treasury.notLiveTitle}</p>
      </div>
    );
  }
  const parties = await loadParties(ctx.service, ctx.countryId);
  const party = parties.find((p) => p.id === partyId);
  if (!party || party.type !== "delivery_agent") notFound();

  const [balances, statement, accounts, unsettled, settlements] = await Promise.all([
    loadAgentBalances(ctx.service, ctx.countryId),
    loadAgentStatement(ctx.service, ctx.countryId, partyId, period ?? {}),
    loadAccounts(ctx.service, ctx.countryId),
    loadUnsettledOrders(ctx.service, ctx.countryId),
    loadSettlements(ctx.service, ctx.countryId, partyId, 20),
  ]);
  const balance = balances.find((b) => b.partyId === partyId);
  if (!balance) notFound();
  const missing = unsettled.filter(
    (o) =>
      o.deliveryAgentId === partyId &&
      !o.returnedAt &&
      (o.deliveryCost == null || (o.stationFee > 0 && o.deliveryCost === o.stationFee)),
  );

  return (
    <div className="space-y-5">
      <AdminPageHeader
        back={{ href: "/admin/treasury/agents", label: a.treasury.nav.agents }}
        title={party.name}
        subtitle={`${a.treasury.partyTypes[party.type]}${party.phone ? ` · ${party.phone}` : ""}`}
      />
      <TreasuryTabs />
      <AgentAccountView
        balance={balance}
        statement={statement}
        accounts={accounts.filter((acc) => acc.isActive)}
        missing={missing}
        canManage={ctx.canManage}
        isOwner={ctx.isOwner}
        today={todayKeyNouakchott()}
        month={period ? period.from.slice(0, 7) : ""}
      />
      {settlements.length > 0 ? (
        <AdminCard title={a.treasury.settlementsTitle}>
          <SettlementsList settlements={settlements} canVoid={ctx.isOwner} />
        </AdminCard>
      ) : null}
    </div>
  );
}
