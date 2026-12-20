import { Toaster } from "sonner";
import { OneSignalAdminInit } from "@/components/admin/OneSignalAdminInit";
import { AdminAssistantLazy } from "@/components/admin/AdminAssistantLazy";
import { AdminAssistantProvider } from "@/components/admin/AdminAssistantContext";
import { AdminPermissionsProvider } from "@/components/admin/AdminPermissionsContext";
import { AdminCountryProvider } from "@/components/admin/AdminCountryContext";
import { AdminShell } from "@/components/admin/AdminShell";
import { enforceAdminRoute } from "@/lib/auth/route-guard";
import { getCountryScope } from "@/lib/auth/country-scope";

export default async function AdminDashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // getCountryScope() doesn't depend on the session, so resolve both
  // concurrently instead of paying for two sequential Supabase round-trips
  // on every single /admin/* navigation.
  // enforceAdminRoute: the session (shared, once per request) plus the route
  // permission gate that used to run in the middleware — same redirects.
  const [session, countryScope] = await Promise.all([enforceAdminRoute(), getCountryScope()]);

  return (
    <div className="admin-shell admin-root" dir="rtl" lang="ar">
      <OneSignalAdminInit />
      <AdminPermissionsProvider access={session.access}>
        <AdminCountryProvider
          countries={countryScope.countries}
          selectedCountryId={countryScope.selectedCountryId}
        >
          <AdminAssistantProvider>
            <AdminShell>{children}</AdminShell>
            {session.access.isOwner ? <AdminAssistantLazy /> : null}
          </AdminAssistantProvider>
        </AdminCountryProvider>
      </AdminPermissionsProvider>
      <Toaster position="top-center" richColors theme="system" dir="rtl" offset="calc(env(safe-area-inset-top) + 12px)" />
    </div>
  );
}
