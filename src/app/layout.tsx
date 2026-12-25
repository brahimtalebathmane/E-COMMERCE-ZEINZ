import type { Metadata, Viewport } from "next";
import { BRAND_COLOR, BRAND_NAME } from "@/lib/site-branding";
import "./globals.css";

const APP_DESCRIPTION =
  "ZAINE e-commerce storefront, product landings, and secure checkout.";

export const metadata: Metadata = {
  applicationName: BRAND_NAME,
  title: {
    default: `${BRAND_NAME} — Shop`,
    template: `%s — ${BRAND_NAME}`,
  },
  description: APP_DESCRIPTION,
  // The web app manifest is intentionally scoped to /admin (see src/app/admin/layout.tsx)
  // so the installable PWA is an admin-only utility and never prompts on the storefront.
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: BRAND_NAME,
  },
  formatDetection: {
    telephone: false,
  },
  // ?v=2 busts stale favicon/touch-icon caches after the rebrand to the black-background logo.
  icons: {
    icon: [
      { url: "/icon.png?v=2", sizes: "512x512", type: "image/png" },
      { url: "/icons/icon-192.png?v=2", sizes: "192x192", type: "image/png" },
    ],
    apple: [{ url: "/apple-icon.png?v=2", sizes: "180x180", type: "image/png" }],
  },
  openGraph: {
    type: "website",
    siteName: BRAND_NAME,
    title: {
      default: `${BRAND_NAME} — Shop`,
      template: `%s — ${BRAND_NAME}`,
    },
    description: APP_DESCRIPTION,
  },
  twitter: {
    card: "summary",
    title: {
      default: `${BRAND_NAME} — Shop`,
      template: `%s — ${BRAND_NAME}`,
    },
    description: APP_DESCRIPTION,
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: BRAND_COLOR,
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ar" suppressHydrationWarning>
      <body
        className="min-h-screen antialiased"
      >
        {/* The Meta pixel loads in the storefront layout only: /admin never downloads fbevents.js. */}
        {children}
      </body>
    </html>
  );
}
