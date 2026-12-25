import { adminAr as a } from "@/locales/admin-ar";

export const dynamic = "force-dynamic";

/** Desktop, no chat open: the big column shows the Zeina logo and «اختر محادثة» (the phone shows the list instead). */
export default function WhatsAppInboxPage() {
  return (
    <div className="wa-chat-bg flex h-full flex-col items-center justify-center gap-4 border-b-[6px] border-[var(--chat-brand)] p-8 text-center">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/icons/icon-192.png" alt="" width={88} height={88} className="h-[88px] w-[88px] rounded-[22px] shadow-[var(--admin-shadow-md)]" />
      <h1 className="text-2xl font-semibold text-ink">{a.whatsappChat.pickChat}</h1>
      <p className="max-w-sm text-sm text-muted">{a.whatsappChat.pickChatHint}</p>
    </div>
  );
}
