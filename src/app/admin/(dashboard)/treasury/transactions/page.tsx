import { adminAr as a } from "@/locales/admin-ar";
import { AdminPageHeader } from "@/components/admin/ui";
import { loadAccounts, loadCategories, loadParties, loadTransactions } from "@/lib/treasury/data";
import { parseTransactionFilters, TRANSACTIONS_PAGE_SIZE } from "@/lib/treasury/filters";
import { getTreasuryPageContext } from "../context";
import { TreasuryTabs } from "../TreasuryTabs";
import { TransactionsExplorer } from "../TransactionsExplorer";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

export default async function TreasuryTransactionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await enforceAdminRoute();
  const ctx = await getTreasuryPageContext();
  if (!ctx.ok || !ctx.goLive) {
    return (
      <div className="space-y-4">
        <AdminPageHeader title={a.treasury.nav.transactions} />
        <p className="admin-alert-error">{!ctx.ok ? a.treasury.onlyLocal : a.treasury.notLiveTitle}</p>
      </div>
    );
  }
  const params = await searchParams;
  const filters = {
    ...parseTransactionFilters(params),
    // Owner only: soft-deleted rows, restorable from here.
    showDeleted: ctx.isOwner && params.deleted === "1",
  };

  const [accounts, categories, parties, page] = await Promise.all([
    loadAccounts(ctx.service, ctx.countryId),
    loadCategories(ctx.service, ctx.countryId),
    loadParties(ctx.service, ctx.countryId),
    loadTransactions(ctx.service, ctx.countryId, filters, TRANSACTIONS_PAGE_SIZE),
  ]);

  return (
    <div className="space-y-5">
      <AdminPageHeader title={a.treasury.nav.transactions} />
      <TreasuryTabs />
      <TransactionsExplorer page={page} filters={filters} accounts={accounts} categories={categories} parties={parties} isOwner={ctx.isOwner} />
    </div>
  );
}
