"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";
import { toast } from "sonner";
import { useAdminAccess } from "@/components/admin/AdminPermissionsContext";
import { canChangeOrderStatus } from "@/lib/auth/permissions";
import { DUE_KIND_LABEL, fmtAt, REASON_LABEL, reminderLine, RESPONSE_LABEL } from "@/lib/orders/postponed";
import { CANCEL_REASON_LABELS } from "@/lib/orders/cancel-reasons";
import { statusSubline } from "@/lib/orders/display-status";
import { savePostponeSettingsAction } from "./actions";
import { PostponedActions } from "./PostponeControls";

type BeforeItem = {
  postponement_id: string;
  order_id: string;
  short_code: string | null;
  customer_name: string | null;
  phone: string | null;
  wa_conversation_id: string | null;
  total_price: number | null;
  currency: string | null;
  product: string | null;
  reason: string;
  reason_note: string | null;
  due_kind: string;
  due_at: string | null;
  remind_at: string | null;
  reminder_status: string;
  reminder_sent_at: string | null;
  reminder_error: string | null;
  reminder_cancel_reason: string | null;
  response: string | null;
  later_asked_at: string | null;
  close_at: string | null;
  source: string;
  created_at: string;
  auto_cancel_at: string | null;
  reminder_failed: boolean | null;
  section: "today" | "upcoming";
};

type AfterItem = {
  order_id: string;
  short_code: string | null;
  customer_name: string | null;
  phone: string | null;
  wa_conversation_id: string | null;
  total_price: number | null;
  currency: string | null;
  product: string | null;
  postponed_until: string | null;
  agent_name: string | null;
  delivery_agent_id: string | null;
  auto_cancel_at: string | null;
  times: number;
  first_until: string | null;
  section: "today" | "upcoming" | "followup";
};

type NoAnswerItem = {
  order_id: string;
  short_code: string | null;
  customer_name: string | null;
  phone: string | null;
  wa_conversation_id: string | null;
  product: string | null;
  status: string;
  call_attempts: number | null;
  no_answer_at: string | null;
  last_call_attempt_at: string | null;
  auto_cancel_at: string | null;
  agent_name: string | null;
};

type ClosedItem = {
  order_id: string;
  short_code: string | null;
  customer_name: string | null;
  phone: string | null;
  product: string | null;
  updated_at: string;
  reason: string | null;
  cancel_reason: string | null;
};

type StatRow = { key: string; total: number; sold: number; delivered: number; closed: number; open: number };

export type PostponedBoard = {
  before?: BeforeItem[];
  after?: AfterItem[];
  no_answer?: NoAnswerItem[];
  closed?: ClosedItem[];
  by_reason?: StatRow[];
  by_product?: StatRow[];
  settings?: { auto_hours: number; cancel_hours?: number; no_answer_hours?: number; template_status: Record<string, string>; template_checked_at: string | null };
};

type Tab = "today" | "upcoming" | "no_answer" | "followup";

const code = (c: string | null, id: string) => `#${c ?? id.slice(0, 6).toUpperCase()}`;
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");

const TEMPLATE_STATUS_AR: Record<string, string> = {
  APPROVED: "معتمد",
  PENDING: "قيد المراجعة",
  REJECTED: "مرفوض",
  PAUSED: "موقوف",
  DISABLED: "معطّل",
};

export function PostponedView({ board, isOwner, readAt }: { board: PostponedBoard; isOwner: boolean; readAt: string }) {
  const router = useRouter();
  const access = useAdminAccess();
  const mayEdit = canChangeOrderStatus(access, "customer_postponed");
  const [tab, setTab] = useState<Tab>("today");
  const [refreshing, startRefresh] = useTransition();
  const refresh = () => startRefresh(() => router.refresh());

  const before = useMemo(() => board.before ?? [], [board.before]);
  const after = useMemo(() => board.after ?? [], [board.after]);
  const noAnswer = useMemo(() => board.no_answer ?? [], [board.no_answer]);
  const counts = {
    no_answer: noAnswer.length,
    today: before.filter((b) => b.section === "today").length + after.filter((a) => a.section === "today").length,
    upcoming: before.filter((b) => b.section === "upcoming").length + after.filter((a) => a.section === "upcoming").length,
    followup: after.filter((a) => a.section === "followup").length,
  };
  const chips: Array<[Tab, string]> = [
    ["today", "اليوم"],
    ["upcoming", "قادمة"],
    ["no_answer", "لا يرد"],
    ["followup", "تأجيل متكرر"],
  ];
  const shownBefore = before.filter((b) => b.section === tab);
  const shownAfter = after.filter((a) => a.section === tab);
  const shownNoAnswer = tab === "no_answer" ? noAnswer : [];
  const tpl = board.settings?.template_status ?? {};

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {chips.map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            aria-pressed={tab === key}
            className={`min-h-[40px] touch-manipulation rounded-full px-4 text-[14px] font-semibold ${tab === key ? "bg-brand text-white" : "bg-fill text-ink"}`}
          >
            {label} <span className="tabular-nums" dir="ltr">{counts[key]}</span>
          </button>
        ))}
        <button
          type="button"
          onClick={refresh}
          disabled={refreshing}
          className="ms-auto min-h-[40px] touch-manipulation rounded-full px-3 text-[13px] font-semibold text-brand disabled:opacity-60"
        >
          {refreshing ? "جارٍ التحديث…" : "تحديث"}
        </button>
      </div>
      <p className="text-[13px] text-muted">
        {tab === "followup"
          ? "طلبات مؤكدة أجّلها المندوب مرتين، أو مرت 3 أيام على موعدها الأول دون تسليم. تبقى مع المندوب."
          : tab === "no_answer"
            ? "طلبات لم يرد صاحبها على الاتصال. تُلغى تلقائياً بعد 48 ساعة من أول «لا يرد» إلا إذا راسلنا الزبون."
            : "قبل التأكيد: تذكير واتساب واحد، ثم إلغاء تلقائي بعد 48 ساعة من وصوله إذا لم يرد. بعد التأكيد: يتابع المندوب، ولا يُرسل للزبون شيء."}{" "}
        آخر قراءة {fmtAt(readAt)}.
      </p>

      {shownBefore.length === 0 && shownAfter.length === 0 && shownNoAnswer.length === 0 ? <p className="text-sm text-muted">لا شيء في هذا القسم.</p> : null}

      {shownBefore.length > 0 ? (
        <ul className="divide-y divide-line overflow-hidden rounded-[14px] bg-surface">
          {shownBefore.map((b) => (
            <li key={b.postponement_id} className="space-y-1.5 px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Link href={`/admin/orders?open=${b.order_id}`} prefetch={false} className="text-[15px] font-semibold text-ink underline-offset-2 hover:underline" dir="auto">
                  {code(b.short_code, b.order_id)} · {b.product ?? "—"}
                </Link>
                <span className="rounded-full bg-fill px-2 py-0.5 text-[11px] font-semibold text-muted">المسؤول: نحن</span>
                {b.source === "bot" ? <span className="rounded-full bg-fill px-2 py-0.5 text-[11px] text-muted">سجّله البوت</span> : null}
                {b.reminder_failed ? (
                  <span className="rounded-full bg-[var(--hue-red-bg)] px-2 py-0.5 text-[11px] font-semibold text-[var(--hue-red-fg)]">لم يصل التذكير</span>
                ) : null}
              </div>
              <p className="text-[13px] text-muted" dir="auto">
                {b.customer_name ?? "—"}
                {b.phone ? ` · ${b.phone}` : ""}
                {b.wa_conversation_id ? (
                  <>
                    {" · "}
                    <Link href={`/admin/whatsapp/${b.wa_conversation_id}`} prefetch={false} className="text-brand">
                      المحادثة
                    </Link>
                  </>
                ) : null}
              </p>
              <p className="text-[13px]">
                السبب: {REASON_LABEL[b.reason] ?? b.reason}
                {b.reason_note ? ` — ${b.reason_note}` : ""} · الموعد: {DUE_KIND_LABEL[b.due_kind] ?? b.due_kind}
                {b.due_at ? ` (${fmtAt(b.due_at)})` : ""}
              </p>
              <p className="text-[13px]">
                التذكير: {reminderLine(b)}
                {b.response ? ` · ${RESPONSE_LABEL[b.response] ?? b.response}` : ""}
              </p>
              {b.auto_cancel_at ? <p className="text-[12px] font-semibold text-danger">{statusSubline({ status: "customer_postponed", auto_cancel_at: b.auto_cancel_at })}</p> : null}
              {b.reminder_failed ? <p className="text-[12px] text-muted">لن يُلغى تلقائياً لأن التذكير لم يصل. تابعه بنفسك.</p> : null}
              {b.reminder_error && (b.reminder_status === "failed" || b.reminder_status === "waiting_template" || b.reminder_status === "skipped") ? (
                <p className="text-[12px] text-danger">{b.reminder_error}</p>
              ) : null}
              {mayEdit ? <PostponedActions orderId={b.order_id} postponementId={b.postponement_id} reminderStatus={b.reminder_status} onDone={refresh} /> : null}
            </li>
          ))}
        </ul>
      ) : null}

      {shownAfter.length > 0 ? (
        <ul className="divide-y divide-line overflow-hidden rounded-[14px] bg-surface">
          {shownAfter.map((a) => (
            <li key={a.order_id} className="space-y-1 px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Link href={`/admin/orders?open=${a.order_id}`} prefetch={false} className="text-[15px] font-semibold text-ink underline-offset-2 hover:underline" dir="auto">
                  {code(a.short_code, a.order_id)} · {a.product ?? "—"}
                </Link>
                <span className="rounded-full bg-[var(--hue-emerald-bg)] px-2 py-0.5 text-[11px] font-semibold text-[var(--hue-emerald-fg)]">مؤكد</span>
                <span className="rounded-full bg-fill px-2 py-0.5 text-[11px] font-semibold text-muted">
                  {a.agent_name ? `المسؤول: المندوب ${a.agent_name}` : "بلا مندوب بعد"}
                </span>
                {a.section === "followup" ? (
                  <span className="rounded-full bg-[var(--hue-red-bg)] px-2 py-0.5 text-[11px] font-semibold text-[var(--hue-red-fg)]">يحتاج متابعة</span>
                ) : null}
              </div>
              <p className="text-[13px] text-muted" dir="auto">
                {a.customer_name ?? "—"}
                {a.phone ? ` · ${a.phone}` : ""}
              </p>
              <p className="text-[13px]">
                مؤكد، مؤجل إلى {fmtAt(a.postponed_until)} · عدد التأجيلات: {a.times}
                {a.first_until && a.times > 1 ? ` · أول موعد: ${fmtAt(a.first_until)}` : ""}
              </p>
              <p className="text-[12px] text-muted">
                لا يُرسل للزبون شيء؛ {a.agent_name ? "يصل المندوبَ تنبيه في الموعد." : "يصل الفريقَ تنبيه في الموعد."}
              </p>
              {a.auto_cancel_at ? <p className="text-[12px] font-semibold text-danger">{statusSubline({ status: "confirmed", auto_cancel_at: a.auto_cancel_at })}</p> : null}
            </li>
          ))}
        </ul>
      ) : null}

      {shownNoAnswer.length > 0 ? (
        <ul className="divide-y divide-line overflow-hidden rounded-[14px] bg-surface">
          {shownNoAnswer.map((n) => (
            <li key={n.order_id} className="space-y-1 px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Link href={`/admin/orders?open=${n.order_id}`} prefetch={false} className="text-[15px] font-semibold text-ink underline-offset-2 hover:underline" dir="auto">
                  {code(n.short_code, n.order_id)} · {n.product ?? "—"}
                </Link>
                <span className="rounded-full bg-[var(--hue-red-bg)] px-2 py-0.5 text-[11px] font-semibold text-[var(--hue-red-fg)]">لا يرد</span>
                {n.status === "confirmed" ? (
                  <span className="rounded-full bg-[var(--hue-emerald-bg)] px-2 py-0.5 text-[11px] font-semibold text-[var(--hue-emerald-fg)]">مؤكد</span>
                ) : null}
                {n.agent_name ? <span className="rounded-full bg-fill px-2 py-0.5 text-[11px] text-muted">المندوب {n.agent_name}</span> : null}
              </div>
              <p className="text-[13px] text-muted" dir="auto">
                {n.customer_name ?? "—"}
                {n.phone ? (
                  <>
                    {" · "}
                    <a href={`tel:${n.phone}`} className="text-brand" dir="ltr">
                      {n.phone}
                    </a>
                  </>
                ) : null}
                {n.wa_conversation_id ? (
                  <>
                    {" · "}
                    <Link href={`/admin/whatsapp/${n.wa_conversation_id}`} prefetch={false} className="text-brand">
                      المحادثة
                    </Link>
                  </>
                ) : null}
              </p>
              <p className="text-[13px]">
                المحاولات: {n.call_attempts ?? 1}
                {n.last_call_attempt_at ? ` · آخر محاولة ${fmtAt(n.last_call_attempt_at)}` : ""}
              </p>
              {n.auto_cancel_at ? <p className="text-[12px] font-semibold text-danger">{statusSubline({ status: "no_answer", auto_cancel_at: n.auto_cancel_at })}</p> : null}
            </li>
          ))}
        </ul>
      ) : null}

      <Stats byReason={board.by_reason ?? []} byProduct={board.by_product ?? []} />

      {(board.closed ?? []).length > 0 ? (
        <details className="rounded-[14px] bg-surface p-4">
          <summary className="cursor-pointer text-[14px] font-semibold">أُلغي تلقائياً (آخر 14 يومًا) · {(board.closed ?? []).length}</summary>
          <ul className="mt-2 divide-y divide-line">
            {(board.closed ?? []).map((c) => (
              <li key={c.order_id} className="flex flex-wrap items-center gap-2 py-2">
                <Link href={`/admin/orders?open=${c.order_id}`} prefetch={false} className="text-[14px] font-semibold" dir="auto">
                  {code(c.short_code, c.order_id)} · {c.product ?? "—"}
                </Link>
                <span className="text-[12px] text-muted" dir="auto">
                  {c.customer_name ?? "—"} · {c.cancel_reason ? CANCEL_REASON_LABELS[c.cancel_reason] ?? c.cancel_reason : "—"} · {fmtAt(c.updated_at)}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[12px] text-muted">إذا راسلنا الزبون بعد الإلغاء يُفتح له طلب جديد عادي.</p>
        </details>
      ) : null}

      <div className="rounded-[14px] bg-surface p-4 text-[13px]">
        <p className="font-semibold">قالب التذكير (خارج نافذة 24 ساعة): zeinz_postponed_reminder</p>
        <p className="mt-1 text-muted">
          العربية: {TEMPLATE_STATUS_AR[tpl.ar ?? ""] ?? tpl.ar ?? "لم يُقرأ بعد"} · الفرنسية: {TEMPLATE_STATUS_AR[tpl.fr ?? ""] ?? tpl.fr ?? "لم يُقرأ بعد"}
          {board.settings?.template_checked_at ? ` (آخر قراءة ${fmtAt(board.settings.template_checked_at)})` : ""}
        </p>
      </div>

      {isOwner && board.settings ? (
        <OwnerSettings
          autoHours={board.settings.auto_hours}
          cancelHours={board.settings.cancel_hours ?? 48}
          noAnswerHours={board.settings.no_answer_hours ?? 48}
          onSaved={refresh}
        />
      ) : null}
    </div>
  );
}

function Stats({ byReason, byProduct }: { byReason: StatRow[]; byProduct: StatRow[] }) {
  if (byReason.length === 0 && byProduct.length === 0) return null;
  const table = (title: string, rows: StatRow[], label: (k: string) => string) => (
    <div className="overflow-x-auto">
      <p className="mb-1 text-[13px] font-semibold">{title}</p>
      <table className="w-full min-w-[420px] text-[13px]">
        <thead className="text-muted">
          <tr>
            <th className="py-1 text-start font-normal"></th>
            <th className="py-1 text-start font-normal">مؤجلة</th>
            <th className="py-1 text-start font-normal">تحولت إلى بيع</th>
            <th className="py-1 text-start font-normal">سُلّمت</th>
            <th className="py-1 text-start font-normal">أُلغيت</th>
            <th className="py-1 text-start font-normal">مفتوحة</th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {rows.map((r) => (
            <tr key={r.key} className="border-t border-line">
              <td className="py-1" dir="auto">{label(r.key)}</td>
              <td className="py-1">{r.total}</td>
              <td className="py-1 font-semibold">
                {r.sold} ({pct(r.sold, r.total)})
              </td>
              <td className="py-1">{r.delivered}</td>
              <td className="py-1">{r.closed}</td>
              <td className="py-1">{r.open}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  return (
    <div className="space-y-3 rounded-[14px] bg-surface p-4">
      <p className="text-[14px] font-semibold">نسبة المؤجلات التي تحولت إلى بيع (آخر 90 يومًا)</p>
      <p className="text-[12px] text-muted">«تحولت إلى بيع» = الطلب مؤكد أو مُسلَّم الآن. تُحسب كل الطلبات المؤجلة قبل التأكيد بسبب أول تأجيل لها.</p>
      {table("حسب السبب", byReason, (k) => REASON_LABEL[k] ?? k)}
      {table("حسب المنتج", byProduct, (k) => k)}
    </div>
  );
}

function OwnerSettings({ autoHours, cancelHours, noAnswerHours, onSaved }: { autoHours: number; cancelHours: number; noAnswerHours: number; onSaved: () => void }) {
  const [hours, setHours] = useState(String(autoHours));
  const [cancel, setCancel] = useState(String(cancelHours));
  const [noAnswer, setNoAnswer] = useState(String(noAnswerHours));
  const [busy, setBusy] = useState(false);
  return (
    <div className="space-y-2 rounded-[14px] bg-surface p-4 text-[13px]">
      <p className="font-semibold">إعدادات المؤجلات والإلغاء التلقائي (المالك فقط)</p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-muted">
          التذكير التلقائي دون موعد بعد (ساعات)
          <input type="number" min={1} max={72} dir="ltr" value={hours} disabled={busy} onChange={(e) => setHours(e.target.value)} className="admin-input mt-1 !min-h-[40px] max-w-[8rem]" />
        </label>
        <label className="text-muted">
          إلغاء «مؤجل» بعد وصول التذكير بـ (ساعات)
          <input type="number" min={1} max={720} dir="ltr" value={cancel} disabled={busy} onChange={(e) => setCancel(e.target.value)} className="admin-input mt-1 !min-h-[40px] max-w-[8rem]" />
        </label>
        <label className="text-muted">
          إلغاء «لا يرد» بعد أول محاولة بـ (ساعات)
          <input type="number" min={1} max={720} dir="ltr" value={noAnswer} disabled={busy} onChange={(e) => setNoAnswer(e.target.value)} className="admin-input mt-1 !min-h-[40px] max-w-[8rem]" />
        </label>
        <button
          type="button"
          disabled={busy}
          className="min-h-[40px] rounded-xl bg-brand px-4 text-[13px] font-semibold text-white disabled:opacity-50"
          onClick={async () => {
            setBusy(true);
            const r = await savePostponeSettingsAction({ autoHours: Number(hours), cancelHours: Number(cancel), noAnswerHours: Number(noAnswer) });
            setBusy(false);
            if (!r.ok) {
              toast.error(r.error);
              return;
            }
            toast.success("حُفظت الإعدادات.");
            onSaved();
          }}
        >
          حفظ
        </button>
      </div>
    </div>
  );
}
