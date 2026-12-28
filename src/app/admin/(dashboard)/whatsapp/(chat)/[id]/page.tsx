import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

/**
 * The chat itself is rendered by ChatShell (ChatPane) from the URL and read in
 * the browser with the user's own session (RLS), cache first. This page only
 * keeps the route and its permission gate for direct loads and links.
 */
export default async function WhatsAppConversationPage() {
  await enforceAdminRoute();
  return null;
}
