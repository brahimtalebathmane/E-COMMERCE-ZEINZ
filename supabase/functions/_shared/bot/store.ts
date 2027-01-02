/**
 * BotStore on a Supabase service-role client: one RPC per read (migration
 * 087's wa_bot_* functions). Typed structurally so Node tests run it on PGlite.
 */
import { MEDIA_BUCKET } from "../inbox.ts";
import type { FollowupBatch, FollowupStore } from "./followups.ts";
import type { BotContext, BotDryContext, BotLatest, BotRunRecord, BotStore, ConversationPatch, PendingLocation, SharedLocation } from "./types.ts";

type DbError = { message: string; code?: string } | null;
type DbResult<T = unknown> = PromiseLike<{ data: T | null; error: DbError }>;

/** 142: one product's offer price for this conversation (marketing_offer_prices). */
export type OfferPrice = { product_id: string; price: number | string };

/**
 * 142: the catalog as this customer was offered it: the offered product's price is the
 * campaign's price (the catalog price stays as the old price when it was higher).
 */
export function withOfferPrices<T extends { id: string; price: number; old_price: number | null }>(
  products: T[],
  offers: OfferPrice[] | null | undefined,
): T[] {
  if (!Array.isArray(offers) || offers.length === 0) return products;
  const byId = new Map<string, number>();
  for (const o of offers) {
    const price = Number(o?.price);
    if (o && typeof o.product_id === "string" && Number.isFinite(price) && price > 0) byId.set(o.product_id, price);
  }
  if (byId.size === 0) return products;
  return products.map((p) => {
    const price = byId.get(p.id);
    if (price === undefined || price === p.price) return p;
    const usual = Math.max(p.price, p.old_price ?? 0);
    return { ...p, price, old_price: usual > price ? usual : null };
  });
}

export type BotDb = {
  rpc(fn: string, args?: Record<string, unknown>): DbResult;
  /** supabase-js table access; absent (PGlite tests) = no follow-up duplicate check. */
  // deno-lint-ignore no-explicit-any
  from?(table: string): any;
  storage: {
    from(bucket: string): {
      createSignedUrl?(path: string, expiresIn: number): DbResult<{ signedUrl: string }>;
    };
  };
};

/** 153b: the only RPCs postponeRpc may call. */
const POSTPONE_RPCS = new Set([
  "order_customer_postpone",
  "order_postpone_customer_wrote",
  "order_postpone_bot_close",
  "order_postpone_reopen_for_bot",
  // 160: the typed «yes» check, and the new delivery time of a confirmed order (update_order).
  "order_typed_confirm_target",
  "order_staff_postpone",
]);

/** Long enough for the Messages API to fetch the image, short enough not to linger. */
export const MEDIA_URL_SECONDS = 600;
/** Rules, catalog and offers are read at most once per this many ms per isolate (the kill switch is read fresh). */
export const STATIC_CACHE_MS = 60_000;

async function call<T>(db: BotDb, fn: string, args: Record<string, unknown>): Promise<T | null> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return (data ?? null) as T | null;
}

/** Ids per `.in()` filter (keeps the request URL short). */
const IN_CHUNK = 100;

async function rows<T>(query: PromiseLike<{ data: unknown; error: DbError }>, what: string): Promise<T[]> {
  const { data, error } = await query;
  if (error) throw new Error(`${what}: ${error.message}`);
  return (data ?? []) as T[];
}

export function createBotStore(db: BotDb, now: () => number = Date.now): BotStore & FollowupStore {
  let transport: { at: number; rows: Array<{ wilaya: string; name_ar: string; name_fr: string | null; sort_order: number | null }> } | null = null;
  let statics: { at: number; rules: BotContext["rules"]; products: BotContext["products"]; offers: NonNullable<BotContext["offers"]> } | null = null;
  return {
    async followupCandidates(limit) {
      const r = await call<FollowupBatch>(db, "wa_followup_candidates", { p_limit: limit });
      return { settings: r?.settings ?? null, rules: r?.rules ?? [], products: r?.products ?? [], candidates: r?.candidates ?? [] };
    },
    async followupMark(conversationId, stage, count, expectedLast, at) {
      return (
        (await call<boolean>(db, "wa_followup_mark", { p_conversation: conversationId, p_stage: stage, p_count: count, p_expected_last: expectedLast, p_at: at })) === true
      );
    },
    ...(db.from
      ? {
          async transportCompanies() {
            if (transport && now() - transport.at < STATIC_CACHE_MS) return transport.rows;
            const { data, error } = await db.from!("transport_companies")
              // "*": name_fr is read when migration 113 has added it, and its absence is no error.
              .select("*")
              .eq("is_active", true)
              .order("sort_order", { ascending: true });
            if (error) throw new Error(`transport_companies: ${error.message}`);
            transport = {
              at: now(),
              rows: ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
                wilaya: String(r.wilaya),
                name_ar: String(r.name_ar),
                name_fr: typeof r.name_fr === "string" ? r.name_fr : null,
                sort_order: typeof r.sort_order === "number" ? r.sort_order : null,
              })),
            };
            return transport.rows;
          },
          async followupsSent(conversationId: string) {
            const { data, error } = await db.from!("wa_messages")
              .select("text, sent_at, label:raw->>label")
              .eq("conversation_id", conversationId)
              .eq("direction", "out")
              .eq("raw->>purpose", "followup")
              .limit(100);
            if (error) throw new Error(`wa_messages followups: ${error.message}`);
            return (data ?? []) as { label: string | null; text: string | null; sent_at: string | null }[];
          },
          async fallbackMessageIds(conversationId: string, sinceIso: string) {
            const runs = await rows<{ id: string }>(
              db.from!("bot_runs")
                .select("id")
                .eq("conversation_id", conversationId)
                .eq("outcome", "fallback")
                .eq("dry_run", false)
                .gte("created_at", sinceIso)
                .limit(200),
              "bot_runs fallbacks",
            );
            if (!runs.length) return [];
            const msgs = await rows<{ id: string }>(
              db.from!("wa_messages")
                .select("id")
                .eq("conversation_id", conversationId)
                .eq("direction", "out")
                .in("bot_run_id", runs.map((r) => r.id))
                .limit(500),
              "wa_messages fallbacks",
            );
            return msgs.map((m) => m.id);
          },
          async retryCandidates(sinceIso: string) {
            const fallbacks = await rows<{ conversation_id: string }>(
              db.from!("bot_runs")
                .select("conversation_id")
                .eq("outcome", "fallback")
                .eq("dry_run", false)
                .not("conversation_id", "is", null)
                .gte("created_at", sinceIso)
                .limit(1000),
              "bot_runs fallbacks",
            );
            const ids = [...new Set(fallbacks.map((r) => r.conversation_id))];
            const out: Array<{ conversationId: string; fallbackAt: string }> = [];
            for (let i = 0; i < ids.length; i += IN_CHUNK) {
              const chunk = ids.slice(i, i + IN_CHUNK);
              const [runs, convs, staff] = await Promise.all([
                rows<{ conversation_id: string; outcome: string; created_at: string }>(
                  db.from!("bot_runs")
                    .select("conversation_id, outcome, created_at")
                    .in("conversation_id", chunk)
                    .eq("dry_run", false)
                    .gte("created_at", sinceIso)
                    .order("created_at", { ascending: false })
                    .limit(1000),
                  "bot_runs latest",
                ),
                rows<{ id: string }>(
                  db.from!("wa_conversations").select("id").in("id", chunk).eq("mode", "bot").eq("opted_out", false),
                  "wa_conversations",
                ),
                rows<{ conversation_id: string; sent_at: string }>(
                  db.from!("wa_messages")
                    .select("conversation_id, sent_at")
                    .in("conversation_id", chunk)
                    .eq("sender", "staff")
                    .gte("sent_at", sinceIso)
                    .limit(1000),
                  "wa_messages staff",
                ),
              ]);
              const open = new Set(convs.map((c) => c.id));
              const latest = new Map<string, { outcome: string; created_at: string }>();
              for (const r of runs) if (!latest.has(r.conversation_id)) latest.set(r.conversation_id, r);
              for (const [id, run] of latest) {
                if (run.outcome !== "fallback" || !open.has(id)) continue;
                const at = Date.parse(run.created_at);
                if (staff.some((m) => m.conversation_id === id && Date.parse(m.sent_at) > at)) continue;
                out.push({ conversationId: id, fallbackAt: run.created_at });
              }
            }
            return out.sort((a, b) => Date.parse(a.fallbackAt) - Date.parse(b.fallbackAt));
          },
          async failedSends(sinceIso: string) {
            const failed = await rows<{ conversation_id: string }>(
              db.from!("bot_runs")
                .select("conversation_id")
                .eq("outcome", "failed")
                .eq("dry_run", false)
                .not("conversation_id", "is", null)
                .gte("created_at", sinceIso)
                .order("created_at", { ascending: false })
                .limit(300),
              "bot_runs failed",
            );
            const ids = [...new Set(failed.map((r) => r.conversation_id))];
            const out: Array<{ conversationId: string; failedAt: string; firstFailedAt: string; failures: number; error: string | null }> = [];
            for (let i = 0; i < ids.length; i += IN_CHUNK) {
              const chunk = ids.slice(i, i + IN_CHUNK);
              const [runs, convs, answers] = await Promise.all([
                rows<{ conversation_id: string; outcome: string; error: string | null; created_at: string }>(
                  db.from!("bot_runs")
                    .select("conversation_id, outcome, error, created_at")
                    .in("conversation_id", chunk)
                    .eq("dry_run", false)
                    .gte("created_at", sinceIso)
                    .order("created_at", { ascending: false })
                    .limit(1000),
                  "bot_runs latest",
                ),
                rows<{ id: string }>(
                  db.from!("wa_conversations").select("id").in("id", chunk).eq("mode", "bot").eq("opted_out", false),
                  "wa_conversations",
                ),
                rows<{ conversation_id: string; sent_at: string }>(
                  db.from!("wa_messages")
                    .select("conversation_id, sent_at")
                    .in("conversation_id", chunk)
                    .eq("direction", "out")
                    .gte("sent_at", sinceIso)
                    .order("sent_at", { ascending: false })
                    .limit(1000),
                  "wa_messages out",
                ),
              ]);
              const open = new Set(convs.map((c) => c.id));
              for (const id of chunk) {
                const mine = runs.filter((r) => r.conversation_id === id);
                if (!open.has(id) || mine[0]?.outcome !== "failed") continue;
                const at = Date.parse(mine[0].created_at);
                if (answers.some((m) => m.conversation_id === id && Date.parse(m.sent_at) > at)) continue;
                const end = mine.findIndex((r) => r.outcome !== "failed");
                const failures = end < 0 ? mine.length : end;
                out.push({ conversationId: id, failedAt: mine[0].created_at, firstFailedAt: mine[failures - 1].created_at, failures, error: mine[0].error });
              }
            }
            return out.sort((a, b) => Date.parse(a.failedAt) - Date.parse(b.failedAt));
          },
          async claimLocation(messageId: string, conversationId: string, outcome: string) {
            const { error } = await db.from!("wa_location_claims").insert({ message_id: messageId, conversation_id: conversationId, outcome });
            if (!error) return true;
            if ((error as { code?: string }).code === "23505") return false;
            throw new Error(`wa_location_claims: ${error.message}`);
          },
          async pendingLocation(conversationId: string) {
            const { data, error } = await db.from!("wa_conversations").select("pending_location").eq("id", conversationId).maybeSingle();
            if (error) throw new Error(`pending_location: ${error.message}`);
            const p = (data as { pending_location?: unknown } | null)?.pending_location;
            return p && typeof p === "object" && typeof (p as { url?: unknown }).url === "string" ? (p as PendingLocation) : null;
          },
          async setPendingLocation(conversationId: string, location: PendingLocation | null) {
            const { error } = await db.from!("wa_conversations").update({ pending_location: location }).eq("id", conversationId);
            if (error) throw new Error(`pending_location update: ${error.message}`);
          },
          async setOrderLocation(orderId: string, location: SharedLocation) {
            const patch = {
              location_lat: location.lat,
              location_lng: location.lng,
              location_name: location.name,
              location_url: location.url,
            };
            const { error } = await db.from!("orders").update(patch).eq("id", orderId);
            if (error) throw new Error(`orders location: ${error.message}`);
            // An order recorded with no place yet («لم يحدد»): the location says Nouakchott.
            await db.from!("orders").update({ delivery_area: "نواكشوط" }).eq("id", orderId).in("delivery_area", ["لم يحدد", ""]);
          },
          async lastShownProduct(conversationId: string) {
            const { data, error } = await db.from!("wa_messages")
              .select("product_id:raw->>product_id, sent_at")
              .eq("conversation_id", conversationId)
              .eq("direction", "out")
              .not("raw->>product_id", "is", null)
              .order("sent_at", { ascending: false })
              .limit(1);
            if (error) throw new Error(`wa_messages product: ${error.message}`);
            const id = (data as Array<{ product_id: string | null }> | null)?.[0]?.product_id ?? null;
            return id && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
          },
          async unconfirmedOrder(conversationId: string, sinceIso: string) {
            const [o] = await rows<{ id: string; status: string; confirm_state: string | null }>(
              db.from!("orders")
                .select("id, status, confirm_state")
                .eq("wa_conversation_id", conversationId)
                .is("deleted_at", null)
                .gte("created_at", sinceIso)
                .order("created_at", { ascending: false })
                .limit(1),
              "orders unconfirmed",
            );
            return o ? { id: o.id, waiting: o.status === "pending" && !o.confirm_state } : null;
          },
          async recentModelRuns(limit: number, outcomes: string[]) {
            return rows<{ outcome: string; error: string | null }>(
              db.from!("bot_runs")
                .select("outcome, error")
                .eq("dry_run", false)
                .in("outcome", outcomes)
                .order("created_at", { ascending: false })
                .limit(limit),
              "bot_runs recent",
            );
          },
        }
      : {}),
    async postponeRpc(fn: string, args: Record<string, unknown>) {
      if (!POSTPONE_RPCS.has(fn)) throw new Error(`postponeRpc: ${fn} not allowed`);
      return call<Record<string, unknown>>(db, fn, args);
    },
    async latest(conversationId) {
      const r = await call<BotLatest>(db, "wa_bot_latest", { p_conversation: conversationId });
      return r?.conversation ? r : null;
    },
    async context(conversationId, history) {
      const fresh = !statics || now() - statics.at > STATIC_CACHE_MS;
      const [r, offerPrices] = await Promise.all([
        call<BotContext>(db, "wa_bot_run_context", { p_conversation: conversationId, p_history: history, p_static: fresh }),
        // 142: the price a free-text offer campaign gave this number (never blocks the run).
        call<OfferPrice[]>(db, "marketing_offer_prices", { p_conversation: conversationId }).catch(() => null),
      ]);
      if (!r?.conversation || !r.settings) return null;
      if (fresh) statics = { at: now(), rules: r.rules ?? [], products: r.products ?? [], offers: r.offers ?? [] };
      const s = statics as NonNullable<typeof statics>;
      return { ...r, rules: s.rules, products: withOfferPrices(s.products, offerPrices), offers: s.offers };
    },
    async upsellRecordSent(offerId, orderId, conversationId) {
      const r = await call<{ id: string; unit_price: number | string; currency: string }>(db, "wa_upsell_record_sent", {
        p_offer: offerId,
        p_order: orderId,
        p_conversation: conversationId,
      });
      return r?.id ? { id: r.id, unit_price: Number(r.unit_price), currency: r.currency } : null;
    },
    async upsellRespond(eventId, accept) {
      const r = await call<Record<string, unknown>>(db, "wa_upsell_respond", { p_event: eventId, p_accept: accept });
      if (!r || r.ok !== true) return { ok: false, error: typeof r?.error === "string" ? r.error : "no answer" };
      return {
        ok: true,
        accepted: r.accepted === true,
        total: r.total === undefined ? undefined : Number(r.total),
        currency: typeof r.currency === "string" ? r.currency : undefined,
        product_name: typeof r.product_name === "string" ? r.product_name : undefined,
        unit_price: r.unit_price === undefined ? undefined : Number(r.unit_price),
        quantity: r.quantity === undefined || r.quantity === null ? undefined : Number(r.quantity),
        same_product: r.same_product === true,
        order_id: typeof r.order_id === "string" ? r.order_id : undefined,
      };
    },
    async dryContext() {
      const r = await call<BotDryContext>(db, "wa_bot_dry_context", {});
      if (!r?.settings) throw new Error("wa_bot_dry_context: no settings row");
      return r;
    },
    async tryLock(conversationId, token, leaseSeconds) {
      return (await call<boolean>(db, "wa_bot_try_lock", { p_conversation: conversationId, p_token: token, p_lease_seconds: leaseSeconds })) === true;
    },
    async unlock(conversationId, token) {
      await call(db, "wa_bot_unlock", { p_conversation: conversationId, p_token: token });
    },
    async updateConversation(conversationId, patch: ConversationPatch) {
      await call(db, "wa_bot_update_conversation", { p_conversation: conversationId, p_patch: patch });
    },
    async recordOutbound(payload) {
      const r = await call<Record<string, unknown>>(db, "wa_ingest_message", { p_event: payload });
      return typeof r?.message_id === "string" ? r.message_id : null;
    },
    async recordRun(run: BotRunRecord, messageIds: string[]) {
      await call(db, "wa_bot_record_run", { p_run: run, p_message_ids: messageIds });
    },
    async mediaUrl(path) {
      const bucket = db.storage.from(MEDIA_BUCKET);
      if (!bucket.createSignedUrl) return null;
      const { data, error } = await bucket.createSignedUrl(path, MEDIA_URL_SECONDS);
      return error || !data?.signedUrl ? null : data.signedUrl;
    },
  };
}
