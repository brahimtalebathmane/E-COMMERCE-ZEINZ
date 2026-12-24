/**
 * Brief 2026-12-03, section 7: the postponement an agent types (Arabic,
 * French, Hassaniya; Arabic or Latin digits), its defaults and its limits.
 * "Now" is Wednesday 2026-12-02 15:00 Nouakchott (UTC).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fmtWhenLong, parseAgentWhen, parsePayload, encodePayload, customerRoute, agentHeader, myOrdersWord, readSettings, switchRulePatches, applyRulePatches } from "../supabase/functions/_shared/automation/logic.ts";

const NOW = Date.UTC(2026, 11, 2, 15, 0); // Wednesday
const at = (d: number, h: number, m = 0) => Date.UTC(2026, 11, d, h, m);
const when = (s: string, now = NOW) => {
  const r = parseAgentWhen(s, now);
  return r.ok ? new Date(r.at).toISOString().slice(0, 16) : r.reason;
};
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16);

test("now is a Wednesday", () => assert.equal(new Date(NOW).getUTCDay(), 3));

const cases: Array<[string, number | string]> = [
  ["الخميس 7 مساءً", at(3, 19)],
  ["الخميس 7 العشية", at(3, 19)],
  ["الخميس ٧ مساء", at(3, 19)],
  ["الخميس", at(3, 9)],
  ["jeudi 19h", at(3, 19)],
  ["jeudi 19:30", at(3, 19, 30)],
  ["الأربعاء 18:00", at(2, 18)],
  ["الاربعاء 10 صباحا", at(9, 10)],
  ["الجمعة 9 الصبح", at(4, 9)],
  ["السبت", at(5, 9)],
  ["الإثنين 8", at(7, 8)],
  ["غداً 10", at(3, 10)],
  ["غدوه 9 الصبح", at(3, 9)],
  ["غدوة 7", at(3, 19)],
  ["غدا", at(3, 9)],
  ["demain 15h", at(3, 15)],
  ["بعد غد", at(4, 9)],
  ["بعد غدوه 18:00", at(4, 18)],
  ["après-demain 9h", at(4, 9)],
  ["اليوم 20:00", at(2, 20)],
  ["اليوم 7 مساءً", at(2, 19)],
  ["aujourd'hui 18h", at(2, 18)],
  ["يوم 5", at(5, 9)],
  ["5", at(5, 9)],
  ["يوم 5 الساعة 6 مساء", at(5, 18)],
  ["le 4 à 10h", at(4, 10)],
  ["19:00", at(2, 19)],
  ["7h", at(2, 19)],
  ["7h30", at(2, 19, 30)],
  ["8 ونص", at(2, 20, 30)],
  ["9 صباحاً", at(3, 9)],
  ["بعد ساعة", NOW + 3600_000],
  ["بعد ساعتين", NOW + 2 * 3600_000],
  ["بعد 3 ساعات", NOW + 3 * 3600_000],
  ["dans 2 heures", NOW + 2 * 3600_000],
  ["١٩:٠٠ الخميس", at(3, 19)],
];
for (const [input, expected] of cases) {
  test(`«${input}»`, () => assert.equal(when(input), typeof expected === "number" ? iso(expected) : expected));
}

test("limits: at least one hour, at most 7 days; nonsense is refused", () => {
  assert.equal(when("اليوم 15:30"), "too_soon");
  assert.equal(when("اليوم 10 صباحاً"), "too_soon");
  assert.equal(when("اليوم 10"), iso(at(2, 22)), "morning or evening not said: the nearest inside working hours");
  assert.equal(when("يوم 30"), "too_far");
  assert.equal(when("1"), "too_far", "day 1 = next month");
  assert.equal(when("بعد 200 ساعة"), "too_far");
  assert.equal(when("لا أعرف"), "unparsed");
  assert.equal(when(""), "unparsed");
  assert.equal(when("25:00"), "unparsed");
});

test("the same weekday: today while the time is ahead, else next week", () => {
  assert.equal(when("الأربعاء 20:00"), iso(at(2, 20)));
  assert.equal(when("الأربعاء 9 صباحاً"), iso(at(9, 9)));
});

test("fmtWhenLong", () => assert.equal(fmtWhenLong(at(4, 19)), "الجمعة 4 ديسمبر، 19:00"));

test("new payloads round-trip; the customer's cancel answer goes to the button handler", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  for (const p of [{ kind: "cancel", orderId: id, confirm: true }, { kind: "cancel", orderId: id, confirm: false }, { kind: "agent_mine" }] as const) {
    assert.deepEqual(parsePayload(encodePayload(p)), p);
  }
  assert.equal(customerRoute(encodePayload({ kind: "cancel", orderId: id, confirm: true })), "button");
  assert.equal(parsePayload("za:cx:nope:yes"), null);
});

test("agent header and «طلباتي»", () => {
  assert.equal(agentHeader({ id: "abc", short_code: "A17", product_name: "مكنسة", customer_name: "محمد", delivery_area: "عرفات" }), "#A17، مكنسة، محمد، عرفات");
  assert.equal(agentHeader({ id: "abc", short_code: "A17", product_name: "مكنسة", delivery_area: "عرفات" }, false), "#A17، مكنسة، عرفات");
  assert.equal(agentHeader({ id: "abc", short_code: "A42", product_name: "مصباح", customer_name: "م", delivery_area: "داخلت آدرار - أطار" }), "#A42، مصباح، م، آدرار - أطار");
  for (const w of ["طلباتي", "طلبات", "Mes commandes", " طلباتي "]) assert.ok(myOrdersWord(w), w);
  assert.ok(!myOrdersWord("طلبات كثيرة اليوم"));
});

test("switch rule patches: applied only while their switch is on, exact sentences only", () => {
  const base = readSettings({
    switch_rule_patches: { customer_cancel_enabled: [{ find: "الإلغاء والشكوى فقط: handoff_to_human.", replace: "الشكوى فقط: handoff_to_human." }], bogus: "x" },
  });
  const rules = [{ id: "1", content: "… الإلغاء والشكوى فقط: handoff_to_human. …" }, { id: "2", content: "نص آخر" }];
  assert.deepEqual(switchRulePatches(base), []);
  assert.equal(applyRulePatches(rules, switchRulePatches(base)), rules, "off: same array");
  const on = { ...base, customer_cancel_enabled: true };
  const out = applyRulePatches(rules, switchRulePatches(on));
  assert.equal(out[0].content, "… الشكوى فقط: handoff_to_human. …");
  assert.equal(out[1], rules[1], "untouched rule kept as is");
  assert.equal(readSettings({ max_open_orders_per_agent: null }).max_open_orders_per_agent, null);
  assert.equal(readSettings({}).max_open_orders_per_agent, null);
  assert.equal(readSettings({ max_open_orders_per_agent: 20 }).max_open_orders_per_agent, 20);
});

test("delivery queues: age labels, overdue, sort", async () => {
  const { ageLabel, isOverdue, sortQueues, pickerToIso } = await import("../src/lib/orders/delivery-queues.ts");
  const now = Date.UTC(2026, 11, 3, 12, 0);
  assert.equal(ageLabel(new Date(now - 45 * 60_000).toISOString(), now), "منذ 45 د");
  assert.equal(ageLabel(new Date(now - 3 * 3_600_000).toISOString(), now), "منذ 3 س");
  assert.equal(ageLabel(new Date(now - 72 * 3_600_000).toISOString(), now), "منذ 3 ي");
  assert.equal(isOverdue({ postponedUntil: new Date(now - 1).toISOString() }, now), true);
  assert.equal(isOverdue({ postponedUntil: new Date(now + 60_000).toISOString() }, now), false);
  const o = (id: string, p: string | null, c: string | null) => ({ id, shortCode: null, customerName: null, productName: "x", area: null, deliveryState: null, agentName: null, confirmedAt: c, postponedUntil: p });
  const s = sortQueues({ confirmed: [o("b", null, "2026-12-03T10:00:00Z"), o("a", null, "2026-12-02T10:00:00Z")], postponed: [o("y", "2026-12-04T10:00:00Z", null), o("x", "2026-12-03T09:00:00Z", null)] });
  assert.deepEqual([s.confirmed.map((x) => x.id), s.postponed.map((x) => x.id)], [["a", "b"], ["x", "y"]]);
  assert.equal(pickerToIso("2026-12-04T19:00"), "2026-12-04T19:00:00.000Z");
  assert.equal(pickerToIso("bad"), null);
});
