"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { AdminActionMenu, AdminBadge, AdminButton, AdminCard, AdminInput, AdminTextarea } from "@/components/admin/ui";
import { saveBotRuleAction, setBotRuleStateAction } from "../actions";

export type RuleRow = {
  id: string;
  title: string;
  content: string;
  category: string | null;
  is_active: boolean;
  sort_order: number;
  deleted_at: string | null;
  updated_at: string;
};

export type RuleHistoryRow = {
  id: string;
  rule_id: string;
  action: "create" | "update" | "delete" | "restore";
  title: string;
  content: string;
  category: string | null;
  is_active: boolean;
  changed_by: string | null;
  changed_at: string;
};

const ACTION_LABEL: Record<RuleHistoryRow["action"], string> = {
  create: "إنشاء",
  update: "تعديل",
  delete: "حذف",
  restore: "استرجاع",
};

type Draft = { title: string; content: string; category: string; sortOrder: number; isActive: boolean };

const when = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace("T", " ");

function RuleEditor({ initial, onCancel, onSave, pending }: { initial: Draft; onCancel: () => void; onSave: (d: Draft) => void; pending: boolean }) {
  const [d, setD] = useState(initial);
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-[1fr_180px_120px]">
        <AdminInput label="العنوان" value={d.title} onChange={(e) => setD({ ...d, title: e.target.value })} />
        <AdminInput label="التصنيف" value={d.category} onChange={(e) => setD({ ...d, category: e.target.value })} />
        <AdminInput label="الترتيب" type="number" value={d.sortOrder} onChange={(e) => setD({ ...d, sortOrder: Number(e.target.value) })} />
      </div>
      <AdminTextarea label="نص القاعدة" className="min-h-[140px]" value={d.content} onChange={(e) => setD({ ...d, content: e.target.value })} />
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={d.isActive} onChange={(e) => setD({ ...d, isActive: e.target.checked })} />
        مفعّلة
      </label>
      <div className="flex gap-2">
        <AdminButton onClick={() => onSave(d)} disabled={pending}>
          {pending ? "جارٍ الحفظ…" : "حفظ"}
        </AdminButton>
        <AdminButton variant="ghost" onClick={onCancel} disabled={pending}>
          إلغاء
        </AdminButton>
      </div>
    </div>
  );
}

export function RulesView({ rules, history }: { rules: RuleRow[]; history: RuleHistoryRow[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [openHistory, setOpenHistory] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const toggleExpanded = (id: string) =>
    setExpanded((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const live = rules.filter((r) => !r.deleted_at);
  const deleted = rules.filter((r) => r.deleted_at);

  const save = (id: string | null, d: Draft) =>
    start(async () => {
      const r = await saveBotRuleAction(id, d);
      if (!r.ok) return setError(r.error);
      setError(null);
      setEditing(null);
      router.refresh();
    });

  const state = (id: string, op: "enable" | "disable" | "delete" | "restore") =>
    start(async () => {
      if (op === "delete" && !window.confirm("حذف القاعدة؟ يمكن استرجاعها لاحقاً.")) return;
      const r = await setBotRuleStateAction(id, op);
      if (!r.ok) return setError(r.error);
      setError(null);
      router.refresh();
    });

  const historyFor = (id: string) => history.filter((h) => h.rule_id === id);

  return (
    <div className="space-y-4">
      {error ? <p className="text-sm text-danger">{error}</p> : null}
      {editing === "new" ? (
        <AdminCard title="قاعدة جديدة">
          <RuleEditor
            initial={{ title: "", content: "", category: "", sortOrder: (live.at(-1)?.sort_order ?? 0) + 10, isActive: true }}
            onCancel={() => setEditing(null)}
            onSave={(d) => save(null, d)}
            pending={pending}
          />
        </AdminCard>
      ) : (
        <AdminButton className="w-full md:w-auto" onClick={() => setEditing("new")}>+ قاعدة جديدة</AdminButton>
      )}

      {live.map((rule) => (
        <AdminCard key={rule.id}>
          {editing === rule.id ? (
            <RuleEditor
              initial={{ title: rule.title, content: rule.content, category: rule.category ?? "", sortOrder: rule.sort_order, isActive: rule.is_active }}
              onCancel={() => setEditing(null)}
              onSave={(d) => save(rule.id, d)}
              pending={pending}
            />
          ) : (
            <div className="space-y-3">
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <h3 className="text-[16px] font-semibold">{rule.title}</h3>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <AdminBadge size="sm" hue={rule.is_active ? "emerald" : "slate"}>{rule.is_active ? "مفعّلة" : "معطّلة"}</AdminBadge>
                    {rule.category ? <AdminBadge size="sm" hue="sky" dot={false}>{rule.category}</AdminBadge> : null}
                    <span className="text-[12px] text-muted">ترتيب <span dir="ltr">{rule.sort_order}</span></span>
                  </div>
                </div>
                <AdminActionMenu
                  title={rule.title}
                  items={[
                    { label: `السجل (${historyFor(rule.id).length})`, onSelect: () => setOpenHistory(openHistory === rule.id ? null : rule.id) },
                    { label: "حذف", tone: "danger", disabled: pending, onSelect: () => state(rule.id, "delete") },
                  ]}
                />
              </div>
              <div className="rounded-xl bg-fill p-3">
                <p className={`whitespace-pre-wrap text-[14px] leading-relaxed ${rule.is_active ? "" : "text-muted"} ${expanded.has(rule.id) ? "" : "line-clamp-4"}`}>
                  {rule.content}
                </p>
                {rule.content.split("\n").length > 4 || rule.content.length > 260 ? (
                  <button type="button" onClick={() => toggleExpanded(rule.id)} className="mt-1.5 text-[13px] font-semibold text-brand">
                    {expanded.has(rule.id) ? "عرض أقل" : "عرض النص كاملاً"}
                  </button>
                ) : null}
              </div>
              <div className="flex gap-2">
                <AdminButton variant="sm-ghost" className="flex-1 md:flex-none" onClick={() => setEditing(rule.id)} disabled={pending}>تعديل</AdminButton>
                <AdminButton variant="sm-ghost" className="flex-1 md:flex-none" onClick={() => state(rule.id, rule.is_active ? "disable" : "enable")} disabled={pending}>
                  {rule.is_active ? "تعطيل" : "تفعيل"}
                </AdminButton>
              </div>
              {openHistory === rule.id ? <History rows={historyFor(rule.id)} /> : null}
            </div>
          )}
        </AdminCard>
      ))}

      {deleted.length ? (
        <AdminCard title={`قواعد محذوفة (${deleted.length})`}>
          <ul className="space-y-3">
            {deleted.map((rule) => (
              <li key={rule.id} className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-muted line-through">{rule.title}</span>
                  <AdminButton variant="sm-ghost" onClick={() => state(rule.id, "restore")} disabled={pending}>استرجاع</AdminButton>
                  <AdminButton variant="sm-ghost" onClick={() => setOpenHistory(openHistory === rule.id ? null : rule.id)}>السجل</AdminButton>
                </div>
                {openHistory === rule.id ? <History rows={historyFor(rule.id)} /> : null}
              </li>
            ))}
          </ul>
        </AdminCard>
      ) : null}
    </div>
  );
}

function History({ rows }: { rows: RuleHistoryRow[] }) {
  if (!rows.length) return <p className="text-sm text-muted">لا يوجد سجل.</p>;
  return (
    <ol className="space-y-2 border-s-2 border-line ps-3 text-sm">
      {rows.map((h) => (
        <li key={h.id}>
          <div className="flex flex-wrap items-center gap-2">
            <AdminBadge size="sm" hue={h.action === "delete" ? "red" : h.action === "create" ? "emerald" : "sky"}>{ACTION_LABEL[h.action]}</AdminBadge>
            <span className="text-muted" dir="ltr">{when(h.changed_at)}</span>
            {!h.is_active ? <span className="text-xs text-muted">(معطّلة)</span> : null}
          </div>
          <p className="mt-1 font-semibold">{h.title}</p>
          <p className="whitespace-pre-wrap text-muted">{h.content}</p>
        </li>
      ))}
    </ol>
  );
}
