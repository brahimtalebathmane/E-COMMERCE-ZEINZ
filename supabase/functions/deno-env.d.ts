// Type-check shims for running `tsc -p supabase/functions` on a machine
// without Deno. They describe only what the functions use; at runtime the
// real Deno / Supabase Edge Runtime globals are used.
declare namespace Deno {
  const env: { get(name: string): string | undefined };
  function serve(handler: (req: Request) => Response | Promise<Response>): unknown;
}

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void };
