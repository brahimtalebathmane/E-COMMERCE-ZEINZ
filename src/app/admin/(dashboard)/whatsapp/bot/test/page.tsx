import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { AdminPageHeader } from "@/components/admin/ui";
import { WhatsAppTabs } from "../../WhatsAppTabs";
import { TestChat } from "./TestChat";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

export default async function BotTestPage() {
  await enforceAdminRoute();
  await assertPermission(PERMISSIONS.manage_whatsapp_bot);
  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="تجربة البوت"
        subtitle="نفس القواعد والمنتجات والنموذج. لا يُرسل شيء للعملاء ولا يُنشأ طلب حقيقي. تُحسب تكلفة التجربة."
      />
      <WhatsAppTabs active="test" />
      <TestChat />
    </div>
  );
}
