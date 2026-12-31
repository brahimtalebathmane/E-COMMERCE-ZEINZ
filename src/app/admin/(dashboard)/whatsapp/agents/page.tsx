import Link from "next/link";
import { assertAnyPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import type { AgentRow } from "@/lib/automation/agents";
import { WhatsAppTabs } from "../WhatsAppTabs";
import { AgentsEditor } from "./AgentsEditor";
import { ZonesEditor, type ZoneRow } from "./ZonesEditor";
import { DELIVERY_STATE_LABEL } from "../../orders/OrderAutomationPanel";
import { enforceAdminRoute } from "@/lib/auth/route-guard";
import { CANCEL_PERIODS, parseCancelPeriod, type AgentCancelStats } from "@/lib/automation/cancel-rate";

export const dynamic = "force-dynamic";

type BoardRow = {
  id: string;
  customer_name: string | null;
  delivery_area: string | null;
  delivery_state: string;
  postponed_until: string | null;
  call_attempts: number;
  total_price: number;
  offered_at: string | null;
  automation_alert: string | null;
  products: { name_ar: string } | null;
  treasury_parties: { name: string } | null;
};

const FILTERS: Array<{ key: string; label: string }> = [
  { key: "", label: "كل الجارية" },
  { key: "unaccepted", label: "غير مقبول" },
  { key: "postponed", label: "مؤجل" },
  { key: "no_answer", label: "لم يرد" },
];

export default async function AgentsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await enforceAdminRoute();
  await assertAnyPermission([PERMISSIONS.manage_whatsapp_bot, PERMISSIONS.manage_treasury]);
  const sp = await searchParams;
  const filter = typeof sp.f === "string" ? sp.f : "";
  const period = parseCancelPeriod(sp.period);
  const supabase = createServiceClient();
  let board = supabase
    .from("orders")
    .select(
      "id, customer_name, delivery_area, delivery_state, postponed_until, call_attempts, total_price, offered_at, automation_alert, products(name_ar), treasury_parties!orders_delivery_agent_id_fkey(name)",
    )
    .is("deleted_at", null)
    .order("offered_at", { ascending: true })
    .limit(200);
  if (filter === "unaccepted") board = board.eq("delivery_state", "offered").is("delivery_agent_id", null);
  else if (filter === "postponed" || filter === "no_answer") board = board.eq("delivery_state", filter);
  else board = board.in("delivery_state", ["offered", "accepted", "no_answer", "postponed"]);

  const [agentsRes, boardRes, statsRes, zonesRes, zoneCountsRes, unmatchedRes] = await Promise.all([
    supabase
      .from("treasury_parties")
      .select("id, name, phone, whatsapp_phone, default_delivery_fee, is_available, available_since, dispatch_enabled, is_active, is_default_delivery_agent, delivery_languages")
      .eq("type", "delivery_agent")
      .order("name"),
    board,
    supabase.rpc("delivery_agent_cancel_stats", { p_period: period }),
    // 154: delivery zones (one agent per zone), orders per zone and the areas matching no zone.
    supabase.from("delivery_zones").select("id, name, aliases, kind, agent_id, sort").order("sort").order("name"),
    supabase.rpc("delivery_zones_counts", { p_days: 30 }),
    supabase.rpc("delivery_zones_unmatched", { p_days: 30 }),
  ]);
  const zoneCounts: Record<string, number> = {};
  for (const c of (zoneCountsRes.data ?? []) as Array<{ zone_id: string; orders: number }>) zoneCounts[c.zone_id] = Number(c.orders);
  const zones: ZoneRow[] = ((zonesRes.data ?? []) as Array<Omit<ZoneRow, "orders">>).map((z) => ({
    ...z,
    aliases: z.aliases ?? [],
    orders: zoneCounts[z.id] ?? 0,
  }));
  const unmatched = ((unmatchedRes.data ?? []) as Array<{ area: string; orders: number }>).map((u) => ({ area: u.area, orders: Number(u.orders) }));
  const statsByAgent: Record<string, AgentCancelStats> = {};
  for (const s of (statsRes.data ?? []) as AgentCancelStats[]) statsByAgent[s.agent_id] = s;
  const linkFor = (params: { f?: string; period?: string }) => {
    const q = new URLSearchParams();
    if (params.f) q.set("f", params.f);
    if (params.period && params.period !== "all") q.set("period", params.period);
    const qs = q.toString();
    return qs ? `/admin/whatsapp/agents?${qs}` : "/admin/whatsapp/agents";
  };
  const agents = (agentsRes.data ?? []) as AgentRow[];
  const rows = (boardRes.data ?? []) as unknown as BoardRow[];

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="المندوبون"
        subtitle="رقم واتساب كل مندوب وسعر توصيله. المندوب يرسل «بدء» ليصير متاحاً (حتى منتصف الليل)، فتصله الطلبات المؤكدة ويحدّث حالتها من واتساب. يعمل فقط عند تفعيل مفتاح «إرسال الطلبات للمندوبين»."
      />
      <WhatsAppTabs active="agents" />
      {agentsRes.error ? (
        <AdminCard>
          <p className="text-sm text-danger">تعذّر تحميل المندوبين: {agentsRes.error.message}</p>
        </AdminCard>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] font-semibold text-muted">معدل الإلغاء</span>
            {CANCEL_PERIODS.map((p) => (
              <Link
                key={p.key}
                href={linkFor({ f: filter, period: p.key })}
                aria-current={period === p.key ? "page" : undefined}
                className="admin-chip"
                data-active={period === p.key}
              >
                {p.label}
              </Link>
            ))}
            {statsRes.error ? <span className="text-xs text-danger">تعذّر حساب معدل الإلغاء: {statsRes.error.message}</span> : null}
          </div>
          <AgentsEditor
            stats={statsRes.error ? null : statsByAgent} agents={agents.map((a) => ({ ...a, default_delivery_fee: a.default_delivery_fee === null ? null : Number(a.default_delivery_fee) }))}
          />
          <ZonesEditor
            zones={zones}
            agents={agents.filter((a) => a.is_active).map((a) => ({ id: a.id, name: a.name, is_active: a.is_active, dispatch_enabled: a.dispatch_enabled }))}
            unmatched={unmatched}
            error={zonesRes.error?.message ?? null}
          />
        </>
      )}

      <AdminCard>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <h2 className="admin-section-title w-full md:w-auto">الطلبات عند المندوبين</h2>
          {FILTERS.map((f) => (
            <Link
              key={f.key}
              href={linkFor({ f: f.key, period })}
              aria-current={filter === f.key ? "page" : undefined}
              className="admin-chip"
              data-active={filter === f.key}
            >
              {f.label}
            </Link>
          ))}
        </div>
        {rows.length === 0 ? (
          <p className="text-sm text-muted">لا توجد طلبات.</p>
        ) : (
          <>
          <ul className="-mx-4 divide-y divide-line md:hidden">
            {rows.map((o) => (
              <li key={o.id} className="px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-[15px] font-semibold">{o.customer_name ?? "—"}</p>
                    <p className="mt-0.5 truncate text-[13px] text-muted">{o.products?.name_ar ?? "—"} · {o.delivery_area ?? "—"}</p>
                  </div>
                  <span className="shrink-0 text-[15px] font-bold tabular-nums" dir="ltr">{Number(o.total_price)}</span>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[12px]">
                  <span className="rounded-full bg-[var(--hue-sky-bg)] px-2 py-0.5 font-medium text-[var(--hue-sky-fg)]">
                    {o.delivery_state === "offered" && !o.treasury_parties ? "غير مقبول" : (DELIVERY_STATE_LABEL[o.delivery_state] ?? o.delivery_state)}
                    {o.delivery_state === "postponed" && o.postponed_until ? ` — ${o.postponed_until.slice(0, 16).replace("T", " ")}` : ""}
                  </span>
                  <span className="text-muted">🛵 {o.treasury_parties?.name ?? "—"}</span>
                  {o.call_attempts ? <span className="text-muted">· {o.call_attempts} محاولة</span> : null}
                </div>
                {o.automation_alert ? <p className="mt-1.5 text-[12px] text-danger">⚠️ {o.automation_alert}</p> : null}
              </li>
            ))}
          </ul>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-sm">
              <thead className="border-b border-line text-[12px] text-muted">
                <tr>
                  <th className="p-2 text-start">المنتج</th>
                  <th className="p-2 text-start">الزبون / المنطقة</th>
                  <th className="p-2 text-start">الحالة</th>
                  <th className="p-2 text-start">المندوب</th>
                  <th className="p-2 text-start">المبلغ</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((o) => (
                  <tr key={o.id} className="border-t border-line">
                    <td className="p-2">{o.products?.name_ar ?? "—"}</td>
                    <td className="p-2">
                      {o.customer_name ?? "—"} · {o.delivery_area ?? "—"}
                    </td>
                    <td className="p-2">
                      {o.delivery_state === "offered" && !o.treasury_parties ? "غير مقبول" : (DELIVERY_STATE_LABEL[o.delivery_state] ?? o.delivery_state)}
                      {o.delivery_state === "postponed" && o.postponed_until ? ` — ${o.postponed_until.slice(0, 16).replace("T", " ")}` : ""}
                      {o.call_attempts ? ` · ${o.call_attempts} محاولة` : ""}
                      {o.automation_alert ? <span className="block text-xs text-danger">⚠️ {o.automation_alert}</span> : null}
                    </td>
                    <td className="p-2">{o.treasury_parties?.name ?? "—"}</td>
                    <td className="p-2 tabular-nums">{Number(o.total_price)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </>
        )}
      </AdminCard>
    </div>
  );
}
