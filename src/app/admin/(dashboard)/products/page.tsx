import { createClient } from "@/lib/supabase/server";
import { getCountryScope } from "@/lib/auth/country-scope";
import { ProductsAdminView } from "./ProductsAdminView";
import type { AdminProductPipelineRow } from "./types";
import type { ProductSourcingType } from "@/types";
import { parseProductTestStatus } from "@/lib/product-test-status";
import { isProductPagePublished, parseProductSalesChannel } from "@/lib/product-sales-channel";
import {
  isLandingPageComplete,
  LANDING_COMPLETENESS_COLUMNS,
  type LandingCompletenessInput,
} from "@/lib/landing-completeness";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

function mapPipelineRow(row: Record<string, unknown>): AdminProductPipelineRow {
  const mediaType = row.media_type === "video" ? "video" : "image";
  const test_status = parseProductTestStatus(row.test_status);
  const sourcingRaw = row.sourcing_type;
  const sourcing_type: ProductSourcingType | null =
    sourcingRaw === "local" || sourcingRaw === "import" ? sourcingRaw : null;

  const sales_channel = parseProductSalesChannel(row.sales_channel);
  const completeness = { ...(row as LandingCompletenessInput), price: Number(row.price ?? 0) };

  return {
    id: String(row.id),
    name_ar: String(row.name_ar ?? ""),
    slug: String(row.slug ?? ""),
    price: Number(row.price ?? 0),
    discount_price:
      row.discount_price == null ? null : Number(row.discount_price),
    cost_price: row.cost_price == null ? null : Number(row.cost_price),
    media_url: String(row.media_url ?? ""),
    media_type: mediaType,
    sourcing_type,
    sourcing_link: String(row.sourcing_link ?? ""),
    test_status,
    sales_channel,
    landing_complete: isLandingPageComplete(completeness),
    page_published: isProductPagePublished({ ...completeness, test_status, sales_channel }),
  };
}

export default async function AdminProductsPage() {
  await enforceAdminRoute();
  const [supabase, { selectedCountryId, selectedCountry }] = await Promise.all([
    createClient(),
    getCountryScope(),
  ]);
  const { data: products } = await supabase
    .from("products")
    .select(
      `id, slug, discount_price, cost_price, media_type, sourcing_type, sourcing_link, test_status, sales_channel, created_at, ${LANDING_COMPLETENESS_COLUMNS}`,
    )
    .eq("country_id", selectedCountryId)
    .is("deleted_at", null)
    .order("created_at", { ascending: false });

  const rows: AdminProductPipelineRow[] = (products ?? []).map((p) =>
    mapPipelineRow(p as Record<string, unknown>),
  );

  return <ProductsAdminView products={rows} currency={selectedCountry?.currency ?? "MRU"} />;
}
