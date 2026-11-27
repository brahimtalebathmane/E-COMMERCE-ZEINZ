/**
 * Picks the WhatsApp provider. Today only YCloud exists; a second provider is
 * one new adapter file plus one case here.
 *
 * A missing secret does not stop the provider from being built: without the
 * webhook secret every request fails signature verification (401, which the
 * provider retries like any non-2xx), and without the API key media downloads
 * and sends fail with a clear error. `missingProviderSecrets` says which ones.
 */
import type { WhatsAppProvider } from "./types.ts";
import { createYCloudProvider } from "./ycloud.ts";

export type EnvGetter = (name: string) => string | undefined;

/** Only for a configuration that cannot work at all (unknown provider). */
export class ProviderConfigError extends Error {}

const SECRETS: Record<string, string[]> = {
  ycloud: ["YCLOUD_API_KEY", "YCLOUD_WEBHOOK_SECRET", "WA_BUSINESS_PHONE"],
};

function providerName(env: EnvGetter): string {
  return (env("WA_PROVIDER")?.trim() || "ycloud").toLowerCase();
}

function value(env: EnvGetter, name: string): string {
  return env(name)?.trim() ?? "";
}

export function missingProviderSecrets(env: EnvGetter): string[] {
  return (SECRETS[providerName(env)] ?? []).filter((name) => !value(env, name));
}

/** WA_PROVIDER selects the adapter (default "ycloud"). Throws ProviderConfigError for an unknown provider. */
export function createProviderFromEnv(env: EnvGetter): WhatsAppProvider {
  const provider = providerName(env);
  switch (provider) {
    case "ycloud":
      return createYCloudProvider({
        apiKey: value(env, "YCLOUD_API_KEY"),
        webhookSecret: value(env, "YCLOUD_WEBHOOK_SECRET"),
        fromPhone: value(env, "WA_BUSINESS_PHONE"),
      });
    default:
      throw new ProviderConfigError(`unknown WA_PROVIDER "${provider}"`);
  }
}
