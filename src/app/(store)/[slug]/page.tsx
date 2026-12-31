import { MetaPixelRuntime } from "@/components/MetaPixelRuntime";
import { MetaPixelLandingScript } from "@/components/MetaPixelLandingScript";
import { HeroMediaPreload } from "@/components/landing/HeroMediaPreload";
import { ProductLanding } from "@/components/landing/ProductLanding";
import { resolveMetaProductDisplayName } from "@/lib/meta-product-custom-data";
import { resolvePublicMetaPixelId } from "@/lib/meta-pixel-id";
import { resolveDisplayCurrency } from "@/lib/currency";
import { StoreSiteFooter } from "@/components/store/StoreSiteFooter";
import { createPublicClient } from "@/lib/supabase/public";
import {
  getAllProductSlugs,
  getProductByOldSlug,
  getProductBySlug,
} from "@/lib/products";
import { productPageOutcome } from "@/lib/product-sales-channel";
import { buildPublicProductUrl } from "@/lib/site-url";
import type { Metadata } from "next";
import { notFound, permanentRedirect, redirect } from "next/navigation";

/**
 * ISR instead of force-dynamic: ad clicks now hit cached HTML (no per-request
 * SSR + Supabase round-trips). Staleness after an edit is handled by
 * on-demand revalidation — every product-mutating admin action calls
 * revalidatePath("/" + slug) (see revalidateProductPaths in
 * src/app/admin/(dashboard)/products/actions.ts), so the inline Pixel
 * script's content_ids/price go live immediately instead of waiting up to
 * 60s. The 60s window is just a safety net for any write that misses it.
 */
export const revalidate = 60;

export async function generateStaticParams() {
  const slugs = await getAllProductSlugs();
  return slugs;
}

type PageProps = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const found = await getProductBySlug(slug);
  if (!found || productPageOutcome(found).kind !== "render") {
    return {};
  }
  const url = buildPublicProductUrl(found.slug);
  const title = resolveMetaProductDisplayName(found);
  return {
    title,
    alternates: url ? { canonical: url } : undefined,
    openGraph: url
      ? {
          url,
          title,
          type: "website",
        }
      : undefined,
  };
}

export default async function ProductPage({ params }: PageProps) {
  const { slug } = await params;

  const found = await getProductBySlug(slug);
  if (!found) {
    const legacy = await getProductByOldSlug(slug);
    if (legacy) {
      const legacyOutcome = productPageOutcome(legacy);
      if (legacyOutcome.kind === "not_found") notFound();
      // An old URL of a WhatsApp-only product goes to its WhatsApp link (156).
      if (legacyOutcome.kind === "whatsapp") redirect(legacyOutcome.url);
      // An old URL of an incomplete page goes home.
      if (legacyOutcome.kind === "home") redirect("/");
      permanentRedirect(`/${legacy.slug}`);
    }
    notFound();
  }

  const outcome = productPageOutcome(found);
  if (outcome.kind === "not_found") notFound();
  // 156: a WhatsApp-only product has no public page; its URL opens WhatsApp with the product's name.
  if (outcome.kind === "whatsapp") redirect(outcome.url);
  // WhatsApp products have no public page, and an incomplete landing page is
  // never published (migration 094): temporary redirect to the homepage, so
  // switching back to a complete landing page works at once.
  if (outcome.kind === "home") redirect("/");

  const productContent = {
    productId: found.id,
    productName: resolveMetaProductDisplayName(found),
  };

  // Anonymous storefront readers can only see `countries_public` (no
  // meta_pixel_id_server — see supabase/migrations/059_countries_public_view.sql)
  // so this reads that view directly instead of resolveCountryPixelIds(),
  // which selects the server pixel too and is reserved for service-role callers.
  const publicSupabase = createPublicClient();
  const { data: countryRow } = await publicSupabase
    .from("countries_public")
    .select("currency, meta_pixel_id_public")
    .eq("id", found.country_id)
    .maybeSingle();
  const countryPixelIdPublic = resolvePublicMetaPixelId(countryRow?.meta_pixel_id_public);
  // Resolved from the product's own country, not the legacy
  // products.affiliate_currency free-text field (which can hold non-ISO
  // values entered by hand, e.g. an Arabic currency name instead of "SAR").
  const productCurrency = countryRow?.currency ?? "MRU";
  const displayCurrency = resolveDisplayCurrency(found.display_currency, productCurrency);

  return (
    <>
      <MetaPixelLandingScript productContent={productContent} pixelId={countryPixelIdPublic} />
      <HeroMediaPreload mediaType={found.media_type} mediaUrl={found.media_url} />
      <MetaPixelRuntime productContent={productContent} pixelId={countryPixelIdPublic} />
      <ProductLanding
        product={found}
        metaPixelIdPublic={countryPixelIdPublic}
        currency={productCurrency}
        displayCurrency={displayCurrency}
      />
      {/* COD Partner (affiliate) products are fulfilled and supported by the
          partner in their own market — StoreSiteFooter hardcodes Mauritanian
          contact details, so it must never render on an affiliate landing. */}
      {found.fulfillment_type !== "affiliate" ? <StoreSiteFooter /> : null}
    </>
  );
}
