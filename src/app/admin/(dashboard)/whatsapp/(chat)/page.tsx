import { SiteLogo } from "@/components/SiteLogo";
import { adminAr as a } from "@/locales/admin-ar";

export const dynamic = "force-dynamic";

/** Desktop, no chat open: the big column shows the Zeina logo and «اختر محادثة» (the phone shows the list instead). */
export default function WhatsAppInboxPage() {
  return (
    <div className="wa-chat-bg flex h-full flex-col items-center justify-center gap-4 border-b-[6px] border-[var(--chat-brand)] p-8 text-center">
      <div className="flex h-24 w-24 items-center justify-center overflow-hidden rounded-full bg-[var(--chat-panel)] shadow-sm">
        <SiteLogo className="block !h-10 !w-auto aspect-[50/27]" />
      </div>
      <h1 className="text-2xl font-light text-[var(--foreground)]">{a.whatsappChat.pickChat}</h1>
      <p className="max-w-sm text-sm text-[var(--muted)]">{a.whatsappChat.pickChatHint}</p>
    </div>
  );
}
