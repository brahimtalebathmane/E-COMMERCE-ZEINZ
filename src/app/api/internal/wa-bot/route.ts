import { NextResponse } from "next/server";
import { isServiceCaller } from "@/lib/auth/service-bearer";
import { sendLeadSubmittedForConversationSafely } from "@/lib/meta/lead-submitted";
import { notifyAdminsPush } from "@/lib/onesignal/post-order-notify";
import { createServiceClient, normalizeEnv } from "@/lib/supabase/service";
import { getPublicSiteUrl } from "@/lib/site-url";
import { createBotOrder, parseBotOrderInput } from "@/lib/whatsapp/bot-orders";

/**
 * POST /api/internal/wa-bot — what the wa-bot Edge Function asks the app to do:
 *   ping                                   → { ok: true }
 *   create_order { conversationId, productId, quantity, customerName, area, address, phone }
 *   lead_submitted { conversationId }      → Meta LeadSubmitted once per ad click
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

      case "lead_submitted": {
        const id = typeof body.conversationId === "string" ? body.conversationId : "";
        if (!UUID.test(id)) return NextResponse.json({ error: "conversationId required" }, { status: 400 });
        const result = await sendLeadSubmittedForConversationSafely(createServiceClient(), id);
        return NextResponse.json({ ok: true, state: result.state, reason: "reason" in result ? result.reason : null });
      }

      case "notify_handoff": {
        const id = typeof body.conversationId === "string" ? body.conversationId : "";
        if (!UUID.test(id)) return NextResponse.json({ error: "conversationId required" }, { status: 400 });
        const name = typeof body.customerName === "string" && body.customerName.trim() ? body.customerName.trim().slice(0, 60) : "عميل";
        const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 160) : "";
        // "notice": the team should know (cancellation, other number…) while the bot keeps the chat.
        const notice = body.kind === "notice";
        const siteUrl = getPublicSiteUrl();
        const result = await notifyAdminsPush({
          headings: notice
            ? { en: "WhatsApp: a note from the bot", ar: "واتساب: تنبيه من البوت" }
            : { en: "WhatsApp: a customer needs a person", ar: "واتساب: عميل يحتاج موظفاً" },
          contents: notice
            ? { en: `${name}: ${reason || "see the conversation"}`, ar: `${name}: ${reason || "راجع المحادثة"}` }
            : { en: `${name}: ${reason || "handed off by the bot"}`, ar: `${name}: ${reason || "حوّله البوت إلى موظف"}` },
          data: { wa_conversation_id: id },
          url: siteUrl ? `${siteUrl}/admin/whatsapp/${id}` : undefined,
          logContext: `wa-handoff:${id}`,
        });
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
