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
  storage: {
    from(bucket: string): {
      createSignedUrl?(path: string, expiresIn: number): DbResult<{ signedUrl: string }>;
    };
  };
};

/** Long enough for the Messages API to fetch the image, short enough not to linger. */
export const MEDIA_URL_SECONDS = 600;

async function call<T>(db: BotDb, fn: string, args: Record<string, unknown>): Promise<T | null> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return (data ?? null) as T | null;
}

export function createBotStore(db: BotDb): BotStore & FollowupStore {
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
    async latest(conversationId) {
      const r = await call<BotLatest>(db, "wa_bot_latest", { p_conversation: conversationId });
      return r?.conversation ? r : null;
    },
    async context(conversationId, history) {
      const r = await call<BotContext>(db, "wa_bot_context", { p_conversation: conversationId, p_history: history });
      return r?.conversation && r.settings ? r : null;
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
