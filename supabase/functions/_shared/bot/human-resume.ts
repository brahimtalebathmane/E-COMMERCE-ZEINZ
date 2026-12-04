/**
 * Chats stuck in human mode (owner brief 2026-12-04, section 5), checked on
 * every automation tick (Netlify, every minute):
 *   - a customer message with no staff reply for 10 minutes while mode = 'human'
 *     → mode = 'bot' and the bot answers;
 *   - human_until expired and the last message is the customer's → the bot answers at once;
 *   - a complaint / cancellation handoff → a push to the team only (needs_attention
 *     is already set by the wa_flag_waiting_customer trigger).
 * wa_human_resume_due (110) claims each customer message once (human_resume_at), so
 * overlapping ticks never start two runs.
 */
import { runBot, type BotDeps } from "./engine.ts";
import type { BotDb } from "./store.ts";

export type HumanResumeItem = {
  conversation_id: string;
  action: "resume" | "alert";
  expired?: boolean;
  reason?: string | null;
  customer_name?: string | null;
};

export async function resumeStuckHuman(
  db: Pick<BotDb, "rpc">,
  bot: BotDeps,
  waitUntil: (p: Promise<unknown>) => void,
): Promise<{ resumed: number; alerted: number }> {
  const { data, error } = await db.rpc("wa_human_resume_due", { p_limit: 20 });
  if (error) throw new Error(`wa_human_resume_due: ${error.message}`);
  const items = (Array.isArray(data) ? data : []) as HumanResumeItem[];
  let resumed = 0;
  let alerted = 0;
  for (const it of items) {
    if (!it?.conversation_id) continue;
    if (it.action === "alert") {
      alerted += 1;
      await bot.app
        .notifyHandoff({
          conversationId: it.conversation_id,
          customerName: it.customer_name ?? null,
          reason: `زبون ينتظر الرد منذ أكثر من 10 دقائق${it.reason ? ` (${it.reason})` : ""}`,
          kind: "notice",
        })
        .catch((e) => bot.log("human resume: alert failed", { conversationId: it.conversation_id, error: e instanceof Error ? e.message : String(e) }));
      continue;
    }
    resumed += 1;
    bot.log("human resume: bot takes the chat back", { conversationId: it.conversation_id, expired: it.expired === true });
    waitUntil(
      runBot({ conversationId: it.conversation_id, messageId: null, sentAt: null }, bot)
        .then((r) => bot.log("human resume: run finished", { conversationId: it.conversation_id, outcome: r.outcome, reason: r.reason ?? null }))
        .catch((e) => bot.log("human resume: run crashed", { conversationId: it.conversation_id, error: e instanceof Error ? e.message : String(e) })),
    );
  }
  return { resumed, alerted };
}
