"use client";

import { loadOrderAutomationAction } from "./automation-actions";
import { loadOrderInvoiceAction } from "./invoice-actions";

/**
 * Starts reading an order's extra details (automation panel, invoice panel) on
 * `pointerdown`, before the tap completes, so the detail sheet that opens on
 * click finds them already on their way. A prefetched result is used once and
 * only while fresh; otherwise the panels load as before.
 */
const FRESH_MS = 15_000;

type Entry<T> = { at: number; promise: Promise<T> };
const automation = new Map<string, Entry<Awaited<ReturnType<typeof loadOrderAutomationAction>>>>();
const invoice = new Map<string, Entry<Awaited<ReturnType<typeof loadOrderInvoiceAction>>>>();

function fresh<T>(map: Map<string, Entry<T>>, id: string): Entry<T> | undefined {
  const hit = map.get(id);
  if (hit && Date.now() - hit.at < FRESH_MS) return hit;
  map.delete(id);
  return undefined;
}

export function prefetchOrderDetails(orderId: string): void {
  // The detail sheet's code (a lazy chunk), fetched once.
  void import("./OrderDetailModal").catch(() => {});
  if (!fresh(automation, orderId)) {
    const promise = loadOrderAutomationAction(orderId);
    promise.catch(() => automation.delete(orderId));
    automation.set(orderId, { at: Date.now(), promise });
  }
  if (!fresh(invoice, orderId)) {
    const promise = loadOrderInvoiceAction(orderId);
    promise.catch(() => invoice.delete(orderId));
    invoice.set(orderId, { at: Date.now(), promise });
  }
}

/** The prefetched automation details, once (then the map forgets them). */
export function takePrefetchedAutomation(orderId: string) {
  const hit = fresh(automation, orderId);
  automation.delete(orderId);
  return hit?.promise ?? null;
}

/** The prefetched invoice details, once. */
export function takePrefetchedInvoice(orderId: string) {
  const hit = fresh(invoice, orderId);
  invoice.delete(orderId);
  return hit?.promise ?? null;
}
