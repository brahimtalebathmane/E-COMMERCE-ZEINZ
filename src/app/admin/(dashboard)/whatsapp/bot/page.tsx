import Link from "next/link";
import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminBadge, AdminCard, AdminKpiTile, AdminPageHeader } from "@/components/admin/ui";
import type { BotSettingsRow } from "@/lib/whatsapp/bot-admin";
import { callWaBot, type WaBotHealth } from "@/lib/whatsapp/wa-bot-client";
import { WhatsAppTabs } from "../WhatsAppTabs";
import { BotSettingsForm } from "./BotSettingsForm";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

type CostRow = { day: string; runs: number; live_runs: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; cost_usd: number };
type RunRow = { id: string; conversation_id: string | null; dry_run: boolean; outcome: string; skip_reason: string | null; model_calls: number; cost_usd: number; latency_ms: number | null; error: string | null; created_at: string };

const OUTCOME_LABEL: Record<string, string> = {
  replied: "ردّ",
  handoff: "حوّل لموظف",
  voice_note: "رسالة صوتية",
  fallback: "رسالة خطأ",
  failed: "فشل الإرسال",
  discarded: "أُلغي الرد",
  skipped: "تخطّى",
  dry_run: "تجربة",
};

const usd = (n: number) => `$${Number(n).toFixed(4)}`;

async function health(): Promise<WaBotHealth | { error: string }> {
  try {
    return await callWaBot<WaBotHealth>({ action: "ping_app" }, 15_000);
  } catch (error) {
    return { error: error instanceof Error ? error.message : "wa-bot unreachable" };
  }
}

export default async function BotSettingsPage() {
  await enforceAdminRoute();
  await assertPermission(PERMISSIONS.manage_whatsapp_bot);
  const supabase = createServiceClient();
  const [settingsRes, costRes, runsRes, check] = await Promise.all([
    supabase.from("bot_settings").select("*").maybeSingle(),
    supabase.rpc("bot_cost_by_day", { p_days: 30 }),
    supabase
      .from("bot_runs")
      .select("id, conversation_id, dry_run, outcome, skip_reason, model_calls, cost_usd, latency_ms, error, created_at")
      .order("created_at", { ascending: false })
      .limit(20),
    health(),
  ]);
  const settings = settingsRes.data as BotSettingsRow | null;
  const cost = ((costRes.data ?? []) as CostRow[]).map((r) => ({ ...r, cost_usd: Number(r.cost_usd) }));
  const runs = (runsRes.data ?? []) as RunRow[];
  const total30 = cost.reduce((s, r) => s + r.cost_usd, 0);
  const today = cost.find((r) => r.day === new Date().toISOString().slice(0, 10));
  const live30 = cost.reduce((s, r) => s + Number(r.live_runs), 0);

  return (
    <div className="space-y-6">
      <AdminPageHeader title="بوت واتساب" subtitle="يرد البوت على العملاء من القواعد وبيانات المنتجات، ويحوّل إلى موظف عند الحاجة." />
      <WhatsAppTabs active="bot" />

      <AdminCard title="الحالة">
        {"error" in check ? (
          <p className="admin-alert-error">تعذّر الوصول إلى دالة البوت: {check.error}</p>
        ) : (
          <ul className="grid gap-2 sm:grid-cols-3">
            {[
              {
                ok: check.missingSecrets.length === 0,
                warn: false,
                text: check.missingSecrets.length ? `أسرار ناقصة: ${check.missingSecrets.join("، ")}` : "الأسرار موجودة",
              },
              {
                ok: check.app.ok,
                warn: false,
                text: check.app.ok ? "الاتصال بالموقع يعمل" : `الاتصال بالموقع لا يعمل (${check.app.status})`,
              },
              ...(settings
                ? [
                    {
                      ok: settings.enabled && !settings.whitelist_mode,
                      warn: settings.enabled && settings.whitelist_mode,
                      text: !settings.enabled
                        ? "البوت متوقف"
                        : settings.whitelist_mode
                          ? `يرد على الأرقام المسموح بها فقط (${settings.whitelist_numbers.length})`
                          : "يرد على كل العملاء",
                    },
                  ]
                : []),
            ].map((item) => (
              <li key={item.text} className="flex items-center gap-2.5 rounded-xl bg-fill px-3 py-2.5 text-[14px]">
                <span
                  aria-hidden
                  className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                    item.ok ? "bg-[var(--success)]" : item.warn ? "bg-[var(--warning)]" : "bg-[var(--danger)]"
                  }`}
                />
                <span className="min-w-0 font-medium">{item.text}</span>
              </li>
            ))}
          </ul>
        )}
      </AdminCard>

      {settings ? <BotSettingsForm settings={settings} /> : <AdminCard><p className="text-sm text-danger">إعدادات البوت غير موجودة (الترحيل 087).</p></AdminCard>}

      <AdminCard title="التكلفة (تقديرية)">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <AdminKpiTile label="اليوم" value={usd(today?.cost_usd ?? 0)} />
          <AdminKpiTile label="آخر 30 يوماً" value={usd(total30)} />
          <AdminKpiTile label="ردود حقيقية (30 يوماً)" value={String(live30)} />
          <AdminKpiTile label="متوسط تكلفة الرد" value={usd(live30 ? total30 / live30 : 0)} />
        </div>
        {cost.length ? (
          <>
          <ul className="mt-4 space-y-1.5 md:hidden">
            {cost.slice(0, 14).map((r) => {
              const max = Math.max(...cost.slice(0, 14).map((x) => x.cost_usd), 0.0001);
              return (
                <li key={r.day} className="flex items-center gap-3 text-[13px]">
                  <span className="w-12 shrink-0 tabular-nums text-muted" dir="ltr">{r.day.slice(5)}</span>
                  <span className="relative h-2.5 flex-1 overflow-hidden rounded-full bg-fill">
                    <span
                      className="absolute inset-y-0 start-0 rounded-full bg-[var(--accent)]"
                      style={{ width: `${Math.max(3, (r.cost_usd / max) * 100)}%` }}
                    />
                  </span>
                  <span className="w-14 shrink-0 text-end font-semibold tabular-nums" dir="ltr">{usd(r.cost_usd)}</span>
                </li>
              );
            })}
          </ul>
          <div className="mt-4 hidden overflow-x-auto md:block">
            <table className="w-full text-sm">
              <thead>
                <tr className="admin-eyebrow">
                  <th className="p-2 text-start">اليوم</th>
                  <th className="p-2 text-start">تشغيلات</th>
                  <th className="p-2 text-start">رموز داخلة</th>
                  <th className="p-2 text-start">من الذاكرة المؤقتة</th>
                  <th className="p-2 text-start">رموز خارجة</th>
                  <th className="p-2 text-start">التكلفة</th>
                </tr>
              </thead>
              <tbody>
                {cost.slice(0, 14).map((r) => (
                  <tr key={r.day} className="border-t border-line">
                    <td className="p-2" dir="ltr">{r.day}</td>
                    <td className="p-2">{r.runs} ({r.live_runs} حقيقية)</td>
                    <td className="p-2">{Number(r.input_tokens).toLocaleString("en")}</td>
                    <td className="p-2">{Number(r.cache_read_tokens).toLocaleString("en")}</td>
                    <td className="p-2">{Number(r.output_tokens).toLocaleString("en")}</td>
                    <td className="p-2" dir="ltr">{usd(r.cost_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </>
        ) : (
          <p className="mt-3 text-sm text-muted">لا توجد تشغيلات بعد.</p>
        )}
      </AdminCard>

      <AdminCard title="آخر التشغيلات">
        {runs.length ? (
          <ul className="divide-y divide-line text-sm">
            {runs.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
                <AdminBadge size="sm" hue={r.outcome === "replied" ? "emerald" : r.outcome === "handoff" || r.outcome === "voice_note" ? "amber" : r.outcome === "failed" || r.outcome === "fallback" ? "red" : "slate"}>
                  {OUTCOME_LABEL[r.outcome] ?? r.outcome}
                </AdminBadge>
                <span className="tabular-nums text-muted" dir="ltr">{new Date(r.created_at).toISOString().slice(5, 16).replace("T", " ")}</span>
                <span dir="ltr">{usd(Number(r.cost_usd))}</span>
                {r.latency_ms != null ? <span className="text-muted">{(r.latency_ms / 1000).toFixed(1)} ث</span> : null}
                {r.conversation_id ? (
                  <Link className="ms-auto text-[13px] font-semibold text-brand hover:underline" href={`/admin/whatsapp/${r.conversation_id}`}>فتح المحادثة</Link>
                ) : null}
                {r.skip_reason ? <span className="text-muted">({r.skip_reason})</span> : null}
                {r.error ? <span className="w-full truncate text-xs text-danger" dir="ltr">{r.error}</span> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted">لا توجد تشغيلات بعد.</p>
        )}
      </AdminCard>
    </div>
  );
}
