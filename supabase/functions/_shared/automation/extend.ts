/**
 * The automation phases that plug into the runtime: agents (E/F),
 * negotiation (C) and the daily report (G).
 */
import { handleAgentMessage, notifyAddOnAccepted, notifyLocationUpdated, tellAgentAboutOrder, notifyPriceUpdate, resendOrder, runDispatchTick, runInteriorPayDue, runPostponedDue, type AgentDeps } from "./agents.ts";
import { ensureInvoiceTemplates, runInvoiceTick, sendInvoiceManually, type InvoiceDeps } from "./invoice.ts";
import { createNegotiation } from "./negotiation.ts";
import { handleOwnerMessage, isOwnerPhone, runReportTick } from "./report.ts";
import { ensurePostponeTemplates, handlePostponeButton, isPostponePayload, runPostponeTick, sendPostponeManually, type PostponeDeps } from "./postpone.ts";
import { runAutoCancelTick, runConfirmWatchdog } from "./auto-cancel.ts";
import type { WhatsAppProvider } from "../provider/types.ts";
import type { AutomationRuntime } from "./runtime.ts";

export function extendAutomation(base: AutomationRuntime): Partial<AutomationRuntime> {
  const agentDeps: AgentDeps = {
    ...base.customer,
    messageText: async (id) => (await base.customer.store.messageText?.(id)) ?? null,
  };
  const provider = base.customer.provider as Partial<WhatsAppProvider>;
  const invoiceDeps: InvoiceDeps = { ...base.customer, db: base.db, listTemplates: provider.listTemplates?.bind(provider) };
  // 153b: the one reminder of orders postponed before confirmation.
  const postponeDeps: PostponeDeps = { ...base.customer, db: base.db, listTemplates: provider.listTemplates?.bind(provider) };
  // Kept now: the runtime replaces base.handlers with the object returned here, so
  // reading base.handlers.button at tap time would call this wrapper itself (endless
  // recursion: every customer button failed with "Maximum call stack size exceeded").
  const customerButton = base.handlers.button;
  return {
    engine: {
      ...base.engine,
      negotiation: base.db ? createNegotiation(base.db, base.settings, base.customer.log) : null,
      addOnAccepted: async (orderId) => notifyAddOnAccepted(orderId, await base.settings(), agentDeps),
      // 140: the bot's add_to_order on an order an agent accepted: one message with every product.
      itemsAdded: async (orderId) => notifyAddOnAccepted(orderId, await base.settings(), agentDeps, "item"),
      // 150: the customer sent a new location for an order an agent accepted.
      locationToAgent: async (orderId) => notifyLocationUpdated(orderId, await base.settings(), agentDeps),
      // 160: update_order changed an order an agent holds (quantity / place): ONE message with the order as it is now.
      orderEdited: async (orderId) => notifyAddOnAccepted(orderId, await base.settings(), agentDeps, "edit"),
      // 160: a short notice to the agent holding the order (the new delivery time of a confirmed order).
      agentNotice: async (orderId, agentId, text) => tellAgentAboutOrder(orderId, agentId, text, await base.settings(), agentDeps),
      // The owner's report number is never a customer: no bot run; a tap on «عرض التقرير» gets the report.
      owner: {
        is: async (waId) => isOwnerPhone(await base.settings(), waId),
        handle: async (input) => handleOwnerMessage(input, await base.settings(), { ...base.customer, siteUrl: base.siteUrl, db: base.db }),
      },
    },
    handlers: {
      ...base.handlers,
      // 153b: «اليوم» / «غدًا» / «لاحقًا» under the postponed order's reminder, and the day list.
      button: async (input) =>
        isPostponePayload(input.payload)
          ? handlePostponeButton(input, await base.settings(), { ...base.customer, db: base.db })
          : customerButton(input),
      postponeSend: async (input) => sendPostponeManually(input, await base.settings(), postponeDeps),
      postponeTemplate: async (create) => {
        if (!provider.listTemplates || !provider.createTemplate) return { ok: false, error: "provider cannot manage templates" };
        const r = await ensurePostponeTemplates(
          { listTemplates: provider.listTemplates.bind(provider), createTemplate: provider.createTemplate.bind(provider) },
          base.db,
          create,
        );
        return { ok: true, ...r };
      },
      agentMessage: async (input) => {
        const settings = await base.settings();
        if (!settings.agents_dispatch_enabled) return "agents_off";
        return handleAgentMessage(input, settings, agentDeps);
      },
      priceUpdated: async (orderId) => notifyPriceUpdate(orderId, await base.settings(), agentDeps),
      resend: async (input) => resendOrder(input, await base.settings(), agentDeps),
      invoiceSend: async (input) => sendInvoiceManually(input, await base.settings(), invoiceDeps),
      invoiceTemplate: async (create) => {
        if (!provider.listTemplates || !provider.createTemplate) return { ok: false, error: "provider cannot manage templates" };
        const r = await ensureInvoiceTemplates(
          { listTemplates: provider.listTemplates.bind(provider), createTemplate: provider.createTemplate.bind(provider) },
          base.db,
          create,
        );
        return { ok: true, ...r };
      },
    },
    tickPhases: [
      { name: "dispatch", run: (settings) => runDispatchTick(settings, agentDeps) },
      // Section 7b: always on (staff postponements too); the push is claimed once.
      { name: "postponed", run: (settings) => runPostponedDue(settings, agentDeps) },
      // 119: interior wallet payment not confirmed by the agent: re-ask every 60 minutes (3 times), then the team.
      { name: "interior_pay", run: (settings) => runInteriorPayDue(settings, agentDeps) },
      { name: "report", run: (settings) => runReportTick(settings, { ...base.customer, siteUrl: base.siteUrl, db: base.db }) },
      // 118: the invoice and the feedback message of delivered orders.
      { name: "invoice", run: (settings) => runInvoiceTick(settings, invoiceDeps) },
      // 153b: the due reminders (claimed once each); 160: the team told once when one cannot reach the customer.
      { name: "postpone", run: (settings) => runPostponeTick(settings, postponeDeps) },
      // 160: the automatic cancel 48 h after «لا يرد» / the postponement reminder (stopped when the customer writes).
      { name: "auto_cancel", run: (settings) => runAutoCancelTick(settings, { ...agentDeps, db: base.db }) },
      // 160: a «تأكيد الطلب» tap still unanswered after 2 minutes is handled again (then the team is told).
      {
        name: "confirm_watchdog",
        run: async (settings) => (settings.confirm_buttons_enabled ? runConfirmWatchdog({ db: base.db, app: base.customer.app, log: base.customer.log }, customerButton) : { state: "off" }),
      },
    ],
  };
}
