"use client";

import { useSyncExternalStore, type AnchorHTMLAttributes, type ReactNode } from "react";
import { buildStaffWaChatHref, detectWaDevice, type WaDevice } from "@/lib/whatsapp-inbox/staff-wa-link";

const noopSubscribe = () => () => {};

/** The device, read once on the client ("desktop" while server-rendering). */
export function useWaDevice(): WaDevice {
  return useSyncExternalStore(noopSubscribe, detectWaDevice, () => "desktop" as WaDevice);
}

/**
 * The staff "open customer chat" link for this device. newTab is true only on
 * a computer: on a phone the link is a plain same-tab link, so one tap opens
 * WhatsApp Business straight away.
 */
export function useWaChatLink(phone: string | null | undefined, text?: string | null): { href: string | null; newTab: boolean } {
  const device = useWaDevice();
  return { href: buildStaffWaChatHref(phone, text, device), newTab: device === "desktop" };
}

type Props = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "target" | "rel"> & {
  phone: string | null | undefined;
  text?: string | null;
  children: ReactNode;
  /** Shown instead when there is no usable number (default: nothing). */
  fallback?: ReactNode;
};

/** A plain <a href> to the customer's chat in WhatsApp Business (phone) or wa.me (computer). */
export function WaChatLink({ phone, text, children, fallback = null, ...rest }: Props) {
  const { href, newTab } = useWaChatLink(phone, text);
  if (!href) return <>{fallback}</>;
  return (
    <a {...rest} href={href} {...(newTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
      {children}
    </a>
  );
}
