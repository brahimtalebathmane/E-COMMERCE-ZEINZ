# ZEINZ roadmap — follow-ups, inventory, treasury, reconciliation

Single source of truth for the remaining work. Update after every step. A new
session must be able to continue from this file alone.

## How to work (read first)

- Production DB: Supabase `ultlrcfsamyekgeerqcv` (Postgres 17.6). The Supabase
  MCP is connected to it. Read-only queries: run freely. Writes only inside an
  approved migration. Never `supabase db push` / `migration repair`.
- Migrations are numbered by hand (next free: see `supabase/MIGRATIONS_LOG.md`),
  tested on PGlite rebuilt from all repo migrations (harness: see "PGlite" below),
  applied through the MCP after the owner replies **"backup done, apply"**
  for that stage. Log each one in `MIGRATIONS_LOG.md` with its apply date and add
  checks to `supabase/checks/verify_migrations.sql`.
- One branch per stage (`followups`, `phase-b`, `phase-c`, `phase-d`). Merge into
  `main` and push only after the owner approves that stage. A push redeploys
  Netlify and restarts the Railway WhatsApp worker.
- Deploy order per stage: migrations (additive only, old code keeps working) →
  push → post-deploy checks.
- Inventory and treasury: Mauritania only (`hasLocalOperations`), owned products,
  MRU. Never touch SA/KW affiliate orders. All MR sales are manual WhatsApp sales.
- No new Meta events; existing Meta behavior unchanged. **Owner-approved
  exceptions:** LeadSubmitted (WhatsApp dataset only, once per ad click, no value),
  see "LeadSubmitted" below; and **Meta event timing (2026-12-25, migration 139)**:
  LeadSubmitted only on confirmation, Purchase on delivery, CancelledLead also
  for a return before delivery — see "Meta event timing" below. Storefront Lead
  and InitiateCheckout are unchanged.
- Before asking for approval: `npx tsc --noEmit`, `npm run lint`, `npm test`,
  `npm run check:server-actions`, `npm run build`, PGlite migration checks.

PGlite harness: `npm i @electric-sql/pglite` in a scratch dir; apply every file in
`supabase/migrations` in name order except `000_manual_migrations_only.sql`,
after creating stand-ins: roles anon/authenticated/service_role, schema `auth`
(`users`, `uid()`), schema `storage` (`buckets`, `objects`), publication
`supabase_realtime`; strip `create extension` from 001; create
`public.is_admin(uuid)` before 058. It lives in `tests/pglite/` — run
`npm run test:migrations` (scenarios in `tests/pglite/scenarios/`, one file per phase).

## Status

| Stage | Branch | Code | Migrations applied | Pushed |
|---|---|---|---|---|
| Phase A (country scoping) | `phase-a` → main | done | 031, 067–069 (2026-10-07) | `6b4ff5f` |
| Phase A close-out | main | done | — | **not yet** (`d389c83`, goes with stage 1) |
| 1. Follow-ups | `followups` → main | done | 070 (2026-10-07 03:18 UTC) | `f374d20` (2026-10-07 03:19 UTC) |
| 2. Phase B inventory | `phase-b` → main | done | 071, 072 (2026-10-07 03:49 UTC) | `30e27f6` (03:49 UTC) |
| 3. Phase C treasury | `phase-c` → main | done | 073, 074 (2026-10-07 ~21:55 UTC) | yes (see log) |
| 4. Phase D reconciliation | `phase-d` → main | done | none (code only) | `7f6b61e` (2026-10-07) |
| LeadSubmitted (WhatsApp funnel) | `lead-submitted` → main | done | 077 (2026-11-10 13:35 UTC) | `565eb2a` (2026-11-10 ~15:05 UTC) |
| Ad set linking (ad spend fix) | `adset-linking` → main | done | 078 (2026-11-10 21:50 UTC) | `010a9d7` (2026-11-10 21:55 UTC) |
| Public views read-only (security) | `product-statuses` | done | 079 (2026-11-15 11:48 UTC) | — (no code change) |
| Product statuses (3) + WhatsApp-only | `product-statuses` | change 1 done and live; change 1 and change 2 (`sales_channel`) done and live | 080 (2026-11-15 11:54 UTC); 094 (2026-11-29 11:34 UTC) | change 1 `673732e` (2026-11-15 11:54 UTC); change 2 `84c0f42` (2026-11-29 11:35 UTC) |
| WhatsApp sales bot — Phases 1–5 | `whatsapp-bot` (worktree `.claude/worktrees/whatsapp-bot`) | live for all customers since 2026-11-27 12:25 UTC; v6 selling rules live 2026-11-28 (wa-bot v3); automatic follow-ups built, off until the owner ticks them | 085, 086, 087, 088, 089 (2026-11-28 09:40 UTC) | 2026-11-28 |
| 5. Admin redesign (mobile-first) | `stage-5-redesign` | direction approved; push 1 (tokens, system font, 16px/44pt, tab bar, More sheet) pushed; next: push 2 orders list | none planned | — |

## Stage 1 — follow-ups

- [x] 1.1 Orders list loads every order (paged reads), tab counts stay correct
- [x] 1.2 Assistant `get_order` fixed (removed `form_data` column), deleted orders excluded
- [x] 1.3 Link Meta campaigns to affiliate products (SA/KW) from the analytics page; then explain SAR/KWD rates
- [x] 1.4 Owner warning when `orders_country_id_autofill_log` has rows after 2026-10-07 01:54 UTC
- [x] 1.5 Test for `POST /api/orders` (country_id, currency, snapshot) with mocks (`tests/orders-route.test.mts`)
- [x] 070 SAR/KWD rates (owner chose 11.47 / 140), applied 2026-10-07 03:18 UTC
- [x] Merge + push (with `d389c83`) → `f374d20`; Railway redeployed. Netlify: owner to confirm Published (the `.env` site URL is not the live domain).

## Stage 2 — Phase B inventory

- [x] Schema (071): stock_purchases, stock_purchase_lines, inventory_movements (append-only), inventory_settings (go-live, immutable), products.low_stock_threshold, inventory_stock view, orders.shipped_at/returned_at/return_disposition
- [x] change_order_status (072): compare-and-set + history; stock via trg_orders_sync_stock → sync_order_stock (net reconciliation, unique primary (order, product, type))
- [x] All callers go through updateOrderStatusWithEffects → rpc; Meta unchanged, after success
- [x] Rules implemented in sync_order_stock; return choice in the order modal (bulk = resellable)
- [x] Go-live: /admin/inventory/count-sheet, /admin/inventory/opening (inventory_go_live, once)
- [x] UI: /admin/inventory, /admin/inventory/[productId], /admin/inventory/restock; WhatsApp sale picker shows available + warning
- [x] Weighted average cost offered after a restock (applySuggestedCostAction)
- [x] Tests: 36 PGlite checks (tests/pglite/scenarios/phase-b.mjs) + unit tests (inventory, update-status)
- [x] Owner approved; 071 + 072 applied 2026-10-07 03:49 UTC (verified: all objects present, 0 movements, go-live not set, 175 units reserved)
- [x] Push → post-deploy checks
- [ ] Owner: tidy old confirmed orders (ship/cancel) BEFORE the opening count, then print the count sheet and enter the opening count

## Stage 3 — Phase C treasury

- [x] Schema: treasury settings (go-live), accounts (cash/bank/mobile_wallet/person_custody), categories (+ subcategories, direction, counted_in_profit_by), parties (delivery agents, default), transactions (append-only, transfers paired, reversals), settlements, audit log; orders.delivery_agent_id
- [x] Go-live: opening balances; tick still-unpaid recent shipped orders; everything else pre-go-live = settled
- [x] Settlement screen (collected, fees, expected net, received, account, difference with reason); one Sales income per order (unique), Delivery fees expense; return after settlement reverses
- [x] Stock purchase → Stock purchases expense; cash count adjustment
- [x] UI: balances, money held per agent, transaction list + filters, quick add, settlement, party statement
- [x] Tests: settlement math, no double settlement, return after settlement, transfers vs profit, reversals, MR only
- [x] Approval → apply (073 + 074, 2026-10-07 ~21:55 UTC, verified) → push → checks

## Stage 4 — Phase D reconciliation

- [x] Profits page + home: net = order gross profit − opex from treasury (by category, from treasury go-live) — `OpexCard` on /admin/analytics, home KPI caption; categories counted "orders" never subtracted twice
- [x] Reconciliation report (period): /admin/treasury/reconciliation — shipped revenue vs settled / with agents / outside, unlinked sales, profit → cash bridge (exact identity, "unexplained" must be 0), opex by category, agents, flags (no delivery cost, no cost price, no Meta campaign, ads paid ≠ Meta)
- [x] Full-scenario test: tests/phase-d-scenario.test.mts (PGlite + real migrations) + tests/reconciliation.test.ts
- [x] Approval → push → checks (no migrations in Phase D) — `7f6b61e`, Railway success
- [x] Final summary + Arabic daily usage guide: docs/DAILY_GUIDE_AR.md

## Meta event timing — Purchase on delivery (owner request 2026-12-25, migration 139)

Owner's explicit request: done without questions, tests or the "backup done, apply" step.

- [x] pending → nothing; confirmed → LeadSubmitted once (event_time = first change to confirmed, still once per ctwa_clid); shipped → Purchase once; cancelled → CancelledLead; confirmed → internal_return → CancelledLead; shipped → internal_return → nothing (Purchase stays). Lead and InitiateCheckout unchanged.
- [x] 139: trigger `trg_orders_zz_meta_purchase_on_delivery` queues `meta_purchase` jobs (dedupe `meta_purchase:<id>`, 10 attempts); never fails a delivery or a collection. No backfill.
- [x] `/api/cron/meta-purchase` (CRON_SECRET) called every minute from `wa-automation-tick-scheduled`, in parallel with the tick. The only automatic Purchase path.
- [x] dispatch.ts: purchase needs `shipped` (`status_not_delivered`), event_time = `shipped_at`, `event_too_old` past 7 d − 1 h; CTWA backfill window measured from the order; cancel accepts a return never delivered (`returned_after_delivery`, `returned_before_new_rule`).
- [x] LeadSubmitted removed from the bot's area step, bot order creation, sale recording and the cancel path; `/api/internal/wa-bot` `lead_submitted` answers skipped; /admin/meta retry only for confirmed sales.
- [x] Stuck checks: Purchase late = shipped 30 min ago and not sent; returns before delivery since 139 added to CancelledLead. Dataset resend uses `shipped_at` when the Purchase went out after delivery.
- [x] Screens: «Purchase: يُرسل بعد التسليم» on confirmed orders; Purchase resend only for delivered orders; CancelledLead status + resend for a return before delivery.
- [ ] Tests (tests/lead-submitted.test.ts, wa-bot-app, meta-dataset-leg) still describe the old timing — CI may be red until they are updated.

## LeadSubmitted — WhatsApp funnel step (owner-approved exception to "no new Meta events")

Why: Purchase fires on "confirmed", in practice after the phone confirmation
call. The owner wants to see, per ad in Ads Manager, how many ad conversations
placed an order, and so how many were lost on the call. Measurement only:
campaigns keep optimizing on Purchase.

- [x] Measured first (production, read-only, 2026-11-10): last 30 days, 425 WhatsApp sales; 425 confirmed within ~1 s of creation, 0 left pending first, 0 cancelled from pending, 337 with a click id. Refused customers never got an order row, so the event alone would have equalled Purchase. Owner chose the workflow change: record the order **pending** when the customer sends the area, confirm or cancel after the call. The sale form now defaults to pending.
- [x] `src/lib/meta/lead-submitted.ts`: `LeadSubmitted` to the WABA dataset only (business_messaging, messaging_channel whatsapp, ctwa_clid + WABA id, WhatsApp token), no custom_data (no value, no currency), event_time = when the order was recorded. Name checked against Meta's "Conversions API for Business Messaging" docs (LeadSubmitted listed, Lead not listed; Meta does not deduplicate these events).
- [x] Once per click id: ledger `meta_lead_submitted` (077), primary key ctwa_clid, compare-and-set claim token, abandoned claims taken over after 5 min, 60 s cooldown before a failed one is retried. Multi-line sale = one event, named after its first line.
- [x] Sent when the sale is recorded (before any Purchase), and tried again on confirm AND cancel (late click id or earlier failure), before the Purchase / CancelledLead. The cancel path never writes the click id onto the order. The click must be within 7 days before the order and at most 30 min after it.
- [x] Never throws into a sale (`sendLeadSubmittedSafely`). Failures: `lead_submitted` rows in meta_event_log (push alert like other failures), the ledger's last_error, a card with a retry button on /admin/meta. Stuck-event checks untouched (they only read order flags).
- [x] Switch `META_WHATSAPP_LEAD_SUBMITTED` (on by default, only "off" disables), in .env.example. Scope: manual WhatsApp sales in local-operations countries (MR) only.
- [x] Tests: tests/lead-submitted.test.ts (17, incl. a Purchase payload golden captured from main `9b309ee`), PGlite scenario lead-submitted-077.mjs (9), verify_migrations rows for 077.
- [x] Owner: "backup done, apply" → 077 applied 2026-11-10 13:35 UTC, verified (table, PK, FK set null, indexes, RLS + 0 policies, log constraint, CLI history unchanged at 37).
- [x] Owner approved → fast-forward main to `lead-submitted` → pushed `565eb2a` (tsc + 102 tests re-run on main first).
- [ ] After deploy: first real sale from an ad conversation → Meta response events_received, meta_event_log `lead_submitted` success, LeadSubmitted visible on the WhatsApp dataset in Events Manager.
- [ ] Owner habit: record the sale pending, then confirm or cancel after the call.

## Ad set linking — ad spend undercounted since 2026-11-09

Why: the Meta account moved to one ad set per product, grouped into campaigns by
niche and margin. The app linked whole campaigns only (one product per campaign,
044), so the niche campaigns stayed unlinked and their spend was never fetched:
on 2026-11-10 the account spent ~$25, the app recorded $2.15 (production, read-only:
13 linked products / 27 campaigns, all MR owned).

- [x] 078: `product_ad_sets` (unique ad set; campaign id + name come from Meta; same policies as product_ad_campaigns; no anon grants), exclusion trigger on both link tables (a campaign is linked whole XOR through its ad sets; advisory lock per campaign so two simultaneous clicks can't both pass), `ad_account_spend_daily`, `product_ad_campaign_unlinks.meta_adset_id`.
- [x] marketing-api.ts: one shared Insights fetcher (time_increment=1, page cap = failure, rates from currency_rates only); campaign, ad set (level=adset, adset.id IN) and account (level=account) requests; ad set lookup (GET /{id}?fields=campaign_id,name,account_id: unknown id or other account refused); active ad set list for the picker.
- [x] ad-spend-sync.ts: product day = linked campaigns + linked ad sets; one request per level per sync; **all or nothing** (campaign, ad set or account request failing or truncated → nothing written, cache kept); A13 kept; "linked" = campaign OR ad set (stale check, gap backfill, month sync, reconciliation flag); account total refreshed even with no links (gap fill + TTL). Linking an ad set runs the same backfill as a campaign (computeBackfillWindow), so 11-09/11-10 correct themselves.
- [x] Unattributed spend: account total − sum of product_ad_spend_daily (all products), compared in the account currency (source_amount); amber card on the profits page when ≥ $0.50 and ≥ 2% of that day, with a link to the products list (إدارة الحملات); a negative value means double counting.
- [x] UI (إدارة الحملات): linked campaigns + ad sets with remove; picker of the account's ACTIVE ad sets (name, campaign, id, already-linked state); manual id fallback; hint "don't link a multi-product campaign whole". 44pt targets, 16px inputs.
- [x] Tests: tests/ad-set-linking.test.mts (14: exact 3-way split equal to the account total; each of the 3 requests failing or truncated → nothing written; exclusion both directions on the server; Meta lookup rules), PGlite ad-sets-078.mjs (18: trigger both directions incl. updates, RLS/grants, re-run), verify_migrations rows for 078. tsc, lint (no errors), npm test 116/116, check:server-actions, next build, test:migrations 125/125.
- [x] Owner: "backup done, apply" → 078 applied 2026-11-10 21:50 UTC, verified (tables, indexes, policies, RLS, 2 triggers, definer function, no anon grants, 27 campaign links unchanged, CLI history still 37).
- [x] Owner approved → fast-forward main to `adset-linking` → pushed `010a9d7` (tsc + 116 tests re-run on main first). Railway deployment success.
- [ ] Post-deploy: owner links each new ad set to its product; Nov 10 total in the app ≈ Ads Manager (~$25); unattributed card empty or ~0. Not yet checked on an iPhone screen (the page needs 078 on production).

## Product statuses (3) and WhatsApp-only products — owner-approved 2026-11-15

Pauses the Meta ads recommendation engine (resumes after this is merged; Phase 0
report done 2026-11-14). Branch `product-statuses`, one gate per step.

- [x] 079 (security, found during exploration): `products_public` / `countries_public` were auto-updatable, postgres-owned views with Supabase's default ALL grants, so the anon key could write products and countries through them. 079 keeps SELECT only. No app code writes through them. PGlite reproduces the hole and the fix (`views-079.mjs`).
- [x] Owner: "backup done, apply" → 079 applied 2026-11-15 11:48 UTC, verified (grants, PostgREST anon reads 200 / writes 401, storefront 200, CLI history 37).
- [x] Change 1 code: `research` / `winner` / `failed` (بحث وتقصي / فائزة / فاشلة). Allowed changes only research→winner, research→failed, winner→failed, failed→research (`src/lib/product-test-status.ts`), enforced in the list buttons, the edit form, the server actions (compare-and-set) and the admin assistant. Storefront: page for every status but failed; storefront orders for research + winner (SA/KW affiliates are research); home lists winner only. "Complete research" step removed (it only moved to ready_for_test).
- [x] 080: new enum, old value kept in `test_status_legacy`, view rebuilt identically; down in `supabase/rollbacks/`. PGlite `statuses-080.mjs`: up → down → up identical; changes made after 080 survive the down.
- [x] Owner approved change 1 → committed `673732e` → 080 applied ~11:54 UTC, verified → main fast-forwarded and pushed 11:54:32 UTC (about 20 s after 080).
- [x] Change 2 reworked 2026-11-29 on the owner's brief: `sales_channel` (`landing_page` | `whatsapp`), migration 094 (the draft 081 `ad_destination` was never applied; renumbered). Saving a product never needs a landing page: server (`validateCoreProductPayload`: name, main media, price) and form (no 4/4/4/3/3 checks, no required landing inputs). Landing completeness (`src/lib/landing-completeness.ts`, same rules as the 094 backfill) only decides publishing: an incomplete page is never shown. Toggle «صفحة هبوط / واتساب فقط» on the new and edit screens (`SalesChannelToggle`); WhatsApp hides the landing fields but keeps their values, switching back restores the page; switching to an incomplete landing page saves and shows «صفحة الهبوط غير مكتملة» with a button to the landing setup. Public URL of a WhatsApp product or an incomplete page: 307 to the homepage (failed stays 404); not on the home listing nor pre-rendered; storefront orders 403 for WhatsApp products. List: channel badge (صفحة هبوط / واتساب فقط) + «صفحة غير مكتملة». Affiliates always landing_page (DB check). Manual sales, bot, stock, treasury, profits, CAPI, analytics don't read the column. Tests: `product-save-actions.test.mts` (owner cases a, b, c on the real server action), `product-sales-channel.test.ts`, PGlite `sales-channel-094.mjs` (backfill, a–c, and d: manual sale of a WhatsApp product, stock 5→4, settlement cash 1100).
- [x] Committed `5c4257f`; origin/main merged `aec294a` (conflicts only in docs/log/verify list). Backup `zeinz-before-094-2026-11-29.dump` → 094 applied 2026-11-29 11:34 UTC, verified.
- [x] Pushed `84c0f42` 2026-11-29 11:35:14 UTC; new build live by 11:36:47 UTC. Checked live: home 200 listing the 5 complete winners only; WhatsApp winners «جهاز المساج» / «جهاز غسيل السيارات» 307 → homepage; complete winner, research and both affiliate pages 200. Admin products page not checked in a browser (needs the owner signed in).

## WhatsApp sales bot (YCloud + Supabase + Claude) — plan approved 2026-11-26

Runbook and architecture: `docs/WHATSAPP_BOT.md`. Five phases, owner review
after each. Owner decisions: Edge Functions for WhatsApp + engine, Next.js for
orders / LeadSubmitted / push; orders stay `source='manual'` +
`manual_sale_channel='whatsapp'` + `wa_conversation_id`; no-answer is a marker
(status stays `pending`); delivery is free (total = price × quantity, never a
fee); bot products page edits only bot fields; permissions
`view_whatsapp_conversations` + `manage_whatsapp_bot`; OneSignal push on
handoff; pg_dump before each migration; lowest effort for Haiku 5.5;
conversations keyed by phone or WhatsApp user id. The Railway worker is never
touched and Baileys is never re-linked to the official number.

- [x] Phase 1 code: 085 (inbox tables, `wa_ingest_message` feeding `whatsapp_contacts` / `whatsapp_ad_clicks`, private bucket, Realtime), YCloud adapter behind `WhatsAppProvider`, `ycloud-webhook` (verify → store → 200 → background, retries), `/admin/whatsapp` list + conversation view.
- [x] Owner: `SUPABASE_DB_URL` in the main `.env` (session pooler; checked with `select 1`, no values printed).
- [x] pg_dump (saved outside the repo) → 085 applied 2026-11-26 20:20 UTC and verified → `ycloud-webhook` deployed (v1, JWT verification off): unsigned and forged-signature POSTs → 401, GET → 405, nothing stored. Without `YCLOUD_WEBHOOK_SECRET` every request gets 401 (YCloud retries non-2xx).
- [x] Owner approved: a newer ad click replaces the older one on the conversation (all clicks stay in `whatsapp_ad_clicks`).
- [ ] Owner: secrets `YCLOUD_API_KEY`, `WA_BUSINESS_PHONE` → register the webhook in YCloud → `YCLOUD_WEBHOOK_SECRET` → checks (messages, echoes, ad referrals, media).
- [ ] Owner: Railway watch paths (list in `docs/WHATSAPP_BOT.md`) before the first push.
- [x] 2026-11-27 ~09:19 UTC: YCloud coexistence reconnected; webhook live (928 events by 09:30, all 200, all processed, 0 errors; 2 live inbound, 2 echoes → staff mode 12 h, 2 status updates matched, 922 history messages in 685 conversations, no window opened by history). First real ad click: watching.
- [ ] Push of the admin page, owner review of Phase 1.

### Railway / Baileys retirement (owner decision 2026-11-26, plan approved)

- [x] Inventory + plan + template drafts (docs/WHATSAPP_BOT.md).
- [x] (a) Order confirmations through `wa-send` (free text in the 24h window, `zeinz_order_received` outside it; Mauritania only).
- [x] (b) Template campaigns: 086, `campaign_tick` (Netlify scheduler every minute, 20/tick, cap 250/day, auto-pause, opt-outs), campaign form with approved-template picker, variables, image header, preview.
- [x] (c) Sender status → YCloud number status (connected, quality, tier); everything else dropped.
- [x] Step 4 in code: `whatsapp-service-url.ts` removed, Railway env lines out of `.env.example`, `dev`/`start` scripts no longer run `server.js` (worker files kept).
- [x] 2026-11-27: Railway deleted by the owner (ads paused ~24 h). pg_dump → 086 applied 10:28 UTC and verified → `wa-send` v1 deployed (JWT on; probe: secrets present by name, number CONNECTED / GREEN / TIER_10K, anon 403) → pushed with Phase 1.
- [x] 4 templates submitted through `wa-send` `template_create` (`scripts/submit-whatsapp-templates.mjs`): all PENDING review.
- [ ] Owner: delete Netlify variables `WHATSAPP_SERVICE_URL`, `MARKETING_SENDER_URL`, `MARKETING_SENDER_API_KEY`.
- [x] Phases 2–4 built 2026-11-27 (087): `wa-bot` Edge Function (Haiku 5.5, effort low, prompt caching, tools, debounce, lease lock, staff takeover, voice notes, fallback, cost ledger), webhook trigger, `/api/internal/wa-bot` (orders, LeadSubmitted at area, handoff push), admin pages (settings + cost, rules + history, bot products, test chat, orders awaiting the call). pg_dump → 087 applied 11:10 UTC and verified → `wa-bot` v1 (JWT on) and `ycloud-webhook` v5 deployed → pushed. Bot on, whitelist mode, empty whitelist.
- [x] Owner test 2026-11-27 (1 whitelisted number, 1 product enabled, 6 live replies, 1 bot order). Auth fix between the Edge runtime's key and Netlify's pushed as `cc0ed8f` (`wa-bot` v2, JWT off).
- [x] Phase 5: owner said "go live" → `bot_settings.whitelist_mode = false` at 12:25 UTC 2026-11-27. The bot answers every customer.

## Stage 5 — Admin redesign: fast, smooth, mobile-first (Apple-level quality)

**Start only after Phase D is live** (pushed and checked). Branch `stage-5-redesign`, delivered in small pushes (navigation shell first, then screen by screen), each one pushed only with the owner's approval.

Goal: the admin feels like a native iPhone app made by a world-class company: clean, calm, organized, fast, and comfortable one-handed on an iPhone. The owner runs the business from the phone, so mobile comes first and desktop must still work well.

### Hard rules
- UI only. No change to business logic, data, database, permissions, Meta events, order status rules, inventory or treasury behavior. No migration unless the owner approves one.
- Arabic RTL everywhere, done properly: logical CSS properties, directional icons mirrored, numbers and amounts aligned correctly.
- Every existing feature and label stays reachable. Nothing disappears; things only get reorganized.
- Every push needs the owner's approval, as usual.

### Step 1 — Audit (no code changes)
- [x] Measure the current admin on a mobile profile: load time, Web Vitals (LCP, INP, CLS), JavaScript size per page (from `next build` output), slow database queries (Supabase advisors / query logs, read-only).
- [x] Screenshots of every admin page at 390×844 and 430×932 with WebKit, plus desktop. Sign-in: open a browser window where the owner logs in once, then reuse that session. Never ask for the password in chat. On production: only navigate and take screenshots; never submit a form or change any data.
- [x] Page-by-page problem list: layout, overflow, tap targets, slowness, inconsistencies.

### Step 2 — Design system (show the owner before applying)
- [ ] Tokens inspired by Apple's HIG: calm neutral grays plus one accent color, typography scale, 4/8 spacing grid, corner radius, shadows. Light and dark mode follow the phone setting.
- [ ] Typography: `system-ui` first (SF Arabic / SF Pro on iPhone), no heavy web fonts. Clear hierarchy: large titles, readable body, quiet secondary text.
- [ ] Components: buttons, inputs, selects, segmented controls, list rows, cards, bottom sheets, dialogs, toasts, order-status badges, empty states, skeleton loaders.
- [ ] Before/after mockups at iPhone size of 3 key screens (orders list, WhatsApp sale form, dashboard home). **Wait for the owner's approval of the direction.**

### Step 3 — Apply, mobile-first
Navigation
- [ ] iPhone: bottom tab bar (Orders, WhatsApp sale, Inventory, Treasury, More), large titles, sticky blurred header.
- [ ] Desktop: a clean sidebar.

iPhone details
- [ ] Safe areas (`viewport-fit=cover`, `env(safe-area-inset-*)`), `dvh` instead of `vh`.
- [ ] Inputs at least 16px (no Safari zoom); touch targets at least 44×44.
- [ ] Bottom sheets instead of centered popups on mobile.
- [ ] The right keyboard per field: numeric for amounts and quantities, `tel` for phones.
- [ ] No horizontal scrolling anywhere; on mobile, tables become clean card lists.

Key workflows, one-handed, in this priority order
1. [ ] Create a WhatsApp sale (all sales happen here, so make it as fast as possible)
2. [ ] Change an order's status (shipped, internal return, cancelled)
3. [ ] Settle with the delivery agent
4. [ ] Add an expense
5. [ ] Restock and inventory count
6. [ ] Today's numbers on the dashboard

Speed
- [ ] Server components where possible, less client JS, lazy-load heavy parts (charts).
- [ ] Virtualized or paginated long lists. The orders list has more than 1,200 orders and already loads them all for the server-side filters (`ab8bc13`), so keep "select all matching" and the count/total correct.
- [ ] Skeleton loaders instead of blank screens, optimistic UI where safe, no layout shift.
- [ ] Fix the slow queries found in the audit.

Motion and feel
- [ ] Subtle 200–300ms transitions, smooth scrolling, respect `prefers-reduced-motion`.

### Step 4 — Install as an app on iPhone (PWA)
- [ ] Web app manifest, apple-touch-icon, `apple-mobile-web-app-capable`, status bar style, splash screens, so the admin opens full screen from the home screen.
- [ ] Service worker: static assets only; never cache orders, money or any admin data. Note: a serwist worker already exists (`/sw.js`, scope `/admin/`). Audit its caching rules first.

### Step 5 — Verify
- [ ] Re-measure Web Vitals and JS size; show before vs after.
- [ ] Screenshots of every page at iPhone sizes in light and dark mode, plus desktop.
- [ ] tsc, lint, tests, build pass.
- [ ] Short Arabic checklist for testing on the owner's iPhone, including adding the app to the home screen.

## One order, several products (2026-12-26, migration 140)

Owner brief 2026-12-25: a WhatsApp order (bot or manual sale) carries one or more products; one code, one confirmation, one agent, one delivery fee, one collection, one invoice, one Purchase with the total. Storefront orders unchanged. Done without questions, tests or the "backup done, apply" step (the owner's brief overrides them).

- [x] 140 applied 2026-12-26 13:57 UTC (three parts), stock start time 13:57:29 UTC (older deliveries never take their extra lines out of stock).
- [x] Manual sale = one order (no new manual_sale_group_id); order edit picks extra lines from the product list.
- [x] Bot: create_order items, add_to_order (order_add_item), 48 h duplicate check on every line, summary / videos per product, agents told once.
- [x] Meta Purchase / CancelledLead contents list every product (one-product payload unchanged).
- [x] Profits per line, counts and fees on the main product; inventory reserved counts extra lines.
- [ ] DB follow-ups (not done): `inventory_stock.reserved` and `treasury_unsettled_orders` / `treasury_agent_ledger` product names read the main product only; `wa_upsell_confirmed_context` could return the lines; products actions' «product has orders» check ignores extra lines.

## Log

- 2026-10-07: connection verified (production `ultlrcfsamyekgeerqcv`, MR/SA/KW present, 1,325 orders / 1,222 live). Branch `followups` created from `d389c83`.
- 2026-10-07: stage 1 code complete on `followups` (no migrations). Checks: tsc, lint (no errors), 36 unit tests, 16 migration checks, check:server-actions, next build. Waiting for push approval.
- 2026-10-07: Phase B code complete on `phase-b`: tsc, lint (no errors), 49 unit tests, 55 migration checks, check:server-actions, next build. Production pre-check: no name clashes; 182 orders currently confirmed (they will show as reserved). Waiting for "backup done, apply".
- 2026-10-07 03:49 UTC: 071 + 072 applied on production; verification query clean.
- 2026-10-07: Phase B pushed (`30e27f6`, 03:49 UTC). Phase C code complete on `phase-c`: tsc, lint, 55 unit tests, 98 migration checks (43 for 073/074), next build. NEXT: owner approval → apply 073 then 074 on production (wrap each file in begin/commit via MCP execute_sql), verify, merge phase-c, push. Then Phase D (reconciliation) — not started.
- 2026-10-07 ~21:55 UTC: 073 + 074 applied on production (first 073 attempt hit a network error, nothing applied, retried). Verified: 9 tables, 3 views, 2 order triggers, orders.delivery_agent_id, 14 MR system categories, 0 transactions, treasury not live, RLS on all 9 tables, functions service_role only. phase-c merged into main and pushed. NEXT: Phase D on branch `phase-d`.
- Owner: open /admin/treasury/setup to go live (accounts + opening balances, default delivery agent, tick shipped orders still unpaid).
- 2026-10-07 ~22:00 UTC: Railway deployment for `ef6168c` succeeded. Phase D code complete on `phase-d` (no migrations): lib src/lib/treasury/reconciliation.ts (pure) + reconciliation-data.ts (loaders), OpexCard, home KPI, reconciliation page + tab, guide. Checks: tsc, lint (no errors), 63 unit tests, 98 migration checks, check:server-actions, next build. NEXT: owner approval → merge phase-d into main → push → check Railway. Then the owner's physical steps (tidy confirmed orders, opening count, treasury go-live).
- 2026-10-07 22:43 UTC: side task — orders list filters (status multi-select, date range + older than 7/30/60 days, product, source; server-side, in the URL, matching count/total, select all matching, chunked bulk actions) pushed as `ab8bc13` from branch `orders-filters` (no migration: existing indexes cover status/product/ordered_at). main merged into `phase-d` (`6ea0ddc`); Phase D still awaiting push approval.
- 2026-10-07: Stage 5 (admin redesign, mobile-first) added to the roadmap at the owner's request; starts only after Phase D is live.
- 2026-10-07: Phase D pushed (`7f6b61e`, includes orders filters merge and Stage 5 roadmap); Railway deployment success. Owner to confirm Netlify Published. NEXT: Stage 5 Step 1 audit (no code changes; owner logs in once in a browser window, read-only navigation only).
- 2026-10-12: Stage 5 Step 1 audit done on production (read-only, owner signed in in the built-in browser; Chromium at iPhone sizes, no WebKit; desktop screenshots deferred, pane too narrow). Findings in docs/stage5/AUDIT.md. Biggest: orders list renders ~1,050 cards + ~2,100 rows (59k DOM nodes). Proposed (needs approval): RLS migration for orders policies. NEXT: Step 2 design system + 3 mockups, wait for owner approval.
- 2026-10-12: Stage 5 Step 2 — design system and before/after mockups (orders + status sheet, WhatsApp sale, home; light and dark) published as a private canvas: https://claude.ai/artifact/PW83FozyEeTRAuKWDQhyrA . Waiting for the owner to approve the direction before any code change.
- 2026-10-12: owner approved the direction ("do what you think is best": tabs per spec, Home under More, darker green, light/dark follows phone). Push 1 committed; 075 (orders RLS init-plan) applied 13:41 UTC; push 1 merged and pushed. NEXT: push 2 — orders list (one layout per screen size, virtualized, filters in a bottom sheet, status sheet).
- 2026-10-13: side task on branch `owner-edits` — owner can edit/soft-delete any treasury transaction (incl. automatic ones, transfers as a whole), stock movement (order-linked → order stock_manual, reset recomputes), restock (lines + linked expense), set stock directly; old → new confirmation; audit log (/admin/audit); reconciliation flags sale entries ≠ order total. Migration 076 pending owner approval (backup + "backup done, apply"). Stage 5 push 2 (orders list) resumes after.
- 2026-10-13 13:22 UTC: 076 applied on production (owner said "apply"); verified: log table, 10 owner functions, 5 log triggers, no client execute, balances = ledger, stock = movements. owner-edits merged and pushed.
- 2026-11-10: LeadSubmitted on branch `lead-submitted` (owner-approved exception to "no new Meta events"). Measurement: all 425 WhatsApp sales of the last 30 days were recorded already confirmed; owner chose "default pending". Checks: tsc, lint (no errors), npm test 102/102, check:server-actions, next build, test:migrations 107/107. Migration 077 pending "backup done, apply".
- 2026-11-10 13:35 UTC: 077 applied on production (owner said "backup done, apply"), verified; old code keeps working with it. NEXT: owner approval to merge `lead-submitted` and push, then post-deploy check on the first ad-conversation sale.
- 2026-11-10 ~15:05 UTC: LeadSubmitted pushed (`565eb2a`). After 15 min no Railway deployment record on GitHub (last one is `9b309ee`) and Netlify reports nothing to GitHub — owner to confirm both dashboards. No WhatsApp sale recorded since the push yet, so the post-deploy LeadSubmitted check is still open.
- 2026-11-10: ad set linking on branch `adset-linking` (ad spend undercounted since 11-09: niche campaigns hold several products and could not be linked). Checks: tsc, lint (no errors), npm test 116/116, check:server-actions, next build, test:migrations 125/125. Migration 078 pending "backup done, apply".
- 2026-11-10 21:50 UTC: 078 applied on production (owner said "backup done, apply"), verified; old code keeps working with it. NEXT: owner approval to merge `adset-linking` and push, then link the ad sets and check Nov 10 ≈ $25.
- 2026-11-10 21:55 UTC: ad set linking pushed (`010a9d7`); Railway deployment success; Netlify reports nothing to GitHub — owner to confirm Published. The built-in browser is not signed in to the admin, so the iPhone-size check of the new panel is still open. NEXT: owner links the ad sets, then checks Nov 10 ≈ $25 and the unattributed card.
- 2026-11-15: branch `product-statuses`. 079 (views read-only) + change 1 (three statuses, 080) done. Checks: tsc, lint (no errors), npm test 127/127, check:server-actions, next build, test:migrations 144/144. NEXT: owner "backup done, apply" for 079; owner review of change 1, then 080 + push together; then change 2.
- 2026-11-15 11:48 UTC: 079 applied on production (owner said "backup done, apply"), verified. NEXT: owner review of change 1 (three statuses), then commit, 080 + push together; then change 2.
- 2026-11-15 11:54 UTC: 080 applied on production (owner said "backup done, apply + push"), verified; `673732e` pushed 11:54:32 UTC. Netlify published 11:56:26 UTC (window ~2 min, 0 orders in it); Railway deployment success 11:58:11 UTC. Storefront home, winner, research and affiliate pages 200 on the new build. Admin products page not checked in a browser (needs the owner signed in). NEXT: change 2 (WhatsApp-only, 081) on `product-statuses`.
- 2026-11-15: change 2 (WhatsApp-only, 081) done on `product-statuses`, not committed. Checks: tsc, lint (no errors), npm test 136/136, check:server-actions, next build, test:migrations 154/154. NEXT: owner review → commit → "backup done" → 081 then push.
- 2026-11-26: WhatsApp bot plan approved. Checked at 18:59 UTC: the Railway worker wrote nothing since 18:09 (0 contacts, 0 clicks after the 18:16 coexistence onboarding; 7–21 contacts/hour before). Phase 1 on branch `whatsapp-bot` (from `aba8a61`). Checks: tsc, Edge Function tsc, lint (no new warnings), npm test 172/172, check:server-actions, test:migrations 165/165. 085 pending; nothing deployed. NEXT: owner watch paths + DB URL → pg_dump → 085 → deploy → secrets → register webhook.
- 2026-11-26 ~20:20 UTC: owner said "go ahead". `.env` checked (6 keys, nothing changed but the new SUPABASE_DB_URL; select 1 ok). pg_dump 4.65 MB, 1,322 TOC entries, read back with pg_restore --list. 085 applied and verified. Missing secrets now give 401 instead of 503 (tests 40/40). `ycloud-webhook` v1 deployed, JWT off; unsigned/forged → 401, GET → 405, 0 events stored. Nothing committed or pushed. NEXT: owner secrets + webhook registration in YCloud, then the live checks.
- 2026-11-29: change 2 reworked as `sales_channel` (094) on the owner's brief (product save decoupled from the landing page). Checks: tsc, lint (no errors), npm test 142/142, check:server-actions, next build, test:migrations 158/158. Not checked in a browser (admin needs 094 on the database first). NEXT: owner review → commit → merge main → backup → 094 → push.
- 2026-11-29 11:34 UTC: owner said "Backup, apply 094". pg_dump 17.2 MB (Documents) → 094 applied with psql, verified (11 landing_page, 22 whatsapp; view 92 columns, SELECT-only). After the merge: tsc, lint, build, server-actions ok; npm test 281/283 and test:migrations 228/229 — the 3 failures are the bot handoff-text tests (`tests/wa-bot.test.mts` x2, `wa-bot-v6-089.mjs` x1), failing identically on a clean origin/main (093 changed the texts, tests not updated). NEXT: push.
- 2026-11-29 11:35 UTC: pushed `84c0f42` (owner said "Push to main"); Netlify live 11:36:47 UTC; storefront checked (see change 2). Open: bot handoff-text tests out of date since 093 (`tests/wa-bot.test.mts` x2, `wa-bot-v6-089.mjs` x1); admin products page to be looked at by the owner.
