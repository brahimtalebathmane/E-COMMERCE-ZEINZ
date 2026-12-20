import { adminAr as a } from "@/locales/admin-ar";
import { AdminPageHeader } from "@/components/admin/ui";
import { loadRecentPurchases, loadStockRows } from "@/lib/inventory/data";
import { getInventoryPageContext } from "./context";
import { InventoryView } from "./InventoryView";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function InventoryPage({ searchParams }: { searchParams: Promise<{ purchases?: string; purchase?: string }> }) {
  await enforceAdminRoute();
  const [ctx, { purchases: purchasesParam, purchase }] = await Promise.all([getInventoryPageContext(), searchParams]);
  if (!ctx.ok) {
    return (
      <div className="space-y-4">
        <AdminPageHeader title={a.inventory.title} />
        <p className="admin-alert-error">{a.inventory.onlyLocal}</p>
      </div>
    );
  }

  const showDeleted = ctx.isOwner && purchasesParam === "deleted";
  const [rows, purchases] = await Promise.all([
    loadStockRows(ctx.service, ctx.countryId),
    // ?purchase=<id>: the one a treasury transaction points to.
    typeof purchase === "string" && UUID_RE.test(purchase)
      ? loadRecentPurchases(ctx.service, ctx.countryId, 1, { purchaseId: purchase })
      : loadRecentPurchases(ctx.service, ctx.countryId, showDeleted ? 50 : 5, { showDeleted }),
  ]);

  return (
    <InventoryView rows={rows} goLiveAt={ctx.goLiveAt} purchases={purchases} isOwner={ctx.isOwner} showDeletedPurchases={showDeleted} />
  );
}
