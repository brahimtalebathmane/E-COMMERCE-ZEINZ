"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { formatMoney } from "@/lib/currency";
import { AdminButton, AdminCard, AdminInput, AdminSelect, AdminSheet, AdminSheetActions } from "@/components/admin/ui";
import type { CommissionSettings, EmployeeParty, StaffCommissionBalance } from "@/lib/commissions/data";
import type { TreasuryAccount } from "@/lib/treasury/data";
import { linkCommissionPartyAction, payCommissionAction, saveCommissionSettingsAction } from "./actions";

const mru = (n: number) => formatMoney(n, "MRU");

function newRequestId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
    (Number(c) ^ (Math.random() * 16) >> (Number(c) / 4)).toString(16),
  );
}

type RateDraft = { amount: string; enabled: boolean };

/** 155: the owner's commission page: settings, every staff balance, link to the treasury, payouts. */
export function CommissionsOwnerView({
  settings,
  balances,
  parties,
  accounts,
  treasuryLive,
  today,
}: {
  settings: CommissionSettings;
  balances: StaffCommissionBalance[];
  parties: EmployeeParty[];
  accounts: TreasuryAccount[];
  treasuryLive: boolean;
  today: string;
}) {
  const router = useRouter();
  const [defaultAmount, setDefaultAmount] = useState(String(settings?.defaultAmount ?? 0));
  const [startsOn, setStartsOn] = useState(settings?.startsOn ?? today);
  const [rates, setRates] = useState<Record<string, RateDraft>>(() =>
    Object.fromEntries(
      balances.map((b) => [b.profileId, { amount: b.rateAmount == null ? "" : String(b.rateAmount), enabled: b.rateEnabled }]),
    ),
  );
  const [saving, setSaving] = useState(false);
  const [payFor, setPayFor] = useState<StaffCommissionBalance | null>(null);
  const [linking, setLinking] = useState<string | null>(null);

  const active = balances.filter((b) => b.isActive || b.balance !== 0 || b.earnedOrders > 0);

  async function save() {
    const amount = Number(defaultAmount.replace(",", "."));
    if (!Number.isFinite(amount) || amount < 0) {
      toast.error("العمولة يجب أن تكون 0 أو أكثر.");
      return;
    }
    setSaving(true);
    const r = await saveCommissionSettingsAction({
      defaultAmount: amount,
      startsOn,
      rates: Object.entries(rates).map(([profileId, d]) => ({
        profileId,
        amount: d.amount.trim() === "" ? null : Number(d.amount.replace(",", ".")),
        enabled: d.enabled,
      })),
    });
    setSaving(false);
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    toast.success(r.added > 0 ? `تم الحفظ، وأُضيفت عمولات ${r.added} طلباً مسلّماً منذ تاريخ البدء.` : "تم الحفظ.");
    router.refresh();
  }

  async function link(profileId: string, value: string) {
    setLinking(profileId);
    const r = await linkCommissionPartyAction({
      profileId,
      partyId: value && value !== "__new" ? value : null,
      create: value === "__new",
    });
    setLinking(null);
    if (!r.ok) toast.error(r.error);
    else {
      toast.success("تم الربط بالخزينة.");
      router.refresh();
    }
  }

  return (
    <div className="space-y-5">
      <AdminCard title="العمولة">
        <div className="grid gap-3 sm:grid-cols-2">
          <AdminInput
            label="العمولة عن كل طلب مسلّم (أوقية)"
            inputMode="decimal"
            dir="ltr"
            value={defaultAmount}
            onChange={(e) => setDefaultAmount(e.target.value)}
            hint="تُطبَّق على كل موظف ليس له مبلغ خاص. 0 = لا عمولة."
          />
          <AdminInput
            label="تُحتسب للطلبات المسلّمة من تاريخ"
            type="date"
            dir="ltr"
            value={startsOn}
            max={today}
            onChange={(e) => setStartsOn(e.target.value)}
            hint="عند الحفظ تُضاف عمولات الطلبات المسلّمة منذ هذا التاريخ التي لم تُحتسب بعد."
          />
        </div>
        <p className="mt-3 text-xs text-muted">
          يحصل الموظف على العمولة عن كل طلب أكّده هو (آخر تأكيد في سجل الطلب باسمه) بعد أن يصبح «تم التسليم»، مهما كان من سجّله أو حصّله.
          تأكيد الزبون بالزر أو البوت لا يعطي عمولة. إذا رجع الطلب أو أُلغي بعد التسليم تُلغى عمولته، وإذا سُلّم مجدداً تعود مرة واحدة.
          تغيير المبلغ يطبَّق على التسليمات القادمة فقط.
        </p>

        <div className="mt-4 space-y-2">
          {active.map((b) => {
            const d = rates[b.profileId] ?? { amount: "", enabled: true };
            return (
              <div key={b.profileId} className="flex flex-wrap items-end gap-2 rounded-xl bg-fill p-2.5">
                <div className="min-w-[8rem] flex-1">
                  <p className="text-[14px] font-semibold text-ink">{b.name}</p>
                  {!b.isActive ? <p className="text-xs text-muted">حساب موقوف</p> : null}
                </div>
                <div className="w-32">
                  <AdminInput
                    aria-label={`عمولة ${b.name}`}
                    placeholder={`الافتراضي ${defaultAmount || 0}`}
                    inputMode="decimal"
                    dir="ltr"
                    value={d.amount}
                    disabled={!d.enabled}
                    onChange={(e) => setRates((s) => ({ ...s, [b.profileId]: { ...d, amount: e.target.value } }))}
                  />
                </div>
                <label className="flex min-h-[44px] items-center gap-1.5 text-[13px]">
                  <input
                    type="checkbox"
                    checked={d.enabled}
                    onChange={(e) => setRates((s) => ({ ...s, [b.profileId]: { ...d, enabled: e.target.checked } }))}
                  />
                  له عمولة
                </label>
              </div>
            );
          })}
        </div>

        <div className="mt-4">
          <AdminButton disabled={saving} onClick={save}>
            {saving ? "جارٍ الحفظ…" : "حفظ العمولة"}
          </AdminButton>
        </div>
      </AdminCard>

      <AdminCard title="أرصدة الموظفين">
        {active.length === 0 ? (
          <p className="text-sm text-muted">لا يوجد موظفون.</p>
        ) : (
          <ul className="divide-y divide-line">
            {active.map((b) => (
              <li key={b.profileId} className="space-y-2 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <Link href={`/admin/commissions?staff=${b.profileId}`} className="text-[15px] font-semibold text-brand hover:underline">
                      {b.name}
                    </Link>
                    <p className="text-xs text-muted">
                      {b.earnedOrders} طلب مسلّم · مدفوع {mru(b.paid)} · {b.awaitingOrders} بانتظار التسليم
                    </p>
                  </div>
                  <span className={`shrink-0 text-lg font-bold tabular-nums ${b.balance < 0 ? "text-danger" : "text-success"}`} dir="ltr">
                    {mru(b.balance)}
                  </span>
                </div>
                <div className="flex flex-wrap items-end gap-2">
                  <div className="min-w-[12rem] flex-1">
                    <AdminSelect
                      aria-label={`حساب ${b.name} في الخزينة`}
                      value={b.partyId ?? ""}
                      disabled={linking === b.profileId}
                      onChange={(e) => link(b.profileId, e.target.value)}
                    >
                      <option value="">— غير مربوط بالخزينة —</option>
                      {parties
                        .filter((p) => !p.profileId || p.profileId === b.profileId)
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      <option value="__new">+ إنشاء حساب موظف باسمه</option>
                    </AdminSelect>
                  </div>
                  <AdminButton
                    variant="secondary"
                    disabled={!treasuryLive || !b.partyId || accounts.length === 0}
                    onClick={() => setPayFor(b)}
                  >
                    دفع عمولة
                  </AdminButton>
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-xs text-muted">
          الدفع يُسجَّل في الخزينة كمصروف تحت «الرواتب» ← «عمولة موظف» على حساب الموظف، ويُنقص رصيده. حذف الدفع أو عكسه من الخزينة يعيده إلى الرصيد.
        </p>
      </AdminCard>

      {payFor ? (
        <PayDialog b={payFor} accounts={accounts} today={today} onClose={() => setPayFor(null)} onDone={() => router.refresh()} />
      ) : null}
    </div>
  );
}

function PayDialog({
  b,
  accounts,
  today,
  onClose,
  onDone,
}: {
  b: StaffCommissionBalance;
  accounts: TreasuryAccount[];
  today: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [amount, setAmount] = useState(b.balance > 0 ? String(b.balance) : "");
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? "");
  const [date, setDate] = useState(today);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const requestId = useRef(newRequestId());

  async function submit() {
    const n = Number(amount.replace(",", "."));
    if (!Number.isFinite(n) || n <= 0) {
      toast.error("المبلغ يجب أن يكون أكبر من 0.");
      return;
    }
    setBusy(true);
    const r = await payCommissionAction({
      profileId: b.profileId,
      accountId,
      amount: n,
      occurredOn: date,
      note,
      requestId: requestId.current,
    });
    setBusy(false);
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    toast.success(`سُجّل دفع ${mru(n)} لـ ${b.name}.`);
    onClose();
    onDone();
  }

  return (
    <AdminSheet
      title={`دفع عمولة · ${b.name}`}
      subtitle={`الرصيد المستحق ${mru(b.balance)}`}
      onClose={onClose}
      busy={busy}
      footer={
        <AdminSheetActions>
          <AdminButton disabled={busy || !accountId} onClick={submit}>
            {busy ? "جارٍ التسجيل…" : "تسجيل الدفع"}
          </AdminButton>
          <AdminButton variant="ghost" disabled={busy} onClick={onClose}>
            إلغاء
          </AdminButton>
        </AdminSheetActions>
      }
    >
      <div className="space-y-3">
        <AdminInput label="المبلغ (أوقية)" inputMode="decimal" dir="ltr" value={amount} onChange={(e) => setAmount(e.target.value)} />
        <AdminSelect label="من حساب" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name} · {mru(a.balance)}
            </option>
          ))}
        </AdminSelect>
        <AdminInput label="التاريخ" type="date" dir="ltr" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
        <AdminInput label="ملاحظة" value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
    </AdminSheet>
  );
}
