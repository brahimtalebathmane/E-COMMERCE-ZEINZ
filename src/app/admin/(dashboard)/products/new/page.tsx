import { ResearchProductForm } from "@/components/admin/ResearchProductForm";
import { AdminPageHeader } from "@/components/admin/ui";
import { adminAr as a } from "@/locales/admin-ar";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export default async function NewProductPage() {
  await enforceAdminRoute();
  return (
    <div>
      <AdminPageHeader title={a.newProduct.title} subtitle={a.newProduct.researchHint} />
      <ResearchProductForm mode="create" />
    </div>
  );
}
