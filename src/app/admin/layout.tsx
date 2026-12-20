import type { Metadata, Viewport } from "next";
import { BRAND_NAME } from "@/lib/site-branding";

// Link the web app manifest only under /admin so the installable PWA launches into
// the dashboard and is never surfaced as an install prompt on the public storefront.
export const metadata: Metadata = {
  manifest: "/manifest.webmanifest",
  title: {
    default: `${BRAND_NAME} — Admin`,
    template: `%s — ${BRAND_NAME} Admin`,
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: `${BRAND_NAME} Admin`,
  },
};

// Status-bar / browser chrome colour follows the phone (matches the blurred header).
export const viewport: Viewport = {
  // 122: the keyboard resizes the page, so the chat composer stays above it (Android and iOS).
  interactiveWidget: "resizes-content",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f9f9f9" },
    { media: "(prefers-color-scheme: dark)", color: "#161618" },
  ],
};

export default function AdminRootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // System fonts only in the dashboard: no web-font download on weak phones.
  // `font-mono` falls back to the system monospace (see tailwind.config.ts).
  return <div className="min-h-0">{children}</div>;
}
