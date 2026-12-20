import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import type { AutomationSettingsRow } from "@/lib/automation/settings";
import { WhatsAppTabs } from "../WhatsAppTabs";
import { AutomationSettingsForm } from "./AutomationSettingsForm";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

export default async function AutomationPage() {
  await enforceAdminRoute();
  await assertPermission(PERMISSIONS.manage_whatsapp_bot);
  const supabase = createServiceClient();
  const [{ data, error }, bot] = await Promise.all([
    supabase.from("automation_settings").select("*").eq("id", true).maybeSingle(),
    supabase.from("bot_settings").select("whitelist_numbers, whitelist_mode").maybeSingle(),
  ]);
  const whitelist = ((bot.data?.whitelist_numbers as string[] | null) ?? []).map((n) => `+${n}`);
  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="الأتمتة"
        subtitle="كل مفتاح يبدأ مطفأً. إطفاء أي مفتاح يوقف سلوكه فوراً (خلال دقيقة). في وضع الاختبار لا يُرسل شيء جديد إلا لأرقام القائمة البيضاء للبوت."
      />
      <WhatsAppTabs active="automation" />
      {error || !data ? (
        <AdminCard>
          <p className="text-sm text-[var(--danger)]">تعذّر تحميل إعدادات الأتمتة{error ? `: ${error.message}` : " (الترحيل 098 غير مطبّق)"}.</p>
        </AdminCard>
      ) : (
        <AutomationSettingsForm settings={data as AutomationSettingsRow} whitelist={whitelist} />
      )}
    </div>
  );
}
