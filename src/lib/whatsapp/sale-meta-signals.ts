import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Browser cookies (fbp/fbc) stay useful for Meta's full 90-day window. */
export const META_COOKIE_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Meta signals for a sale recorded against a chosen WhatsApp conversation.
 *
 * The click id is read straight off the picked conversation — no phone lookup,
 * no window guessing. That removes the failure mode of the previous design,
 * which searched `whatsapp_ad_clicks` by phone over 90 days and could attach a
 * click far outside Meta's 7-day attribution window, or one belonging to a
 * different campaign entirely.
 *
 * `fbp`/`fbc` are still inherited from the same customer's most recent
 * storefront order: those cookies belong to the same person and stay useful for
 * 90 days, so reusing them is identity resolution, not fabrication. IP and
 * user-agent are deliberately NOT reused — they describe one specific browsing
 * session and would be wrong data on a later conversation sale.
 */
export async function resolveWhatsAppSaleMetaSignals(
  supabase: SupabaseClient,
  normalizedPhone: string,
  storedPhone: string,
): Promise<{
  meta_ctwa_clid: string | null;
  meta_ad_source_id: string | null;
  meta_fbp: string | null;
  meta_fbc: string | null;
}> {
  const empty = {
    meta_ctwa_clid: null,
    meta_ad_source_id: null,
    meta_fbp: null,
    meta_fbc: null,
  };

  try {
    const cookieSinceIso = new Date(Date.now() - META_COOKIE_WINDOW_MS).toISOString();

    const [contactResult, priorOrderResult] = await Promise.all([
      supabase
        .from("whatsapp_contacts")
        .select("last_ctwa_clid, last_ad_source_id")
        .eq("phone", normalizedPhone)
        .maybeSingle(),
      supabase
        .from("orders")
        .select("meta_fbp, meta_fbc")
        // orders.phone is stored as the country picker produced it (usually
        // "+222XXXXXXXX"), so match the plausible spellings rather than assuming
        // one. A miss just means no inherited cookies.
        .in("phone", [...new Set([storedPhone, `+${normalizedPhone}`, normalizedPhone])])
        .eq("source", "storefront")
        .gte("created_at", cookieSinceIso)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

    return {
      meta_ctwa_clid: (contactResult.data?.last_ctwa_clid as string | null)?.trim() || null,
      meta_ad_source_id:
        (contactResult.data?.last_ad_source_id as string | null)?.trim() || null,
      meta_fbp: (priorOrderResult.data?.meta_fbp as string | null)?.trim() || null,
      meta_fbc: (priorOrderResult.data?.meta_fbc as string | null)?.trim() || null,
    };
  } catch (error) {
    // Never block a sale on an attribution lookup.
    console.warn("[whatsapp-sale] Meta signal lookup failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return empty;
  }
}
