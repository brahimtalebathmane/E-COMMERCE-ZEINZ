/**
 * The automation phases that plug into the runtime: agents (E/F),
 * negotiation (C) and the daily report (G).
 */
import { handleAgentMessage, notifyAddOnAccepted, notifyPriceUpdate, resendOrder, runDispatchTick, runPostponedDue, type AgentDeps } from "./agents.ts";
import { createNegotiation } from "./negotiation.ts";
import { handleOwnerMessage, isOwnerPhone, runReportTick } from "./report.ts";
import type { AutomationRuntime } from "./runtime.ts";

export function extendAutomation(base: AutomationRuntime): Partial<AutomationRuntime> {
  const agentDeps: AgentDeps = {
    ...base.customer,
    messageText: async (id) => (await base.customer.store.messageText?.(id)) ?? null,
  };
  return {
    engine: {
      ...base.engine,
      negotiation: base.db ? createNegotiation(base.db, base.settings, base.customer.log) : null,
      addOnAccepted: async (orderId) => notifyAddOnAccepted(orderId, await base.settings(), agentDeps),
      // The owner's report number is never a customer: no bot run; a tap on «عرض التقرير» gets the report.
      owner: {
        is: async (waId) => isOwnerPhone(await base.settings(), waId),
        handle: async (input) => handleOwnerMessage(input, await base.settings(), { ...base.customer, siteUrl: base.siteUrl, db: base.db }),
      },
    },
    handlers: {
      ...base.handlers,
      agentMessage: async (input) => {
        const settings = await base.settings();
        if (!settings.agents_dispatch_enabled) return "agents_off";
        return handleAgentMessage(input, settings, agentDeps);
      },
      priceUpdated: async (orderId) => notifyPriceUpdate(orderId, await base.settings(), agentDeps),
      resend: async (input) => resendOrder(input, await base.settings(), agentDeps),
    },
    tickPhases: [
      { name: "dispatch", run: (settings) => runDispatchTick(settings, agentDeps) },
      // Section 7b: always on (staff postponements too); the push is claimed once.
      { name: "postponed", run: (settings) => runPostponedDue(settings, agentDeps) },
      { name: "report", run: (settings) => runReportTick(settings, { ...base.customer, siteUrl: base.siteUrl, db: base.db }) },
    ],
  };
}
