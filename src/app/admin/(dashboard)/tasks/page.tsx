import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { enforceAdminRoute } from "@/lib/auth/route-guard";
import { getCountryScope } from "@/lib/auth/country-scope";
import { hasLocalOperations } from "@/lib/local-operations";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminPageHeader } from "@/components/admin/ui";
import { buildTeamTasks } from "@/lib/tasks/team-tasks";
import { TasksView } from "./TasksView";

export const dynamic = "force-dynamic";

/**
 * Strategy 2026-12-28, phase 2: «المهام», everything waiting on the team in one
 * list, oldest first, with how long each has waited. Same permission and same
 * data as «تقرير اليوم» (automation_daily_report_v2, read fresh here: a task
 * list must not show work someone already did). Read only.
 */
export default async function TasksPage() {
  await enforceAdminRoute();
  await assertPermission(PERMISSIONS.view_orders);
  const { selectedCountry } = await getCountryScope();

  if (!hasLocalOperations(selectedCountry)) {
    return (
      <div className="space-y-4">
        <AdminPageHeader title="المهام" />
        <p className="text-sm text-muted">قائمة المهام لسوق موريتانيا فقط. اختر موريتانيا من أعلى الصفحة.</p>
      </div>
    );
  }

  const today = new Date().toISOString().slice(0, 10);
  const { data, error } = await createServiceClient().rpc("automation_daily_report_v2", { p_day: today });

  return (
    <div className="space-y-4">
      <AdminPageHeader title="المهام" />
      {error ? (
        <p className="admin-alert-error" role="alert">
          تعذر تحميل المهام الآن. أعد المحاولة بعد قليل.
        </p>
      ) : (
        <TasksView tasks={buildTeamTasks(data)} readAt={new Date().toISOString()} />
      )}
    </div>
  );
}
