import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { enforceAdminRoute } from "@/lib/auth/route-guard";
import { getCountryScope } from "@/lib/auth/country-scope";
import { hasLocalOperations } from "@/lib/local-operations";
import { createServiceClient } from "@/lib/supabase/service";
import { todayKeyNouakchott } from "@/lib/format-date";
import { getTreasuryGoLive, loadAccounts } from "@/lib/treasury/data";
import {
  loadCommissionBalances,
  loadCommissionSettings,
  loadCommissionStatement,
  loadEmployeeParties,
  type StaffCommissionBalance,
} from "@/lib/commissions/data";
import { BalanceTiles } from "./BalanceTiles";
import { StatementList } from "./StatementList";
import { CommissionsOwnerView } from "./CommissionsOwnerView";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function emptyBalance(profileId: string, name: string): StaffCommissionBalance {
  return {
    profileId,
    name,
    isActive: true,
    rate: 0,
    rateAmount: null,
    rateEnabled: true,
    partyId: null,
    partyName: null,
    earned: 0,
    earnedOrders: 0,
    reversedOrders: 0,
    paid: 0,
    balance: 0,
    awaitingOrders: 0,
    lastEarnedAt: null,
  };
}

/**
 * 155: staff balance. A staff member sees only their own balance and statement;
 * the owner sees every staff member, sets the commission and records payouts.
 */
export default async function CommissionsPage({
  searchParams,
}: {
  searchParams: Promise<{ staff?: string | string[] }>;
}) {
  const [session, { selectedCountry }, sp] = await Promise.all([enforceAdminRoute(), getCountryScope(), searchParams]);
  const { access } = session;
  const title = access.isOwner ? "عمولات الموظفين" : "رصيدي";

  if (!selectedCountry || !hasLocalOperations(selectedCountry)) {
    return (
      <div className="space-y-4">
        <AdminPageHeader title={title} />
        <p className="admin-alert-error">الرصيد والعمولات متاحة لسوق موريتانيا فقط.</p>
      </div>
    );
  }

  const service = createServiceClient();
  const countryId = selectedCountry.id;
  const today = todayKeyNouakchott();
  const balances = await loadCommissionBalances(service, countryId);

  const staffParam = typeof sp.staff === "string" && UUID_RE.test(sp.staff) ? sp.staff : null;
  // Staff: always their own account, whatever the URL says.
  const viewProfileId = access.isOwner ? staffParam : access.userId;

  if (viewProfileId) {
    const b =
      balances.find((x) => x.profileId === viewProfileId) ??
      emptyBalance(viewProfileId, access.displayName || access.email || "موظف");
    const statement = await loadCommissionStatement(service, countryId, viewProfileId);
    return (
      <div className="space-y-5">
        <AdminPageHeader
          title={access.isOwner ? b.name : title}
          back={access.isOwner ? { href: "/admin/commissions", label: "عمولات الموظفين" } : undefined}
          subtitle={access.isOwner && b.partyName ? `حساب الخزينة: ${b.partyName}` : undefined}
        />
        <AdminCard>
          <BalanceTiles b={b} />
        </AdminCard>
        <AdminCard title="الحركات">
          <StatementList lines={statement} />
        </AdminCard>
      </div>
    );
  }

  const [settings, parties, accounts, goLive] = await Promise.all([
    loadCommissionSettings(service, countryId),
    loadEmployeeParties(service, countryId),
    loadAccounts(service, countryId),
    getTreasuryGoLive(service, countryId),
  ]);

  return (
    <div className="space-y-5">
      <AdminPageHeader title={title} subtitle="عمولة عن كل طلب يؤكّده الموظف ويُسلَّم، ورصيد كل موظف مربوط بحسابه في الخزينة." />
      <CommissionsOwnerView
        settings={settings}
        balances={balances}
        parties={parties}
        accounts={accounts.filter((a) => a.isActive)}
        treasuryLive={Boolean(goLive)}
        today={today}
      />
    </div>
  );
}
