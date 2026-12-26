import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { enforceAdminRoute } from "@/lib/auth/route-guard";
import { createServiceClient } from "@/lib/supabase/service";
import { getCountryScope } from "@/lib/auth/country-scope";
import { WhatsAppTabs } from "../WhatsAppTabs";
import { ContactsView } from "./ContactsView";
import { loadContacts, loadContactsSummary } from "./data";

export const dynamic = "force-dynamic";

export default async function WhatsAppContactsPage() {
  await enforceAdminRoute();
  const session = await assertPermission(PERMISSIONS.marketing_messages);
  const { selectedCountryId } = await getCountryScope();
  const [summary, first, products] = await Promise.all([
    loadContactsSummary(),
    loadContacts("", {}, 0),
    createServiceClient().from("products").select("id, name_ar").eq("country_id", selectedCountryId).is("deleted_at", null).order("name_ar"),
  ]);
  return (
    <div className="space-y-4">
      <WhatsAppTabs active="contacts" />
      <ContactsView
        summary={summary}
        initial={first}
        products={(products.data ?? []).map((p) => ({ id: String(p.id), nameAr: String(p.name_ar ?? "") }))}
        isOwner={session.access.isOwner}
      />
    </div>
  );
}
