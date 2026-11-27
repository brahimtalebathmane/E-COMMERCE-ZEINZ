import { test } from "node:test";
import assert from "node:assert/strict";

import {
  adSummary,
  conversationActionPatch,
  formatWaPhone,
  matchesInboxFilter,
  modeState,
  newlyNeedingAttention,
  serviceWindow,
  sortConversations,
  type WaConversationRow,
} from "../src/lib/whatsapp-inbox/view.ts";

const NOW = Date.parse("2026-11-26T20:00:00Z");

function conv(over: Partial<WaConversationRow> = {}): WaConversationRow {
  return {
    id: "c1",
    wa_id: "22236000000",
    wa_user_id: null,
    customer_name: "Aicha",
    mode: "bot",
    human_until: null,
    ctwa_clid: null,
    ad_source: null,
    ad_referral_at: null,
    last_customer_message_at: null,
    last_message_at: "2026-11-26T19:00:00Z",
    last_message_preview: null,
    last_message_direction: null,
    last_message_sender: null,
    needs_attention: false,
    attention_reason: null,
    attention_at: null,
    opted_out: false,
    created_at: "2026-11-26T19:00:00Z",
    ...over,
  };
}

test("mode: bot, staff until a time, stopped with no end, expired takeover reads as bot", () => {
  assert.deepEqual(modeState(conv(), NOW), { kind: "bot" });
  assert.deepEqual(modeState(conv({ mode: "human", human_until: "2026-11-27T08:00:00Z" }), NOW), {
    kind: "human_until",
    until: "2026-11-27T08:00:00Z",
  });
  assert.deepEqual(modeState(conv({ mode: "human", human_until: null }), NOW), { kind: "human_stopped" });
  assert.deepEqual(modeState(conv({ mode: "human", human_until: "2026-11-26T19:59:00Z" }), NOW), { kind: "bot" });
});

test("24h window opens only with a customer message and closes 24h later", () => {
  assert.deepEqual(serviceWindow(conv(), NOW), { open: false, never: true });
  assert.deepEqual(serviceWindow(conv({ last_customer_message_at: "2026-11-26T08:00:00Z" }), NOW), {
    open: true,
    until: "2026-11-27T08:00:00.000Z",
  });
  assert.deepEqual(serviceWindow(conv({ last_customer_message_at: "2026-11-25T19:59:00Z" }), NOW), { open: false, never: false });
});

test("phone formatting", () => {
  assert.equal(formatWaPhone("22233713957"), "+222 33 71 39 57");
  assert.equal(formatWaPhone("33612345678"), "+33612345678");
  assert.equal(formatWaPhone(null), null);
});

test("filters and search", () => {
  const human = conv({ id: "h", mode: "human", human_until: null, customer_name: "Sidi", wa_id: "22244000000" });
  const alert = conv({ id: "a", needs_attention: true });
  assert.equal(matchesInboxFilter(alert, "attention", "", NOW), true);
  assert.equal(matchesInboxFilter(conv(), "attention", "", NOW), false);
  assert.equal(matchesInboxFilter(human, "human", "", NOW), true);
  assert.equal(matchesInboxFilter(human, "bot", "", NOW), false);
  assert.equal(matchesInboxFilter(human, "all", "sid", NOW), true);
  assert.equal(matchesInboxFilter(human, "all", "44 00", NOW), true);
  assert.equal(matchesInboxFilter(human, "all", "aicha", NOW), false);
});

test("chats needing attention come first, newest alert first, then by last message", () => {
  const rows = sortConversations([
    conv({ id: "old", last_message_at: "2026-11-26T10:00:00Z" }),
    conv({ id: "alert1", needs_attention: true, attention_at: "2026-11-26T18:00:00Z" }),
    conv({ id: "new", last_message_at: "2026-11-26T19:30:00Z" }),
    conv({ id: "alert2", needs_attention: true, attention_at: "2026-11-26T19:00:00Z" }),
  ]);
  assert.deepEqual(rows.map((r) => r.id), ["alert2", "alert1", "new", "old"]);
});

test("the bell rings only when needs_attention turns on", () => {
  assert.equal(newlyNeedingAttention(undefined, conv({ needs_attention: true })), true);
  assert.equal(newlyNeedingAttention(conv({ needs_attention: false }), conv({ needs_attention: true })), true);
  assert.equal(newlyNeedingAttention(conv({ needs_attention: true }), conv({ needs_attention: true })), false);
  assert.equal(newlyNeedingAttention(conv(), conv()), false);
});

test("the three buttons write exactly the brief's columns", () => {
  assert.deepEqual(conversationActionPatch("return_to_bot"), {
    mode: "bot", human_until: null, needs_attention: false, attention_reason: null, attention_at: null,
  });
  assert.deepEqual(conversationActionPatch("stop_bot"), { mode: "human", human_until: null });
  assert.deepEqual(conversationActionPatch("mark_handled"), { needs_attention: false, attention_reason: null, attention_at: null });
});

test("ad summary", () => {
  assert.equal(adSummary(null), null);
  assert.deepEqual(adSummary({ headline: " Montre ", source_id: "120", source_url: "" }), {
    headline: "Montre", sourceId: "120", sourceUrl: null,
  });
});
