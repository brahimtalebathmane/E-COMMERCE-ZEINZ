# WhatsApp sales bot (YCloud + Supabase + Claude)

Status source for phases: the "WhatsApp sales bot" section of `docs/ROADMAP.md`.

## Architecture (approved 2026-11-26)

| Part | Runs on |
|---|---|
| Webhook, message storage, bot engine, Claude calls, sending through the provider | Supabase Edge Functions (`supabase/functions/`) |
| Admin pages (`/admin/whatsapp`), test chat screen | Next.js on Netlify |
| Order creation, `LeadSubmitted`, push on handoff | Existing Next.js code, called by the Edge Function (Phase 3–4) |
| `Purchase` on delivery ("تم التسليم") | Job queue (migration 139): status trigger → `/api/cron/meta-purchase` |

- YCloud is only a pipe (API + webhooks). Its AI agent, inbox, contacts,
  campaigns and CTWA tracking are not used.
- Everything YCloud-specific is in `supabase/functions/_shared/provider/ycloud.ts`
  behind the `WhatsAppProvider` interface (`provider/types.ts`). Another
  provider = one new adapter file + one case in `provider/index.ts`.
- The Railway Baileys worker (`server.js`, `whatsapp.js`, `ctwa-capture.js`,
  `marketing-worker.js`, `whatsapp-dashboard/`) is retired (owner decision
  2026-11-26, see "Railway / Baileys retirement" below). Its files stay in the
  repo for now; nothing in the app calls it any more. Never re-link Baileys to
  the official number.

## Railway / Baileys retirement (2026-11-27)

| Railway feature | Replacement |
|---|---|
| Inbound capture → `whatsapp_contacts` / `whatsapp_ad_clicks` | `ycloud-webhook` + `wa_ingest_message()` (085) |
| `POST /api/send-whatsapp` (order confirmations) | `wa-send` Edge Function, `post-order-dispatch.ts` (free text inside the 24h window, template `zeinz_order_received` outside it; Mauritania only) |
| Marketing worker (Baileys, 20–45 s pacing, 80/day) | Template campaigns: `wa-send` `campaign_tick`, called every minute by the Netlify scheduled function `wa-campaign-tick-scheduled`; 20 per tick, daily cap `WA_CAMPAIGN_DAILY_CAP` (default 250), auto-pause after 3 failures in a row, opt-outs skipped (086) |
| `GET /status` (marketing page badge) | `/api/admin/marketing-sender-status` → `wa-send` `status` (connected, quality, messaging tier) |
| `POST /send`, QR dashboard, `/api/qr`, `/api/reconnect`, `/api/logs`, copy of the Next.js app | dropped |

`wa-send` (JWT verification ON) accepts only the service-role JWT; the
provider key stays in Supabase secrets. Every accepted send is recorded in
`wa_messages` (sender `system`) with its ids. Campaigns skip customers with
`opted_out` or `marketing_opt_out` (the "إيقاف العروض" button of the marketing
templates sends payload `ZEINZ_STOP_PROMO`). Old free-text campaigns stay
visible as "قديمة (نص حر)" and cannot be sent or resumed.

### Templates (Arabic `ar`, submitted by the owner in YCloud)

| Name | Category | Variables | Used by |
|---|---|---|---|
| `zeinz_order_received` | Utility | name, product × qty, total (MRU) | order confirmations |
| `zeinz_order_no_answer` | Utility | name, product | "لم يرد" (bot Phase 3) |
| `zeinz_new_product` | Marketing, image header, quick reply "إيقاف العروض" | name, product, price | campaigns |
| `zeinz_special_offer` | Marketing, image header, quick reply "إيقاف العروض" | name, product, old price, new price | campaigns |

The campaign form lists whatever MARKETING templates are APPROVED on the
account; the stop-promotions payload goes on the template's first quick-reply
button.

### Going live, in order

1. pg_dump → apply 086 → verify (`verify_migrations.sql` row 086 = yes).
2. Deploy `wa-send` (JWT ON) and redeploy `ycloud-webhook` (carries the
   button payload for opt-outs).
3. Push the branch (Netlify: order confirmations, campaign form, scheduler).
   Then delete the Netlify variables `WHATSAPP_SERVICE_URL`,
   `MARKETING_SENDER_URL`, `MARKETING_SENDER_API_KEY` (and the unused
   `NEXT_PUBLIC_WHATSAPP_E164` if set).
4. Stop the Railway service (after the first real ad click is captured by the
   webhook). In the WhatsApp Business app, remove any leftover linked device
   of Baileys (Settings → Linked devices). Delete the Railway volume (Baileys
   session) about a week later.

## Phase 1 — store only (no replies)

What it does:
- `ycloud-webhook` verifies `YCloud-Signature` (HMAC-SHA256 over
  `<t>.<raw body>`, 300 s tolerance), stores the event in `wa_webhook_events`
  (duplicate id → 200, nothing else), answers 200, then processes in the
  background (`EdgeRuntime.waitUntil`).
- `wa_ingest_message()` (migration 085) stores the message and updates the
  conversation in one transaction, idempotent by wamid / provider id.
  - Live customer messages with a phone ALSO feed `whatsapp_contacts`
    (through `record_whatsapp_inbound`) and `whatsapp_ad_clicks` — the tables
    the admin WhatsApp-sale picker and the Purchase / LeadSubmitted attribution
    read. This replaces the Railway worker's capture.
  - Staff echoes (`whatsapp.smb.message.echoes`) are stored as staff and set
    `mode = 'human'`, `human_until = sent + 12 h` (bot silent; matters from Phase 3).
  - History (`whatsapp.smb.history`) is imported as context only: no 24h
    window, no takeover, no contacts feed, media not copied.
  - Customer and staff media are copied to the private bucket `wa-media`
    (max 20 MB); a failed download keeps the message with `media_status = failed`.
- A processing failure leaves the event unprocessed with its error; the next
  webhooks retry it (lease of 2 minutes, at most 5 attempts).
- `/admin/whatsapp`: conversation list (filters, search, Realtime, sound on
  `needs_attention`) and conversation view (messages, media, mode, 24h window,
  ad click, buttons إرجاع للبوت / إيقاف البوت لهذه المحادثة / تمت المعالجة).
  Permission `view_whatsapp_conversations`.

### Going live, in order (each step needs the owner's go-ahead)

1. **Railway watch paths** (owner, Railway → WhatsApp service → Settings →
   Build → Watch Paths), so pushes of this work do not restart the worker:

   ```
   /server.js
   /whatsapp.js
   /marketing-worker.js
   /ctwa-capture.js
   /whatsapp-dashboard/**
   /Dockerfile
   /.dockerignore
   /railway.toml
   /package.json
   /package-lock.json
   ```

   This branch changes none of these files. (Same list as
   `deploy/railway/whatsapp-watch-paths.txt` on the `ads-engine` branch.)
2. **Backup**: pg_dump of production, saved outside the repo (needs
   `SUPABASE_DB_URL` in `.env`).
3. **Migration 085** (`supabase/migrations/085_wa_inbox.sql`), then
   `supabase/checks/verify_migrations.sql` → row 085 = yes.
4. **Deploy the Edge Function** `ycloud-webhook` with JWT verification OFF
   (the provider cannot send a Supabase JWT; the signature is the auth).
5. **Secrets** (owner, Supabase → Edge Functions → Secrets):
   `YCLOUD_API_KEY` (YCloud → Developers → API key),
   `WA_BUSINESS_PHONE` = `+22233713957`.
   Optional: `WA_HUMAN_TAKEOVER_HOURS` (default 12).
   Until `YCLOUD_WEBHOOK_SECRET` exists every request fails the signature
   check and gets 401; YCloud retries any non-2xx answer (10 s, 30 s, 5 min,
   30 min, 1 h, 2 h, 2 h), so events sent in that gap arrive once the secret
   is set. Missing secrets are logged by name (`secrets missing`). Without
   `YCLOUD_API_KEY`, messages are still stored but media is marked failed.
6. **Register the webhook** (owner, YCloud → Developers → Webhooks → Add endpoint):
   - URL: `https://ultlrcfsamyekgeerqcv.supabase.co/functions/v1/ycloud-webhook`
   - Events: `whatsapp.inbound_message.received`, `whatsapp.message.updated`,
     `whatsapp.smb.message.echoes`, `whatsapp.smb.history`
   - Copy the endpoint's signing secret into the Supabase secret
     `YCLOUD_WEBHOOK_SECRET`.
7. **Check** (read-only SQL):

   ```sql
   select type, count(*), count(*) filter (where processed_at is null) as unprocessed,
          max(received_at) as last
   from wa_webhook_events group by type order by last desc;

   select max(updated_at) as last_contact_write from whatsapp_contacts;
   select max(created_at) as last_click_write from whatsapp_ad_clicks;

   select event_id, type, attempts, error from wa_webhook_events
   where error is not null order by received_at desc limit 20;
   ```

   Then from a team phone: an ad click (referral + `ctwa_clid` stored), a
   reply from the WhatsApp Business app (stored as staff, chat in "الموظفون
   حتى …"), a voice note and an image (media stored).
8. **Push the admin page** (after step 1): merge `whatsapp-bot`, push, check
   Netlify Published, open `/admin/whatsapp`.

Steps 2–7 do not need a git push: capture is restored as soon as the webhook
is registered, independently of the admin page.

## The bot (Phases 2–4, built 2026-11-27, migration 087)

Flow per customer message: `ycloud-webhook` stores it and calls `wa-bot`
(`action: run`, answered 202 at once). `wa-bot` (`_shared/bot/engine.ts`):

1. Gate: `bot_settings.enabled` (kill switch), `whitelist_mode` +
   `whitelist_numbers`, opt-out, human mode (`human_until` null = handed off
   with no end; an expired staff takeover goes back to the bot). Messages older
   than 30 min (late webhook retries) are left to the team.
2. Debounce `debounce_seconds` (8): a newer customer message wins, its run
   answers everything.
3. Lease lock per conversation (`wa_bot_try_lock`, 150 s); a second run waits
   up to 75 s, then exits if the first one already answered its message.
4. Voice note → `voice_note_message_*` + `needs_attention`, no model call.
5. Claude (`bot_settings.model`, Haiku 5.5 by default, `output_config.effort`
   low, adaptive thinking): system = base instructions + active rules +
   catalog (cache breakpoint), then the last `max_history_messages` messages
   (staff `[موظف]`, automatic `[رسالة آلية]`, customer photos as images via
   10-minute signed URLs), then a mid-conversation system message with the
   facts (number, area, ad, time, language). Max 5 model calls; one retry on
   an API error, then `fallback_message_*` + `needs_attention`.
6. Tools (`_shared/bot/tools.ts`): `send_product_image`, `record_area`
   (no Meta event since migration 139), `create_order` (only with
   `summary_confirmed`; MR phone 8 digits 2/3/4; Next creates the order),
   `handoff_to_human` (human mode, no end, `needs_attention`, standard text,
   push), `opt_out`.
7. Before sending: a staff reply since the run started, the chat switched to
   human, or a newer customer message (when no order/handoff happened) →
   reply discarded.
8. Photos then text are sent and stored as `sender = 'bot'` with
   `bot_run_id`; `bot_runs` gets tokens, cache, estimated cost, tool calls.

Next.js side: `POST /api/internal/wa-bot` (Bearer = service-role key):
`create_order` (`lib/whatsapp/bot-orders.ts`: pending, source manual, channel
whatsapp, total = (discount ?? price) × qty, free delivery, conversation click
id, new-order push; no Meta event), `lead_submitted` (since migration 139 sends
nothing and answers skipped: LeadSubmitted goes out when the order is
confirmed), `notify_handoff` (OneSignal), `ping`.

Admin: `/admin/whatsapp/bot` (kill switch, whitelist, model, texts, health,
cost per day, recent runs), `/bot/rules` (history, restore), `/bot/products`
(bot fields only), `/bot/test` (dry run: nothing sent, no order, cost logged),
`/admin/whatsapp/orders` (calls: tel link, مؤكد → LeadSubmitted (Purchase after delivery), ملغى, لم يرد =
marker + attempts + optional WhatsApp message: free text in the window,
`zeinz_order_no_answer` outside it).

Secrets: `ANTHROPIC_API_KEY`, `YCLOUD_API_KEY`, `WA_BUSINESS_PHONE`;
optional `ZEINZ_APP_URL` (default `https://zeinee.com`). Deploy `wa-bot` and
`ycloud-webhook` with JWT verification OFF. The Edge runtime's service key is
a different credential from Netlify's (found 2026-11-27), so `wa-bot` and
`/api/internal/wa-bot` each accept a caller whose key is their own or one
Supabase accepts for a service-role-only function (`_shared/service-auth.ts`,
`src/lib/auth/service-bearer.ts`); anon keys and user sessions get 403/401.

Go-live: whitelist mode first (only the listed numbers get answers), then
untick "وضع التجربة" in `/admin/whatsapp/bot` for everyone. Done 2026-11-27
12:25 UTC (owner: "go live"). Emergency stop: "إيقاف البوت فوراً" on the same
page; tick "وضع التجربة" again to go back to the whitelist only.

## Incident 2026-11-27 12:35–13:06 UTC: history re-sync saturated the database

Cause: a WhatsApp history re-sync (`whatsapp.smb.history`, 98% of events).
The old webhook made ~5 REST calls per delivery (bot_settings read before the
signature check, insert, ingest, finish, a stale sweep on every request):
~24,000 REST calls in 20 minutes (9,133 settings reads, 8,510 event-table
calls, 3,760 ingests, 2,771 sweeps; ~4,900 of them 5xx), the database stopped
accepting connections, and the admin/storefront timed out. No loop: bot sends
produce status events only and never trigger the bot.

Fix (ycloud-webhook v6 13:10 UTC, migration 088 13:11 UTC):
- the request does ONE database call (insert) after the signature check;
- history is queued and ingested by a drainer: ≤ 100 events per 2 s for the
  whole project, 2 calls per batch (`_shared/history-drain.ts`, 088);
- live events: ≤ 4 processed at once per worker, overflow left to the stale
  sweep (≤ 20 per minute per worker); settings cached 60 s; every database
  call times out after 6 s; after 3 storage failures the webhook answers 503
  for 20 s without touching the database (YCloud redelivers);
- the Next middleware gives each Supabase call 3.5 s, then answers a fast 503.
Burst test (`tests/wa-webhook-burst.test.mts`): 10,000 events → 10,000 inserts
(1 per request), 9,700 history in ~42 batch calls, 1 settings read, ≤ 5
background calls in flight.

## v6 selling rules (2026-11-28, migration 089 — pending)

The shop's rules (`bot_rules`, edited by the team) decide the selling flow;
the code no longer imposes its own: first reply = photo + fixed text ending in
"لتأكيد طلبك، أرسل اسم مقاطعتك"; the customer's area **is** the confirmation.

- **Prompt**: short base instructions ("the shop rules win"); the facts no
  longer show the WhatsApp profile name; they show how many messages we sent,
  which product photos went out, and the chat's orders.
- **create_order**: needs only product, quantity, area, `summary_confirmed`.
  Name = the one the customer gave, else the WhatsApp profile name (team
  only), else "عميل واتساب"; address = area (+ `note`); phone = given, else the
  WhatsApp number; neither Mauritanian → the tool asks for one. One order per
  chat and product in 48 h (tool check on the context + the app's dedup).
- **Voice note** as the very first message: the model answers (photo + first
  reply); later voice notes keep the fixed text. Flagged either way.
- **Language**: Arabic script / Arabizi (slm, bkm, 3and, a digit inside a word)
  / English alone → Arabic; one clear French word → French.
- **Delivery**: one photo + a reply ≤ 1,024 chars go as one captioned image.
- **Safety net**: first reply containing "متجر زينة" without a photo → the
  named product's photo is added (`tool_calls`: `auto_product_image`).
- **New tools**: `notify_team{reason}` (flag + push "تنبيه من البوت", the bot
  keeps the chat), `no_reply{reason}` (nothing sent, run `no_reply`).
- **Night handoff** (22:00–07:59): `handoff_message_night_ar/_fr`.
- **Reply check**: `**x**` → `*x*`, blank lines squeezed; English run (3+
  words, model names excepted) in an Arabic chat, "24 ساعة", "24h",
  "معاينة", "تجربته قبل", "Thanks for reaching out" or the profile name →
  asked again once (`reply_check` in `tool_calls`), then the fallback.
- **Follow-ups** (phase 3): no pg_cron on the database, so the Netlify
  scheduled function `wa-bot-followups-scheduled` (every 10 min) calls
  `wa-bot` `{ action: "followups_tick" }`. Stages A / B / C and texts as in the
  owner's brief (`_shared/bot/followups.ts`); a `[label]` in the rules
  overrides a text. Off until **"المتابعة التلقائية"** is ticked in the bot
  settings (`followups_enabled`).

Team edit after deploy (rule "الأسئلة والاعتراضات وما بعد التأكيد"): replace
the "any change after confirmation → handoff_to_human" line with the
`notify_team` lines from the brief, and add the `[إلغاء]` / `[رقم آخر]` texts.

## Checks before each phase is done

- Unit: `npm test` (adapter `tests/wa-ycloud-adapter.test.ts`, webhook cycle on
  PGlite `tests/wa-webhook.test.mts`, inbox helpers `tests/wa-inbox-view.test.ts`).
- SQL: `npm run test:migrations` (`tests/pglite/scenarios/wa-inbox-085.mjs`).
- Edge Function types (no Deno on this machine):
  `npx tsc -p supabase/functions/tsconfig.json`.
- `npx tsc --noEmit`, `npx next lint`, `npm run check:server-actions`, `npx next build`.

## Known limits (Phase 1)

- Processed webhook events are kept; a 30-day purge comes with Phase 4.
- History media is not copied (YCloud does not sync media older than 14 days anyway).
- Whether YCloud sends echoes for our own API sends is not documented. From
  Phase 3 the bot records the wamid of every message it sends, so such an echo
  is recognised as a duplicate and can never hand the chat to "staff".

## v4 — typing, speed, upsell offers (2026-11-28, migrations 090 + 091, wa-bot v4)

- **Typing:** as soon as the gate passes (bot on, not whitelist-blocked, not opted out, not in staff takeover) wa-bot calls YCloud `POST /v2/whatsapp/inboundMessages/{wamid}/typing` (also marks the message read), before the 2 s debounce, and again every 20 s until the reply is sent (WhatsApp drops it after 25 s or on our reply).
- **Speed:** debounce 2 s; one context RPC `wa_bot_run_context` (rules, catalog, offers cached 60 s per isolate; settings and the kill switch always fresh); lock poll 500 ms; message records and LeadSubmitted off the reply path; a cache breakpoint at the end of the stored conversation; `max_tokens` 1600. Every run stores `bot_runs.timings` (ms since the run started: `gate_ms`, `debounce_ms`, `lock_ms`, `context_ms`, `model_ms`, `reply_ready_ms`, `first_send_ms`, `sent_ms`, `total_ms`, `upsell_ms`) and logs "bot: run timings".
- **Upsell («العروض التكميلية», `/admin/whatsapp/upsells`):** after `create_order` succeeds and the confirmation is sent, at most one offer per order (photo, then the team's text + price + «التوصيل مجاني مع طلبك» + «هل نضيفه إلى طلبك؟»). Most specific offer (fewest trigger products) wins, then the latest edited. Never in staff takeover, whitelist block, kill switch, promotions opt-out (`marketing_opt_out`), or when the product is already in the order. The next message: `accept_upsell` adds it to the SAME pending order (`total_price` grows, `orders.upsell_items`, a line in `note`) and the bot confirms the new total; `decline_upsell` records the refusal; silence leaves it "sent". Purchase uses `total_price` when it is sent, after delivery (migration 139). Stock is not synced for upsell items (the team sees them in the order note and on «طلبات للتأكيد»).
- **Deploying wa-bot from this version:** the Edge entry imports the pushed commit from jsDelivr (`https://cdn.jsdelivr.net/gh/<repo>@<full sha>/supabase/functions/wa-bot/index.ts`); Supabase bundles it at deploy time, so push the branch first. Imports from our own Supabase host are refused by the bundler.
- **Refused replies (2026-12-24):** WhatsApp refused every message for ~20 s (131000) and an interior customer got no order summary. Every send now retries passing refusals after 2 s and 6 s (`provider/retry.ts`); a reply still refused is sent again by the minute tick (`bot/resend-failed.ts`: 30 s, 1, 2, 5, 10, 20, 30, 60 min…, up to 23 h; push to the team after the third failure). A recorded order gets its summary and buttons again, never a second order.
- **Taps and language (2026-12-24):** a tapped row / button never decides the reply language (its title is ours); French chats get the companies' `name_fr`. If the model's reply is unusable after `create_order`, the order summary goes instead of the fallback text.
- **Past visits (2026-12-25):** unanswered messages more than 7 days older than the newest one are left out of the run, and a chat whose new messages are only product names (ad taps) cannot be handed to the team.
- **Incident 2026-11-28 09:47–09:55 UTC:** captions cut mid-emoji made every run of a chat fall back; fixed in SQL (090) and in the engine (requests made well-formed, cuts by code point).

## One order, several products (2026-12-26, migration 140)

- `create_order` takes `items: [{product_id, quantity}]` (1–10 products; the old
  `product_id` + `quantity` still works). One order: the first product is the
  main line, the others go to `upsell_items` (kind `item`). Each product is
  priced on its own (catalog, negotiated price, quantity offer).
- `add_to_order`: the customer clearly asks for another product (or more pieces)
  while their latest order in the chat is pending or confirmed → added to that
  order (`/api/internal/wa-bot` action `add_item` → `order_add_item`, request key
  `bot:<message id>:<product>`). Delivered / cancelled / returned → a new order.
- The 48 h duplicate check reads every line of the chat's recent orders.
- Summary: every product with quantity and price, then the total (ar / fr). A
  usage video goes for every product that has one, before the summary; the
  summary with its buttons is always the last message. Pending order after an
  addition: new summary with the buttons; confirmed: new summary without them.
- An agent who accepted the order gets one message with the products and the
  new amount. The add-on offer never offers a product already in the order.

