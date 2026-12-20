import type { PrecacheEntry, SerwistGlobalConfig } from "serwist";
import { ExpirationPlugin, NetworkOnly, Serwist, StaleWhileRevalidate } from "serwist";

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

/** This PWA is an admin utility: the dashboard and its dynamic views are the app surface. */
function isAdminDocument(url: URL): boolean {
  return url.pathname === "/admin" || url.pathname.startsWith("/admin/");
}

/** Dynamic / tokenized pages must always hit the network (App Router + query strings). */
function isNetworkOnlyDocument(url: URL): boolean {
  if (url.pathname === "/order-success") return true;
  if (isAdminDocument(url)) return true;
  return false;
}

function isApiRequest(url: URL): boolean {
  return url.pathname.startsWith("/api/");
}

const networkOnlyPages = [
  {
    matcher: ({ url, sameOrigin }: { url: URL; sameOrigin: boolean }) =>
      sameOrigin && (isNetworkOnlyDocument(url) || isApiRequest(url)),
    handler: new NetworkOnly(),
  },
] as const;

const assetCaching = [
  {
    matcher: ({ url, sameOrigin }: { url: URL; sameOrigin: boolean }) =>
      sameOrigin && url.pathname.startsWith("/_next/static/"),
    handler: new StaleWhileRevalidate({
      cacheName: "zeina-static",
      plugins: [new ExpirationPlugin({ maxEntries: 300, maxAgeSeconds: 30 * 24 * 60 * 60 })],
    }),
  },
  {
    // Thumbnails resized by the image optimizer (next/image with a small width).
    matcher: ({ url, sameOrigin }: { url: URL; sameOrigin: boolean }) =>
      sameOrigin &&
      (url.pathname === "/_next/image" || url.pathname === "/.netlify/images") &&
      Number(url.searchParams.get("w") ?? "0") > 0 &&
      Number(url.searchParams.get("w")) <= 256,
    handler: new StaleWhileRevalidate({
      cacheName: "zeina-thumbs",
      plugins: [new ExpirationPlugin({ maxEntries: 200, maxAgeSeconds: 7 * 24 * 60 * 60 })],
    }),
  },
] as const;

/** Any other page load: network only, kept as a route so the offline fallback still applies. */
const documentsNetworkOnly = {
  matcher: ({ request }: { request: Request }) => request.destination === "document",
  handler: new NetworkOnly(),
};

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  skipWaiting: true,
  clientsClaim: true,
  // Off: preload rejections surface as `no-response` when the network blips (see serwist#194).
  navigationPreload: false,
  // Only immutable build assets and small optimized thumbnails are cached
  // (StaleWhileRevalidate). No HTML, no RSC payloads, no /api/*: every page and
  // data request goes to the network, so the dashboard never shows stale data.
  runtimeCaching: [...networkOnlyPages, ...assetCaching, documentsNetworkOnly],
  fallbacks: {
    entries: [
      {
        url: "/~offline",
        // Serve the offline shell for any document navigation that errors offline,
        // including the network-only admin dashboard views (the PWA's core scope).
        matcher({ request }) {
          if (request.destination !== "document") return false;
          const url = new URL(request.url);
          // The tokenized order-success page is intentionally excluded.
          return isAdminDocument(url) || !isNetworkOnlyDocument(url);
        },
      },
    ],
  },
});

serwist.addEventListeners();
