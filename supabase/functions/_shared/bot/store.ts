/**
 * BotStore on a Supabase service-role client: one RPC per read (migration
 * 087's wa_bot_* functions). Typed structurally so Node tests run it on PGlite.
 */
import { MEDIA_BUCKET } from "../inbox.ts";
import type { FollowupBatch, FollowupStore } from "./followups.ts";
import type { BotContext, BotDryContext, BotLatest, BotRunRecord, BotStore, ConversationPatch } from "./types.ts";

type DbError = { message: string; code?: string } | null;
type DbResult<T = unknown> = PromiseLike<{ data: T | null; error: DbError }>;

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

/** Long enough for the Messages API to fetch the image, short enough not to linger. */
export const MEDIA_URL_SECONDS = 600;
/** Rules, catalog and offers are read at most once per this many ms per isolate (the kill switch is read fresh). */
export const STATIC_CACHE_MS = 60_000;

async function call<T>(db: BotDb, fn: string, args: Record<string, unknown>): Promise<T | null> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return (data ?? null) as T | null;
}

export function createBotStore(db: BotDb, now: () => number = Date.now): BotStore & FollowupStore {
  let transport: { at: number; rows: Array<{ wilaya: string; name_ar: string; sort_order: number | null }> } | null = null;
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
              .select("wilaya, name_ar, sort_order")
              .eq("is_active", true)
              .order("sort_order", { ascending: true });
            if (error) throw new Error(`transport_companies: ${error.message}`);
            transport = { at: now(), rows: (data ?? []) as Array<{ wilaya: string; name_ar: string; sort_order: number | null }> };
            return transport.rows;
          },
          async followupsSent(conversationId: string) {
            const { data, error } = await db.from!("wa_messages")
              .select("text, label:raw->>label")
              .eq("conversation_id", conversationId)
              .eq("direction", "out")
              .eq("raw->>purpose", "followup")
              .limit(100);
            if (error) throw new Error(`wa_messages followups: ${error.message}`);
            return (data ?? []) as { label: string | null; text: string | null }[];
          },
        }
      : {}),
    async latest(conversationId) {
      const r = await call<BotLatest>(db, "wa_bot_latest", { p_conversation: conversationId });
      return r?.conversation ? r : null;
    },
    async context(conversationId, history) {
      const fresh = !statics || now() - statics.at > STATIC_CACHE_MS;
      const r = await call<BotContext>(db, "wa_bot_run_context", { p_conversation: conversationId, p_history: history, p_static: fresh });
      if (!r?.conversation || !r.settings) return null;
      if (fresh) statics = { at: now(), rules: r.rules ?? [], products: r.products ?? [], offers: r.offers ?? [] };
      const s = statics as NonNullable<typeof statics>;
      return { ...r, rules: s.rules, products: s.products, offers: s.offers };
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
