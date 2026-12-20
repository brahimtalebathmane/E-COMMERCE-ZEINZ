import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { WhatsAppTabs } from "../../WhatsAppTabs";
import { RulesView, type RuleHistoryRow, type RuleRow } from "./RulesView";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

export default async function BotRulesPage() {
  await enforceAdminRoute();
  await assertPermission(PERMISSIONS.manage_whatsapp_bot);
  const supabase = createServiceClient();
  const [rules, history] = await Promise.all([
    supabase
      .from("bot_rules")
      .select("id, title, content, category, is_active, sort_order, deleted_at, updated_at")
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true }),
    supabase
      .from("bot_rules_history")
      .select("id, rule_id, action, title, content, category, is_active, changed_by, changed_at")
      .order("changed_at", { ascending: false })
      .limit(500),
  ]);

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="قواعد البوت"
        subtitle="يقرأ البوت القواعد المفعّلة مع كل رسالة. كل تعديل يُحفظ في السجل ويمكن استرجاع القواعد المحذوفة."
      />
      <WhatsAppTabs active="rules" />
      {rules.error || history.error ? (
        <AdminCard>
          <p className="text-sm text-[var(--danger)]">تعذّر تحميل القواعد.</p>
        </AdminCard>
      ) : (
        <RulesView rules={(rules.data ?? []) as RuleRow[]} history={(history.data ?? []) as RuleHistoryRow[]} />
      )}
    </div>
  );
}
