import type { Metadata } from "next";
import dynamic from "next/dynamic";
import { Geist, Tajawal } from "next/font/google";
import { LanguageProvider } from "@/contexts/LanguageContext";
import { StoreLayoutHeader } from "@/components/store/StoreLayoutHeader";
import { StorefrontSerwistCleanup } from "@/components/store/StorefrontSerwistCleanup";
import { STORE_DISPLAY_NAME, STORE_ORGANIZATION_JSON_LD } from "@/lib/store-identity";
import { META_PIXEL_BOOTSTRAP_JS } from "@/lib/meta-pixel-bootstrap";

const STORE_DESCRIPTION = `${STORE_DISPLAY_NAME} e-commerce storefront, product landings, and secure checkout.`;

/**
 * `absolute` so the root layout's "%s — ZAINE" template is not added on top;
 * `template` names product pages "<product> — زينة | ZAINE".
 */
const STORE_TITLE = {
  absolute: `${STORE_DISPLAY_NAME} — Shop`,
  template: `%s — ${STORE_DISPLAY_NAME}`,
};

/**
 * Storefront name in the tab title and share previews: "زينة | ZAINE" (the
 * legal name Meta has). Set here rather than in the root layout, which /admin
 * shares and which keeps "ZAINE".
 */
export const metadata: Metadata = {
  applicationName: STORE_DISPLAY_NAME,
  title: STORE_TITLE,
  description: STORE_DESCRIPTION,
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: STORE_DISPLAY_NAME,
  },
  openGraph: {
    type: "website",
    siteName: STORE_DISPLAY_NAME,
    title: STORE_TITLE,
    description: STORE_DESCRIPTION,
  },
  twitter: {
    card: "summary",
    title: STORE_TITLE,
    description: STORE_DESCRIPTION,
  },
};

// `<` escaped so the JSON can never close the script tag.
const ORGANIZATION_JSON_LD_HTML = JSON.stringify(STORE_ORGANIZATION_JSON_LD).replace(/</g, "\\u003c");

// Web fonts belong to the storefront only: the admin uses the phone's system
// font (SF Arabic on iPhone) and must not download these files.
const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
  display: "swap",
  preload: true,
  adjustFontFallback: true,
});

const tajawal = Tajawal({
  variable: "--font-arabic",
  subsets: ["arabic"],
  weight: ["400", "500", "700", "800"],
  display: "swap",
  preload: true,
  adjustFontFallback: true,
});

const StoreToaster = dynamic(() =>
  import("@/components/StoreToaster").then((m) => ({
    default: m.StoreToaster,
  })),
);

/**
 * `<StoreSiteFooter />` is NOT rendered here — it hardcodes Mauritanian
 * support contact info, which is wrong on a COD Partner (affiliate) product's
 * landing/order-success page. A layout can't read route params or the
 * product row, so each page renders its own footer (or not) as the last
 * child of `children`. `flex-col` on the content wrapper below is what makes
 * that placement still stick to the bottom on short pages — see
 * StoreSiteFooter's own `mt-auto`, which needs a flex-column ancestor to
 * push against. Pages that render no footer still fill the viewport because
 * this wrapper keeps `flex-1`.
 */
export default function StoreLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <LanguageProvider>
      {/*
        Meta domain verification. Rendered as a plain <meta> (React puts it in
        the server-sent <head>) rather than via `metadata`: Next 15.2 streams
        metadata into <body> on dynamic pages like "/" for non-bot user agents,
        and Meta's crawler does not run JavaScript.
      */}
      <meta name="facebook-domain-verification" content="ssty8lje4g70by4n7vngbqlzkutvrc" />
      {/*
        Organization structured data for Meta and search engines. A nested
        layout can't write into <head> (only the root layout can, and /admin
        shares it), so it sits at the top of <body>; both read it there.
      */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: ORGANIZATION_JSON_LD_HTML }} />
      {/* Meta pixel bootstrap (fbq stub + fbevents.js), storefront only; moved here from the root layout so /admin skips it. */}
      <script id="meta-pixel-base" dangerouslySetInnerHTML={{ __html: META_PIXEL_BOOTSTRAP_JS }} />
      <StorefrontSerwistCleanup />
      <div
        className={`${tajawal.variable} ${geistSans.variable} storefront-light flex min-h-screen min-w-0 flex-col overflow-x-clip font-sans`}
      >
        <StoreLayoutHeader />
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
        <StoreToaster />
      </div>
    </LanguageProvider>
  );
}
