/**
 * When Meta events for orders follow the delivery rule (2026-12-25, migration 139):
 *   pending          → nothing
 *   confirmed        → LeadSubmitted (WhatsApp sales, once per click id)
 *   shipped          → Purchase (queued by trg_orders_zz_meta_purchase_on_delivery,
 *                      sent by /api/cron/meta-purchase), event_time = shipped_at
 *   cancelled        → CancelledLead
 *   confirmed → internal_return (returned before delivery) → CancelledLead
 *   shipped → internal_return (returned after delivery)    → nothing, Purchase stays
 *
 * Orders whose Purchase went out at confirmation under the old rule keep it and
 * are never sent a second one.
 */

/**
 * The moment migration 139 went live in production. Returns before delivery
 * that happened earlier never had a CancelledLead and are not flagged as late.
 */
export const META_DELIVERY_TIMING_SINCE = "2026-12-25T22:16:03Z";

/**
 * Meta rejects a request whose event_time is more than 7 days old. A little
 * under that, so a request built just before the limit is not rejected in flight.
 */
export const META_MAX_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1000 - 60 * 60 * 1000;
