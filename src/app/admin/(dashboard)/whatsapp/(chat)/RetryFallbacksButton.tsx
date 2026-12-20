"use client";

import { useCallback, useEffect, useState } from "react";
import { ConfirmDialog } from "@/components/admin/ConfirmDialog";
import { retryFallbacksAction } from "../actions";

/**
 * «إعادة رد البوت على المحادثات المتعثرة»: shows how many chats the bot left on
 * its fallback text in the last 24 h, and asks before answering them again.
 */
export function RetryFallbacksButton() {
  const [count, setCount] = useState<number | null>(null);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const refresh = useCallback(async () => {
    const r = await retryFallbacksAction(false);
    if (r.ok) {
      setCount(r.count);
      setTotal(r.total);
    } else setMessage({ ok: false, text: r.error });
    return r;
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const ask = async () => {
    setBusy(true);
    setMessage(null);
    const r = await refresh();
    setBusy(false);
    if (!r.ok) return;
    if (r.count === 0) setMessage({ ok: true, text: "لا توجد محادثات متعثرة الآن." });
    else setAsking(true);
  };

  const run = async () => {
    setAsking(false);
    setBusy(true);
    const r = await retryFallbacksAction(true);
    setBusy(false);
    if (!r.ok) {
      setMessage({ ok: false, text: r.error });
      return;
    }
    setMessage({
      ok: true,
      text: r.count
        ? `بدأ البوت الرد على ${r.count} محادثة (محادثة كل 3 ثوانٍ). تختفي من «تحتاج انتباهاً» عند نجاح الرد.`
        : "لا توجد محادثات متعثرة الآن.",
    });
    setCount(0);
  };

  return (
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className="admin-btn-ghost" onClick={ask} disabled={busy}>
        {busy ? "جارٍ…" : "إعادة رد البوت على المحادثات المتعثرة"}
        {count !== null ? ` (${count})` : ""}
      </button>
      {message ? (
        <span className={`text-sm ${message.ok ? "text-[var(--muted)]" : "text-[var(--danger)]"}`}>{message.text}</span>
      ) : null}
      <ConfirmDialog
        open={asking}
        title="إعادة رد البوت"
        message={`سيعيد البوت الرد على ${count ?? 0} محادثة توقف فيها على رسالة الاعتذار خلال آخر 24 ساعة${
          total > (count ?? 0) ? ` (من أصل ${total}؛ الحد 50 في المرة)` : ""
        }. يجيب على رسائل الزبون التي سبقت الاعتذار، ولا يرسل اعتذاراً ثانياً إن فشل مجدداً. متابعة؟`}
        confirmLabel="نعم، أعد الرد"
        cancelLabel="إلغاء"
        onConfirm={run}
        onCancel={() => setAsking(false)}
      />
    </div>
  );
}
