"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { AdminBadge, AdminButton, AdminCard } from "@/components/admin/ui";
import { deleteZoneAction, saveZoneAction } from "./actions";

export type ZoneRow = {
  id: string;
  name: string;
  aliases: string[];
  kind: "district" | "interior";
  agent_id: string | null;
  orders: number;
};

type AgentOption = { id: string; name: string; is_active: boolean; dispatch_enabled: boolean };

const input = "admin-input !min-h-[40px]";

function ZoneLine({ zone, agents }: { zone: ZoneRow; agents: AgentOption[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [name, setName] = useState(zone.name);
  const [aliases, setAliases] = useState(zone.aliases.join("، "));
  const [agentId, setAgentId] = useState(zone.agent_id ?? "");
  const dirty = name !== zone.name || aliases !== zone.aliases.join("، ") || agentId !== (zone.agent_id ?? "");
  const agent = agents.find((a) => a.id === zone.agent_id);

  const save = () =>
    start(async () => {
      const r = await saveZoneAction(zone.id, { name, aliases, agentId: agentId || null });
      if (r.ok) {
        toast.success("تم الحفظ.");
        router.refresh();
      } else toast.error(r.error);
    });
  const remove = () =>
    start(async () => {
      if (!window.confirm(`حذف منطقة «${zone.name}»؟`)) return;
      const r = await deleteZoneAction(zone.id);
      if (r.ok) router.refresh();
      else toast.error(r.error);
    });

  return (
    <li className="py-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="font-semibold">{zone.name}</span>
        {zone.kind === "interior" ? <AdminBadge hue="violet">كل طلبات الداخل</AdminBadge> : null}
        <span className="text-[12px] text-muted">{zone.orders} طلب في 30 يومًا</span>
        {agent ? (
          <AdminBadge hue={agent.dispatch_enabled && agent.is_active ? "emerald" : "amber"}>
            🛵 {agent.name}
            {agent.dispatch_enabled && agent.is_active ? "" : " (لا يستلم الطلبات)"}
          </AdminBadge>
        ) : (
          <AdminBadge hue="slate">لكل المندوبين</AdminBadge>
        )}
      </div>
      <div className="grid gap-2 sm:grid-cols-[1fr_2fr_1fr_auto]">
        <label className="block space-y-1 text-xs font-semibold">
          الاسم
          <input className={input} value={name} onChange={(e) => setName(e.target.value)} disabled={pending || zone.kind === "interior"} />
        </label>
        <label className="block space-y-1 text-xs font-semibold">
          كتابات أخرى يكتبها الزبائن (بفاصلة)
          <input
            className={input}
            value={aliases}
            placeholder={zone.kind === "interior" ? "—" : "مثال: تيارة، Teyarett"}
            onChange={(e) => setAliases(e.target.value)}
            disabled={pending || zone.kind === "interior"}
          />
        </label>
        <label className="block space-y-1 text-xs font-semibold">
          المندوب المسؤول
          <select className={input} value={agentId} onChange={(e) => setAgentId(e.target.value)} disabled={pending}>
            <option value="">— لكل المندوبين —</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.dispatch_enabled && a.is_active ? "" : " (لا يستلم الطلبات)"}
              </option>
            ))}
          </select>
        </label>
        <div className="flex items-end gap-2">
          <AdminButton onClick={save} disabled={pending || !dirty}>
            حفظ
          </AdminButton>
          {zone.kind === "district" ? (
            <AdminButton variant="ghost" onClick={remove} disabled={pending}>
              حذف
            </AdminButton>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function NewZone({ agents }: { agents: AgentOption[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [name, setName] = useState("");
  const [aliases, setAliases] = useState("");
  const [agentId, setAgentId] = useState("");
  const add = () =>
    start(async () => {
      const r = await saveZoneAction(null, { name, aliases, agentId: agentId || null });
      if (r.ok) {
        toast.success("أُضيفت المنطقة.");
        setName("");
        setAliases("");
        setAgentId("");
        router.refresh();
      } else toast.error(r.error);
    });
  return (
    <div className="mt-3 grid gap-2 border-t border-line pt-3 sm:grid-cols-[1fr_2fr_1fr_auto]">
      <label className="block space-y-1 text-xs font-semibold">
        منطقة جديدة (حي أو مقاطعة)
        <input className={input} value={name} placeholder="مثال: عين الطلح" onChange={(e) => setName(e.target.value)} disabled={pending} />
      </label>
      <label className="block space-y-1 text-xs font-semibold">
        كتابات أخرى (بفاصلة)
        <input className={input} value={aliases} placeholder="مثال: عين طلح، Ain Talh" onChange={(e) => setAliases(e.target.value)} disabled={pending} />
      </label>
      <label className="block space-y-1 text-xs font-semibold">
        المندوب المسؤول
        <select className={input} value={agentId} onChange={(e) => setAgentId(e.target.value)} disabled={pending}>
          <option value="">— لكل المندوبين —</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </label>
      <div className="flex items-end">
        <AdminButton onClick={add} disabled={pending || name.trim().length < 2}>
          إضافة
        </AdminButton>
      </div>
    </div>
  );
}

export function ZonesEditor({
  zones,
  agents,
  unmatched,
  error,
}: {
  zones: ZoneRow[];
  agents: AgentOption[];
  unmatched: Array<{ area: string; orders: number }>;
  error: string | null;
}) {
  return (
    <AdminCard>
      <h2 className="admin-section-title">مناطق التوصيل</h2>
      <p className="mt-1 text-[13px] text-muted">
        كل منطقة لها مندوب واحد: الطلب المؤكد في منطقته يصله مباشرة دون عرضه على غيره. إن لم يكن متاحاً اليوم (لم يرسل «بدء») يُعرض الطلب على كل
        المندوبين كالعادة، وما بقي منه دون مندوب يصله عند «بدء العمل». المنطقة بلا مندوب تبقى لكل المندوبين. إعادة الإرسال من الفريق تبقى لكل المندوبين.
      </p>
      {error ? <p className="mt-2 text-sm text-danger">تعذّر تحميل المناطق: {error}</p> : null}
      <ul className="mt-2 divide-y divide-line">
        {zones.map((z) => (
          <ZoneLine key={`${z.id}-${z.agent_id ?? ""}-${z.name}-${z.aliases.join(",")}`} zone={z} agents={agents} />
        ))}
      </ul>
      <NewZone agents={agents} />
      {unmatched.length ? (
        <div className="mt-4 border-t border-line pt-3">
          <p className="text-xs font-semibold">عناوين نواكشوط في آخر 30 يومًا لا تطابق أي منطقة (أضفها كتابةً أخرى لمنطقتها أو كمنطقة جديدة):</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {unmatched.map((u) => (
              <span key={u.area} className="rounded-full bg-[var(--hue-slate-bg)] text-[var(--hue-slate-fg)] px-2 py-0.5 text-[12px]">
                {u.area} · {u.orders}
              </span>
            ))}
          </div>
        </div>
      ) : null}
    </AdminCard>
  );
}
