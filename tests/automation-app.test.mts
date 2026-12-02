/**
 * Automation track 1 — the Next.js side: status changes reuse
 * updateOrderStatusWithEffects (no parallel logic), the price goes through
 * order_set_price, the admin forms validate their input.
 */
import { before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { FakeDb } from "./support/fake-supabase.ts";

const src = (path: string) => new URL(`../src/${path}`, import.meta.url).href;

const statusCalls: Array<{ orderId: string; status: string; changedBy: unknown }> = [];
const waBotCalls: Array<Record<string, unknown>> = [];
let applyAutomationOrderAction: typeof import("../src/lib/automation/orders.ts").applyAutomationOrderAction;
let setOrderPrice: typeof import("../src/lib/automation/orders.ts").setOrderPrice;
let validateAutomationSettings: typeof import("../src/lib/automation/settings.ts").validateAutomationSettings;
let validateAgentEdit: typeof import("../src/lib/automation/agents.ts").validateAgentEdit;

before(async () => {
  mock.module(src("lib/orders/update-status.ts"), {
    namedExports: {
      updateOrderStatusWithEffects: async (_s: unknown, orderId: string, status: string, opts: { changedBy?: unknown }) => {
        statusCalls.push({ orderId, status, changedBy: opts.changedBy ?? null });
        if (orderId === "conflict") return { ok: false, code: "conflict", error: "changed" };
        return { ok: true, orderId, fromStatus: "confirmed", toStatus: status, unchanged: orderId === "same" };
      },
    },
  });
  mock.module(src("lib/whatsapp/wa-bot-client.ts"), {
    namedExports: { callWaBot: async (body: Record<string, unknown>) => (waBotCalls.push(body), { accepted: true }) },
  });
  mock.module(src("lib/onesignal/post-order-notify.ts"), { namedExports: { notifyAdminsPush: async () => ({ sent: true }) } });
  ({ applyAutomationOrderAction, setOrderPrice } = await import(src("lib/automation/orders.ts")));
  ({ validateAutomationSettings } = await import(src("lib/automation/settings.ts")));
  ({ validateAgentEdit } = await import(src("lib/automation/agents.ts")));
});

test("an agent's delivered / cancelled goes through updateOrderStatusWithEffects, then the agent bookkeeping", async () => {
  const db = new FakeDb();
  const after: unknown[] = [];
  db.onRpc("automation_after_agent_transition", (args) => (after.push(args), null));
  const r = await applyAutomationOrderAction(db.client(), { action: "ship", orderId: "o1", agentId: "a1" });
  assert.deepEqual(r, { ok: true, status: "shipped", unchanged: false });
  assert.deepEqual(statusCalls.at(-1), { orderId: "o1", status: "shipped", changedBy: null });
  assert.deepEqual(after, [{ p_order: "o1", p_agent: "a1", p_status: "shipped", p_cancel_reason: null }]);

  const c = await applyAutomationOrderAction(db.client(), { action: "cancel", orderId: "o2", agentId: "a1", cancelReason: "price" });
  assert.equal(c.ok, true);
  assert.deepEqual(after.at(-1), { p_order: "o2", p_agent: "a1", p_status: "cancelled", p_cancel_reason: "price" });

  // A customer's confirm button: no agent, no bookkeeping. Unchanged / conflict: nothing extra.
  await applyAutomationOrderAction(db.client(), { action: "confirm", orderId: "o3" });
  await applyAutomationOrderAction(db.client(), { action: "ship", orderId: "same", agentId: "a1" });
  const bad = await applyAutomationOrderAction(db.client(), { action: "ship", orderId: "conflict", agentId: "a1" });
  assert.equal(bad.ok, false);
  assert.equal(after.length, 2);
  assert.deepEqual(statusCalls.map((s) => s.status), ["shipped", "cancelled", "confirmed", "shipped", "shipped"]);
});

test("price: one order_set_price call; a staff change tells the agent holding the order", async () => {
  const db = new FakeDb();
  const calls: unknown[] = [];
  db.onRpc("order_set_price", (args) => {
    calls.push(args);
    return { ok: true, unchanged: false, old_total: 1500, new_total: 1300, purchase_already_sent: true, settled: false, delivery_agent_id: "agent-1" };
  });
  const r = await setOrderPrice(db.client(), { orderId: "o1", total: 1300, userId: "u1", source: "admin" });
  assert.deepEqual(r, { ok: true, unchanged: false, oldTotal: 1500, newTotal: 1300, purchaseAlreadySent: true, settled: false });
  assert.deepEqual(calls, [{ p_order: "o1", p_new_total: 1300, p_user: "u1", p_agent: null, p_source: "admin" }]);
  assert.deepEqual(waBotCalls.at(-1), { action: "agent_price_update", order_id: "o1" });
  const n = waBotCalls.length;
  await setOrderPrice(db.client(), { orderId: "o1", total: 1300, agentId: "agent-1", source: "agent" });
  assert.equal(waBotCalls.length, n, "the agent's own amount is answered in his chat, not pushed again");
  assert.deepEqual(await setOrderPrice(db.client(), { orderId: "o1", total: 0, source: "admin" }), { ok: false, error: "المبلغ يجب أن يكون أكبر من صفر." });
});

test("automation settings form: switches, numbers, dispatch start time", () => {
  const now = new Date("2026-12-02T10:00:00Z");
  const row = validateAutomationSettings(
    { confirm_buttons_enabled: true, agents_dispatch_enabled: true, test_mode: true, confirm_reminder_1_minutes: 5, confirm_reminder_2_minutes: 30, interior_station_fee: 100, owner_report_phone: "36 00 00 01" },
    { agents_dispatch_enabled: false, agents_dispatch_enabled_at: null },
    now,
  );
  assert.deepEqual(row, {
    confirm_buttons_enabled: true,
    agents_dispatch_enabled: true,
    test_mode: true,
    confirm_reminder_1_minutes: 5,
    confirm_reminder_2_minutes: 30,
    interior_station_fee: 100,
    owner_report_phone: "22236000001",
    agents_dispatch_enabled_at: now.toISOString(),
  });
  assert.equal(
    typeof validateAutomationSettings({ agents_dispatch_enabled: true }, { agents_dispatch_enabled: true, agents_dispatch_enabled_at: "x" }, now) === "object" &&
      !("agents_dispatch_enabled_at" in (validateAutomationSettings({ agents_dispatch_enabled: true }, { agents_dispatch_enabled: true, agents_dispatch_enabled_at: "x" }, now) as object)),
    true,
    "already on: the start time is kept",
  );
  assert.equal(validateAutomationSettings({ confirm_reminder_1_minutes: 30, confirm_reminder_2_minutes: 10 }, { agents_dispatch_enabled: false, agents_dispatch_enabled_at: null }), "التذكير الثاني يجب أن يكون بعد الأول.");
  assert.match(String(validateAutomationSettings({ daily_report_hour: 25 }, { agents_dispatch_enabled: false, agents_dispatch_enabled_at: null })), /ساعة التقرير/);
});

test("agent form: E.164 digits, fee ≥ 0, a number before receiving orders", () => {
  assert.deepEqual(validateAgentEdit({ whatsappPhone: "+222 36 00 01 01", defaultDeliveryFee: "150", dispatchEnabled: true }), {
    whatsapp_phone: "22236000101",
    default_delivery_fee: 150,
    dispatch_enabled: true,
  });
  assert.deepEqual(validateAgentEdit({ whatsappPhone: "٣٦٠٠٠١٠١", defaultDeliveryFee: "", dispatchEnabled: false }), {
    whatsapp_phone: "22236000101",
    default_delivery_fee: null,
    dispatch_enabled: false,
  });
  assert.equal(validateAgentEdit({ whatsappPhone: "12", defaultDeliveryFee: "", dispatchEnabled: false }), "رقم واتساب غير صالح.");
  assert.equal(validateAgentEdit({ whatsappPhone: "", defaultDeliveryFee: "", dispatchEnabled: true }), "أدخل رقم واتساب قبل تفعيل استلام الطلبات.");
  assert.equal(validateAgentEdit({ whatsappPhone: "", defaultDeliveryFee: "-5", dispatchEnabled: false }), "سعر التوصيل يجب أن يكون رقماً موجباً.");
});
