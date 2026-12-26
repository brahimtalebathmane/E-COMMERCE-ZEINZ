import { createClient } from "@/lib/supabase/server";
import { getCountryScope } from "@/lib/auth/country-scope";
import { adminAr as a } from "@/locales/admin-ar";
import { MarketingView, type MarketingPrefill } from "./MarketingView";
import { loadMarketingData } from "./data";
import { enforceAdminRoute } from "@/lib/auth/route-guard";
import { getAdminSession } from "@/lib/auth/admin";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function AdminMarketingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await enforceAdminRoute();
  const [supabase, { selectedCountryId }, session, sp] = await Promise.all([
    createClient(),
    getCountryScope(),
    getAdminSession(),
    searchParams,
  ]);
  const result = await loadMarketingData(supabase, selectedCountryId, session?.access.isOwner === true);

  if (!result.ok) {
    return (
      <div>
        <h1 className="admin-page-title">{a.marketing.title}</h1>
        <p className="admin-alert-error mt-4">
          {a.marketing.loadError} {result.error}
        </p>
      </div>
    );
  }

  // 141: «إرسال حملة لهذه النتائج» from the contacts page.
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "");
  const prefill: MarketingPrefill | null =
    one("audience") === "all_contacts"
      ? {
          ordered: one("ordered") === "yes" || one("ordered") === "no" ? (one("ordered") as "yes" | "no") : "",
          productId: UUID.test(one("product")) ? one("product") : "",
          language: one("language") === "ar" || one("language") === "fr" ? (one("language") as "ar" | "fr") : "",
          lastDays: ["7", "30", "90"].includes(one("last_days")) ? Number(one("last_days")) : null,
        }
      : null;

  return <MarketingView data={result.data} prefill={prefill} />;
}
