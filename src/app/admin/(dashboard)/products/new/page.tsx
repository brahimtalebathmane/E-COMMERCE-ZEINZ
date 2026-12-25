import { ResearchProductForm } from "@/components/admin/ResearchProductForm";
import { AdminPageHeader } from "@/components/admin/ui";
import { adminAr as a } from "@/locales/admin-ar";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export default async function NewProductPage() {
  await enforceAdminRoute();
  return (
    <div>
      <AdminPageHeader
        back={{ href: "/admin/products", label: a.landingSetup.backToPipeline }}
        title={a.newProduct.title} subtitle={a.newProduct.researchHint} />
      <ResearchProductForm mode="create" />
    </div>
  );
}
