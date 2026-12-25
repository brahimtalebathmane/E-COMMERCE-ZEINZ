import Link from "next/link";
import { redirect } from "next/navigation";
import { adminAr as a } from "@/locales/admin-ar";
import { AdminBadge, AdminCard, AdminEmptyState, AdminPageHeader } from "@/components/admin/ui";
import { assertOwnerUser } from "@/lib/auth/admin";
import { createServiceClient } from "@/lib/supabase/service";
import { formatDateAr, formatDateTimeAr } from "@/lib/format-date";
import { auditChanges } from "@/lib/owner-edits/patch";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

const t = a.owner;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LIMIT = 300;
const ENTITIES = Object.keys(t.auditEntities) as (keyof typeof t.auditEntities)[];
const HUE = { insert: "sky", update: "amber", delete: "red", restore: "emerald" } as const;

/** Owner only: every owner edit, delete and restore (migration 076's owner_edit_log). */
export default async function OwnerAuditPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string; entity?: string }>;
}) {
  await enforceAdminRoute();
  try {
    await assertOwnerUser();
  } catch {
    redirect("/admin?error=forbidden");
  }
  const params = await searchParams;
  const from = params.from && DATE_RE.test(params.from) ? params.from : "";
  const to = params.to && DATE_RE.test(params.to) ? params.to : "";
  const entity = ENTITIES.includes(params.entity as never) ? (params.entity as (typeof ENTITIES)[number]) : "";

  const service = createServiceClient();
  let query = service
    .from("owner_edit_log")
    .select("id, created_at, actor, entity, entity_id, action, old_data, new_data, reason")
    .order("created_at", { ascending: false })
    .limit(LIMIT + 1);
  // Africa/Nouakchott is UTC+0: a day key is a UTC day.
  if (from) query = query.gte("created_at", `${from}T00:00:00Z`);
  if (to) query = query.lt("created_at", new Date(new Date(`${to}T00:00:00Z`).getTime() + 86_400_000).toISOString());
  if (entity) query = query.eq("entity", entity);
  const { data, error } = await query;
  const rows = (data ?? []).slice(0, LIMIT);

  const actorIds = [...new Set(rows.map((r) => r.actor).filter((v): v is string => Boolean(v)))];
  const names = new Map<string, string>();
  if (actorIds.length > 0) {
    const { data: profiles } = await service.from("profiles").select("id, display_name, email").in("id", actorIds);
    for (const p of profiles ?? []) names.set(String(p.id), String(p.display_name || p.email || ""));
  }

  const chipHref = (e: string) => {
    const q = new URLSearchParams();
    if (from) q.set("from", from);
    if (to) q.set("to", to);
    if (e) q.set("entity", e);
    const qs = q.toString();
    return qs ? `/admin/audit?${qs}` : "/admin/audit";
  };

  // Group rows by day so a long log reads as a timeline.
  const groups: { day: string; label: string; items: typeof rows }[] = [];
  for (const r of rows) {
    const day = String(r.created_at).slice(0, 10);
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.items.push(r);
    else groups.push({ day, label: formatDateAr(String(r.created_at)), items: [r] });
  }

  return (
    <div className="space-y-5">
      <AdminPageHeader title={t.auditTitle} subtitle={t.auditSubtitle} />

      <nav className="admin-chip-strip" aria-label={t.auditEntity}>
        <Link href={chipHref("")} className="admin-chip" data-active={entity === "" ? "true" : undefined}>
          {t.auditAll}
        </Link>
        {ENTITIES.map((e) => (
          <Link key={e} href={chipHref(e)} className="admin-chip" data-active={entity === e ? "true" : undefined}>
            {t.auditEntities[e]}
          </Link>
        ))}
      </nav>

      <AdminCard>
        <form method="get" className="grid grid-cols-2 gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <label className="block space-y-1.5">
            <span className="text-xs font-semibold">{t.auditFrom}</span>
            <input type="date" name="from" defaultValue={from} dir="ltr" className="admin-input" />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-semibold">{t.auditTo}</span>
            <input type="date" name="to" defaultValue={to} dir="ltr" className="admin-input" />
          </label>
          {entity ? <input type="hidden" name="entity" value={entity} /> : null}
          <div className="col-span-2 flex gap-2 sm:col-span-1">
            <button type="submit" className="admin-btn-primary flex-1">
              {t.auditApply}
            </button>
            <Link href="/admin/audit" className="admin-btn-ghost">
              {a.treasury.filters.reset}
            </Link>
          </div>
        </form>
      </AdminCard>

      {error ? <p className="admin-alert-error">{error.message}</p> : null}
      {(data?.length ?? 0) > LIMIT ? <p className="admin-alert-warn">{t.auditTruncated}</p> : null}

      {rows.length === 0 ? (
        <AdminEmptyState title={t.auditEmpty} />
      ) : (
        <div className="space-y-6">
          {groups.map((g) => (
            <section key={g.day} className="space-y-2.5">
              <h2 className="admin-eyebrow px-1">
                {g.label} · {g.items.length}
              </h2>
        <ul className="space-y-3">
          {g.items.map((r) => {
            const action = r.action as keyof typeof t.auditActions;
            const changes = auditChanges(r.old_data as Record<string, unknown> | null, r.new_data as Record<string, unknown> | null);
            return (
              <li key={r.id} className="admin-card space-y-2 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <AdminBadge hue={HUE[action] ?? "neutral"} size="sm">
                    {t.auditActions[action] ?? action}
                  </AdminBadge>
                  <span className="text-[15px] font-semibold">
                    {t.auditEntities[r.entity as keyof typeof t.auditEntities] ?? r.entity}
                  </span>
                  <span className="font-mono text-[13px] text-muted" dir="ltr">
                    #{String(r.entity_id).slice(0, 8)}
                  </span>
                </div>
                <p className="text-[13px] text-muted">
                  {formatDateTimeAr(String(r.created_at))} · {r.actor ? names.get(r.actor) || "—" : "—"}
                  {r.reason ? ` · ${r.reason}` : ""}
                </p>
                {changes.length > 0 ? (
                  <ul className="divide-y divide-line overflow-hidden rounded-[10px] bg-fill text-[13px]">
                    {changes.slice(0, 12).map((c) => (
                      <li key={c.key} className="flex flex-wrap items-center gap-2 px-3 py-2" dir="ltr">
                        <span className="font-mono text-muted">{c.key}</span>
                        <span className="text-muted line-through">{c.from}</span>
                        <span aria-hidden>→</span>
                        <span className="font-semibold">{c.to}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
