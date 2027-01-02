/**
 * Strategy 2026-12-28, phase 2: one list of everything waiting on the team,
 * built from automation_daily_report_v2 (105) — the same lists as «تقرير اليوم»,
 * so nothing new is computed and no rule changes. Pure: no I/O.
 */

export type TeamTaskKind =
  | "chat_attention"
  | "chat_voice"
  | "chat_waiting"
  | "call"
  | "no_answer"
  | "postponed"
  | "unassigned"
  | "overdue"
  | "old_pending"
  | "payment";

export type TeamTask = {
  key: string;
  kind: TeamTaskKind;
  group: "chat" | "order";
  title: string;
  detail: string;
  href: string;
  /** When the wait started (ISO); null when the report gives no time. */
  since: string | null;
  /** Minutes after which the wait shows red. 0 = already late. */
  lateAfterMin: number;
};

export const TASK_KIND_LABEL: Record<TeamTaskKind, string> = {
  chat_attention: "محادثة تحتاج تدخلًا",
  chat_voice: "رسالة صوتية",
  chat_waiting: "عميل ينتظر ردًا",
  call: "مكالمة تأكيد",
  no_answer: "لا يرد",
  postponed: "مؤجل: لم يصل التذكير",
  unassigned: "مؤكد بلا مندوب",
  overdue: "مؤجل فات موعده",
  old_pending: "قيد الانتظار طويلًا",
  payment: "دفع معلّق",
};

type Row = Record<string, unknown>;
type Report = {
  thresholds?: { reply_min?: number; unassigned_min?: number; pending_h?: number };
  problems?: Partial<Record<"needs_attention" | "voice" | "call_list" | "no_answer" | "postponed" | "unaccepted" | "overdue_postponed" | "awaiting_payment" | "old_pending", Row[]>>;
  staff?: Partial<Record<"waiting_now", Row[]>>;
  generated_at?: string;
};

const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
const iso = (v: unknown): string | null => {
  const s = str(v);
  return s && !Number.isNaN(Date.parse(s)) ? s : null;
};
const code = (r: Row) => (r.code ? str(r.code) : r.id ? `#${str(r.id).slice(0, 6).toUpperCase()}` : "");
const orderHref = (id: unknown) => `/admin/orders?open=${str(id)}`;
const chatHref = (id: unknown) => `/admin/whatsapp/${str(id)}`;
const join = (...parts: unknown[]) => parts.map(str).filter(Boolean).join(" · ");

/** Oldest wait first; items without a time last. */
export function buildTeamTasks(raw: unknown, nowMs: number = Date.now()): TeamTask[] {
  const r = (raw ?? {}) as Report;
  const p = r.problems ?? {};
  const replyMin = Number(r.thresholds?.reply_min ?? 15) || 15;
  const unassignedMin = Number(r.thresholds?.unassigned_min ?? 30) || 30;
  const out: TeamTask[] = [];
  const chats = new Map<string, TeamTask>();

  const addChat = (t: TeamTask, id: string) => {
    const prev = chats.get(id);
    if (!prev) {
      chats.set(id, t);
      return;
    }
    // One row per chat: the oldest wait, the most specific reason.
    const older = prev.since && t.since ? (Date.parse(t.since) < Date.parse(prev.since) ? t.since : prev.since) : prev.since ?? t.since;
    chats.set(id, { ...(prev.kind === "chat_waiting" ? t : prev), since: older });
  };

  for (const x of p.needs_attention ?? []) {
    const id = str(x.conversation_id);
    if (!id) continue;
    addChat({ key: `chat:${id}`, kind: "chat_attention", group: "chat", title: str(x.name) || "محادثة", detail: str(x.reason), href: chatHref(id), since: iso(x.since), lateAfterMin: replyMin }, id);
  }
  for (const x of p.voice ?? []) {
    const id = str(x.conversation_id);
    if (!id) continue;
    addChat({ key: `chat:${id}`, kind: "chat_voice", group: "chat", title: str(x.name) || "محادثة", detail: "رسالة صوتية تحتاج استماعًا", href: chatHref(id), since: iso(x.since), lateAfterMin: replyMin }, id);
  }
  for (const x of r.staff?.waiting_now ?? []) {
    const id = str(x.conversation_id);
    const minutes = Number(x.minutes);
    if (!id) continue;
    const since = Number.isFinite(minutes) ? new Date(nowMs - minutes * 60_000).toISOString() : null;
    addChat({ key: `chat:${id}`, kind: "chat_waiting", group: "chat", title: str(x.name) || "محادثة", detail: "آخر رسالة من العميل ولم يُرد عليه", href: chatHref(id), since, lateAfterMin: replyMin }, id);
  }
  out.push(...chats.values());

  // One row per order: the first list that names it wins (call, unassigned,
  // overdue, old pending, payment), e.g. a pending order on the call list is
  // not shown a second time as «قيد الانتظار طويلًا».
  const seenOrders = new Set<string>();
  const pushOrder = (t: TeamTask, id: unknown) => {
    const k = str(id);
    if (!k || seenOrders.has(k)) return;
    seenOrders.add(k);
    out.push(t);
  };

  for (const x of p.call_list ?? []) {
    pushOrder({ key: `call:${str(x.id)}`, kind: "call", group: "order", title: join(code(x), x.customer), detail: str(x.product), href: orderHref(x.id), since: iso(x.since), lateAfterMin: 60 }, x.id);
  }
  // 160: «لا يرد» (with the automatic-cancel time) and «مؤجل» whose one reminder never reached the customer.
  for (const x of p.no_answer ?? []) {
    const cancelAt = iso(x.auto_cancel_at);
    pushOrder(
      {
        key: `no_answer:${str(x.id)}`,
        kind: "no_answer",
        group: "order",
        title: join(code(x), x.customer),
        detail: join(x.product, x.confirmed ? "مؤكد" : "", cancelAt ? `يُلغى تلقائياً ${new Date(cancelAt).toISOString().slice(0, 16).replace("T", " ")}` : ""),
        href: orderHref(x.id),
        since: iso(x.since),
        lateAfterMin: 24 * 60,
      },
      x.id,
    );
  }
  for (const x of p.postponed ?? []) {
    if (x.reminder_failed !== true) continue;
    pushOrder(
      { key: `postponed:${str(x.id)}`, kind: "postponed", group: "order", title: join(code(x), x.customer), detail: str(x.product), href: orderHref(x.id), since: iso(x.until), lateAfterMin: 0 },
      x.id,
    );
  }
  for (const x of p.unaccepted ?? []) {
    pushOrder({ key: `unassigned:${str(x.id)}`, kind: "unassigned", group: "order", title: join(code(x), x.product), detail: str(x.area), href: orderHref(x.id), since: iso(x.confirmed_at), lateAfterMin: unassignedMin }, x.id);
  }
  for (const x of p.overdue_postponed ?? []) {
    pushOrder({ key: `overdue:${str(x.id)}`, kind: "overdue", group: "order", title: join(code(x), x.product), detail: x.agent ? `المندوب: ${str(x.agent)}` : "", href: orderHref(x.id), since: iso(x.until), lateAfterMin: 0 }, x.id);
  }
  for (const x of p.old_pending ?? []) {
    pushOrder({ key: `pending:${str(x.id)}`, kind: "old_pending", group: "order", title: join(code(x), x.customer), detail: str(x.product), href: orderHref(x.id), since: iso(x.ordered_at), lateAfterMin: 0 }, x.id);
  }
  for (const x of p.awaiting_payment ?? []) {
    pushOrder({ key: `payment:${str(x.id)}`, kind: "payment", group: "order", title: join(code(x), x.product), detail: join(x.area, x.total != null ? `${Number(x.total).toLocaleString("en-US")} أوقية` : ""), href: orderHref(x.id), since: null, lateAfterMin: 0 }, x.id);
  }

  return out.sort((a, b) => {
    if (a.since && b.since) return Date.parse(a.since) - Date.parse(b.since);
    if (a.since) return -1;
    if (b.since) return 1;
    return 0;
  });
}
