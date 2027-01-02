/**
 * 160: the one automatic-cancel mechanism, and the confirm-button watchdog.
 *
 * auto_cancel (every minute tick; Netlify can tick more than once a minute):
 *   1. order_auto_cancel_resume: the customer wrote (text, voice or a button)
 *      after the timer started → the timer stops. Not confirmed: back to
 *      «قيد الانتظار» and into the confirmation flow (it ends in the call
 *      list). Confirmed: stays confirmed, the «لا يرد» mark goes, the agent
 *      and the team are told.
 *   2. order_auto_cancel_claim: orders whose timer ran out, claimed with a
 *      10-minute lease (each condition re-checked in SQL), then cancelled
 *      through the app's normal path (order_action cancel → the admin
 *      panel's updateOrderStatusWithEffects, which checks again just before).
 *      A never-confirmed order sends no CancelledLead; a confirmed one does.
 *      The customer gets no message; the agent holding it is told to bring
 *      the product back.
 *
 * confirm_watchdog: a «تأكيد الطلب» tap on an order still «قيد الانتظار» two
 * minutes later is handled again (once per tap); if that fails, the team is told.
 */
import type { AppClient } from "../bot/types.ts";
import { notifyAgentCancelled, tellAgentAboutOrder, type AgentDeps } from "./agents.ts";
import type { ButtonInput, ButtonOutcome } from "./customer.ts";
import type { AutomationSettings } from "./logic.ts";

type RpcDb = { rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }> };

async function call<T>(db: unknown, fn: string, args: Record<string, unknown> = {}): Promise<T | null> {
  if (!db) throw new Error(`${fn}: no database`);
  const { data, error } = await (db as RpcDb).rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return (data ?? null) as T | null;
}

export type AutoCancelDeps = AgentDeps & { db?: unknown; app: AppClient };

type Resumed = {
  id: string;
  short_code: string | null;
  from: string;
  kind: string | null;
  confirmed: boolean;
  delivery_agent_id: string | null;
  delivery_state: string | null;
  wa_conversation_id: string | null;
};

type Claimed = {
  id: string;
  status: string;
  short_code: string | null;
  kind: "no_answer" | "postponed" | null;
  confirmed_ever: boolean;
  delivery_agent_id: string | null;
  delivery_state: string | null;
  wa_conversation_id: string | null;
  cancel_reason: string;
};

const code = (o: { id: string; short_code: string | null }) => (o.short_code ? `#${o.short_code}` : `#${o.id.slice(0, 6).toUpperCase()}`);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function runAutoCancelTick(settings: AutomationSettings, deps: AutoCancelDeps): Promise<Record<string, unknown>> {
  if (!deps.db) return { state: "unsupported" };
  const out = { resumed: 0, cancelled: 0, stale: 0, failed: 0 };

  // 1. The customer wrote: the timer stops (before any cancel of the same tick).
  for (const r of (await call<Resumed[]>(deps.db, "order_auto_cancel_resume", { p_limit: 20 })) ?? []) {
    out.resumed += 1;
    if (!r.confirmed) continue; // back to «قيد الانتظار»: the confirmation flow takes it from here
    const text =
      r.kind === "no_answer"
        ? "الزبون راسلنا بعد «لا يرد». الطلب ما زال مؤكداً، تواصل معه 🙏"
        : "الزبون راسلنا بخصوص موعد الطلب المؤجل. الطلب ما زال مؤكداً، تواصل معه 🙏";
    if (r.delivery_agent_id && ["accepted", "no_answer", "postponed"].includes(r.delivery_state ?? "accepted")) {
      await tellAgentAboutOrder(r.id, r.delivery_agent_id, text, settings, deps).catch((e) =>
        deps.log("auto cancel: agent notice failed", { orderId: r.id, error: errText(e) }),
      );
    }
    await deps.app
      .alert?.({
        title: "الزبون راسلنا",
        body: `💬 ${code(r)}: ${r.kind === "no_answer" ? "الزبون راسلنا بعد «لا يرد»" : "الزبون راسلنا بخصوص طلبه المؤجل"}، الطلب مؤكد. أُوقف الإلغاء التلقائي.`,
        orderId: r.id,
        conversationId: r.wa_conversation_id,
        kind: "auto_cancel_stopped",
      })
      .catch(() => undefined);
  }

  // 2. The timers that ran out.
  if (!deps.app.orderAction) return { state: "no_app", ...out };
  for (const o of (await call<Claimed[]>(deps.db, "order_auto_cancel_claim", { p_limit: 10 })) ?? []) {
    try {
      const r = await deps.app.orderAction({
        action: "cancel",
        orderId: o.id,
        cancelReason: o.cancel_reason,
        cancelSource: "auto",
        cancelNote: o.kind === "no_answer" ? "إلغاء تلقائي: لا يرد منذ 48 ساعة" : "إلغاء تلقائي: لا رد بعد 48 ساعة من التذكير",
        autoCancel: true,
      });
      if (!r.ok) {
        if (r.code === "auto_cancel_stale") out.stale += 1;
        else {
          out.failed += 1;
          deps.log("auto cancel: refused", { orderId: o.id, error: r.error });
        }
        continue;
      }
      if (r.unchanged) continue;
      out.cancelled += 1;
      const held = !!o.delivery_agent_id && ["accepted", "no_answer", "postponed"].includes(o.delivery_state ?? "");
      if (held && o.delivery_agent_id) {
        await notifyAgentCancelled(o.id, o.delivery_agent_id, settings, deps, "auto").catch((e) =>
          deps.log("auto cancel: agent notice failed", { orderId: o.id, error: errText(e) }),
        );
      }
    } catch (e) {
      out.failed += 1;
      deps.log("auto cancel: crashed", { orderId: o.id, error: errText(e) });
    }
  }
  return { state: "done", ...out };
}

type StuckTap = { message_id: string; conversation_id: string; wa_id: string | null; order_id: string; payload: string };

export async function runConfirmWatchdog(
  deps: { db?: unknown; app: AppClient; log: (msg: string, data?: Record<string, unknown>) => void },
  button: (input: ButtonInput) => Promise<ButtonOutcome | string>,
): Promise<Record<string, unknown>> {
  if (!deps.db) return { state: "unsupported" };
  const out = { retried: 0, confirmed: 0, failed: 0 };
  for (const t of (await call<StuckTap[]>(deps.db, "confirm_tap_stuck_claim", { p_limit: 10 })) ?? []) {
    out.retried += 1;
    let outcome = "failed";
    try {
      outcome = String(await button({ conversationId: t.conversation_id, waId: t.wa_id, payload: t.payload, messageId: t.message_id }));
    } catch (e) {
      outcome = `crashed: ${errText(e)}`.slice(0, 60);
    }
    await call(deps.db, "confirm_tap_retry_done", { p_message: t.message_id, p_outcome: outcome }).catch(() => undefined);
    if (outcome === "confirmed" || outcome === "already_confirmed") {
      out.confirmed += 1;
      continue;
    }
    out.failed += 1;
    deps.log("confirm watchdog: retry did not confirm", { orderId: t.order_id, outcome });
    await deps.app
      .alert?.({
        title: "زر التأكيد لم يعمل",
        body: `⚠️ ضغط الزبون «تأكيد الطلب» ولم يتأكد الطلب بعد دقيقتين، وفشلت إعادة المحاولة (${outcome}). أكّده يدوياً.`,
        orderId: t.order_id,
        conversationId: t.conversation_id,
        kind: "automation_error",
      })
      .catch(() => undefined);
  }
  return { state: "done", ...out };
}
