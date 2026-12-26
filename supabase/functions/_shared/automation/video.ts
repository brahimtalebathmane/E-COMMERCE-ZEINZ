/**
 * Section 12 of the owner brief (2026-12-03), behind usage_video_enabled:
 *   * before the order summary, the product's usage video goes first with
 *     the caption «طريقة الاستخدام» / «Mode d'emploi»; the summary always
 *     comes last: it waits for the video's "sent" status, or 10 s at most;
 *   * on request in the chat (send_product_video), the same video;
 *   * the order records usage_video_sent / usage_video_sent_at (the report
 *     compares the two groups). A chat that already got the video is not sent
 *     it again; the order is still marked.
 * Every failure here is logged and swallowed: the summary is never blocked.
 */
import type { Recipient } from "../provider/types.ts";
import { mayAutoSend, type AutomationSettings } from "./logic.ts";
import type { CustomerDeps } from "./customer.ts";
import type { UsageVideo } from "./store.ts";
import { langOf, t } from "./texts.ts";

/** The longest the summary waits for the video's "sent" status. */
export const VIDEO_WAIT_MS = 10_000;
const POLL_MS = 500;
const SENT = new Set(["sent", "delivered", "read", "failed"]);

export type VideoDeps = CustomerDeps & {
  sleep?: (ms: number) => Promise<void>;
  /** Tests shorten the wait. */
  videoWaitMs?: number;
};

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

type Sent = { ok: true; wamid: string | null } | { ok: false; reason: string };

async function sendVideo(to: Recipient, v: UsageVideo, language: string | null | undefined, purpose: string, settings: AutomationSettings, deps: VideoDeps, extraRaw: Record<string, unknown> = {}): Promise<Sent> {
  if (!mayAutoSend(settings, to.phone)) return { ok: false, reason: "test_mode" };
  if (!deps.provider.sendVideo) return { ok: false, reason: "unsupported" };
  const caption = t(langOf(language)).usageVideo;
  const r = await deps.provider.sendVideo(to, { url: v.url, mediaId: v.media_id }, caption, { externalId: `${purpose}-${v.product_id}` });
  if (!r.ok) {
    deps.log("automation: usage video not sent", { purpose, productId: v.product_id, error: r.errorMessage });
    return { ok: false, reason: r.windowClosed ? "window_closed" : "send_failed" };
  }
  try {
    await deps.recordOutbound({
      kind: "outbound",
      sender: "system",
      wa_id: to.phone,
      wa_user_id: to.userId,
      wamid: r.wamid,
      provider_message_id: r.providerMessageId,
      type: "video",
      text: caption,
      status: r.status,
      sent_at: new Date(deps.now()).toISOString(),
      raw: { purpose, automation: true, product_id: v.product_id, video_url: v.url, ...extraRaw },
    });
  } catch (e) {
    deps.log("automation: usage video sent but not recorded", { error: errorText(e) });
  }
  return { ok: true, wamid: r.wamid };
}

/** Waits until WhatsApp says the video left (sent / delivered / read / failed), at most the wait. */
export async function waitForSent(wamid: string | null, deps: VideoDeps): Promise<"sent" | "timeout" | "unknown"> {
  if (!wamid || !deps.store.messageStatus) return "unknown";
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const limit = deps.videoWaitMs ?? VIDEO_WAIT_MS;
  const start = Date.now();
  while (Date.now() - start < limit) {
    const s = await deps.store.messageStatus(wamid).catch(() => null);
    if (s && SENT.has(s)) return "sent";
    await sleep(Math.min(POLL_MS, Math.max(1, limit - (Date.now() - start))));
  }
  return "timeout";
}

/**
 * Before the order summary: the usage video of every product of the order that
 * has one and was not sent in this chat yet (main first), each followed by its
 * wait, so the summary comes last. `update` (140, after add_to_order): the
 * order was marked already; only the products whose video this chat never got.
 * The old one-video path is the fallback when automation_usage_videos_order fails. Never throws.
 */
export async function usageVideoBeforeSummary(
  orderId: string,
  to: Recipient,
  language: string | null | undefined,
  settings: AutomationSettings,
  deps: VideoDeps,
  opts: { update?: boolean } = {},
): Promise<"off" | "none" | "already" | "sent" | "timeout" | "unknown" | string> {
  if (!settings.usage_video_enabled) return "off";
  if (deps.store.usageVideosOrder) {
    let list: Array<UsageVideo & { order_sent: boolean }> | null = null;
    try {
      list = await deps.store.usageVideosOrder(orderId);
    } catch (e) {
      deps.log("automation: usage videos of the order unreadable, one video instead", { orderId, error: errorText(e) });
    }
    if (list) return usageVideosOf(orderId, list, to, language, settings, deps, opts.update === true);
  }
  if (opts.update || !deps.store.usageVideoOrder) return opts.update ? "none" : "off";
  try {
    const v = await deps.store.usageVideoOrder(orderId);
    if (!v) return "none";
    if (v.order_sent) return "already";
    if (v.already_sent) {
      await deps.store.usageVideoMark?.(orderId);
      return "already";
    }
    const s = await sendVideo(to, v, language, "usage_video", settings, deps, { order_id: orderId });
    if (!s.ok) return s.reason;
    await deps.store.usageVideoMark?.(orderId);
    return await waitForSent(s.wamid, deps);
  } catch (e) {
    deps.log("automation: usage video step failed, the summary goes anyway", { orderId, error: errorText(e) });
    return "error";
  }
}

async function usageVideosOf(
  orderId: string,
  list: Array<UsageVideo & { order_sent: boolean }>,
  to: Recipient,
  language: string | null | undefined,
  settings: AutomationSettings,
  deps: VideoDeps,
  update: boolean,
): Promise<string> {
  try {
    if (!list.length) return "none";
    // The first summary of an order already marked (a resend): nothing again, as before.
    if (!update && list[0].order_sent) return "already";
    let last: string = "already";
    let sent = false;
    for (const v of list) {
      if (v.already_sent) continue;
      const s = await sendVideo(to, v, language, "usage_video", settings, deps, { order_id: orderId });
      if (!s.ok) {
        last = s.reason;
        continue;
      }
      sent = true;
      last = await waitForSent(s.wamid, deps);
    }
    // The order-level mark (the report compares the two groups): one video sent or already in the chat.
    if (sent || list.some((v) => v.already_sent)) await deps.store.usageVideoMark?.(orderId);
    return last;
  } catch (e) {
    deps.log("automation: usage video step failed, the summary goes anyway", { orderId, error: errorText(e) });
    return "error";
  }
}

/** send_product_video: the result string goes to the model. */
export async function sendChatVideo(
  input: { conversationId: string; productId: string; to: Recipient; language: string | null | undefined },
  settings: AutomationSettings,
  deps: VideoDeps,
): Promise<{ ok: boolean; result: string }> {
  if (!deps.store.usageVideo) return { ok: false, result: "No video for this product. Send the photo instead." };
  const v = await deps.store.usageVideo(input.productId, input.conversationId).catch(() => null);
  if (!v) return { ok: false, result: "This product has no usage video. Send the photo instead (send_product_image) and remind them of the return guarantee." };
  if (v.already_sent) return { ok: true, result: "The usage video was already sent in this chat. Point the customer to it in one short line." };
  const s = await sendVideo(input.to, v, input.language, "usage_video_chat", settings, deps);
  if (!s.ok) return { ok: false, result: "The video could not be sent. Send the photo instead (send_product_image)." };
  await waitForSent(s.wamid, deps);
  return { ok: true, result: "The usage video was sent just now. Add one short line; do not describe the video." };
}
