"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { adminAr as a } from "@/locales/admin-ar";
import {
  AdminBadge,
  AdminButton,
  AdminCard,
  AdminEmptyState,
  AdminPageHeader,
  AdminSelect,
  AdminTable,
  AdminTableBody,
  AdminTableHead,
  AdminTableRow,
  AdminTd,
  AdminTh,
  type StatusHue,
  AdminFilePicker,
} from "@/components/admin/ui";
import { ConfirmDialog } from "@/components/admin/ConfirmDialog";
import {
  campaignTemplateIssue,
  defaultParams,
  renderTemplateBody,
  stopButtonIndex,
  type ParamSpec,
} from "@/lib/whatsapp/campaign-template";
import type { WaTemplateInfo } from "@/lib/whatsapp/wa-send-client";
import type { AudienceType, CampaignRow, CampaignStatus, MarketingData, RecipientRow } from "./data";
import type { RecipientListRow, RecipientStatus } from "./actions";
import {
  createCampaignAction,
  listCampaignRecipientsAction,
  listMarketingTemplatesAction,
  previewAudienceAction,
  resumeCampaignAction,
  searchCustomersAction,
  sendCampaignAction,
} from "./actions";

const RECIPIENT_STATUS: Record<RecipientStatus, { hue: StatusHue; label: string }> = {
  pending: { hue: "slate", label: a.marketing.recipientStatusPending },
  sending: { hue: "sky", label: a.marketing.recipientStatusSending },
  sent: { hue: "emerald", label: a.marketing.recipientStatusSent },
  failed: { hue: "red", label: a.marketing.recipientStatusFailed },
  skipped: { hue: "amber", label: a.marketing.recipientStatusSkipped },
};

const TIER: Record<string, string> = {
  TIER_50: "50", TIER_250: "250", TIER_1K: "1000", TIER_2K: "2000", TIER_10K: "10000", TIER_100K: "100000",
};

function limitText(limit: string | null | undefined): string | null {
  if (!limit || limit === "TIER_NOT_SET") return null;
  if (limit === "TIER_UNLIMITED") return a.marketing.limitUnlimited;
  return TIER[limit] ? `${TIER[limit]} ${a.marketing.limitUnit}` : limit;
}

const templateKey = (t: Pick<WaTemplateInfo, "name" | "language">) => `${t.name}|${t.language}`;

const STATUS_HUE: Record<CampaignStatus, StatusHue> = {
  draft: "slate",
  sending: "sky",
  completed: "emerald",
  failed: "red",
};

const STATUS_LABEL: Record<CampaignStatus, string> = {
  draft: a.marketing.statusDraft,
  sending: a.marketing.statusSending,
  completed: a.marketing.statusCompleted,
  failed: a.marketing.statusFailed,
};

const AUDIENCE_LABEL: Record<AudienceType, string> = {
  all_confirmed: a.marketing.audienceAllConfirmed,
  by_product: a.marketing.audienceByProduct,
  manual: a.marketing.audienceManual,
};

const DATE_FORMATTER = new Intl.DateTimeFormat("ar", { dateStyle: "medium", timeStyle: "short" });

function formatDate(value: string): string {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "—" : DATE_FORMATTER.format(d);
}

type SenderStatus = { connected?: boolean; qualityRating?: string | null; messagingLimit?: string | null };

function SenderStatusBadge() {
  const [status, setStatus] = useState<SenderStatus | null>(null);
  const [checking, setChecking] = useState(true);

  const check = useCallback(() => {
    setChecking(true);
    fetch("/api/admin/marketing-sender-status", { cache: "no-store" })
      .then((res) => res.json())
      .then((json: SenderStatus) => setStatus(json))
      .catch(() => setStatus({ connected: false }))
      .finally(() => setChecking(false));
  }, []);

  useEffect(() => {
    check();
  }, [check]);

  const quality = status?.qualityRating ? a.marketing.quality[status.qualityRating as keyof typeof a.marketing.quality] ?? status.qualityRating : null;
  const limit = limitText(status?.messagingLimit);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs font-semibold text-muted">{a.marketing.senderStatusLabel}</span>
      {checking ? (
        <AdminBadge hue="slate" size="sm">…</AdminBadge>
      ) : status?.connected ? (
        <AdminBadge hue="emerald" size="sm">{a.marketing.senderConnected}</AdminBadge>
      ) : (
        <AdminBadge hue="red" size="sm">{a.marketing.senderDisconnected}</AdminBadge>
      )}
      {!checking && status?.connected && quality ? (
        <AdminBadge hue={status.qualityRating === "GREEN" ? "emerald" : status.qualityRating === "RED" ? "red" : "amber"} size="sm" dot={false}>
          {a.marketing.qualityLabel}: {quality}
        </AdminBadge>
      ) : null}
      {!checking && status?.connected && limit ? (
        <AdminBadge hue="slate" size="sm" dot={false}>
          {a.marketing.limitLabel}: {limit}
        </AdminBadge>
      ) : null}
      <button
        type="button"
        onClick={check}
        aria-label="↻"
        className="text-xs font-semibold text-brand underline-offset-2 hover:underline"
      >
        ↻
      </button>
    </div>
  );
}

export function MarketingView({ data }: { data: MarketingData }) {
  const router = useRouter();

  const [templates, setTemplates] = useState<WaTemplateInfo[] | null>(null);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState("");
  const [params, setParams] = useState<ParamSpec[]>([]);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageUploading, setImageUploading] = useState(false);

  const selectedTemplate = useMemo(
    () => templates?.find((t) => templateKey(t) === selectedKey) ?? null,
    [templates, selectedKey],
  );
  const templateIssue = campaignTemplateIssue(selectedTemplate, params, imageUrl);
  const stopIndex = selectedTemplate ? stopButtonIndex(selectedTemplate) : null;

  useEffect(() => {
    let cancelled = false;
    listMarketingTemplatesAction().then((res) => {
      if (cancelled) return;
      if (res.ok) setTemplates(res.templates);
      else {
        setTemplates([]);
        setTemplatesError(res.error);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  function onSelectTemplate(key: string) {
    setSelectedKey(key);
    const t = templates?.find((x) => templateKey(x) === key);
    setParams(t ? defaultParams(t) : []);
    if (t?.headerFormat?.toUpperCase() !== "IMAGE") setImageUrl(null);
  }

  function setParam(index: number, spec: ParamSpec) {
    setParams((prev) => prev.map((p, i) => (i === index ? spec : p)));
  }

  const [audienceType, setAudienceType] = useState<AudienceType>("all_confirmed");
  const [productId, setProductId] = useState<string>("");
  const [excludeProductIds, setExcludeProductIds] = useState<string[]>([]);

  const [previewRecipients, setPreviewRecipients] = useState<RecipientRow[] | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const [manualSearch, setManualSearch] = useState("");
  const [manualSearchResults, setManualSearchResults] = useState<RecipientRow[]>([]);
  const [manualSearching, setManualSearching] = useState(false);
  const [manualSelected, setManualSelected] = useState<RecipientRow[]>([]);

  const [senderConnected, setSenderConnected] = useState<boolean | null>(null);

  const [creating, setCreating] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [resumingId, setResumingId] = useState<string | null>(null);

  const [activeCampaignId, setActiveCampaignId] = useState<string | null>(null);
  const [recipientRows, setRecipientRows] = useState<RecipientListRow[] | null>(null);
  const [recipientRowsLoading, setRecipientRowsLoading] = useState(false);

  useEffect(() => {
    fetch("/api/admin/marketing-sender-status", { cache: "no-store" })
      .then((res) => res.json())
      .then((json: { connected?: boolean }) => setSenderConnected(Boolean(json.connected)))
      .catch(() => setSenderConnected(false));
  }, []);

  const recipientCount =
    audienceType === "manual" ? manualSelected.length : previewRecipients?.length ?? null;

  useEffect(() => {
    if (audienceType === "manual") {
      setPreviewRecipients(null);
      return;
    }
    if (audienceType === "by_product" && !productId) {
      setPreviewRecipients(null);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    previewAudienceAction(audienceType, audienceType === "by_product" ? productId : null, excludeProductIds)
      .then((res) => {
        if (cancelled) return;
        if (res.ok) setPreviewRecipients(res.recipients);
        else {
          setPreviewRecipients(null);
          toast.error(res.error);
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [audienceType, productId, excludeProductIds]);

  async function onManualSearch() {
    setManualSearching(true);
    try {
      const res = await searchCustomersAction(manualSearch, excludeProductIds);
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      setManualSearchResults(res.recipients);
    } finally {
      setManualSearching(false);
    }
  }

  function toggleExcludeProduct(id: string) {
    setExcludeProductIds((prev) => (prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id]));
  }

  function addManualRecipient(recipient: RecipientRow) {
    setManualSelected((prev) => {
      if (prev.some((r) => r.phone === recipient.phone)) return prev;
      return [...prev, recipient];
    });
  }

  function removeManualRecipient(phone: string) {
    setManualSelected((prev) => prev.filter((r) => r.phone !== phone));
  }

  async function onImageChange(file: File | null) {
    if (!file) return;
    setImageUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("folder", "marketing");
      const res = await fetch("/api/admin/upload-image", { method: "POST", body: fd });
      const json = (await res.json()) as { url?: string; error?: string };
      if (!res.ok || !json.url) throw new Error(json.error || a.marketing.imageUploadError);
      setImageUrl(json.url);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : a.marketing.imageUploadError);
    } finally {
      setImageUploading(false);
    }
  }

  const canSend =
    templateIssue === null &&
    Boolean(recipientCount && recipientCount > 0) &&
    (audienceType !== "by_product" || Boolean(productId)) &&
    senderConnected === true &&
    !creating;

  async function onConfirmSend() {
    setConfirmOpen(false);
    setCreating(true);
    try {
      if (!selectedTemplate) return;
      const createRes = await createCampaignAction({
        templateName: selectedTemplate.name,
        templateLanguage: selectedTemplate.language,
        params,
        headerImageUrl: imageUrl,
        audienceType,
        productId: audienceType === "by_product" ? productId : null,
        excludeShippedProductIds: excludeProductIds,
        manualRecipients: audienceType === "manual" ? manualSelected : undefined,
      });
      if (!createRes.ok) {
        toast.error(createRes.error);
        return;
      }
      const sendRes = await sendCampaignAction(createRes.campaignId);
      if (!sendRes.ok) {
        toast.error(sendRes.error);
        return;
      }
      toast.success(a.marketing.sendSuccess);
      setSelectedKey("");
      setParams([]);
      setImageUrl(null);
      setManualSelected([]);
      setManualSearchResults([]);
      setProductId("");
      setExcludeProductIds([]);
      router.refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : a.marketing.sendError);
    } finally {
      setCreating(false);
    }
  }

  async function onResume(campaignId: string) {
    setResumingId(campaignId);
    try {
      const res = await resumeCampaignAction(campaignId);
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      router.refresh();
    } finally {
      setResumingId(null);
    }
  }

  async function onOpenRecipients(campaignId: string) {
    setActiveCampaignId(campaignId);
    setRecipientRows(null);
    setRecipientRowsLoading(true);
    try {
      const res = await listCampaignRecipientsAction(campaignId);
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      setRecipientRows(res.recipients);
    } finally {
      setRecipientRowsLoading(false);
    }
  }

  const activeCampaign = useMemo(
    () => data.campaigns.find((c) => c.id === activeCampaignId) ?? null,
    [data.campaigns, activeCampaignId],
  );

  return (
    <div className="space-y-8">
      <AdminPageHeader title={a.marketing.title} subtitle={a.marketing.subtitle} actions={<SenderStatusBadge />} />

      {senderConnected === false ? (
        <p className="admin-alert-error">{a.marketing.senderOfflineWarning}</p>
      ) : null}

      <AdminCard className="space-y-6">
        <h2 className="text-base font-semibold text-ink">{a.marketing.newCampaign}</h2>

        <div className="space-y-2">
          {templates === null ? (
            <p className="text-sm text-muted">{a.marketing.templatesLoading}</p>
          ) : templates.length === 0 ? (
            <p className="admin-alert-error">{templatesError ? `${a.marketing.templatesError} ${templatesError}` : a.marketing.templatesEmpty}</p>
          ) : (
            <AdminSelect label={a.marketing.template} value={selectedKey} onChange={(e) => onSelectTemplate(e.target.value)}>
              <option value="">{a.marketing.templatePlaceholder}</option>
              {templates.map((t) => (
                <option key={templateKey(t)} value={templateKey(t)}>
                  {t.name} ({t.language})
                </option>
              ))}
            </AdminSelect>
          )}
        </div>

        {selectedTemplate ? (
          <div className="space-y-4">
            {params.map((p, i) => (
              <div key={i} className="grid gap-2 sm:grid-cols-[auto_1fr] sm:items-end">
                <AdminSelect
                  label={a.marketing.templateVariable.replace("{n}", `{{${i + 1}}}`)}
                  value={p.kind}
                  onChange={(e) =>
                    setParam(i, e.target.value === "customer_name" ? { kind: "customer_name" } : { kind: "text", value: "" })
                  }
                >
                  <option value="customer_name">{a.marketing.variableCustomerName}</option>
                  <option value="text">{a.marketing.variableText}</option>
                </AdminSelect>
                {p.kind === "text" ? (
                  <input
                    className="admin-input"
                    maxLength={200}
                    placeholder={a.marketing.variableTextPlaceholder}
                    value={p.value}
                    onChange={(e) => setParam(i, { kind: "text", value: e.target.value.replace(/[\r\n\t]/g, " ") })}
                  />
                ) : null}
              </div>
            ))}

            {selectedTemplate.headerFormat?.toUpperCase() === "IMAGE" ? (
              <div className="space-y-2">
                <span className="text-xs font-semibold text-ink">{a.marketing.headerImage}</span>
                {imageUrl ? (
                  <div className="flex items-center gap-3">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={imageUrl} alt="" className="h-20 w-20 rounded-lg object-cover" />
                    <AdminButton type="button" variant="ghost" onClick={() => setImageUrl(null)}>
                      {a.marketing.removeImage}
                    </AdminButton>
                  </div>
                ) : (
                  <AdminFilePicker
                    accept="image/jpeg,image/png"
                    disabled={imageUploading}
                    onChange={(e) => void onImageChange(e.target.files?.[0] ?? null)}
                    buttonLabel="اختيار صورة"
                  />
                )}
                {imageUploading ? <p className="text-xs text-muted">{a.marketing.uploadingImage}</p> : null}
              </div>
            ) : null}

            <div className="rounded-xl bg-fill p-3">
              <p className="text-xs font-semibold text-muted">{a.marketing.templatePreview}</p>
              <p className="mt-2 whitespace-pre-wrap text-sm" dir="auto">{renderTemplateBody(selectedTemplate.body, params)}</p>
              {selectedTemplate.footer ? <p className="mt-2 text-xs text-muted">{selectedTemplate.footer}</p> : null}
              {selectedTemplate.buttons.length ? (
                <div className="mt-2 flex flex-wrap gap-2">
                  {selectedTemplate.buttons.map((b, i) => (
                    <span key={i} className="rounded-full bg-surface px-3 py-1 text-xs font-medium text-brand shadow-sm">{b.text}</span>
                  ))}
                </div>
              ) : null}
              {stopIndex !== null ? (
                <p className="mt-2 text-xs text-muted">
                  {a.marketing.stopButtonNote.replace("{button}", selectedTemplate.buttons[stopIndex]?.text ?? "")}
                </p>
              ) : null}
            </div>
            {templateIssue ? <p className="text-xs text-danger">{templateIssue}</p> : null}
          </div>
        ) : null}

        <div className="space-y-3">
          <span className="text-xs font-semibold text-ink">{a.marketing.audienceType}</span>
          <div className="flex flex-wrap gap-2">
            {(["all_confirmed", "by_product", "manual"] as AudienceType[]).map((type) => (
              <button
                key={type}
                type="button"
                onClick={() => setAudienceType(type)}
                className="admin-chip"
                data-active={audienceType === type ? "true" : undefined}
              >
                {AUDIENCE_LABEL[type]}
              </button>
            ))}
          </div>

          {audienceType === "by_product" ? (
            <AdminSelect value={productId} onChange={(e) => setProductId(e.target.value)}>
              <option value="">{a.marketing.selectProduct}</option>
              {data.products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.nameAr}
                </option>
              ))}
            </AdminSelect>
          ) : null}

          {audienceType === "manual" ? (
            <div className="space-y-3">
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  type="text"
                  value={manualSearch}
                  onChange={(e) => setManualSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void onManualSearch();
                    }
                  }}
                  placeholder={a.marketing.searchCustomers}
                  className="admin-input flex-1"
                />
                <AdminButton type="button" variant="ghost" disabled={manualSearching} onClick={() => void onManualSearch()}>
                  {manualSearching ? a.marketing.searching : a.marketing.searchCustomers}
                </AdminButton>
              </div>

              {manualSearchResults.length > 0 ? (
                <ul className="max-h-56 space-y-1 overflow-y-auto rounded-xl bg-fill p-2">
                  {manualSearchResults.map((r) => {
                    const alreadyAdded = manualSelected.some((s) => s.phone === r.phone);
                    return (
                      <li key={r.phone} className="flex items-center justify-between gap-2 px-2 py-1.5 text-sm">
                        <span className="min-w-0 truncate">
                          {r.customerName ?? "—"} <span className="text-muted" dir="ltr">{r.phone}</span>
                        </span>
                        <button
                          type="button"
                          disabled={alreadyAdded}
                          onClick={() => addManualRecipient(r)}
                          className="shrink-0 text-xs font-semibold text-brand underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {alreadyAdded ? a.marketing.added : a.marketing.addCustomer}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {manualSelected.length > 0 ? (
                <div>
                  <p className="text-xs font-semibold text-ink">
                    {a.marketing.manualSelectedTitle}
                  </p>
                  <ul className="mt-2 space-y-1 rounded-xl bg-fill p-2">
                    {manualSelected.map((r) => (
                      <li key={r.phone} className="flex items-center justify-between gap-2 px-2 py-1.5 text-sm">
                        <span className="min-w-0 truncate">
                          {r.customerName ?? "—"} <span className="text-muted" dir="ltr">{r.phone}</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => removeManualRecipient(r.phone)}
                          className="shrink-0 text-xs font-semibold text-danger underline-offset-2 hover:underline"
                        >
                          {a.marketing.removeRecipient}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="rounded-xl bg-fill p-3">
            <p className="text-xs font-semibold text-ink">{a.marketing.excludeShippedTitle}</p>
            <p className="mt-0.5 text-xs text-muted">{a.marketing.excludeShippedHint}</p>
            <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto">
              {data.products.map((p) => (
                <li key={p.id}>
                  <label className="flex items-center gap-2 py-1 text-sm">
                    <input
                      type="checkbox"
                      checked={excludeProductIds.includes(p.id)}
                      onChange={() => toggleExcludeProduct(p.id)}
                      className="h-4 w-4 shrink-0 rounded accent-[var(--accent)]"
                    />
                    <span className="truncate">{p.nameAr}</span>
                  </label>
                </li>
              ))}
            </ul>
          </div>

          <p className="text-sm font-medium text-ink">
            {previewLoading
              ? a.marketing.loadingRecipients
              : recipientCount !== null
                ? a.marketing.recipientCount.replace("{count}", String(recipientCount))
                : ""}
          </p>
          {!previewLoading && recipientCount === 0 ? (
            <p className="text-xs text-muted">{a.marketing.noRecipients}</p>
          ) : null}
        </div>

        <div className="border-t border-line pt-4">
          <AdminButton type="button" disabled={!canSend} onClick={() => setConfirmOpen(true)}>
            {creating ? a.marketing.sending : a.marketing.send}
          </AdminButton>
        </div>
      </AdminCard>

      <AdminCard className="overflow-hidden" noPadding>
        <div className="border-b border-line px-4 py-4 sm:px-5">
          <h2 className="text-base font-semibold text-ink">{a.marketing.historyTitle}</h2>
        </div>
        {data.campaigns.length === 0 ? (
          <AdminEmptyState title={a.marketing.historyEmpty} />
        ) : (
          <>
          <ul className="divide-y divide-line md:hidden">
            {data.campaigns.map((c: CampaignRow) => (
              <li key={c.id} className="px-4 py-3.5">
                <div className="flex items-center gap-2">
                  <p className="min-w-0 flex-1 truncate text-[15px] font-semibold text-ink">
                    {c.channel === "template" ? (
                      <span dir="ltr">{c.templateName}</span>
                    ) : (
                      <span className="text-muted">{a.marketing.oldCampaign}</span>
                    )}
                  </p>
                  <AdminBadge hue={STATUS_HUE[c.status]} size="sm">
                    {STATUS_LABEL[c.status]}
                  </AdminBadge>
                </div>
                <p className="mt-0.5 text-[13px] text-muted">
                  {formatDate(c.createdAt)} · {AUDIENCE_LABEL[c.audienceType]}
                </p>
                <div className="mt-2 grid grid-cols-3 gap-2 text-center">
                  <div className="rounded-lg bg-fill px-2 py-1.5">
                    <p className="text-[11px] text-muted">{a.marketing.colRecipients}</p>
                    <p className="font-semibold tabular-nums">{c.totalRecipients}</p>
                  </div>
                  <div className="rounded-lg bg-fill px-2 py-1.5">
                    <p className="text-[11px] text-muted">{a.marketing.colSent}</p>
                    <p className="font-semibold tabular-nums text-success">{c.sentCount}</p>
                  </div>
                  <div className="rounded-lg bg-fill px-2 py-1.5">
                    <p className="text-[11px] text-muted">{a.marketing.colFailed}</p>
                    <p className={`font-semibold tabular-nums ${c.failedCount > 0 ? "text-danger" : ""}`}>{c.failedCount}</p>
                  </div>
                </div>
                <div className="mt-2 flex gap-2">
                  <AdminButton variant="sm-ghost" onClick={() => void onOpenRecipients(c.id)}>
                    {a.marketing.recipientsListTitle}
                  </AdminButton>
                  {c.status === "failed" && c.channel === "template" ? (
                    <AdminButton
                      variant="sm-ghost"
                      disabled={resumingId === c.id}
                      onClick={() => void onResume(c.id)}
                    >
                      {resumingId === c.id ? a.marketing.resuming : a.marketing.resume}
                    </AdminButton>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
          <div className="hidden md:block">
          <AdminTable>
            <AdminTableHead>
              <AdminTableRow>
                <AdminTh>{a.marketing.colDate}</AdminTh>
                <AdminTh>{a.marketing.colTemplate}</AdminTh>
                <AdminTh>{a.marketing.colAudience}</AdminTh>
                <AdminTh>{a.marketing.colStatus}</AdminTh>
                <AdminTh align="end">{a.marketing.colRecipients}</AdminTh>
                <AdminTh align="end">{a.marketing.colSent}</AdminTh>
                <AdminTh align="end">{a.marketing.colFailed}</AdminTh>
                <AdminTh align="end">{a.orders.actions}</AdminTh>
              </AdminTableRow>
            </AdminTableHead>
            <AdminTableBody>
              {data.campaigns.map((c: CampaignRow) => (
                <AdminTableRow key={c.id}>
                  <AdminTd>{formatDate(c.createdAt)}</AdminTd>
                  <AdminTd>
                    {c.channel === "template" ? (
                      <span dir="ltr">{c.templateName}</span>
                    ) : (
                      <span className="text-muted">{a.marketing.oldCampaign}</span>
                    )}
                  </AdminTd>
                  <AdminTd>{AUDIENCE_LABEL[c.audienceType]}</AdminTd>
                  <AdminTd>
                    <AdminBadge hue={STATUS_HUE[c.status]} size="sm">
                      {STATUS_LABEL[c.status]}
                    </AdminBadge>
                  </AdminTd>
                  <AdminTd align="end" mono>{c.totalRecipients}</AdminTd>
                  <AdminTd align="end" mono>{c.sentCount}</AdminTd>
                  <AdminTd align="end" mono>{c.failedCount}</AdminTd>
                  <AdminTd align="end">
                    <div className="flex items-center justify-end gap-2">
                      {c.status === "failed" && c.channel === "template" ? (
                        <button
                          type="button"
                          disabled={resumingId === c.id}
                          onClick={() => void onResume(c.id)}
                          className="text-xs font-semibold text-brand underline-offset-2 hover:underline disabled:opacity-60"
                        >
                          {resumingId === c.id ? a.marketing.resuming : a.marketing.resume}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => void onOpenRecipients(c.id)}
                        className="text-xs font-semibold text-brand underline-offset-2 hover:underline"
                      >
                        {a.marketing.recipientsListTitle}
                      </button>
                    </div>
                  </AdminTd>
                </AdminTableRow>
              ))}
            </AdminTableBody>
          </AdminTable>
          </div>
          </>
        )}
      </AdminCard>

      <ConfirmDialog
        open={confirmOpen}
        title={a.marketing.sendConfirmTitle}
        message={a.marketing.sendConfirm.replace("{count}", String(recipientCount ?? 0))}
        confirmLabel={a.marketing.send}
        cancelLabel={a.orders.cancel}
        onConfirm={() => void onConfirmSend()}
        onCancel={() => setConfirmOpen(false)}
      />

      {activeCampaign ? (
        <RecipientsDrawer
          campaign={activeCampaign}
          rows={recipientRows}
          loading={recipientRowsLoading}
          onClose={() => {
            setActiveCampaignId(null);
            setRecipientRows(null);
          }}
        />
      ) : null}
    </div>
  );
}

function RecipientsDrawer({
  campaign,
  rows,
  loading,
  onClose,
}: {
  campaign: CampaignRow;
  rows: RecipientListRow[] | null;
  loading: boolean;
  onClose: () => void;
}) {
  return (
    <div className="admin-shell fixed inset-0 z-[100] flex items-end justify-center p-0 sm:items-center sm:p-4" dir="rtl" lang="ar">
      <button type="button" className="admin-overlay absolute inset-0 bg-[var(--overlay)] md:backdrop-blur-[2px]" onClick={onClose} aria-label={a.marketing.close} />
      <div className="relative z-10 flex max-h-[min(92dvh,900px)] w-full max-w-lg flex-col admin-sheet-panel rounded-t-[24px] bg-[var(--admin-elevated)] shadow-[var(--admin-shadow-lg)] sm:max-h-[85vh] sm:rounded-2xl">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold">{a.marketing.recipientsListTitle}</h2>
            <p className="mt-0.5 truncate text-xs text-muted">
              {AUDIENCE_LABEL[campaign.audienceType]} · {STATUS_LABEL[campaign.status]}
            </p>
          </div>
          <button type="button" onClick={onClose} className="admin-btn-secondary !min-h-[40px] shrink-0 !px-3 !py-2 text-sm">
            {a.marketing.close}
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
          {loading || !rows ? (
            <p className="text-sm text-muted">…</p>
          ) : rows.length === 0 ? (
            <AdminEmptyState title={a.marketing.historyEmpty} />
          ) : (
            <ul className="space-y-2">
              {rows.map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-2 rounded-lg bg-fill px-3 py-2 text-sm">
                  <span className="min-w-0 truncate">
                    {r.customerName ?? "—"} <span className="text-muted" dir="ltr">{r.phone}</span>
                  </span>
                  <AdminBadge hue={(RECIPIENT_STATUS[r.status] ?? RECIPIENT_STATUS.pending).hue} size="sm">
                    {(RECIPIENT_STATUS[r.status] ?? RECIPIENT_STATUS.pending).label}
                  </AdminBadge>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
