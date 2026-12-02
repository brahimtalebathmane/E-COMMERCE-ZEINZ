/**
 * The automation phases that plug into the runtime: agents (E/F),
 * negotiation (C) and the daily report (G).
 */
import type { AutomationRuntime } from "./runtime.ts";

export function extendAutomation(_base: AutomationRuntime): Partial<AutomationRuntime> {
  return {};
}
