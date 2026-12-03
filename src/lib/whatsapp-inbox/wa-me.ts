/**
 * One-tap links to a customer's chat in the team's WhatsApp Business app
 * (the main number runs in coexistence with the app on the team's phone).
 * The number is wa_conversations.wa_id; a conversation known only by
 * wa_user_id has no number, so no link.
 */
type HasWaId = { wa_id?: string | null } | null | undefined;

function waDigits(conversation: HasWaId): string | null {
  const digits = (conversation?.wa_id ?? "").replace(/\D/g, "");
  return digits.length >= 6 ? digits : null;
}

/** https://wa.me/<digits>, or null when the conversation has no number. */
export function buildWaMeLink(conversation: HasWaId): string | null {
  const digits = waDigits(conversation);
  return digits ? `https://wa.me/${digits}` : null;
}

/** tel:+<digits>, or null when the conversation has no number. */
export function buildTelLink(conversation: HasWaId): string | null {
  const digits = waDigits(conversation);
  return digits ? `tel:+${digits}` : null;
}
