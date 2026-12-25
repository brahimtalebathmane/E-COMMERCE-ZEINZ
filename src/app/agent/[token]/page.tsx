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
  no_answer: "لم يرد الزبون",
  postponed: "مؤجل",
  delivered: "تم التسليم",
  cancelled: "ملغى",
};

const money = (n: number | null | undefined) => `${Math.round(Number(n ?? 0)).toLocaleString("en-US")} أوقية`;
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
      <main dir="rtl" className="mx-auto flex min-h-screen max-w-md items-center px-5 text-center">
        <p className="w-full text-base">هذا الرابط غير صالح أو انتهت مدته. اطلب رابطا جديدا من الفريق.</p>
      </main>
    );
  }

  const toCollect = data.orders.filter((o) => !o.interior).reduce((s, o) => s + Number(o.total ?? 0), 0);

  return (
    <main dir="rtl" className="mx-auto min-h-screen max-w-md bg-[#f2f2f7] px-4 pb-10 pt-6 text-[#1c1c1e]">
      <h1 className="text-xl font-bold">طلبات {data.name}</h1>
      <p className="mt-1 text-sm text-[#6e6e73]">
        {data.orders.length} طلب مفتوح · للتحصيل {money(toCollect)}
      </p>

      {data.account ? (
        <section className="mt-4 grid grid-cols-2 gap-2 text-sm">
          <div className="rounded-2xl bg-white p-3">
            <p className="text-[#6e6e73]">رصيدك</p>
            <p className="mt-1 text-lg font-bold" dir="ltr">{money(data.account.balance)}</p>
          </div>
          <div className="rounded-2xl bg-white p-3">
            <p className="text-[#6e6e73]">نقد معك من المبيعات</p>
            <p className="mt-1 text-lg font-bold" dir="ltr">{money(data.account.cash_held)}</p>
          </div>
        </section>
      ) : null}

      <ul className="mt-4 space-y-3">
        {data.orders.map((o, i) => (
          <li key={`${o.short_code ?? i}`} className="rounded-2xl bg-white p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold">{o.short_code ? `#${o.short_code}` : "طلب"}</span>
              <span className="rounded-full bg-[#efeff4] px-2.5 py-0.5 text-xs">{STATE[o.state ?? ""] ?? "—"}</span>
            </div>
            <p className="mt-2 text-sm">
              {o.product ?? "منتج"} × {o.quantity}
            </p>
            <p className="mt-1 text-sm">
              {o.customer ?? "زبون"}
              {o.area ? ` · ${o.area}` : ""}
              {o.interior ? " · داخل البلاد" : ""}
            </p>
            {o.address ? <p className="mt-1 text-xs text-[#6e6e73]">{o.address}</p> : null}
            {o.postponed_until ? <p className="mt-1 text-xs text-[#a04100]">مؤجل إلى {o.postponed_until.slice(0, 16).replace("T", " ")}</p> : null}
            <div className="mt-3 flex items-center justify-between gap-2">
              <span className="text-base font-bold" dir="ltr">{o.interior ? "الدفع مسبق" : money(o.total)}</span>
              <div className="flex gap-2">
                {o.phone ? (
                  <a href={`tel:${tel(o.phone)}`} className="rounded-xl bg-[#1f7a45] px-3 py-2 text-sm font-semibold text-white">
                    اتصال
                  </a>
                ) : null}
                {o.address || o.area ? (
                  <a
                    href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${o.address ?? ""} ${o.area ?? ""} موريتانيا`.trim())}`}
                    target="_blank"
                    rel="noreferrer"
                    className="rounded-xl bg-[#e8f1fd] px-3 py-2 text-sm font-semibold text-[#0a5bbf]"
                  >
                    الخريطة
                  </a>
                ) : null}
              </div>
            </div>
          </li>
        ))}
      </ul>
      {data.orders.length === 0 ? <p className="mt-6 text-center text-sm text-[#6e6e73]">لا توجد طلبات مفتوحة الآن.</p> : null}
      <p className="mt-8 text-center text-xs text-[#6e6e73]">لتحديث حالة طلب استعمل واتساب كالمعتاد.</p>
    </main>
  );
}
