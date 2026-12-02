/**
 * The automation's minute tick (Netlify scheduled function → wa-bot
 * `automation_tick`; there is no pg_cron). With every switch off it reads the
 * settings once and does nothing else.
 *
 *   A  confirmation reminders (5 / 30 min) and the call list
 *   E  agents back to "not available" after midnight Nouakchott
 *   F  offers for confirmed orders, the 10-minute timeout, postponed orders due
 *   G  the owner's daily summary at 22:00
 */
import { runConfirmReminders, type ConfirmTickSummary, type CustomerDeps } from "./customer.ts";
import type { AutomationSettings } from "./logic.ts";

export type TickPhase = (settings: AutomationSettings) => Promise<Record<string, unknown>>;

export type TickDeps = CustomerDeps & {
  /** Phase hooks added by the agents (E/F) and report (G) modules. */
  phases?: Array<{ name: string; run: TickPhase }>;
};

export type TickSummary = { state: "off" | "done"; confirm?: ConfirmTickSummary; [phase: string]: unknown };

export function anySwitchOn(s: AutomationSettings): boolean {
  return (
    s.confirm_buttons_enabled ||
    s.agents_dispatch_enabled ||
    s.daily_report_enabled ||
    // Agents may still be marked available after the switch went off: the reset keeps running.
    false
  );
}

export async function runAutomationTick(deps: TickDeps): Promise<TickSummary> {
  const settings = await deps.store.settings();
  const summary: TickSummary = { state: "done" };
  if (settings.confirm_buttons_enabled) {
    try {
      summary.confirm = await runConfirmReminders(settings, deps);
    } catch (e) {
      deps.log("automation: confirm tick failed", { error: e instanceof Error ? e.message : String(e) });
    }
  }
  for (const phase of deps.phases ?? []) {
    try {
      summary[phase.name] = await phase.run(settings);
    } catch (e) {
      deps.log("automation: tick phase failed", { phase: phase.name, error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (!anySwitchOn(settings) && !(deps.phases ?? []).length) summary.state = "off";
  return summary;
}
