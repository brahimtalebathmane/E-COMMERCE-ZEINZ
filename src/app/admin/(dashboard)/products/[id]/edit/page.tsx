import { ProductForm } from "@/components/admin/ProductForm";
import { AdminLinkButton, AdminPageHeader } from "@/components/admin/ui";
import { createClient } from "@/lib/supabase/server";
import { mapProductRow } from "@/lib/products";
import { adminAr as a } from "@/locales/admin-ar";
import { notFound } from "next/navigation";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

type PageProps = { params: Promise<{ id: string }> };

export default async function EditProductPage({ params }: PageProps) {
  await enforceAdminRoute();
  const { id } = await params;
  const supabase = await createClient();
  const [{ data, error }, { data: countries }] = await Promise.all([
    supabase.from("products").select("*").eq("id", id).maybeSingle(),
    // Non-owner staff have no SELECT policy on the base `countries` table
    // (only `countries_select_admin`, owner-only) — this view is readable
    // by any authenticated panel user and already filters is_active=true.
    supabase
      .from("countries_public")
      .select("id, name_ar, name_fr, iso_code")
      .order("name_ar"),
  ]);

  if (error || !data) {
    notFound();
  }

  const product = mapProductRow(data as Record<string, unknown>);

  return (
    <div>
      <AdminPageHeader
        back={{ href: "/admin/products", label: a.landingSetup.backToPipeline }}
        title={a.editProduct.title}
        subtitle={product.name_ar || undefined}
        actions={
          product.sales_channel === "landing_page" && product.test_status !== "failed" ? (
            <AdminLinkButton href={`/admin/products/${id}/landing-setup`} variant="ghost">
              {a.pipeline.setupLanding}
            </AdminLinkButton>
          ) : null
        }
      />
      <ProductForm mode="edit" initial={product} countries={countries ?? []} />
    </div>
  );
}
