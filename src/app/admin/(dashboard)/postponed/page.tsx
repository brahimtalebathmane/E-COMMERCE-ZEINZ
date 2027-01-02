import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { enforceAdminRoute } from "@/lib/auth/route-guard";
import { getCountryScope } from "@/lib/auth/country-scope";
import { hasLocalOperations } from "@/lib/local-operations";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminPageHeader } from "@/components/admin/ui";
import { PostponedView, type PostponedBoard } from "./PostponedView";

export const dynamic = "force-dynamic";

/**
 * 153b / 160: «المؤجلات». Before confirmation (we own it): one WhatsApp
 * reminder, then the automatic cancel 48 h after it. After confirmation (the
 * agent owns it): the agent's postponements. «لا يرد» orders and the last 14
 * days' automatic cancellations. Read fresh.
 */
export default async function PostponedPage() {
  await enforceAdminRoute();
  const session = await assertPermission(PERMISSIONS.view_orders);
  const { selectedCountry } = await getCountryScope();

  if (!hasLocalOperations(selectedCountry)) {
    return (
      <div className="space-y-4">
        <AdminPageHeader title="المؤجلات" />
        <p className="text-sm text-muted">صفحة المؤجلات لسوق موريتانيا فقط. اختر موريتانيا من أعلى الصفحة.</p>
      </div>
    );
  }

  const { data, error } = await createServiceClient().rpc("postponed_board", { p_country: selectedCountry?.id ?? null });

  return (
    <div className="space-y-4">
      <AdminPageHeader
        title="المؤجلات"
        subtitle="«مؤجل» و«لا يرد». قبل التأكيد: تذكير واتساب واحد ثم إلغاء تلقائي بعد 48 ساعة إن لم يرد. بعد التأكيد يتابع المندوب الزبون بنفسه."
      />
      {error ? (
        <p className="admin-alert-error" role="alert">
          تعذر تحميل المؤجلات الآن. أعد المحاولة بعد قليل.
        </p>
      ) : (
        <PostponedView board={(data ?? {}) as PostponedBoard} isOwner={session.access.isOwner} readAt={new Date().toISOString()} />
      )}
    </div>
  );
}
