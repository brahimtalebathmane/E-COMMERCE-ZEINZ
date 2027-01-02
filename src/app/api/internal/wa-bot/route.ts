import { NextResponse } from "next/server";
import { isServiceCaller } from "@/lib/auth/service-bearer";
import { notifyAdminsPush } from "@/lib/onesignal/post-order-notify";
import { createServiceClient, normalizeEnv } from "@/lib/supabase/service";
import { getPublicSiteUrl } from "@/lib/site-url";
import { addBotOrderItem, createBotOrder, editBotOrder, parseBotAddItemInput, parseBotOrderInput } from "@/lib/whatsapp/bot-orders";
import { applyAutomationOrderAction, sendAutomationAlert, setOrderPrice } from "@/lib/automation/orders";
import { conversationWaId, handoffKind, notifyAllowed, notifyLink, wantsWaMe } from "@/lib/automation/notify";

/**
 * POST /api/internal/wa-bot — what the wa-bot Edge Function asks the app to do:
 *   ping                                   → { ok: true }
 *   create_order { conversationId, items: [{ productId, quantity }] (or the older productId + quantity),
 *                  customerName, area, address, phone }   → one order, every product a line (140)
 *   add_item { orderId, conversationId, productId, quantity, requestKey }
 *                                          → order_add_item on the chat's open order (140)
 *   lead_submitted { conversationId }      → sends nothing (since migration 139 LeadSubmitted
 *                                          goes out on confirmation only); kept so an older
 *                                          wa-bot build still gets an answer
 *   notify_handoff { conversationId, customerName, reason, kind? } → push to admins
 *                                          (kind "notice": the bot keeps the chat)
 * Auth: Bearer <service key> — ours (constant-time compare) or one Supabase
 * accepts as service role (the Edge runtime has its own key).
 */
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  const authorized = await isServiceCaller(
    request.headers.get("authorization"),
    normalizeEnv(process.env.SUPABASE_SERVICE_ROLE_KEY),
    normalizeEnv(process.env.NEXT_PUBLIC_SUPABASE_URL),
  );
  if (!authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }

  try {
    switch (body.action) {
      case "ping":
        return NextResponse.json({ ok: true });

      case "create_order": {
        const input = parseBotOrderInput(body);
        if (typeof input === "string") return NextResponse.json({ ok: false, error: input }, { status: 400 });
        const result = await createBotOrder(createServiceClient(), input);
        return NextResponse.json(result, { status: result.ok ? 200 : 422 });
      }

      case "add_item": {
        const input = parseBotAddItemInput(body);
        if (typeof input === "string") return NextResponse.json({ ok: false, error: input }, { status: 400 });
        const result = await addBotOrderItem(createServiceClient(), input);
        return NextResponse.json(result, { status: result.ok ? 200 : 422 });
      }

      // 160: «تعديل الطلب»: the bot changes the place / the main quantity itself (status unchanged).
      case "edit_order": {
        const orderId = typeof body.orderId === "string" ? body.orderId : "";
        const conversationId = typeof body.conversationId === "string" ? body.conversationId : "";
        if (!UUID.test(orderId) || !UUID.test(conversationId)) return NextResponse.json({ ok: false, error: "orderId and conversationId required" }, { status: 400 });
        const quantity = body.quantity === undefined || body.quantity === null ? null : Number(body.quantity);
        const area = typeof body.area === "string" ? body.area : null;
        const address = typeof body.address === "string" ? body.address : null;
        const result = await editBotOrder(createServiceClient(), { orderId, conversationId, quantity, area, address });
        return NextResponse.json(result, { status: result.ok ? 200 : 422 });
      }

      case "lead_submitted": {
        const id = typeof body.conversationId === "string" ? body.conversationId : "";
        if (!UUID.test(id)) return NextResponse.json({ error: "conversationId required" }, { status: 400 });
        return NextResponse.json({ ok: true, state: "skipped", reason: "sent_on_confirmation" });
      }

      case "notify_handoff": {
        const id = typeof body.conversationId === "string" ? body.conversationId : "";
        if (!UUID.test(id)) return NextResponse.json({ error: "conversationId required" }, { status: 400 });
        const name = typeof body.customerName === "string" && body.customerName.trim() ? body.customerName.trim().slice(0, 60) : "عميل";
        const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 160) : "";
        // "notice": the team should know (cancellation, other number…) while the bot keeps the chat.
        const notice = body.kind === "notice";
        const kind = handoffKind(body.kind);
        if (!(await notifyAllowed(kind))) return NextResponse.json({ ok: true, sent: false, skipped: "notify_kind_off" });
        const siteUrl = getPublicSiteUrl();
        // Voice note / needs a person: the push opens the chat straight in the team's WhatsApp app.
        const waId = wantsWaMe(kind) ? await conversationWaId(id) : null;
        const link = waId ? notifyLink(siteUrl, { kind, conversationId: id, waId }) : null;
        const waMe = link?.startsWith("https://wa.me/") ? link : null;
        const result = await notifyAdminsPush({
          headings: kind === "voice"
            ? { en: "WhatsApp: a voice note", ar: "واتساب: رسالة صوتية تحتاج من يسمعها" }
            : notice
            ? { en: "WhatsApp: a note from the bot", ar: "واتساب: تنبيه من البوت" }
            : { en: "WhatsApp: a customer needs a person", ar: "واتساب: عميل يحتاج موظفاً" },
          contents: notice
            ? { en: `${name}: ${reason || "see the conversation"}`, ar: `${name}: ${reason || "راجع المحادثة"}` }
            : { en: `${name}: ${reason || "handed off by the bot"}`, ar: `${name}: ${reason || "حوّله البوت إلى موظف"}` },
          data: { wa_conversation_id: id },
          url: waMe ?? (siteUrl ? `${siteUrl}/admin/whatsapp/${id}` : undefined),
          logContext: `wa-handoff:${id}`,
        });
        return NextResponse.json({ ok: true, sent: result.sent });
      }

      // Automation track 1: the same status path as the admin panel.
      case "order_action": {
        const orderId = typeof body.orderId === "string" ? body.orderId : "";
        const action = body.order_action;
        if (!UUID.test(orderId)) return NextResponse.json({ error: "orderId required" }, { status: 400 });
        if (action !== "confirm" && action !== "ship" && action !== "cancel") {
          return NextResponse.json({ error: "order_action must be confirm, ship or cancel" }, { status: 400 });
        }
        const agentId = typeof body.agentId === "string" && UUID.test(body.agentId) ? body.agentId : null;
        const cancelReason = typeof body.cancelReason === "string" ? body.cancelReason.slice(0, 60) : null;
        // 160: who asked for the cancel, its note, and the automatic cancellation (re-checked before it runs).
        const cancelSource =
          body.cancelSource === "customer" || body.cancelSource === "agent" || body.cancelSource === "auto" ? body.cancelSource : null;
        const cancelNote = typeof body.cancelNote === "string" ? body.cancelNote.slice(0, 300) : null;
        const autoCancel = body.autoCancel === true;
        const result = await applyAutomationOrderAction(createServiceClient(), {
          action,
          orderId,
          agentId,
          cancelReason,
          cancelSource: autoCancel ? "auto" : cancelSource,
          cancelNote,
          autoCancel,
        });
        return NextResponse.json(result, { status: result.ok ? 200 : 409 });
      }

      case "set_price": {
        const orderId = typeof body.orderId === "string" ? body.orderId : "";
        if (!UUID.test(orderId)) return NextResponse.json({ error: "orderId required" }, { status: 400 });
        const total = Number(body.total);
        const agentId = typeof body.agentId === "string" && UUID.test(body.agentId) ? body.agentId : null;
        const source = body.source === "agent" ? "agent" : "bot";
        const result = await setOrderPrice(createServiceClient(), { orderId, total, agentId, source });
        return NextResponse.json(result, { status: result.ok ? 200 : 422 });
      }

      case "automation_alert": {
        const title = typeof body.title === "string" ? body.title.trim().slice(0, 60) : "";
        const text = typeof body.body === "string" ? body.body.trim().slice(0, 200) : "";
        if (!title || !text) return NextResponse.json({ error: "title and body required" }, { status: 400 });
        const orderId = typeof body.orderId === "string" && UUID.test(body.orderId) ? body.orderId : null;
        const conversationId = typeof body.conversationId === "string" && UUID.test(body.conversationId) ? body.conversationId : null;
        const kind = typeof body.kind === "string" && /^[a-z_]{1,40}$/.test(body.kind) ? body.kind : null;
        const result = await sendAutomationAlert({ title, body: text, orderId, conversationId, kind });
        return NextResponse.json({ ok: true, sent: result.sent });
      }

      default:
        return NextResponse.json({ error: "unknown action" }, { status: 400 });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[api/internal/wa-bot]", body.action, message);
    return NextResponse.json({ ok: false, error: "internal error" }, { status: 500 });
  }
}
