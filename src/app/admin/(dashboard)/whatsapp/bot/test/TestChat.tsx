"use client";

import { useState, useTransition } from "react";
import { AdminBadge, AdminButton, AdminCard, AdminInput } from "@/components/admin/ui";
import type { WaBotTestResult, WaBotTestTurn } from "@/lib/whatsapp/wa-bot-client";
import { testBotAction } from "../actions";

type Bubble = WaBotTestTurn & { images?: Array<{ url: string; caption: string }>; meta?: WaBotTestResult };

const TOOL_LABEL: Record<string, string> = {
  send_product_image: "إرسال صورة",
  record_area: "تسجيل المنطقة",
  create_order: "إنشاء طلب",
  handoff_to_human: "تحويل لموظف",
  opt_out: "إيقاف الرسائل",
  notify_team: "تنبيه الفريق",
  no_reply: "دون رد",
  auto_product_image: "صورة تلقائية",
  reply_check: "رد مرفوض وأعيد",
};

export function TestChat() {
  const [pending, start] = useTransition();
  const [bubbles, setBubbles] = useState<Bubble[]>([]);
  const [draft, setDraft] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const totalCost = bubbles.reduce((s, b) => s + (b.meta?.costUsd ?? 0), 0);

  const send = () => {
    const text = draft.trim();
    if (!text || pending) return;
    const next: Bubble[] = [...bubbles, { role: "customer", text }];
    setBubbles(next);
    setDraft("");
    setError(null);
    start(async () => {
      const r = await testBotAction(
        next.map((b) => ({ role: b.role, text: b.text })),
        name.trim() || null,
      );
      if (!r.ok) {
        setError(r.error);
        return;
      }
      setBubbles([...next, { role: "bot", text: r.result.reply || "(بدون رد)", images: r.result.images, meta: r.result }]);
    });
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_280px]">
      <AdminCard noPadding>
        <div className="flex max-h-[60vh] min-h-[320px] flex-col gap-3 overflow-y-auto p-4">
          {bubbles.length === 0 ? (
            <p className="m-auto text-sm text-[var(--muted)]">اكتب رسالة كأنك عميل، مثلاً: «السلام عليكم، بكم الساعة؟»</p>
          ) : null}
          {bubbles.map((b, i) => (
            <div key={i} className={`flex flex-col gap-1 ${b.role === "customer" ? "items-start" : "items-end"}`}>
              {b.images?.map((img) => (
                <figure key={img.url} className="max-w-[220px] overflow-hidden rounded-xl border border-[var(--admin-border)]">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={img.url} alt="" className="w-full" />
                  <figcaption className="px-2 py-1 text-xs">{img.caption}</figcaption>
                </figure>
              ))}
              <div
                className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-3 py-2 text-sm ${
                  b.role === "customer" ? "bg-[var(--fill)]" : "bg-[var(--hue-emerald-bg)]"
                }`}
              >
                {b.text}
              </div>
              {b.meta ? (
                <div className="flex max-w-[85%] flex-wrap justify-end gap-1">
                  {b.meta.toolCalls.map((t, j) => (
                    <AdminBadge key={j} size="sm" hue={t.ok ? "sky" : "red"}>
                      {TOOL_LABEL[t.name] ?? t.name}
                      {t.ok ? "" : " ✗"}
                    </AdminBadge>
                  ))}
                  {b.meta.handoff ? <AdminBadge size="sm" hue="amber">حُوّل: {b.meta.handoff}</AdminBadge> : null}
                  {b.meta.noReply ? <AdminBadge size="sm" hue="amber">لا يُرسل شيء: {b.meta.noReply}</AdminBadge> : null}
                  {(b.meta.notices ?? []).map((n, j) => (
                    <AdminBadge key={`n${j}`} size="sm" hue="amber">
                      تنبيه: {n}
                    </AdminBadge>
                  ))}
                  {b.meta.order ? <AdminBadge size="sm" hue="emerald">طلب تجريبي: {b.meta.order.total}</AdminBadge> : null}
                  <span className="text-xs text-[var(--muted)]" dir="ltr">
                    ${b.meta.costUsd.toFixed(5)} · {b.meta.modelCalls} call(s) · cache {b.meta.usage.cache_read_input_tokens}
                  </span>
                  {b.meta.error ? <span className="w-full text-end text-xs text-[var(--danger)]" dir="ltr">{b.meta.error}</span> : null}
                </div>
              ) : null}
            </div>
          ))}
          {pending ? <p className="self-end text-sm text-[var(--muted)]">البوت يكتب…</p> : null}
        </div>
        <form
          className="flex gap-2 border-t border-[var(--admin-border)] p-3"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <input
            className="admin-input flex-1"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="رسالة العميل…"
            disabled={pending}
          />
          <AdminButton type="submit" disabled={pending || !draft.trim()}>
            إرسال
          </AdminButton>
        </form>
      </AdminCard>

      <AdminCard title="خيارات">
        <div className="space-y-3">
          <AdminInput label="اسم العميل (اختياري)" value={name} onChange={(e) => setName(e.target.value)} />
          <p className="text-sm text-[var(--muted)]" dir="ltr">
            Total: ${totalCost.toFixed(5)}
          </p>
          {error ? <p className="text-sm text-[var(--danger)]">{error}</p> : null}
          <AdminButton
            variant="ghost"
            onClick={() => {
              setBubbles([]);
              setError(null);
            }}
            disabled={pending}
          >
            محادثة جديدة
          </AdminButton>
        </div>
      </AdminCard>
    </div>
  );
}
