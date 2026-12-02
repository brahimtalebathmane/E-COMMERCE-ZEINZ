import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTOMATION_OFF,
  agentMayAct,
  agentStartWord,
  agentStopWord,
  areaListBody,
  confirmQuestionBody,
  customerRoute,
  encodePayload,
  endsWithConfirmQuestion,
  fitsButtons,
  fitsRows,
  interiorPlaces,
  interiorWilaya,
  mayAutoSend,
  negotiate,
  parseAgentDate,
  parseAmount,
  parsePayload,
  phoneKey,
  planConfirm,
  postponeAt,
  postponeOptions,
  readSettings,
  upsellButtonsBody,
  CANCEL_REASONS,
  CONFIRM_BUTTONS,
  NOUAKCHOTT_DISTRICTS,
  OUTSIDE_NOUAKCHOTT,
  SAY_BUTTONS,
  STATUS_ROWS,
  UPSELL_BUTTONS,
  type Payload,
} from "../supabase/functions/_shared/automation/logic.ts";
import { routeMessage, agentPhoneSet } from "../supabase/functions/_shared/automation/route.ts";

const ORDER = "11111111-2222-4333-8444-555555555555";
const EVENT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
// 2026-12-02 10:30 Nouakchott (= UTC).
const NOW = Date.UTC(2026, 11, 2, 10, 30);

test("settings: unreadable = everything off, test mode on", () => {
  assert.deepEqual(readSettings(null), AUTOMATION_OFF);
  const s = readSettings({ confirm_buttons_enabled: true, test_mode: false, interior_station_fee: "100.00", whitelist_numbers: ["22236000001", 5] });
  assert.equal(s.confirm_buttons_enabled, true);
  assert.equal(s.test_mode, false);
  assert.equal(s.interior_station_fee, 100);
  assert.deepEqual(s.whitelist_numbers, ["22236000001"]);
  assert.equal(s.agents_dispatch_enabled, false);
});

test("test mode: only whitelisted numbers; live only when test mode AND bot whitelist mode are off", () => {
  const base = { ...AUTOMATION_OFF, whitelist_numbers: ["36000001", "+222 36 00 00 02"] };
  assert.equal(mayAutoSend(base, "22236000001"), true);
  assert.equal(mayAutoSend(base, "22236000002"), true);
  assert.equal(mayAutoSend(base, "22236000003"), false);
  assert.equal(mayAutoSend({ ...base, test_mode: false }, "22236000003"), false, "bot still in whitelist mode");
  assert.equal(mayAutoSend({ ...base, test_mode: false, whitelist_mode: false }, "22236000003"), true);
  assert.equal(mayAutoSend(base, null), false);
  assert.equal(phoneKey("٣٦١٢٣٤٥٦"), "22236123456");
  assert.equal(phoneKey("0022236123456"), "22236123456");
});

test("payloads: every kind round-trips; foreign or broken ids are refused", () => {
  const all: Payload[] = [
    { kind: "confirm", orderId: ORDER, choice: "ok" },
    { kind: "confirm", orderId: ORDER, choice: "edit" },
    { kind: "upsell", eventId: EVENT, accept: true },
    { kind: "upsell", eventId: EVENT, accept: false },
    { kind: "say", what: "yes" },
    { kind: "say", what: "question" },
    { kind: "area", index: 1 },
    { kind: "area", index: 9 },
    { kind: "area_out" },
    { kind: "agent_on" },
    { kind: "agent_off" },
    { kind: "agent", orderId: ORDER, action: "acc" },
    { kind: "agent", orderId: ORDER, action: "dl" },
    { kind: "agent_postpone", orderId: ORDER, option: 3 },
    { kind: "agent_postpone", orderId: ORDER, option: "other" },
    { kind: "agent_date", orderId: ORDER, at: NOW },
    { kind: "agent_amount", orderId: ORDER, amount: 1300 },
    { kind: "agent_cancel", orderId: ORDER, reason: "price" },
  ];
  for (const p of all) {
    const id = encodePayload(p);
    assert.ok(id.length <= 200, id);
    assert.deepEqual(parsePayload(id), p, id);
  }
  for (const bad of ["ZEINZ_STOP_PROMO", "za:c:not-a-uuid:ok", `za:c:${ORDER}:maybe`, "za:area:10", "za:area:0", `za:ag:${ORDER}:pp:5`, `za:ag:${ORDER}:amt:0`, `za:ag:${ORDER}:cxr:nope`, "", null]) {
    assert.equal(parsePayload(bad), null, String(bad));
  }
});

test("routing: agents never reach the sales bot; buttons go to the handler; districts and yes/question run the bot", () => {
  const agents = agentPhoneSet({ phones: ["36000009", "bad"] });
  assert.deepEqual([...agents], ["22236000009"]);
  assert.equal(routeMessage({ waId: "22236000009", buttonPayload: null }, agents), "agent");
  assert.equal(routeMessage({ waId: "22236000009", buttonPayload: encodePayload({ kind: "confirm", orderId: ORDER, choice: "ok" }) }, agents), "agent");
  assert.equal(routeMessage({ waId: "22236000001", buttonPayload: encodePayload({ kind: "confirm", orderId: ORDER, choice: "ok" }) }, agents), "button");
  assert.equal(routeMessage({ waId: "22236000001", buttonPayload: encodePayload({ kind: "area_out" }) }, agents), "button");
  assert.equal(routeMessage({ waId: "22236000001", buttonPayload: encodePayload({ kind: "area", index: 2 }) }, agents), "run");
  assert.equal(routeMessage({ waId: "22236000001", buttonPayload: encodePayload({ kind: "say", what: "yes" }) }, agents), "run");
  assert.equal(routeMessage({ waId: "22236000001", buttonPayload: "ZEINZ_STOP_PROMO" }, agents), "run");
  assert.equal(routeMessage({ waId: "22236000001", buttonPayload: null }, new Set()), "run");
  assert.equal(customerRoute(encodePayload({ kind: "agent", orderId: ORDER, action: "acc" })), null, "an agent button from a customer number does nothing special");
});

test("negotiation: the owner's table, never below the last price, station fee on every number", () => {
  const base = { price: 1500, lastPrice: 1300, fee: 0, offered: null as number | null, objections: 0, lastPriceSaid: false };
  // gap = 200 → zone [1100, 1300)
  assert.deepEqual(negotiate({ ...base, offered: 1500 }), { action: "accept", agreed_price: 1500, total_shown: 1500 });
  assert.deepEqual(negotiate({ ...base, offered: 1400 }), { action: "accept", agreed_price: 1400, total_shown: 1400 });
  assert.deepEqual(negotiate({ ...base, offered: 1300 }), { action: "accept", agreed_price: 1300, total_shown: 1300 });
  assert.deepEqual(negotiate({ ...base, offered: 1200 }), { action: "say_last_price", last_price: 1300 });
  assert.deepEqual(negotiate({ ...base, offered: 1100 }), { action: "say_last_price", last_price: 1300 });
  assert.deepEqual(negotiate({ ...base, offered: 1200, lastPriceSaid: true }), { action: "hold_price", price: 1300 }, "only once");
  assert.deepEqual(negotiate({ ...base, offered: 1099 }), { action: "hold_price", price: 1500 });
  assert.deepEqual(negotiate({ ...base, offered: 500 }), { action: "hold_price", price: 1500 });
  assert.deepEqual(negotiate(base), { action: "persuade" }, "first objection without a number");
  assert.deepEqual(negotiate({ ...base, objections: 1 }), { action: "offer_last_price", last_price: 1300 });
  // interior: +100 on every number; agreed price stays per unit without the fee
  const interior = { ...base, fee: 100 };
  assert.deepEqual(negotiate({ ...interior, offered: 1400 }), { action: "accept", agreed_price: 1300, total_shown: 1400 });
  assert.deepEqual(negotiate({ ...interior, offered: 1350 }), { action: "say_last_price", last_price: 1400 });
  assert.deepEqual(negotiate({ ...interior, offered: 1150 }), { action: "hold_price", price: 1600 });
  assert.deepEqual(negotiate({ ...interior, objections: 2 }), { action: "offer_last_price", last_price: 1400 });
  // no last price (or not lower) = no negotiation
  assert.deepEqual(negotiate({ ...base, lastPrice: null, offered: 1000 }), { action: "no_negotiation", reply_price: 1500 });
  assert.deepEqual(negotiate({ ...base, lastPrice: 1500, offered: 1000 }), { action: "no_negotiation", reply_price: 1500 });
  // property: an accepted price is never below the last price
  for (let offer = 0; offer <= 2000; offer += 7) {
    const d = negotiate({ ...base, offered: offer });
    if (d.action === "accept") assert.ok(d.agreed_price >= 1300, `offer ${offer}`);
  }
});

test("agent amount: Arabic or Latin digits, with or without أوقية, separators; ambiguous refused", () => {
  assert.equal(parseAmount("1300"), 1300);
  assert.equal(parseAmount("١٣٠٠"), 1300);
  assert.equal(parseAmount("١٣٠٠ أوقية"), 1300);
  assert.equal(parseAmount("1,490"), 1490);
  assert.equal(parseAmount("1 490 MRU"), 1490);
  assert.equal(parseAmount("المبلغ 1200 اوقية"), 1200);
  assert.equal(parseAmount("12.5"), 12.5);
  assert.equal(parseAmount("مبلغ"), null);
  assert.equal(parseAmount("1200 او 1300"), null);
  assert.equal(parseAmount("0"), null);
  assert.equal(parseAmount(""), null);
});

test("agent date: keywords, dd/mm, time only; future and within 60 days only", () => {
  const at = (d: number, h: number, m = 0, month = 11) => Date.UTC(2026, month, d, h, m);
  assert.equal(parseAgentDate("غداً 10", NOW), at(3, 10));
  assert.equal(parseAgentDate("غدا 18:30", NOW), at(3, 18, 30));
  assert.equal(parseAgentDate("بعد غد", NOW), at(4, 9));
  assert.equal(parseAgentDate("اليوم 20:00", NOW), at(2, 20));
  assert.equal(parseAgentDate("15/12 14:30", NOW), at(15, 14, 30));
  assert.equal(parseAgentDate("١٥/١٢ ١٤:٣٠", NOW), at(15, 14, 30));
  assert.equal(parseAgentDate("15-12-2026", NOW), at(15, 9));
  assert.equal(parseAgentDate("9", NOW), at(3, 9), "09:00 already passed today → tomorrow");
  assert.equal(parseAgentDate("15:00", NOW), at(2, 15));
  assert.equal(parseAgentDate("اليوم 8", NOW), null, "past");
  assert.equal(parseAgentDate("31/02 10:00", NOW), null);
  assert.equal(parseAgentDate("بعد شهرين", NOW), null);
  assert.equal(parseAgentDate("ما ادري", NOW), null);
  assert.equal(parseAgentDate("10/03 10:00", NOW), null, "more than 60 days ahead");
});

test("postponement options: 18:00 today only before 18:00; times fixed", () => {
  assert.deepEqual(postponeOptions(NOW).map((o) => o.option), [1, 2, 3, 4]);
  assert.equal(postponeAt(1, NOW), Date.UTC(2026, 11, 2, 18));
  assert.equal(postponeAt(4, NOW), Date.UTC(2026, 11, 4, 9));
  const evening = Date.UTC(2026, 11, 2, 19);
  assert.deepEqual(postponeOptions(evening).map((o) => o.option), [2, 3, 4]);
  assert.equal(postponeAt(1, evening), null, "a stale 'today evening' tap");
  assert.ok(fitsRows([...postponeOptions(NOW).map((o) => o.title), "تاريخ آخر"]));
});

test("interior detection: wilayas and towns from the shop rule; Nouakchott and unknown names are not interior", () => {
  const rule = {
    title: "أسماء المقاطعات والولايات",
    content: "أ) نواكشوط: ...\n- تفرغ زينة: تفرغ\n \nب) الداخل: الولايات\n- لعصابة: كيفة، باركيول\n- داخلت نواذيبو: نواذيبو، الشامي\n- افهمها بالحروف اللاتينية أيضاً، مثل: Nouadhibou، Rosso",
  };
  const places = interiorPlaces([rule]);
  assert.equal(interiorWilaya("كيفة", places), "لعصابة");
  assert.equal(interiorWilaya("كيفه", places), "لعصابة", "ta marbuta");
  assert.equal(interiorWilaya("أنا في نواذيبو قرب السوق", places), "داخلت نواذيبو");
  assert.equal(interiorWilaya("Rosso", places), "الترارزة", "built-in list");
  assert.equal(interiorWilaya("تفرغ زينة", places), null);
  assert.equal(interiorWilaya("عرفات", places), null);
  assert.equal(interiorWilaya("سيزيم", places), null, "unknown = Nouakchott (shop rule)");
  assert.equal(interiorWilaya("نواكشوط", places), null);
  assert.equal(interiorWilaya("", places), null);
});

test("confirmation reminders: 5 min, 30 min, then the call list; nothing for a confirmed order", () => {
  const s = { confirm_reminders_enabled: true, confirm_reminder_1_minutes: 5, confirm_reminder_2_minutes: 30, confirm_call_list_minutes: 60 };
  const sent = new Date(NOW).toISOString();
  const o = (state: string, status = "pending") => ({ status, confirm_state: state, confirm_sent_at: sent });
  const min = 60_000;
  assert.equal(planConfirm(o("awaiting"), s, NOW + 4 * min), null);
  assert.equal(planConfirm(o("awaiting"), s, NOW + 5 * min), "remind_1");
  assert.equal(planConfirm(o("awaiting"), s, NOW + 31 * min), "remind_2", "a missed tick skips to the second reminder");
  assert.equal(planConfirm(o("reminded_1"), s, NOW + 29 * min), null);
  assert.equal(planConfirm(o("reminded_1"), s, NOW + 30 * min), "remind_2");
  assert.equal(planConfirm(o("reminded_2"), s, NOW + 59 * min), null);
  assert.equal(planConfirm(o("reminded_2"), s, NOW + 60 * min), "call_list");
  assert.equal(planConfirm(o("awaiting", "confirmed"), s, NOW + 60 * min), null);
  assert.equal(planConfirm(o("awaiting"), { ...s, confirm_reminders_enabled: false }, NOW + 10 * min), null);
  assert.equal(planConfirm(o("awaiting"), { ...s, confirm_reminders_enabled: false }, NOW + 60 * min), "call_list");
});

test("texts: confirm question, district list, upsell; WhatsApp limits respected", () => {
  assert.equal(endsWithConfirmQuestion("شكراً\n*هل نؤكد طلبك؟*"), true);
  assert.equal(endsWithConfirmQuestion("On confirme votre commande ?"), true);
  assert.equal(endsWithConfirmQuestion("هل نؤكد طلبك؟ اكتب نعم"), false);
  assert.equal(areaListBody("ما زال بإمكانك طلب *x*\n*لتأكيد طلبك، أرسل اسم مقاطعتك*"), "ما زال بإمكانك طلب *x*\n*لتأكيد طلبك، اختر مقاطعتك من القائمة* 👇");
  assert.equal(areaListBody("Bonjour"), null);
  assert.equal(confirmQuestionBody('*هل نؤكد طلبك؟*\nاكتب "نعم" فقط'), "*هل نؤكد طلبك؟*");
  assert.equal(confirmQuestionBody('تذكير أخير: *هل نؤكد طلبك؟*\nاكتب "نعم" فقط'), "تذكير أخير: *هل نؤكد طلبك؟*");
  assert.equal(upsellButtonsBody('عرض\n*هل نضيفه إلى طلبك؟* اكتب "نعم"'), "عرض\n*هل نضيفه إلى طلبك؟*");
  assert.ok(fitsButtons(Object.values(CONFIRM_BUTTONS)));
  assert.ok(fitsButtons(Object.values(SAY_BUTTONS)));
  assert.ok(fitsButtons(Object.values(UPSELL_BUTTONS)));
  assert.ok(fitsButtons(["أقبل الطلب", "أرفض"]));
  assert.ok(fitsButtons(["المبلغ صحيح", "مبلغ مختلف"]));
  assert.ok(fitsRows([...NOUAKCHOTT_DISTRICTS, OUTSIDE_NOUAKCHOTT]));
  assert.equal(NOUAKCHOTT_DISTRICTS.length + 1, 10);
  assert.ok(fitsRows(STATUS_ROWS.map((r) => r.title)));
  assert.ok(fitsRows(CANCEL_REASONS.map((r) => r.title)));
  assert.equal(fitsButtons(["1", "2", "3", "4"]), false);
  assert.equal(fitsButtons(["هذا عنوان أطول من عشرين حرفاً"]), false);
});

test("agents: start / stop words; actions only from an open delivery state", () => {
  assert.equal(agentStartWord("بدء"), true);
  assert.equal(agentStartWord("Start"), true);
  assert.equal(agentStartWord("بدء العمل"), true);
  assert.equal(agentStartWord("السلام"), false);
  assert.equal(agentStopWord("إنهاء"), true);
  assert.equal(agentStopWord("إنهاء العمل"), true);
  assert.equal(agentStopWord("stop"), true);
  assert.equal(agentStopWord("بدء"), false);
  assert.equal(agentMayAct("dl", "accepted"), true);
  assert.equal(agentMayAct("dl", "postponed"), true);
  assert.equal(agentMayAct("dl", "delivered"), false, "a repeated tap after delivery");
  assert.equal(agentMayAct("cx", "cancelled"), false);
  assert.equal(agentMayAct("na", "offered"), false);
  assert.equal(agentMayAct("pp", null), false);
});
