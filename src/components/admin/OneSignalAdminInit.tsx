"use client";

import Script from "next/script";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ONESIGNAL_ADMIN_TAG_KEY,
  ONESIGNAL_ADMIN_TAG_VALUE,
  ONESIGNAL_APP_ID,
  ONESIGNAL_SAFARI_WEB_ID,
} from "@/lib/onesignal/constants";
import {
  ONESIGNAL_CONFIGURED_HOSTNAME,
  isOneSignalAllowedOrigin,
} from "@/lib/onesignal/is-allowed-origin";

const PROMPT_DISMISSED_KEY = "zeinz-admin-push-prompt-dismissed";

type SubState = "unknown" | "unsupported" | "blocked" | "default" | "subscribed";

function readState(OneSignal: OneSignalClient): SubState {
  try {
    if (!OneSignal.Notifications.isPushSupported()) return "unsupported";
    if (OneSignal.User?.PushSubscription?.optedIn) return "subscribed";
    if (OneSignal.Notifications.permissionNative === "denied") return "blocked";
    return "default";
  } catch {
    return "unknown";
  }
}

export function OneSignalAdminInit() {
  const queued = useRef(false);
  const [state, setState] = useState<SubState>("unknown");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback((OneSignal: OneSignalClient) => {
    setState(readState(OneSignal));
  }, []);

  const ensureInit = useCallback(() => {
    if (queued.current) return;
    if (!isOneSignalAllowedOrigin()) {
      console.error(
        "[OneSignal] Skipped — current host is not in the allowed list. Add it in OneSignal → Settings → Platforms → Web, then to getOneSignalAllowedHostnames().",
        { hostname: window.location.hostname, configured: ONESIGNAL_CONFIGURED_HOSTNAME },
      );
      return;
    }
    queued.current = true;

    window.OneSignalDeferred = window.OneSignalDeferred || [];
    window.OneSignalDeferred.push(async (OneSignal) => {
      try {
        if (process.env.NODE_ENV === "development") {
          OneSignal.Debug?.setLogLevel?.("trace");
        }

        await OneSignal.init({
          appId: ONESIGNAL_APP_ID,
          safari_web_id: ONESIGNAL_SAFARI_WEB_ID,
          // The floating bell sat over the bottom bar; the in-app prompt below replaces it.
          notifyButton: { enable: false },
          // Dedicated scope so OneSignal never collides with the Serwist PWA worker at "/sw.js".
          serviceWorkerPath: "/push/OneSignalSDKWorker.js",
          serviceWorkerParam: { scope: "/push/" },
          ...(process.env.NODE_ENV === "development"
            ? { allowLocalhostAsSecureOrigin: true }
            : {}),
        });

        OneSignal.User.addTag(ONESIGNAL_ADMIN_TAG_KEY, ONESIGNAL_ADMIN_TAG_VALUE);
        OneSignal.Notifications.addEventListener("permissionChange", () => refresh(OneSignal));
        OneSignal.User.PushSubscription.addEventListener("change", () => refresh(OneSignal));
        // Mobile-side delivery tracking hooks: confirm in the device console that transactional
        // pushes actually reach this client (foreground) and that taps route correctly. These
        // surface the final leg of the server-to-client chain so no step resolves silently.
        OneSignal.Notifications.addEventListener("foregroundWillDisplay", (event) => {
          console.info("[OneSignal] push received while app in foreground", event);
        });
        OneSignal.Notifications.addEventListener("click", (event) => {
          console.info("[OneSignal] notification clicked", event);
        });
        refresh(OneSignal);
        console.info(
          "[OneSignal] Initialized on",
          window.location.hostname,
          "| pushSupported:",
          OneSignal.Notifications.isPushSupported(),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          "[OneSignal] Init failed:",
          message,
          "— verify OneSignal → Settings → Platforms → Web → Site URL exactly matches",
          window.location.origin,
        );
      }
    });
  }, [refresh]);

  useEffect(() => {
    ensureInit();
  }, [ensureInit]);

  // Per-device convenience: hiding the prompt is remembered in this browser only.
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    try {
      setDismissed(window.localStorage.getItem(PROMPT_DISMISSED_KEY) === "1");
    } catch {
      // Storage unavailable (private mode): keep showing the prompt.
    }
  }, []);
  const dismiss = useCallback(() => {
    setDismissed(true);
    try {
      window.localStorage.setItem(PROMPT_DISMISSED_KEY, "1");
    } catch {
      // Ignore: the prompt simply comes back next visit.
    }
  }, []);

  const handleEnable = useCallback(() => {
    setBusy(true);
    window.OneSignalDeferred = window.OneSignalDeferred || [];
    window.OneSignalDeferred.push(async (OneSignal) => {
      try {
        // Must run inside this user gesture for iOS 16.4+ installed PWAs.
        await OneSignal.Notifications.requestPermission();
        // Explicitly opt in unless already subscribed. On a fresh mobile grant `optedIn`
        // is often `undefined` (not `false`), so a `=== false` check would skip opt-in and
        // never register a subscription/Player ID — leaving OneSignal with no recipients.
        if (OneSignal.User?.PushSubscription?.optedIn !== true) {
          await OneSignal.User.PushSubscription.optIn();
        }
        OneSignal.User.addTag(ONESIGNAL_ADMIN_TAG_KEY, ONESIGNAL_ADMIN_TAG_VALUE);
        refresh(OneSignal);
        console.info(
          "[OneSignal] opt-in complete | optedIn:",
          OneSignal.User?.PushSubscription?.optedIn,
          "| subscriptionId:",
          OneSignal.User?.PushSubscription?.id ?? null,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("[OneSignal] requestPermission failed:", message);
      } finally {
        setBusy(false);
      }
    });
  }, [refresh]);

  return (
    <>
      <Script
        src="https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.page.js"
        strategy="afterInteractive"
        onLoad={ensureInit}
      />
      {/* Only the actionable state floats over the page. "Blocked" can only be
          fixed in the phone settings, so it is not shown on every screen. */}
      {state === "default" && !dismissed && (
        <div className="fixed bottom-[calc(5.5rem+env(safe-area-inset-bottom))] start-3 z-40 flex max-w-[min(100%-1.5rem,20rem)] items-center gap-1 rounded-full bg-brand shadow-lg lg:bottom-4 lg:start-4">
          <button
            type="button"
            onClick={handleEnable}
            disabled={busy}
            className="min-h-[44px] flex-1 touch-manipulation rounded-full ps-4 text-[15px] font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {busy ? "جاري التفعيل…" : "تفعيل إشعارات الطلبات"}
          </button>
          <button
            type="button"
            onClick={dismiss}
            aria-label="إخفاء"
            className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full text-white/80"
          >
            ✕
          </button>
        </div>
      )}
    </>
  );
}
