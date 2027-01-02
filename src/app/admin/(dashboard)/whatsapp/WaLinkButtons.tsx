import { buildTelLink } from "@/lib/whatsapp-inbox/wa-me";
import { normalizeWaPhone } from "@/lib/whatsapp-inbox/staff-wa-link";
import { WaChatLink } from "@/components/admin/WaChatLink";

/**
 * «فتح في واتساب» (WhatsApp Business on a phone, wa.me in a new tab on a
 * computer) and optionally «اتصال» (tel:+) for a conversation's number.
 * Renders nothing when the conversation has no number.
 */
export function WaLinkButtons({ waId, call = false, className = "" }: { waId: string | null | undefined; call?: boolean; className?: string }) {
  if (!normalizeWaPhone(waId)) return null;
  const tel = call ? buildTelLink({ wa_id: waId }) : null;
  return (
    <span className={`inline-flex flex-wrap items-center gap-2 ${className}`}>
      <WaChatLink className="admin-btn-ghost" phone={waId}>
        فتح في واتساب
      </WaChatLink>
      {tel ? (
        <a className="admin-btn-ghost" href={tel}>
          اتصال
        </a>
      ) : null}
    </span>
  );
}
