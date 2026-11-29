import Link from "next/link";

export type WhatsAppTab = "inbox" | "orders" | "bot" | "rules" | "products" | "upsells" | "test";

const TABS: Array<{ key: WhatsAppTab; href: string; label: string }> = [
  { key: "inbox", href: "/admin/whatsapp", label: "المحادثات" },
  { key: "orders", href: "/admin/whatsapp/orders", label: "طلبات للتأكيد" },
  { key: "bot", href: "/admin/whatsapp/bot", label: "البوت" },
  { key: "rules", href: "/admin/whatsapp/bot/rules", label: "القواعد" },
  { key: "products", href: "/admin/whatsapp/bot/products", label: "منتجات البوت" },
  { key: "upsells", href: "/admin/whatsapp/upsells", label: "العروض التكميلية" },
  { key: "test", href: "/admin/whatsapp/bot/test", label: "تجربة" },
];

/** The tabs a user without the bot / order permissions cannot open. */
export function hiddenWhatsAppTabs(access: { isOwner: boolean; permissions: readonly string[] }): WhatsAppTab[] {
  if (access.isOwner) return [];
  const hide: WhatsAppTab[] = [];
  if (!access.permissions.includes("confirm_orders") && !access.permissions.includes("cancel_orders")) hide.push("orders");
  if (!access.permissions.includes("manage_whatsapp_bot")) hide.push("bot", "rules", "products", "upsells", "test");
  return hide;
}

/** Section tabs for the WhatsApp pages. Pages the user may not open are hidden by the caller. */
export function WhatsAppTabs({ active, hide = [] }: { active: WhatsAppTab; hide?: WhatsAppTab[] }) {
  return (
    <nav className="-mx-1 flex gap-1 overflow-x-auto pb-1" aria-label="أقسام واتساب">
      {TABS.filter((t) => !hide.includes(t.key)).map((t) => (
        <Link
          key={t.key}
          href={t.href}
          aria-current={t.key === active ? "page" : undefined}
          className={`shrink-0 rounded-xl px-3 py-2 text-sm font-semibold transition ${
            t.key === active
              ? "bg-[var(--foreground)] text-[var(--background)]"
              : "bg-[var(--fill)] text-[var(--foreground)] hover:bg-[var(--fill-strong)]"
          }`}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
