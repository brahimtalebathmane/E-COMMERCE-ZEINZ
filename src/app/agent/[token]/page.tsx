import type { Metadata } from "next";
import { createServiceClient } from "@/lib/supabase/service";

/**
 * 138: read-only delivery-agent portal. The team creates the link on the agents
 * page (/admin/whatsapp/agents) and hands it over; nothing here changes data —
 * status updates stay in WhatsApp. Plain server-rendered HTML, no client JS, so
 * it opens fast on a weak phone.
 */
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "طلباتي", robots: { index: false, follow: false } };

type PortalOrder = {
  short_code: string | null;
  product: string | null;
  quantity: number;
  /** 140: every product of the order (order_lines), main first. */
  items?: Array<{ name_ar?: string | null; quantity?: number | string | null; line_no?: number }> | null;
  total: number;
  customer: string | null;
  phone: string | null;
  area: string | null;
  address: string | null;
  interior: boolean;
  state: string | null;
  postponed_until: string | null;
};
type Portal = {
  name: string;
  orders: PortalOrder[];
  account: { balance: number; total_credit: number; total_debit: number; cash_held: number } | null;
  expires_at: string;
};

const STATE: Record<string, string> = {
  offered: "معروض عليك",
  accepted: "مقبول",
  no_answer: "لا يرد",
  postponed: "مؤجل",
  delivered: "تم التسليم",
  cancelled: "ملغى",
};

const money = (n: number | null | undefined) => `${Math.round(Number(n ?? 0)).toLocaleString("en-US")} أوقية`;
/** Every product of the order with its quantity (falls back to the main product on an older payload). */
function productLines(o: PortalOrder): string[] {
  const items = Array.isArray(o.items) ? o.items : [];
  if (items.length === 0) return [`${o.product ?? "منتج"} × ${o.quantity}`];
  return items.map((i) => `${String(i.name_ar ?? "").trim() || "منتج"} × ${Math.max(1, Number(i.quantity ?? 1) || 1)}`);
}
const tel = (p: string | null) => (p ? p.replace(/[^\d+]/g, "") : "");

export default async function AgentPortalPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  let data: Portal | null = null;
  if (/^[0-9a-f]{64}$/.test(token)) {
    const { data: d } = await createServiceClient().rpc("agent_portal_view", { p_token: token });
    data = (d as Portal | null) ?? null;
  }

  if (!data) {
    return (
      <div className="admin-shell admin-root" dir="rtl" lang="ar">
        <main className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center gap-4 px-6 text-center">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/icons/icon-192.png" alt="" width={56} height={56} className="h-14 w-14 rounded-2xl" />
          <p className="text-[16px] text-ink">هذا الرابط غير صالح أو انتهت مدته. اطلب رابطا جديدا من الفريق.</p>
        </main>
      </div>
    );
  }

  const toCollect = data.orders.filter((o) => !o.interior).reduce((s, o) => s + Number(o.total ?? 0), 0);

  return (
    <div className="admin-shell admin-root" dir="rtl" lang="ar">
      <main className="mx-auto min-h-dvh max-w-md px-4 pb-12 pt-[calc(env(safe-area-inset-top)+1.25rem)] text-ink">
        <header className="flex items-center gap-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/icons/icon-192.png" alt="" width={44} height={44} className="h-11 w-11 shrink-0 rounded-xl" />
          <div className="min-w-0">
            <h1 className="truncate text-[22px] font-bold leading-tight">طلبات {data.name}</h1>
            <p className="text-[13px] text-muted">
              {data.orders.length} طلب مفتوح · للتحصيل <span dir="ltr">{money(toCollect)}</span>
            </p>
          </div>
        </header>

        {data.account ? (
          <section className="mt-5 grid grid-cols-2 gap-2.5">
            <div className="admin-card p-3.5">
              <p className="text-[12px] text-muted">رصيدك</p>
              <p className="mt-1 text-[19px] font-bold tabular-nums" dir="ltr">{money(data.account.balance)}</p>
            </div>
            <div className="admin-card p-3.5">
              <p className="text-[12px] text-muted">نقد معك من المبيعات</p>
              <p className="mt-1 text-[19px] font-bold tabular-nums" dir="ltr">{money(data.account.cash_held)}</p>
            </div>
          </section>
        ) : null}

        <ul className="mt-5 space-y-2.5">
          {data.orders.map((o, i) => (
            <li key={`${o.short_code ?? i}`} className="admin-card p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[15px] font-bold" dir="ltr">{o.short_code ? `#${o.short_code}` : "طلب"}</span>
                <span className="flex items-center gap-1">
                  <span className="rounded-full bg-fill px-2.5 py-0.5 text-[12px] font-medium">{STATE[o.state ?? ""] ?? "—"}</span>
                  {o.state === "no_answer" || o.state === "postponed" ? (
                    <span className="rounded-full bg-[var(--hue-emerald-bg)] px-2 py-0.5 text-[12px] font-medium text-[var(--hue-emerald-fg)]">مؤكد</span>
                  ) : null}
                </span>
              </div>
              <p className="mt-2 text-[16px] font-semibold">
                {o.customer ?? "زبون"}
              </p>
              {productLines(o).length > 1 ? (
                <>
                  {productLines(o).map((line, n) => (
                    <p key={n} className="mt-0.5 text-[14px] text-muted">
                      {n === 0 ? "📦 " : "➕ "}
                      {line}
                    </p>
                  ))}
                  {o.area || o.interior ? (
                    <p className="mt-0.5 text-[14px] text-muted">
                      {o.area ?? ""}
                      {o.interior ? `${o.area ? " · " : ""}داخل البلاد` : ""}
                    </p>
                  ) : null}
                </>
              ) : (
                <p className="mt-0.5 text-[14px] text-muted">
                  {o.product ?? "منتج"} × {o.quantity}
                  {o.area ? ` · ${o.area}` : ""}
                  {o.interior ? " · داخل البلاد" : ""}
                </p>
              )}
              {o.address ? <p className="mt-1 text-[13px] text-muted">{o.address}</p> : null}
              {o.postponed_until ? (
                <p className="mt-1.5 inline-block rounded-full bg-[var(--hue-amber-bg)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--hue-amber-fg)]">
                  مؤجل إلى <span dir="ltr">{o.postponed_until.slice(0, 16).replace("T", " ")}</span>
                </p>
              ) : null}
              <div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-3">
                <span className="text-[16px] font-bold tabular-nums" dir="ltr">{o.interior ? "الدفع مسبق" : money(o.total)}</span>
                <div className="flex gap-2">
                  {o.address || o.area ? (
                    <a
                      href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${o.address ?? ""} ${o.area ?? ""} موريتانيا`.trim())}`}
                      target="_blank"
                      rel="noreferrer"
                      className="admin-btn-secondary !min-h-[40px] !px-3.5 !text-[14px]"
                    >
                      الخريطة
                    </a>
                  ) : null}
                  {o.phone ? (
                    <a href={`tel:${tel(o.phone)}`} className="admin-btn-primary !min-h-[40px] !px-3.5 !text-[14px]">
                      اتصال
                    </a>
                  ) : null}
                </div>
              </div>
            </li>
          ))}
        </ul>
        {data.orders.length === 0 ? <p className="mt-8 text-center text-[14px] text-muted">لا توجد طلبات مفتوحة الآن.</p> : null}
        <p className="mt-8 text-center text-[12px] text-muted">لتحديث حالة طلب استعمل واتساب كالمعتاد.</p>
      </main>
    </div>
  );
}
