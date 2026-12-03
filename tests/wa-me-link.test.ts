import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTelLink, buildWaMeLink } from "../src/lib/whatsapp-inbox/wa-me.ts";

test("wa.me link from wa_id: digits only", () => {
  assert.equal(buildWaMeLink({ wa_id: "22241234567" }), "https://wa.me/22241234567");
  assert.equal(buildWaMeLink({ wa_id: "+222 41 23 45 67" }), "https://wa.me/22241234567");
  assert.equal(buildWaMeLink({ wa_id: " +966-50-123-4567 " }), "https://wa.me/966501234567");
});

test("no number (wa_user_id only, empty, junk) → null", () => {
  assert.equal(buildWaMeLink({ wa_id: null }), null);
  assert.equal(buildWaMeLink({ wa_id: "" }), null);
  assert.equal(buildWaMeLink({}), null);
  assert.equal(buildWaMeLink(null), null);
  assert.equal(buildWaMeLink(undefined), null);
  assert.equal(buildWaMeLink({ wa_id: "abc" }), null);
  assert.equal(buildWaMeLink({ wa_id: "+12" }), null);
});

test("tel link follows the same number", () => {
  assert.equal(buildTelLink({ wa_id: "+222 41234567" }), "tel:+22241234567");
  assert.equal(buildTelLink({ wa_id: null }), null);
});
