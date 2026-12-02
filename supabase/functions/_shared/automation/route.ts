/**
 * Where ycloud-webhook sends a new customer message (pure, no I/O):
 *   "agent"  — the number belongs to an active delivery agent (agents
 *              dispatch on): the agents handler; NEVER the sales bot, no lead.
 *   "button" — a tap on one of our automation buttons: the button handler.
 *   "run"    — everything else: the sales bot, exactly as before.
 */
import { customerRoute, phoneKey } from "./logic.ts";

export type Route = "agent" | "button" | "run";

export function routeMessage(m: { waId?: string | null; buttonPayload?: string | null }, agentPhones: ReadonlySet<string>): Route {
  const key = phoneKey(m.waId ?? null);
  if (key && agentPhones.has(key)) return "agent";
  if (customerRoute(m.buttonPayload) === "button") return "button";
  return "run";
}

/** automation_agent_phones() → the set of agent numbers to divert (empty while dispatch is off). */
export function agentPhoneSet(raw: unknown): Set<string> {
  const list = raw && typeof raw === "object" && Array.isArray((raw as { phones?: unknown }).phones) ? (raw as { phones: unknown[] }).phones : [];
  const out = new Set<string>();
  for (const p of list) {
    const k = typeof p === "string" ? phoneKey(p) : null;
    if (k) out.add(k);
  }
  return out;
}
