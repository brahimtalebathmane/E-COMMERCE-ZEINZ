"use client";

import { useEffect, useState } from "react";

/**
 * Strategy 2026-12-28, phase 2: staff on a weak connection see when the
 * internet drops («لا يوجد اتصال») and when it comes back («عاد الاتصال», a few
 * seconds). Display only: it reloads nothing and touches no data, the inbox and
 * the lists catch up on their own as before.
 */
export function NetworkStatus() {
  const [state, setState] = useState<"online" | "offline" | "back">("online");

  useEffect(() => {
    let timer: number | undefined;
    const goOffline = () => {
      window.clearTimeout(timer);
      setState("offline");
    };
    const goOnline = () => {
      setState((s) => (s === "offline" ? "back" : s));
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setState("online"), 3000);
    };
    if (typeof navigator !== "undefined" && navigator.onLine === false) setState("offline");
    window.addEventListener("offline", goOffline);
    window.addEventListener("online", goOnline);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("offline", goOffline);
      window.removeEventListener("online", goOnline);
    };
  }, []);

  if (state === "online") return null;
  const offline = state === "offline";
  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)+0.5rem)] z-[80] flex justify-center px-4"
    >
      <span
        className={`rounded-full px-4 py-2 text-[13px] font-semibold ${
          offline ? "bg-[var(--hue-red-bg)] text-[var(--hue-red-fg)]" : "bg-[var(--hue-emerald-bg)] text-[var(--hue-emerald-fg)]"
        }`}
      >
        {offline ? "لا يوجد اتصال بالإنترنت" : "عاد الاتصال"}
      </span>
    </div>
  );
}
