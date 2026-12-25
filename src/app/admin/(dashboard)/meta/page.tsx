import { Suspense } from "react";
import { createClient } from "@/lib/supabase/server";
import { adminAr as a } from "@/locales/admin-ar";
import { AdminPageHeader } from "@/components/admin/ui";
import { CtwaAdPerformancePanel } from "./CtwaAdPerformancePanel";
import { MetaMonitoringView } from "./MetaMonitoringView";
import { MetaOverviewPanel } from "./MetaOverviewPanel";
import { MetaOverviewSkeleton } from "./MetaOverviewSection";
import { MetaTestEventPanel, WhatsAppDatasetPanel } from "./MetaTestEventPanel";
import {
  DatasetGapPanel,
  LeadSubmittedPanel,
  SignalCoveragePanel,
} from "./WhatsAppDatasetHealthPanel";
import { fetchMetaEventLogPage } from "./queries";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

const SECTIONS = [
  { id: "meta-overview", label: a.meta.overviewTitle },
  { id: "meta-signals", label: "إشارات واتساب" },
  { id: "meta-ads", label: "أداء الإعلانات" },
  { id: "meta-test", label: "اختبار الأحداث" },
  { id: "meta-log", label: a.meta.logTitle },
];

type Props = {
  searchParams: Promise<{ order?: string; event?: string }>;
};

export default async function AdminMetaPage({ searchParams }: Props) {
  await enforceAdminRoute();
  const params = await searchParams;
  const orderFilter = params.order?.trim() ?? params.event?.trim() ?? "";

  const supabase = await createClient();

  try {
    const logPage = await fetchMetaEventLogPage(supabase, {
      page: 1,
      pageSize: 50,
      search: orderFilter || undefined,
    });

    return (
      <div className="space-y-6">
        <AdminPageHeader title={a.meta.title} subtitle={a.meta.subtitle} />
        <nav className="admin-chip-strip" aria-label={a.meta.title}>
          {SECTIONS.map((sec) => (
            <a key={sec.id} href={`#${sec.id}`} className="admin-chip">
              {sec.label}
            </a>
          ))}
        </nav>
        <section id="meta-overview" className="scroll-mt-24 space-y-6">
          <Suspense fallback={<MetaOverviewSkeleton />}>
            <MetaOverviewPanel />
          </Suspense>
        </section>
        <section id="meta-signals" className="scroll-mt-24 space-y-6">
          <Suspense fallback={<MetaOverviewSkeleton />}>
            <DatasetGapPanel />
          </Suspense>
          <Suspense fallback={<MetaOverviewSkeleton />}>
            <LeadSubmittedPanel />
          </Suspense>
          <Suspense fallback={<MetaOverviewSkeleton />}>
            <SignalCoveragePanel />
          </Suspense>
        </section>
        <section id="meta-ads" className="scroll-mt-24">
          <Suspense fallback={<MetaOverviewSkeleton />}>
            <CtwaAdPerformancePanel />
          </Suspense>
        </section>
        <section id="meta-test" className="scroll-mt-24 space-y-6">
          <MetaTestEventPanel />
          <WhatsAppDatasetPanel />
        </section>
        <section id="meta-log" className="scroll-mt-24">
          <MetaMonitoringView
            initialRows={logPage.rows}
            initialTotal={logPage.total}
            initialOrderFilter={orderFilter}
          />
        </section>
      </div>
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return (
      <div className="space-y-4">
        <AdminPageHeader title={a.meta.title} />
        <p className="admin-alert-error">
          {a.meta.loadError} {message}
        </p>
      </div>
    );
  }
}
