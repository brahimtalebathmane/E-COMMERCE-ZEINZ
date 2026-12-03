/**
 * Brief 2026-12-03, section 12: the usage video — the 16 MB / MP4 check on
 * upload, the storage paths saved, the YCloud video message (link or media id).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkUsageVideoFile, isUsageVideoPath, usageVideoPath, USAGE_VIDEO_MAX_BYTES } from "../src/lib/automation/usage-video.ts";
import { createYCloudProvider } from "../supabase/functions/_shared/provider/ycloud.ts";
import { automationNotes } from "../supabase/functions/_shared/bot/engine.ts";
import { AUTOMATION_OFF, readSettings, switchRulePatches } from "../supabase/functions/_shared/automation/logic.ts";

const P = "3f2c1a9e-1111-4222-8333-444455556666";

test("upload check: MP4 / 3GP up to 16 MB; over the limit or another type is refused", () => {
  assert.equal(checkUsageVideoFile({ size: 15 * 1024 * 1024, type: "video/mp4" }), null);
  assert.equal(checkUsageVideoFile({ size: USAGE_VIDEO_MAX_BYTES, type: "video/3gpp" }), null);
  assert.match(String(checkUsageVideoFile({ size: USAGE_VIDEO_MAX_BYTES + 1, type: "video/mp4" })), /16 ميغابايت/);
  assert.match(String(checkUsageVideoFile({ size: 1000, type: "video/quicktime" })), /MP4/);
  assert.match(String(checkUsageVideoFile({ size: 0, type: "video/mp4" })), /فارغ/);
});

test("storage paths: only this product's usage-videos folder is accepted", () => {
  const p = usageVideoPath(P, "video/mp4", 1700000000000);
  assert.equal(p, `usage-videos/${P}/1700000000000.mp4`);
  assert.equal(isUsageVideoPath(P, p), true);
  assert.equal(isUsageVideoPath(P, `usage-videos/${P}/../x.mp4`), false);
  assert.equal(isUsageVideoPath(P, `testimonials/${P}/1.mp4`), false);
  assert.equal(isUsageVideoPath("other", p), false);
});

test("YCloud video: by link with the caption, or by media id when one is stored", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const fake = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: `y${bodies.length}`, wamid: `wamid.${bodies.length}`, status: "accepted" }), { status: 200 });
  }) as typeof fetch;
  const p = createYCloudProvider({ apiKey: "k", webhookSecret: "s", fromPhone: "+22233713957", fetch: fake });
  const a = await p.sendVideo!({ phone: "22236000001", userId: null }, { url: "https://cdn/x.mp4" }, "طريقة الاستخدام");
  const b = await p.sendVideo!({ phone: "22236000001", userId: null }, { url: "https://cdn/x.mp4", mediaId: "m-1" }, "Mode d'emploi");
  assert.ok(a.ok && b.ok);
  assert.deepEqual([bodies[0].type, bodies[0].video], ["video", { link: "https://cdn/x.mp4", caption: "طريقة الاستخدام" }]);
  assert.deepEqual(bodies[1].video, { id: "m-1", caption: "Mode d'emploi" });
});

test("switch: off by default; its rule patches apply only while on; the model note", () => {
  const patches = { usage_video_enabled: [{ find: "a", replace: "b" }] };
  const off = readSettings({ switch_rule_patches: patches });
  const on = readSettings({ switch_rule_patches: patches, usage_video_enabled: true });
  assert.equal(AUTOMATION_OFF.usage_video_enabled, false);
  assert.deepEqual([switchRulePatches(off), switchRulePatches(on)], [[], [{ find: "a", replace: "b" }]]);
  assert.ok(automationNotes(on, true, false, false, true).some((n) => n.includes("send_product_video")));
  assert.ok(!automationNotes(on, true, false, false, false).some((n) => n.includes("send_product_video")));
});
