import Link from "next/link";
import { adminAr as a } from "@/locales/admin-ar";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { formatMoney } from "@/lib/currency";
import { loadAgentBalances } from "@/lib/treasury/data";
import { getTreasuryPageContext } from "../context";
import { TreasuryTabs } from "../TreasuryTabs";
import { BalanceFigure } from "../AgentBalanceSummary";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

const t = a.treasury.agentAccount;
const mru = (n: number) => formatMoney(n, "MRU");

/** 127: one card per delivery agent with his running balance. */
export default async function TreasuryAgentsPage() {
  await enforceAdminRoute();
  const ctx = await getTreasuryPageContext();
  if (!ctx.ok || !ctx.goLive) {
    return (
      <div className="space-y-4">
        <AdminPageHeader title={t.title} />
        <p className="admin-alert-error">{!ctx.ok ? a.treasury.onlyLocal : a.treasury.notLiveTitle}</p>
      </div>
    );
  }
  const balances = await loadAgentBalances(ctx.service, ctx.countryId);
  const shown = balances.filter((b) => b.isActive || Math.abs(b.balance) >= 0.005 || b.cashHeld > 0);
  const forThem = balances.reduce((s, b) => s + Math.max(b.balance, 0), 0);
  const onThem = balances.reduce((s, b) => s + Math.max(-b.balance, 0), 0);

  return (
    <div className="space-y-5">
      <AdminPageHeader title={t.title} subtitle={t.subtitle} />
      <TreasuryTabs />

      <div className="grid grid-cols-2 gap-3">
        <div className="admin-card min-w-0 p-4">
          <p className="text-xs font-semibold text-[var(--muted)]">{t.totalForThem}</p>
          <p className="mt-1 break-words text-lg font-bold tabular-nums text-[var(--success)] sm:text-xl" dir="ltr">
            {mru(forThem)}
          </p>
        </div>
        <div className="admin-card min-w-0 p-4">
          <p className="text-xs font-semibold text-[var(--muted)]">{t.totalOnThem}</p>
          <p className="mt-1 break-words text-lg font-bold tabular-nums text-[var(--danger)] sm:text-xl" dir="ltr">
            {mru(onThem)}
          </p>
        </div>
      </div>

      {shown.length === 0 ? (
        <AdminCard>
          <p className="text-sm text-[var(--muted)]">{t.noAgents}</p>
        </AdminCard>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((b) => (
            <li key={b.partyId}>
              <Link
                href={`/admin/treasury/agents/${b.partyId}`}
                className="admin-card block p-4 transition hover:border-[var(--accent)]"
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="min-w-0 break-words text-base font-semibold">{b.name}</span>
                  {!b.isActive ? <span className="text-xs text-[var(--muted)]">{t.inactive}</span> : null}
                </span>
                <span className="mt-2 block">
                  <BalanceFigure balance={b.balance} size="xl" />
                </span>
                <span className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--muted)]">
                  <span>
                    {t.cashHeld}:{" "}
                    <span className={`font-bold tabular-nums ${b.cashHeld > 0 ? "text-[var(--warning)]" : ""}`} dir="ltr">
                      {mru(b.cashHeld)}
                    </span>
                  </span>
                  {b.missingFeeOrders > 0 ? (
                    <span className="font-semibold text-[var(--warning)]">
                      {t.missingFees.replace("{count}", String(b.missingFeeOrders))}
                    </span>
                  ) : null}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
