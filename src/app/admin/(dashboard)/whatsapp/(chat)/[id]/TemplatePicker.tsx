"use client";

import { createPortal } from "react-dom";
import { useEffect, useMemo, useState } from "react";
import { adminAr as a } from "@/locales/admin-ar";
import { CloseIcon, SendIcon } from "@/components/admin/AdminIcons";
import { ZeinaLoader } from "@/components/ZeinaLoader";
import type { WaTemplateInfo } from "@/lib/whatsapp/wa-send-client";
import { listTemplatesAction } from "./send-actions";

const t = a.whatsappChat;

/** Approved templates (24h window closed): name, body preview, one field per {{n}}. */
export function TemplatePicker({
  onClose,
  onSend,
}: {
  onClose: () => void;
  onSend: (tpl: WaTemplateInfo, params: string[], preview: string) => void;
}) {
  const [templates, setTemplates] = useState<WaTemplateInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<WaTemplateInfo | null>(null);
  const [params, setParams] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    void listTemplatesAction().then((res) => {
      if (!alive) return;
      if (res.ok) setTemplates(res.templates);
      else setError(res.error);
    });
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => {
      alive = false;
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const preview = useMemo(
    () => (picked?.body ?? "").replace(/\{\{(\d+)\}\}/g, (_, n: string) => params[Number(n) - 1]?.trim() || `{{${n}}}`),
    [picked, params],
  );
  const needsHeader = Boolean(picked?.headerFormat && picked.headerFormat !== "TEXT");
  const ready = picked && !needsHeader && params.length === picked.bodyParamCount && params.every((p) => p.trim());

  if (typeof document === "undefined") return null;
  return createPortal(
    <div className="admin-shell fixed inset-0 z-[150] flex items-end justify-center bg-[var(--overlay)] sm:items-center sm:p-4" dir="rtl" lang="ar" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t.templatesTitle}
        className="flex max-h-[85dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl bg-[var(--chat-panel)] text-[var(--foreground)] sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--chat-divider)] px-4 py-3">
          <h2 className="text-[17px] font-bold">{picked ? picked.name : t.templatesTitle}</h2>
          <button type="button" onClick={picked ? () => setPicked(null) : onClose} aria-label={t.close} className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-[var(--chat-bar)]">
            <CloseIcon size={20} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {error ? (
            <p className="text-sm text-[var(--danger)]">{error}</p>
          ) : !templates ? (
            <div className="flex flex-col items-center gap-2 py-6 text-sm text-[var(--muted)]">
              <ZeinaLoader size="sm" block={false} delayMs={0} />
              {t.templatesLoading}
            </div>
          ) : !picked ? (
            templates.length === 0 ? (
              <p className="text-sm text-[var(--muted)]">{t.templatesEmpty}</p>
            ) : (
              <ul className="space-y-2">
                {templates.map((tpl) => (
                  <li key={`${tpl.name}:${tpl.language}`}>
                    <button
                      type="button"
                      onClick={() => {
                        setPicked(tpl);
                        setParams(Array.from({ length: tpl.bodyParamCount }, () => ""));
                      }}
                      className="w-full rounded-xl bg-[var(--chat-bar)] p-3 text-start hover:brightness-95"
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="truncate text-[15px] font-semibold" dir="ltr">{tpl.name}</span>
                        <span className="shrink-0 text-[11px] text-[var(--muted)]" dir="ltr">{tpl.language} · {tpl.category}</span>
                      </span>
                      <span className="mt-1 line-clamp-3 block text-[13px] text-[var(--muted)]" dir="auto">{tpl.body}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )
          ) : (
            <div className="space-y-3">
              <div className="wa-chat-bg rounded-xl p-3">
                <p className="wa-bubble whitespace-pre-wrap rounded-lg px-3 py-2 text-[14.5px]" data-dir="out" dir="auto">
                  {preview}
                </p>
              </div>
              {needsHeader ? <p className="text-sm text-[var(--danger)]">{t.templateNeedsHeader}</p> : null}
              {params.map((value, i) => (
                <label key={i} className="block space-y-1">
                  <span className="text-[13px] font-semibold text-[var(--muted)]">{t.templateVar.replace("{{n}}", `{{${i + 1}}}`)}</span>
                  <input
                    className="admin-input w-full"
                    value={value}
                    dir="auto"
                    onChange={(e) => setParams((prev) => prev.map((p, j) => (j === i ? e.target.value : p)))}
                  />
                </label>
              ))}
            </div>
          )}
        </div>
        {picked ? (
          <div className="shrink-0 border-t border-[var(--chat-divider)] p-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)]">
            <button
              type="button"
              disabled={!ready}
              onClick={() => picked && onSend(picked, params.map((p) => p.trim()), preview)}
              className="flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--chat-brand)] text-[15px] font-semibold text-white disabled:opacity-50"
            >
              <SendIcon size={20} className="-scale-x-100" />
              {t.send}
            </button>
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
