import { ZeinaLoader } from "@/components/ZeinaLoader";

/** Storefront fallback: the Zeina logo, shown only when loading takes over 300ms. */
export default function StoreLoading() {
  return <ZeinaLoader delayMs={300} screen />;
}
