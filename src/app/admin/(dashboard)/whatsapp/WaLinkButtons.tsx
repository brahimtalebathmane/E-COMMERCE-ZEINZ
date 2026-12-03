import { buildTelLink, buildWaMeLink } from "@/lib/whatsapp-inbox/wa-me";

/**
 * «فتح في واتساب» (wa.me, new window) and optionally «اتصال» (tel:+) for a
 * conversation's number. Renders nothing when the conversation has no number.
 */
export function WaLinkButtons({ waId, call = false, className = "" }: { waId: string | null | undefined; call?: boolean; className?: string }) {
  const waMe = buildWaMeLink({ wa_id: waId });
  if (!waMe) return null;
  const tel = call ? buildTelLink({ wa_id: waId }) : null;
  return (
    <span className={`inline-flex flex-wrap items-center gap-2 ${className}`}>
      <a className="admin-btn-ghost" href={waMe} target="_blank" rel="noopener noreferrer">
        فتح في واتساب
      </a>
      {tel ? (
        <a className="admin-btn-ghost" href={tel}>
          اتصال
        </a>
      ) : null}
    </span>
  );
}
