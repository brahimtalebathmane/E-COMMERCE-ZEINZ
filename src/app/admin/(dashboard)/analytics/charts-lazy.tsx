"use client";

import dynamic from "next/dynamic";
import { ZeinaLoader } from "@/components/ZeinaLoader";

/** recharts on demand only (its own chunk), the small Zeina loader meanwhile. */
export const NetProfitLineChart = dynamic(() => import("./charts"), {
  ssr: false,
  loading: () => <ZeinaLoader size="sm" delayMs={0} />,
});

export const NetProfitSparklineChart = dynamic(() => import("./charts").then((m) => m.NetProfitSparklineChart), {
  ssr: false,
  loading: () => null,
});

/** The campaign editor opens on demand (one product at a time). */
export const CampaignManager = dynamic(() => import("./CampaignManager").then((m) => m.CampaignManager), {
  ssr: false,
  loading: () => <ZeinaLoader size="sm" delayMs={0} />,
});
