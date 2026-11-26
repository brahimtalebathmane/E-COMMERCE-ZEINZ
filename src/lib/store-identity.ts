import { BRAND_NAME, SUPPORT_EMAIL } from "@/lib/site-branding";

/**
 * The store's legal identity on the public storefront. Meta compares the
 * Business portfolio (legal name, address, phone) against the website, so the
 * storefront title, footer and Organization JSON-LD must read these exact
 * values. Storefront only: the admin keeps `BRAND_NAME` on its own.
 * Footer wording per language lives in `src/locales/*.json` (`siteFooter`).
 */
export const STORE_LEGAL_NAME = "زينة";

/** Name shown in the storefront `<title>`: "زينة | ZAINE". */
export const STORE_DISPLAY_NAME = `${STORE_LEGAL_NAME} | ${BRAND_NAME}`;

/** schema.org Organization for the storefront's `application/ld+json` block. */
export const STORE_ORGANIZATION_JSON_LD = {
  "@context": "https://schema.org",
  "@type": "Organization",
  name: STORE_LEGAL_NAME,
  alternateName: BRAND_NAME,
  url: "https://zeinee.com",
  telephone: "+22233713957",
  email: SUPPORT_EMAIL,
  address: {
    "@type": "PostalAddress",
    streetAddress: "MGZ1 N 1153",
    addressLocality: "Nouakchott",
    addressRegion: "Nouakchott Nord",
    addressCountry: "MR",
  },
} as const;
