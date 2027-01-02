/**
 * The one place that builds the staff panel's "open this customer's chat"
 * link (Jan 2 2027). The team answers customers from the WhatsApp Business
 * app on their phones, so on a phone the link opens WhatsApp Business, not
 * plain WhatsApp:
 *   - Android: an intent for package com.whatsapp.w4b, falling back to wa.me
 *     when the Business app is not installed;
 *   - iPhone / iPad: whatsapp-smb://send;
 *   - computer: https://wa.me/<phone> as before (new tab).
 * Only for staff/admin buttons. Links sent to customers or delivery agents and
 * the store's own WhatsApp buttons keep using wa.me (site-branding.ts,
 * product-sales-channel.ts, wa-me.ts for pushes).
 */

export type WaDevice = "android" | "ios" | "desktop";

/** Digits only, no + / 00 / spaces; an 8-digit local number gets 222 in front. Null when too short to be a number. */
export function normalizeWaPhone(phone: string | null | undefined): string | null {
  let digits = String(phone ?? "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 8) digits = `222${digits}`;
  return digits.length >= 6 ? digits : null;
}

/** https://wa.me/<phone>[?text=…] (the computer link, and the Android fallback). */
export function buildWaMeUrl(phone: string, text?: string | null): string {
  const t = text ? `?text=${encodeURIComponent(text)}` : "";
  return `https://wa.me/${phone}${t}`;
}

/** The chat link for this device, or null when there is no usable number. */
export function buildStaffWaChatHref(
  phone: string | null | undefined,
  text: string | null | undefined,
  device: WaDevice,
): string | null {
  const p = normalizeWaPhone(phone);
  if (!p) return null;
  const encoded = text ? encodeURIComponent(text) : "";
  const textParam = encoded ? `&text=${encoded}` : "";
  if (device === "android") {
    const fallback = encodeURIComponent(buildWaMeUrl(p, text));
    return `intent://send?phone=${p}${textParam}#Intent;scheme=whatsapp;package=com.whatsapp.w4b;S.browser_fallback_url=${fallback};end`;
  }
  if (device === "ios") {
    return `whatsapp-smb://send?phone=${p}${textParam}`;
  }
  return buildWaMeUrl(p, text);
}

/** Which link to build for the browser this runs in (client only; "desktop" on the server). */
export function detectWaDevice(): WaDevice {
  if (typeof navigator === "undefined") return "desktop";
  const ua = navigator.userAgent || "";
  if (/Android/i.test(ua)) return "android";
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  // iPadOS reports itself as a Mac; a touch screen gives it away.
  if (/Macintosh/i.test(ua) && (navigator.maxTouchPoints ?? 0) > 1) return "ios";
  return "desktop";
}
