import { NextResponse } from "next/server";
import { requirePermissionApi } from "@/lib/auth/api-access";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { getWhatsAppNumberStatus } from "@/lib/whatsapp/wa-send-client";

/**
 * The official WhatsApp number's standing, for the marketing page badge:
 * connected or not, quality rating and messaging tier (how many customers a
 * campaign may reach per 24 h). Read through the wa-send Edge Function, which
 * holds the provider key. Replaces the Railway/Baileys /status check.
 */
export async function GET() {
  const admin = await requirePermissionApi(PERMISSIONS.marketing_messages);
  if (!admin.ok) {
    return admin.response;
  }

  try {
    const number = await getWhatsAppNumberStatus();
    if (!number) {
      return NextResponse.json({ connected: false, error: "Business number not found on the WhatsApp account." });
    }
    return NextResponse.json({
      connected: number.status === "CONNECTED",
      status: number.status,
      qualityRating: number.qualityRating,
      messagingLimit: number.messagingLimit,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ connected: false, error: msg });
  }
}
