/**
 * The automation's pure logic is written once, in the Edge Functions' shared
 * folder (runtime-neutral: no Deno or Node APIs), and reused here so the app
 * and wa-bot can never disagree (interior detection, payloads, parsing).
 */
export * from "../../../supabase/functions/_shared/automation/logic";
