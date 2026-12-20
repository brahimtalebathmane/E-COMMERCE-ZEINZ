import { ZeinaLoader } from "@/components/ZeinaLoader";

/** Opening a chat: the Zeina animation inside the chat column only (the list stays). */
export default function ChatLoading() {
  return (
    <div className="wa-chat-bg flex h-full items-center justify-center">
      <ZeinaLoader block={false} />
    </div>
  );
}
