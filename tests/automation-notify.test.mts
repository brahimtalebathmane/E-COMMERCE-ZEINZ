/**
 * Brief 2026-12-03, sections 9 and 10: which pushes go (per-kind switches,
 * a read problem never silences one), where each push opens, the settings
 * form for kinds and report thresholds, the owner's short report text.
 */
import { before, mock, test } from "node:test";
import assert from "node:assert/strict";

const src = (path: string) => new URL(`../src/${path}`, import.meta.url).href;
let row: { notify_kinds: unknown } | null = { notify_kinds: {} };
let fail = false;

let notify: typeof import("../src/lib/automation/notify.ts");
let settings: typeof import("../src/lib/automation/settings.ts");
let report: typeof import("../supabase/functions/_shared/automation/report.ts");

before(async () => {
  mock.module(src("lib/supabase/service.ts"), {
    namedExports: {
      createServiceClient: () => ({
        from: () => ({
          select: () => ({
            eq: () => ({ maybeSingle: async () => (fail ? { data: null, error: { message: "column notify_kinds does not exist" } } : { data: row, error: null }) }),
          }),
        }),
      }),
    },
  });
  notify = await import("../src/lib/automation/notify.ts");
  settings = await import("../src/lib/automation/settings.ts");
  report = await import("../supabase/functions/_shared/automation/report.ts");
});

test("defaults: the listed kinds on, a push for every new order and Meta failures off, unknown kinds on", async () => {
  notify.resetNotifyCache();
  row = { notify_kinds: {} };
  assert.deepEqual(
    await Promise.all(["call_list", "delivered", "voice", "new_order", "meta_failure", "something_new"].map((k) => notify.notifyAllowed(k))),
    [true, true, true, false, false, true],
  );
});

test("a kind switched off stays off; switched on comes back; an unreadable setting lets everything through", async () => {
  notify.resetNotifyCache();
  row = { notify_kinds: { delivered: false, new_order: true } };
  assert.deepEqual([await notify.notifyAllowed("delivered"), await notify.notifyAllowed("new_order")], [false, true]);
  notify.resetNotifyCache();
  fail = true;
  assert.deepEqual([await notify.notifyAllowed("delivered"), await notify.notifyAllowed("new_order")], [true, true]);
  fail = false;
  notify.resetNotifyCache();
});

test("voice / needs-a-person pushes open wa.me when the number is known; otherwise the chat; other kinds unchanged", () => {
  const site = "https://zeinee.com";
  assert.equal(notify.notifyLink(site, { kind: "voice", conversationId: "c1", waId: "+222 41234567" }), "https://wa.me/22241234567");
  assert.equal(notify.notifyLink(site, { kind: "needs_attention", conversationId: "c1", waId: "22241234567" }), "https://wa.me/22241234567");
  assert.equal(notify.notifyLink(site, { kind: "voice", conversationId: "c1", waId: null }), `${site}/admin/whatsapp/c1`);
  assert.equal(notify.notifyLink(site, { kind: "bot_notice", conversationId: "c1", waId: "22241234567" }), `${site}/admin/whatsapp/c1`);
  assert.equal(notify.notifyLink(site, { kind: "call_list", orderId: "o1", conversationId: "c1", waId: "22241234567" }), `${site}/admin/orders?open=o1`);
  assert.deepEqual(["voice", "needs_attention", "bot_notice", "delivered", null].map((k) => notify.wantsWaMe(k)), [true, true, false, false, false]);
});

test("each push opens its order or its chat", () => {
  const site = "https://zeinee.com";
  assert.equal(notify.notifyLink(site, { kind: "delivered", orderId: "o1", conversationId: "c1" }), `${site}/admin/orders?open=o1`);
  assert.equal(notify.notifyLink(site, { kind: "needs_attention", orderId: "o1", conversationId: "c1" }), `${site}/admin/whatsapp/c1`);
  assert.equal(notify.notifyLink(site, { kind: "voice", conversationId: null, orderId: "o2" }), `${site}/admin/orders?open=o2`);
  assert.equal(notify.notifyLink(site, { kind: "call_list", conversationId: "c3" }), `${site}/admin/whatsapp/c3`);
  assert.equal(notify.notifyLink(site, { kind: "automation_error" }), `${site}/admin/whatsapp/automation`);
  assert.deepEqual([notify.handoffKind("notice"), notify.handoffKind("voice"), notify.handoffKind(undefined)], ["bot_notice", "voice", "needs_attention"]);
});

test("settings form: only known kinds kept; thresholds validated, empty = default", () => {
  const cur = { agents_dispatch_enabled: false, agents_dispatch_enabled_at: null };
  const ok = settings.validateAutomationSettings(
    { notify_kinds: { delivered: false, new_order: true, hacker: true, voice: "yes" }, report_thresholds: { human_reply_minutes: "20", stale_hours: "" } },
    cur,
  );
  assert.ok(typeof ok === "object");
  assert.deepEqual(ok.notify_kinds, { delivered: false, new_order: true });
  assert.deepEqual(ok.report_thresholds, { human_reply_minutes: 20, confirmed_unassigned_minutes: 30, pending_hours: 2, agent_cash_days: 1, stale_hours: 24 });
  assert.match(String(settings.validateAutomationSettings({ report_thresholds: { pending_hours: 0 } }, cur)), /قيد الانتظار/);
  assert.equal("notify_kinds" in (settings.validateAutomationSettings({ test_mode: true }, cur) as object), false);
});

test("the owner's WhatsApp report: short summary, open problems, staff errors, a link", () => {
  const text = report.reportTextV2(
    {
      day: "2026-12-03",
      summary: { orders: 12, confirmed: 9, confirmation_rate: 75, delivered: 6, delivery_rate: 66.7, cancelled: 2, sales: 7200, profit: 2100 },
      problems: { total: 4 },
      staff: { slow_replies: [{}], waiting_now: [{}, {}], price_edits: [{}, {}] },
    },
    "https://zeinee.com/",
  );
  assert.match(text, /الطلبات: 12 — مؤكدة 9 \(75%\)/);
  assert.match(text, /مشاكل مفتوحة: 4/);
  assert.match(text, /أخطاء وتأخيرات الفريق: 3/);
  assert.match(text, /https:\/\/zeinee\.com\/admin\/whatsapp\/report\?day=2026-12-03$/);
  assert.ok(text.split("\n").length <= 7);
  const none = report.reportTextV2({ day: "d", summary: { orders: 0, confirmed: 0, confirmation_rate: null, delivered: 0, delivery_rate: null, cancelled: 0, sales: 0, profit: 0 }, problems: { total: 0 }, staff: {} }, null);
  assert.match(none, /لا مشاكل مفتوحة/);
  assert.doesNotMatch(none, /التفاصيل/);
});
