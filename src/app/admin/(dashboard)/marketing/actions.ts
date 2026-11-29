"use server";

import { revalidatePath } from "next/cache";
import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { getCountryScope, requireLocalOperationsScope } from "@/lib/auth/country-scope";
import { createServiceClient } from "@/lib/supabase/service";
import {
  campaignTemplateIssue,
  isCampaignTemplate,
  renderTemplateBody,
  stopButtonIndex,
  type ParamSpec,
} from "@/lib/whatsapp/campaign-template";
import { listApprovedTemplates, type WaTemplateInfo } from "@/lib/whatsapp/wa-send-client";
import {
  resolveAudience,
  searchAllCustomers,
  shippedPhonesForProducts,
  type AudienceType,
  type RecipientRow,
} from "./data";

export type PreviewAudienceResult = { ok: true; recipients: RecipientRow[] } | { ok: false; error: string };

const OLD_CAMPAIGN_ERROR = "حملة قديمة (نص حر عبر الخدمة السابقة) لا يمكن إرسالها؛ أنشئ حملة جديدة بقالب معتمد.";

/**
 * Recipient-count preview for the two automatic audience modes, shown
 * before the admin commits to Send. Scoped to whichever country is
 * currently selected — consistent with the rest of the admin panel.
 */
export async function previewAudienceAction(
  audienceType: "all_confirmed" | "by_product",
  productId?: string | null,
  excludeShippedProductIds: string[] = [],
): Promise<PreviewAudienceResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const { selectedCountryId } = await getCountryScope();
    const recipients = await resolveAudience(
      audienceType,
      productId,
      excludeShippedProductIds,
      selectedCountryId,
    );
    return { ok: true, recipients };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Failed to load audience." };
  }
}

/** Manual-mode customer search (name or phone substring); already-shipped customers for the excluded products never appear in results. Scoped to the currently selected country. */
export async function searchCustomersAction(
  term: string,
  excludeShippedProductIds: string[] = [],
): Promise<PreviewAudienceResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const { selectedCountryId } = await getCountryScope();
    const recipients = await searchAllCustomers(term, excludeShippedProductIds, selectedCountryId);
    return { ok: true, recipients };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Failed to search customers." };
  }
}

export type CreateCampaignResult = { ok: true; campaignId: string } | { ok: false; error: string };

export type ListTemplatesResult = { ok: true; templates: WaTemplateInfo[] } | { ok: false; error: string };

/** Approved marketing templates of the WhatsApp account, for the campaign form. */
export async function listMarketingTemplatesAction(): Promise<ListTemplatesResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const templates = (await listApprovedTemplates()).filter(isCampaignTemplate);
    templates.sort((x, y) => x.name.localeCompare(y.name));
    return { ok: true, templates };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر تحميل القوالب." };
  }
}

/**
 * Creates a campaign as `draft`, sent later as an approved WhatsApp marketing
 * template through the official API. For manual audience, also inserts the
 * admin-picked recipients as `pending` rows right away (so they're locked in
 * at creation time, before Send) — the two automatic modes resolve their
 * audience fresh at Send time instead, since "who currently qualifies" can
 * change between creating the draft and clicking Send.
 *
 * The template is re-read from the WhatsApp account here (not trusted from
 * the browser): it must still be approved, MARKETING, and match the variables.
 * Mauritania only: the official number is Mauritanian.
 */
export async function createCampaignAction(input: {
  templateName: string;
  templateLanguage: string;
  params: ParamSpec[];
  headerImageUrl?: string | null;
  audienceType: AudienceType;
  productId?: string | null;
  excludeShippedProductIds?: string[];
  manualRecipients?: RecipientRow[];
}): Promise<CreateCampaignResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    await requireLocalOperationsScope();

    const templates = await listApprovedTemplates();
    const template = templates.find((t) => t.name === input.templateName && t.language === input.templateLanguage);
    const params: ParamSpec[] = (Array.isArray(input.params) ? input.params : []).map((p) =>
      p && p.kind === "customer_name" ? { kind: "customer_name" } : { kind: "text", value: String((p as { value?: unknown })?.value ?? "").trim() },
    );
    const headerImageUrl = template?.headerFormat?.toUpperCase() === "IMAGE" ? input.headerImageUrl?.trim() || null : null;
    const issue = campaignTemplateIssue(template, params, headerImageUrl);
    if (issue || !template) return { ok: false, error: issue ?? "اختر قالباً معتمداً." };
    // What the campaign list shows: the body with {{1}} as a placeholder name.
    const messageText = renderTemplateBody(template.body, params, "{الاسم}");

    if (input.audienceType === "by_product" && !input.productId) {
      return { ok: false, error: "اختر منتجاً." };
    }
    if (input.audienceType === "manual" && !(input.manualRecipients && input.manualRecipients.length > 0)) {
      return { ok: false, error: "أضف مستلماً واحداً على الأقل." };
    }

    const excludeShippedProductIds = input.excludeShippedProductIds ?? [];

    // Manual mode locks its recipient list in at creation time, so the
    // exclusion filter has to be applied here too, not just at Send.
    let manualRecipients = input.manualRecipients ?? [];
    if (input.audienceType === "manual" && excludeShippedProductIds.length > 0) {
      const excluded = await shippedPhonesForProducts(excludeShippedProductIds);
      manualRecipients = manualRecipients.filter((r) => !excluded.has(r.phone));
      if (manualRecipients.length === 0) {
        return { ok: false, error: "تم استبعاد جميع المستلمين المختارين (تم شحن المنتج المستبعد لهم)." };
      }
    }

    const { selectedCountryId } = await getCountryScope();
    const supabase = createServiceClient();

    const { data: campaign, error: cErr } = await supabase
      .from("marketing_campaigns")
      .insert({
        message_text: messageText,
        image_url: headerImageUrl,
        channel: "template",
        template_name: template.name,
        template_language: template.language,
        template_params: params,
        header_image_url: headerImageUrl,
        stop_button_index: stopButtonIndex(template),
        audience_type: input.audienceType,
        product_id: input.audienceType === "by_product" ? input.productId : null,
        exclude_shipped_product_ids: excludeShippedProductIds,
        status: "draft",
        total_recipients: input.audienceType === "manual" ? manualRecipients.length : 0,
        country_id: selectedCountryId,
      })
      .select("id")
      .single();
    if (cErr || !campaign) return { ok: false, error: cErr?.message || "Failed to create campaign." };

    if (input.audienceType === "manual" && manualRecipients.length) {
      const rows = manualRecipients.map((r) => ({
        campaign_id: campaign.id,
        phone: r.phone,
        customer_name: r.customerName,
        status: "pending" as const,
      }));
      const { error: insErr } = await supabase
        .from("marketing_campaign_recipients")
        .upsert(rows, { onConflict: "campaign_id,phone", ignoreDuplicates: true });
      if (insErr) return { ok: false, error: insErr.message };
    }

    revalidatePath("/admin/marketing");
    return { ok: true, campaignId: String(campaign.id) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Failed to create campaign." };
  }
}

export type SendCampaignResult = { ok: true; recipientCount: number } | { ok: false; error: string };

/**
 * Flips a draft campaign to `sending` and (for the two automatic audience
 * modes) bulk-inserts the recipient rows resolved fresh right now. Does NOT
 * send anything itself — the wa-send Edge Function's campaign tick (run
 * every minute by the Netlify scheduler) picks it up. The
 * `.eq("status", "draft")` guard prevents a double-submit from
 * double-inserting/double-starting; the DB's unique(campaign_id, phone)
 * index is a second line of defense. Historical (Baileys) drafts cannot be
 * sent any more.
 */
export async function sendCampaignAction(campaignId: string): Promise<SendCampaignResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const supabase = createServiceClient();

    const { data: campaign, error: gErr } = await supabase
      .from("marketing_campaigns")
      .select("id, audience_type, product_id, exclude_shipped_product_ids, status, country_id, channel")
      .eq("id", campaignId)
      .maybeSingle();
    if (gErr || !campaign) return { ok: false, error: gErr?.message || "الحملة غير موجودة." };
    if (campaign.status !== "draft") return { ok: false, error: "هذه الحملة ليست في وضع المسودة." };
    if (campaign.channel !== "template") return { ok: false, error: OLD_CAMPAIGN_ERROR };

    const { selectedCountryId } = await getCountryScope();
    if (campaign.country_id !== selectedCountryId) {
      return {
        ok: false,
        error: "هذه الحملة تابعة لدولة أخرى. يرجى التبديل إلى دولة الحملة قبل الإرسال.",
      };
    }

    let recipientCount = 0;

    if (campaign.audience_type === "manual") {
      const { count } = await supabase
        .from("marketing_campaign_recipients")
        .select("id", { count: "exact", head: true })
        .eq("campaign_id", campaignId);
      recipientCount = count ?? 0;
      if (recipientCount === 0) return { ok: false, error: "لا يوجد مستلمون لهذه الحملة." };
    } else {
      const recipients = await resolveAudience(
        campaign.audience_type as "all_confirmed" | "by_product",
        campaign.product_id,
        (campaign.exclude_shipped_product_ids ?? []) as string[],
        campaign.country_id,
      );
      if (recipients.length === 0) return { ok: false, error: "لا يوجد عملاء مطابقون لهذا الاختيار." };

      const rows = recipients.map((r) => ({
        campaign_id: campaignId,
        phone: r.phone,
        customer_name: r.customerName,
        status: "pending" as const,
      }));
      const { error: insErr } = await supabase
        .from("marketing_campaign_recipients")
        .upsert(rows, { onConflict: "campaign_id,phone", ignoreDuplicates: true });
      if (insErr) return { ok: false, error: insErr.message };
      recipientCount = recipients.length;
    }

    const { data: updated, error: uErr } = await supabase
      .from("marketing_campaigns")
      .update({
        status: "sending",
        total_recipients: recipientCount,
      })
      .eq("id", campaignId)
      .eq("status", "draft")
      .select("id")
      .maybeSingle();
    if (uErr) return { ok: false, error: uErr.message };
    if (!updated) return { ok: false, error: "تم إرسال هذه الحملة بالفعل." };

    revalidatePath("/admin/marketing");
    return { ok: true, recipientCount };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Failed to start sending." };
  }
}

export type ResumeCampaignResult = { ok: true } | { ok: false; error: string };

/** Resumes a template campaign that the sender auto-paused (status=failed) after 3 consecutive send failures. */
export async function resumeCampaignAction(campaignId: string): Promise<ResumeCampaignResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const supabase = createServiceClient();
    const { data, error } = await supabase
      .from("marketing_campaigns")
      .update({ status: "sending", consecutive_failures: 0 })
      .eq("id", campaignId)
      .eq("status", "failed")
      .eq("channel", "template")
      .select("id")
      .maybeSingle();
    if (error) return { ok: false, error: error.message };
    if (!data) return { ok: false, error: "لا يمكن استئناف هذه الحملة (ليست متوقفة، أو حملة قديمة قبل الربط الرسمي)." };

    revalidatePath("/admin/marketing");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Failed to resume campaign." };
  }
}

export type RecipientStatus = "pending" | "sending" | "sent" | "failed" | "skipped";

export type RecipientListRow = {
  id: string;
  phone: string;
  customerName: string | null;
  status: RecipientStatus;
  errorMessage: string | null;
  sentAt: string | null;
};

export type ListRecipientsResult = { ok: true; recipients: RecipientListRow[] } | { ok: false; error: string };

/** Full recipient list for a campaign's drill-down view. */
export async function listCampaignRecipientsAction(campaignId: string): Promise<ListRecipientsResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const supabase = createServiceClient();
    const { data, error } = await supabase
      .from("marketing_campaign_recipients")
      .select("id, phone, customer_name, status, error_message, sent_at")
      .eq("campaign_id", campaignId)
      .order("created_at", { ascending: true });
    if (error) return { ok: false, error: error.message };

    return {
      ok: true,
      recipients: (data ?? []).map((r) => ({
        id: String(r.id),
        phone: r.phone,
        customerName: r.customer_name,
        status: r.status as RecipientStatus,
        errorMessage: r.error_message,
        sentAt: r.sent_at,
      })),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Failed to load recipients." };
  }
}
