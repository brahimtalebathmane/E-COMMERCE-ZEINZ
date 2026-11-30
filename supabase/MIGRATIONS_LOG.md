# Migrations log

Every file in `supabase/migrations/`, in the order it applies (file-name
order), with when it reached the repo and its state on **production**
(`ultlrcfsamyekgeerqcv`).

> ## ⚠️ Migrations are applied BY HAND — never with `supabase db push`
>
> Migrations in this repo are pasted into the Supabase SQL editor one file at
> a time, after a backup, in the order below. Do **not** run
> `supabase db push`, `supabase db reset` against production, or
> `supabase migration repair`.
>
> Why: production has a Supabase CLI history table
> (`supabase_migrations.schema_migrations`) with **37 rows**, written when some
> migrations were applied through tooling. Every other migration was applied by
> hand and is not recorded there. `db push` applies every local file whose
> version is not in that table, so it would try to re-run old migrations —
> including `015_lock_brand_identity.sql`, whose UPDATE would overwrite every
> product's brand color and logo — and data-only files like 024/027. Several
> version numbers are also used by two files (002, 013, 015, 027, 063, 064),
> which the CLI cannot represent. `supabase/checks/cli_migration_history.sql`
> (read-only) lists exactly what that table contains.
>
> As a guard, `000_manual_migrations_only.sql` only raises an error. It sorts
> first, so any CLI run fails there before touching anything. Never paste it
> into the SQL editor, never mark it applied, never delete it.
>
> To check what is applied, run `supabase/checks/verify_migrations.sql`
> (read-only) — it inspects the schema itself, not any history table.

## How to add a migration

1. Use the next free number (`070`, `071`, …). Never reuse a number.
2. Add a row below with status `pending`.
3. Back up the database, paste the whole file into the SQL editor (nothing
   selected), run it, and check the expected result stated in the PR.
4. Add rows for it to `supabase/checks/verify_migrations.sql`, re-run that
   script, then set the status to `applied YYYY-MM-DD` and fill the date.
5. From 079 on, every migration has a down file in `supabase/rollbacks/`
   (same number, `.down.sql`). The PGlite harness never applies those; each
   migration's scenario runs up -> down -> up and compares the results.

## Log

"Present — verified 2026-10-06" means `verify_migrations.sql` found every
object the file creates on production that day; the original apply date is
not known.

| File | Added to repo | Production status | Applied on |
|---|---|---|---|
| `000_manual_migrations_only.sql` | 2026-10-06, branch `phase-a` | **never apply** — tripwire that makes any `supabase db push` fail before other files run | |
| `001_initial.sql` | 2026-04-03 `90f0b8a` | present — verified 2026-10-06 | |
| `002_currency_mru.sql` | 2026-04-04 `ec1fefa` | present — verified 2026-10-06 | |
| `002_payment_logo_url.sql` | 2026-04-04 `2de27b4` | present — verified 2026-10-06 | |
| `003_orders_completion_token_nullable_contact.sql` | 2026-04-04 `9aa7a7d` | present — verified 2026-10-06 | |
| `004_product_whatsapp_e164.sql` | 2026-04-04 `71aecdc` | present — verified 2026-10-06 · file was deleted from the repo, restored unchanged 2026-10-06 | |
| `005_form_fields_required_backfill.sql` | 2026-04-04 `551073b` | unverifiable — data-only, superseded by 008 | |
| `006_product_bilingual.sql` | 2026-04-04 `4cc9443` | present — verified 2026-10-06 | |
| `007_products_default_language.sql` | 2026-04-09 `c66ada8` | present — verified 2026-10-06 | |
| `008_remove_post_payment_fields.sql` | 2026-04-09 `74f40a0` | present — verified 2026-10-06 | |
| `009_order_communication_logs.sql` | 2026-04-09 `95640d1` | present — verified 2026-10-06 | |
| `010_meta_tracking.sql` | 2026-04-13 `d29d3d6` | present — verified 2026-10-06 | |
| `011_drop_orders_address.sql` | 2026-04-15 `b48c7d5` | present — verified 2026-10-06 | |
| `012_meta_fbp_fbc.sql` | 2026-04-28 `0243b4f` | present — verified 2026-10-06 | |
| `013_landing_wireframe_fields.sql` | 2026-05-08 `19d379b` | present — verified 2026-10-06 | |
| `013_meta_initiate_checkout.sql` | 2026-04-28 `17d01f7` | present — verified 2026-10-06 · file was deleted from the repo, restored unchanged 2026-10-06 | |
| `014_landing_theme_and_sections.sql` | 2026-05-08 `458e2ce` | present — verified 2026-10-06 | |
| `015_lock_brand_identity.sql` | 2026-05-08 `ebb60cd` | PARTIAL — trigger absent, deliberately not recreated. **Never re-run this file** (its UPDATE overwrites every product's brand color and logo) | |
| `015_testimonial_extended_fields.sql` | 2026-05-08 `62969eb` | data-only, no schema to verify — its data check fails only because the form omits empty `location` (expected) | |
| `016_header_dynamic_logo_and_offer_fields.sql` | 2026-05-09 `550e858` | present — verified 2026-10-06 | |
| `017_offer_section_fields.sql` | 2026-05-09 `cdc1e0e` | unverifiable — all columns dropped by 021 | |
| `018_cta_banner_background.sql` | 2026-05-09 `7041e39` | present — verified 2026-10-06 | |
| `019_sticky_footer.sql` | 2026-05-09 `d0eb777` | present — verified 2026-10-06 | |
| `020_landing_admin_alignment.sql` | 2026-05-09 `10b7248` | present — verified 2026-10-06 | |
| `021_drop_hero_offer_line_fields.sql` | 2026-05-10 `56f9344` | present — verified 2026-10-06 | |
| `022_header_bar_unified.sql` | 2026-05-10 `e949387` | present — verified 2026-10-06 | |
| `023_header_bar_layout.sql` | 2026-05-10 `bd78834` | present — verified 2026-10-06 | |
| `024_official_site_logo_url.sql` | 2026-05-13 `97716e2` | present — verified 2026-10-06 | |
| `025_product_testing_pipeline.sql` | 2026-05-20 `dc58670` | present — verified 2026-10-06 | |
| `026_ai_agent_whatsapp.sql` | 2026-05-20 `5b6bff7` | present — verified 2026-10-06 | |
| `027_security_integrity.sql` | 2026-05-29 `a2b47cd` | present — verified 2026-10-06 | |
| `027_zeina_logo_adoption.sql` | 2026-05-24 `af91bca` | present — verified 2026-10-06 | |
| `028_meta_client_session.sql` | 2026-06-07 `fae398c` | present — verified 2026-10-06 | |
| `029_whatsapp_message_template.sql` | 2026-06-08 `d29ed3a` | present — verified 2026-10-06 | |
| `030_remove_whatsapp_ai_agent.sql` | 2026-06-21 `5230e5d` | present — verified 2026-10-06 | |
| `031_admin_panel_performance_indexes.sql` | 2026-06-21 `5b8e003` | applied — was missing on 2026-10-06, run in Phase A step 1 | 2026-10-07 |
| `032_profit_analytics_ad_spend.sql` | 2026-06-21 `5f2aec5` | present — verified 2026-10-06 | |
| `033_product_profit_calculation_start_date.sql` | 2026-06-21 `38bdb77` | present — verified 2026-10-06 | |
| `034_product_soft_delete.sql` | 2026-06-21 `38b2b8c` | present — verified 2026-10-06 | |
| `035_orders_realtime.sql` | 2026-06-26 `565202d` | present — verified 2026-10-06 | |
| `036_rbac_staff_permissions.sql` | 2026-06-26 `8762f06` | present — verified 2026-10-06 | |
| `037_order_security.sql` | 2026-06-29 `428778f` | present — verified 2026-10-06 | |
| `038_order_status_history.sql` | 2026-06-29 `18f91fa` | present — verified 2026-10-06 | |
| `039_drop_otp_codes.sql` | 2026-06-29 `18f91fa` | present — verified 2026-10-06 | |
| `040_orders_soft_delete_rls.sql` | 2026-07-01 `16aa7c1` | present — verified 2026-10-06 | |
| `041_funnel_meta_dispatches.sql` | 2026-07-10 `f3a6b66` | present — verified 2026-10-06 | |
| `042_meta_event_log.sql` | 2026-07-11 `2a34f9b` | present — verified 2026-10-06 | |
| `043_orders_updated_at.sql` | 2026-07-11 `962b566` | present — verified 2026-10-06 | |
| `044_profit_analytics_live_ad_spend.sql` | 2026-07-14 `93ebdcd` | present — verified 2026-10-06 | |
| `045_orders_note.sql` | 2026-07-14 `7a15d48` | present — verified 2026-10-06 | |
| `046_manual_sales_quantity.sql` | 2026-07-17 `e611619` | present — verified 2026-10-06 | |
| `047_manual_sale_channel.sql` | 2026-07-17 `89a35ca` | present — verified 2026-10-06 | |
| `048_marketing_messages.sql` | 2026-07-22 `6b726f9` | present — verified 2026-10-06 | |
| `049_marketing_shipped_exclusion.sql` | 2026-07-24 `573df8b` | present — verified 2026-10-06 | |
| `050_affiliate_products.sql` | 2026-07-25 `03f6c68` | present — verified 2026-10-06 · commit says applied to ultlrcfsamyekgeerqcv | |
| `051_countries.sql` | 2026-07-28 `e52e679` | present — verified 2026-10-06 | |
| `052_marketing_country_scope.sql` | 2026-08-01 `7f10033` | present — verified 2026-10-06 | |
| `053_country_performance_indexes.sql` | 2026-08-01 `7f10033` | present — verified 2026-10-06 | |
| `054_product_specs.sql` | 2026-08-01 `f2135d9` | present — verified 2026-10-06 | |
| `055_product_display_currency.sql` | 2026-08-07 `e85ca52` | present — verified 2026-10-06 | |
| `056_public_assets_bucket.sql` | 2026-08-08 `d6b0d2b` | present — verified 2026-10-06 | |
| `057_products_public_view.sql` | 2026-08-09 `77931cc` | present — verified 2026-10-06 | |
| `058_revoke_definer_execute.sql` | 2026-08-09 `77931cc` | present — verified 2026-10-06 | |
| `059_countries_public_view.sql` | 2026-08-09 `77931cc` | present — verified 2026-10-06 | |
| `060_document_public_views_security_definer.sql` | 2026-08-09 `77931cc` | present — verified 2026-10-06 | |
| `061_hotfix_products_admin_select.sql` | 2026-08-09 `03e64c8` | present — verified 2026-10-06 | |
| `062_ctwa_attribution.sql` | 2026-09-01 `c70d589` | present — verified 2026-10-06 · commit says applied before deploy | |
| `063_ctwa_ad_source.sql` | 2026-09-13 `3f9c5b4` | present — verified 2026-10-06 · commit says applied | |
| `063_order_economics_snapshot.sql` | 2026-09-10 `c822726` | present — verified 2026-10-06 | |
| `064_orders_business_date.sql` | 2026-09-10 `c822726` | present — verified 2026-10-06 | |
| `064_whatsapp_sale.sql` | 2026-09-14 `95dd471` | present — verified 2026-10-06 · commit says applied | |
| `065_ad_spend_currency.sql` | 2026-09-15 `c45b28f` | present — verified 2026-10-06 | |
| `066_whatsapp_dataset_leg.sql` | 2026-09-23 `bd93821` | present — verified 2026-10-06 | |
| `067_countries_local_operations.sql` | 2026-10-06, branch `phase-a` | applied — confirmed 2026-10-07 by the post-068 check | 2026-10-07 |
| `068_orders_country_id.sql` | 2026-10-06, branch `phase-a` | applied — confirmed 2026-10-07 by the post-068 check (creates `orders_country_id_autofill_log`) | 2026-10-07 |
| `069_orders_country_id_not_null.sql` | 2026-10-06, branch `phase-a` | applied — check: NOT NULL, 0 orders without country, log kept, 0 autofills since deploy. Trigger fills a missing `country_id` from the product permanently and logs it | 2026-10-07 |
| `070_currency_rates_sar_kwd.sql` | 2026-10-07, branch `followups` | applied — SAR = 11.47, KWD = 140 MRU (insert-only) | 2026-10-07 03:18 UTC |
| `071_inventory.sql` | 2026-10-07, branch `phase-b` | applied — inventory ledger, order → stock sync trigger, stock view, RLS (no movement until go-live) | 2026-10-07 03:49 UTC |
| `072_inventory_functions.sql` | 2026-10-07, branch `phase-b` | applied — change_order_status (compare-and-set), go-live, restock, adjustment | 2026-10-07 03:49 UTC |
| `073_treasury.sql` | 2026-10-07, branch `phase-c` | applied — treasury accounts, categories, parties, settlements, append-only transactions, audit log, order hooks, views, RLS (14 system categories seeded, treasury not live) | 2026-10-07 ~21:50 UTC |
| `074_treasury_functions.sql` | 2026-10-07, branch `phase-c` | applied — go-live, settle/void, quick add, transfer, reverse, cash count, stock purchase payment (service_role only) | 2026-10-07 21:55 UTC |
| `075_orders_rls_initplan.sql` | 2026-10-12, branch `stage-5-redesign` | applied — orders policies wrapped in (select …) so auth checks run once per query (speed only, same rules) | 2026-10-12 13:41 UTC |
| `076_owner_edits.sql` | 2026-10-13, branch `owner-edits` | applied — owner can edit / soft-delete any treasury transaction, stock movement and restock, set stock directly; deleted rows ignored everywhere; owner_edit_log by trigger; orders.stock_manual | 2026-10-13 13:22 UTC |
| `077_meta_lead_submitted.sql` | 2026-11-10, branch `lead-submitted` | applied — LeadSubmitted ledger (one row per click id, primary key = once per click) + `lead_submitted` meta_event_log type. Additive; old code never touches it. Verified: table, PK ctwa_clid, FK set null, 2 indexes, RLS on with 0 policies, 0 rows, log constraint includes lead_submitted, CLI history still 37 rows | 2026-11-10 13:35 UTC |
| `078_product_ad_sets.sql` | 2026-11-10, branch `adset-linking` | applied — owner said "backup done, apply". Verified: both tables, 3 indexes, 4 policies, RLS on, 2 exclusion triggers, function security definer and not executable by authenticated, no anon grants, unlinks.meta_adset_id, 27 campaign links unchanged, 0 ad set / 0 account rows, CLI history still 37 rows. Ad set → product links (`product_ad_sets`, unique ad set, campaign id from Meta), exclusion trigger on `product_ad_sets` AND `product_ad_campaigns` (a campaign is linked whole OR by its ad sets, never both; per-campaign advisory lock), `ad_account_spend_daily` (account total per day), `product_ad_campaign_unlinks.meta_adset_id`. Additive; old code keeps working | 2026-11-10 21:50 UTC |
| `079_public_views_select_only.sql` | 2026-11-15, branch `product-statuses` | applied — owner said "backup done, apply"; run through the MCP (execute_sql, not apply_migration). Verified: anon and authenticated keep SELECT and have no INSERT/UPDATE/DELETE/TRUNCATE on either view, service_role unchanged, 12 products / 3 countries still visible, CLI history still 37 rows; through PostgREST with the anon key reads return 200 and PATCH/DELETE return 401 (42501); storefront home and a winner page load (200). Security fix: `products_public` and `countries_public` lose INSERT/UPDATE/DELETE/TRUNCATE for anon and authenticated (SELECT kept). Both are auto-updatable views owned by postgres, so the anon key could write through them. Down: `rollbacks/079_public_views_select_only.down.sql`. Expected after apply: `has_table_privilege('anon', 'public.products_public', 'UPDATE')` = false, storefront still loads | 2026-11-15 11:48 UTC |
| `080_product_status_three.sql` | 2026-11-15, branch `product-statuses` | applied — owner said "backup done, apply + push"; run through the MCP (execute_sql) at ~11:54 UTC, push `673732e` at 11:54:32 UTC. Verified: enum research,winner,failed; no stray type; default research; test_status_legacy filled for all 23 products (live: 10 research = 6 under_research + 3 ready_for_test + 1 testing, 2 winner; deleted: 4 research, 2 winner, 5 failed); view 91 columns, 12 rows, comment kept, anon/authenticated SELECT only; both status indexes; CLI history still 37. Product statuses five -> three (`research`, `winner`, `failed`); old value kept in `products.test_status_legacy`; `products_public` dropped and recreated identically (SELECT-only). NOT additive: apply right before the push of the same branch (old code writes the old values). Down: `rollbacks/080_product_status_three.down.sql` | 2026-11-15 11:54 UTC |
| `085_wa_inbox.sql` | 2026-11-26, branch `whatsapp-bot` | applied — owner said "go ahead: pg_dump → apply 085 → verify"; pg_dump taken first (saved outside the repo); run with psql `--single-transaction -f` through the session pooler. Verified: verify_migrations.sql row 085 = yes and no other row changed, RLS on all 3 tables, 2 read policies, bucket private, Realtime on both tables, anon/authenticated cannot execute the functions, authenticated SELECT only, CLI history still 37 rows; smoke test of `wa_ingest_message` inside a rolled-back transaction fed `whatsapp_contacts` / `whatsapp_ad_clicks`, nothing left after rollback. WhatsApp inbox for the YCloud number (bot Phase 1, store only): `wa_conversations` (phone or WhatsApp user id), `wa_messages` (unique wamid / provider id), `wa_webhook_events` (idempotency), private bucket `wa-media`, read policies on `view_whatsapp_conversations`, Realtime on conversations + messages, `wa_ingest_message()` (atomic and idempotent; live inbound also feeds `whatsapp_contacts` through `record_whatsapp_inbound` and `whatsapp_ad_clicks`, replacing the Railway worker's capture that stopped 2026-11-26 18:09 UTC), `wa_apply_message_status()`, `wa_claim_stale_webhook_events()`. Additive; old code never reads the new tables. 081 (product-statuses) and 082 (ads-engine) are reserved by other branches. Down: `rollbacks/085_wa_inbox.down.sql` | 2026-11-26 20:20 UTC |
| `086_wa_outbound_template_campaigns.sql` | 2026-11-27, branch `whatsapp-bot` | applied — owner said "PART 1 production now: pg_dump → apply 086 → verify"; pg_dump first (saved outside the repo); psql `--single-transaction -f`. Verified: verify_migrations.sql row 086 = yes, other rows unchanged, CLI history 37, 11 old campaigns → `baileys_text`, new functions not executable by anon/authenticated, webhook still processing. Railway/Baileys retirement: `wa_ingest_message()` learns kind `outbound` (our API sends, recorded with their ids so echoes are duplicates) and the stop-promotions button (`ZEINZ_STOP_PROMO` → `wa_conversations.marketing_opt_out`); `wa_conversation_state()`; template campaigns (`marketing_campaigns.channel` / `template_*` / `header_image_url` / `stop_button_index`; old rows → `baileys_text`), recipient statuses `sending` / `skipped` + `claimed_at` / ids, `marketing_claim_recipients()` (daily cap, skip locked, claimed rows never re-sent automatically), `marketing_finish_recipient()` (auto-pause after 3 failures in a row, completion), `marketing_release_recipients()`. Service role only. Additive for old code. Down: `rollbacks/086_wa_outbound_template_campaigns.down.sql` (restores 085's function verbatim) | 2026-11-27 10:28 UTC |
| `087_wa_bot.sql` | 2026-11-27, branch `whatsapp-bot` | applied — owner said "PART 2 — finish the bot and deploy … pg_dump before each migration"; pg_dump first (saved outside the repo); psql `--single-transaction -f`. Verified: verify_migrations.sql row 087 = yes, other rows unchanged, CLI history 37, settings on + whitelist mode + empty list, 7 rules with 7 history rows, RLS on the 4 tables, functions and writes not available to anon/authenticated, no product bot-enabled yet. WhatsApp sales bot: `bot_settings` (one row; seeded on + whitelist mode + empty whitelist = answers nobody until a number is added; Haiku 5.5, effort low, takeover 12 h, debounce 8 s, 20 messages, AR/FR handoff / fallback / voice-note texts), `bot_rules` + `bot_rules_history` (trigger logs create / edit / disable / delete / restore, not a pure reorder; 7 Arabic starter rules), `bot_runs` (tokens, cache, estimated cost, tool calls; `wa_messages.bot_run_id` FK), `wa_conversations.bot_last_input_at`, product bot fields (`bot_enabled`, `bot_notes`, `bot_image_url`, `bot_sort_order`), order fields (`wa_conversation_id`, `delivery_area`, `delivery_address`, no-answer marker `call_outcome` / `call_attempts` / `last_call_attempt_at`), `meta_lead_submitted.wa_conversation_id`, functions `wa_bot_try_lock` / `wa_bot_unlock` (lease), `wa_bot_catalog` / `wa_bot_rules_active` / `wa_bot_latest` / `wa_bot_context` / `wa_bot_dry_context` / `wa_bot_update_conversation` / `wa_bot_record_run`, `bot_cost_by_day`. Read policies on `manage_whatsapp_bot`; writes and functions service role only. Additive for old code. Down: `rollbacks/087_wa_bot.down.sql` (destructive for rules / runs / bot order fields) | 2026-11-27 11:10 UTC |
| `088_wa_history_queue.sql` | 2026-11-27, branch `whatsapp-bot` | applied — incident fix the owner asked for ("fix live … test with a 10,000-event burst, deploy, push"). The first pg_dump attempt failed (database saturated; empty file `zeinz-before-088-2026-11-27.dump` left in Documents); the dump `zeinz-before-088-2026-11-27-b.dump` (8.30 MB) succeeded at 13:11 UTC, then psql `--single-transaction -f`. Verified: functions present, sweep excludes history, not executable by anon/authenticated; 4,174 history events queued, 10 live unprocessed. History sync queue: `wa_history_drain_state` (one row, global throttle), partial index on queued history, `wa_history_claim(limit, min_interval_ms)` (at most one claim per interval for the whole project), `wa_ingest_history_batch(items)` (ingests and marks processed in one call; a bad message never fails the batch), `wa_claim_stale_webhook_events` now skips `whatsapp.smb.history`. Additive. Down: `rollbacks/088_wa_history_queue.down.sql` | 2026-11-27 13:11 UTC |
| `089_wa_bot_v6.sql` | 2026-11-28, branch `whatsapp-bot` | applied — owner said "go ahead: commit → pg_dump → apply 089 → deploy wa-bot → push"; pg_dump `zeinz-before-089-2026-11-28.dump` (15.7 MB, Documents) first, then psql `--single-transaction -f`. Verified: verify_migrations.sql row 089 = yes (085–088 unchanged), CLI history 37, night texts seeded, followups_enabled false, 4 conversation columns, outcome check has no_reply, wa_bot_context returns orders / photos_sent / sent_count, follow-up functions not executable by anon/authenticated, 4 follow-up candidates. wa-bot v3 deployed right after (JWT off); followups_tick answers disabled. bot follows the shop's v6 selling rules: `bot_settings.handoff_message_night_ar/_fr` (22:00–07:59 Nouakchott) and `followups_enabled` (default **false**); `bot_runs` outcome `no_reply`; `wa_conversations.product_id` / `followup_stage` / `followup_count` / `last_followup_at`; `wa_bot_update_conversation` accepts `product_id` (only an existing product); `wa_bot_context` also returns `sent_count`, `photos_sent` (product name from `raw.product_id`, else the caption start) and the last 5 `orders` of the chat; `wa_followup_candidates(limit)` and at-most-once `wa_followup_mark(...)`, service role only. Additive for old code (defaults; old callers ignore the new keys). Apply BEFORE deploying wa-bot v3 (its follow-up action and the admin settings form use the new columns). Down: `rollbacks/089_wa_bot_v6.down.sql` (no_reply runs → skipped; follow-up state dropped) | 2026-11-28 09:40 UTC |
| `090_wa_bot_caption_clip.sql` | 2026-11-28, branch `wa-bot-fast` | applied — incident fix: since 09:47 UTC every bot run of a chat whose photo caption ended in an emoji fell back (Messages API 400 "unexpected end of hex escape": the engine cut the caption at 60 UTF-16 units, leaving half a surrogate pair). `wa_bot_context` returns captions of at most 30 characters. pg_dump `zeinz-before-090-2026-11-28.dump` first, applied with the MCP. Verified: the failing chat's context has no cut emoji. Down: `rollbacks/090_wa_bot_caption_clip.down.sql` | 2026-11-28 09:55 UTC |
| `091_wa_bot_upsell_speed.sql` | 2026-11-28, branch `wa-bot-fast` | applied — owner brief "typing, speed, upsell; deploy straight to production". pg_dump `zeinz-before-091-2026-11-28.dump` (Documents) first, then psql `--single-transaction -f`. `wa_upsell_offers` / `wa_upsell_events` (one per order), `orders.upsell_items`, `bot_runs.timings`; `wa_upsell_offers_active`, `wa_upsell_record_sent`, `wa_upsell_respond` (accept adds to the same pending order: total_price, upsell_items, note), `wa_bot_run_context(conv, history, static)`, `wa_bot_latest` + `last_customer_wamid` / `marketing_opt_out`, `wa_bot_record_run` stores timings; debounce 2 s. Verified: tables and columns exist, anon cannot execute `wa_upsell_respond`, latest returns a wamid, the light context has no rules. wa-bot v4 deployed after it. Stock is not synced for upsell items. Down: `rollbacks/091_wa_bot_upsell_speed.down.sql` | 2026-11-28 10:20 UTC |
| `092_wa_bot_ad_welcome.sql` | 2026-11-28, branch `wa-bot-fast` | applied — owner: the bot did not see the ad's automatic welcome message (product name) and asked which product. `wa_bot_context` and `wa_bot_run_context` return `conversation.ad_welcome` = `ad_source->'welcome_message'->>'text'`; wa-bot v5 adds it to the facts. pg_dump `zeinz-before-092-2026-11-28.dump` first, psql `--single-transaction -f`. Verified: 10 chats have a welcome text, both functions return it, anon still cannot execute. No tests run (owner asked to deploy directly). Down: `rollbacks/092_wa_bot_ad_welcome.down.sql` | 2026-11-28 |
| `093_wa_bot_handoff_texts.sql` | 2026-11-28, branch `wa-bot-fast` | applied — owner: handoff texts by time of day. Night columns already existed (089, `add column if not exists` skipped them); the four handoff texts updated (night Arabic written as «من الساعة 08:00 صباحاً»). pg_dump `zeinz-before-093-2026-11-28.dump` first, psql `--single-transaction -f`. Verified: the four texts read back. wa-bot v7 also shows typing after a daytime handoff. No tests run (owner asked to deploy directly). Down: `rollbacks/093_wa_bot_handoff_texts.down.sql` (texts only) | 2026-11-28 |
| `094_product_sales_channel.sql` | 2026-11-29, branch `product-statuses` (was the unapplied draft 081 `ad_destination`, renumbered because main reached 093) | applied — owner said "Backup, apply 094". pg_dump `zeinz-before-094-2026-11-29.dump` (17.2 MB, Documents; read back with pg_restore --list, 1,502 entries) first, then psql `--single-transaction -f` (11:34:18–11:34:20 UTC; UPDATE 23 = 22 live + 1 deleted). Verified: `sales_channel` text not null default landing_page; both checks; live products: landing_page 11 (2 affiliate, 1 failed, 3 research, 5 winner), whatsapp 22 (20 research + winners «جهاز المساج», «جهاز غسيل السيارات»); `products_public` 92 columns, 33 rows, comment kept, anon/authenticated SELECT only; CLI history still 37; orders untouched (2,039). `products.sales_channel` (`landing_page` / `whatsapp`; whatsapp only for owned products), backfill by landing page completeness (same rules as `src/lib/landing-completeness.ts`), no landing content deleted, column appended to `products_public`. Additive: the live code ignores the column; the change-2 code needs it (push after this). Down: `rollbacks/094_product_sales_channel.down.sql` | 2026-11-29 11:34 UTC |
| `095_wa_bot_ad_body.sql` | 2026-11-29, branch `wa-bot-audit` | applied — owner audit brief "review wa-bot, fix everything, deploy directly without tests". `wa_bot_context` and `wa_bot_run_context` return `conversation.ad_body` (`left(ad_source->>'body', 1000)`: names the product when the ad's welcome text is Meta's generic one, 8 chats asked "which product" on 2026-11-29) and `photos_sent` skips images whose status is `failed` (16 product photos never arrived). pg_dump `zeinz-before-095-2026-11-29.dump` first, psql `--single-transaction -f`. No tests run (owner asked to deploy directly). Down: `rollbacks/095_wa_bot_ad_body.down.sql` (= the 092 functions) | 2026-11-29 |
| `096_lock_marketing_audience_functions.sql` | 2026-11-30, branch `product-statuses` (bug hunt; 095 is taken by `095_wa_bot_ad_body.sql` on main) | applied — owner said "Backup and apply 095" (renumbered 096: 095 is taken). pg_dump `zeinz-before-096-2026-11-30.dump` (18.4 MB, Documents; pg_restore --list 1,495 entries) first, then psql `--single-transaction -f` (11:50:04–11:50:06 UTC). Verified: verify_migrations.sql row 096 = yes, other rows unchanged (015 notes only), CLI history still 37; anon and authenticated cannot execute either function, service_role can, all eight functions show search_path=public; through PostgREST the anon key gets 401 (42501) on both RPCs, the service key 200. Security fix: `marketing_audience_confirmed(uuid, uuid)` and `marketing_shipped_phones(uuid[])` (SECURITY DEFINER, return customer phones / names) were executable by anon and authenticated through `/rest/v1/rpc`; now service_role only (the app calls them only with the service role). Also `search_path = public` on `enforce_product_brand_identity`, `inventory_settings_immutable`, `forbid_update_delete`, `treasury_today`, `set_updated_at`, `is_owner_edit` (advisor 0011; bodies use only pg_catalog / public-qualified names). No data touched. PGlite: `tests/pglite/scenarios/lock-marketing-096.mjs`. Expected after apply: verify_migrations.sql row 096 = yes; `has_function_privilege('anon','public.marketing_audience_confirmed(uuid, uuid)','EXECUTE')` = false; marketing page still loads its audience. Down: `rollbacks/096_lock_marketing_audience_functions.down.sql` | 2026-11-30 11:50 UTC |
| `097_wa_upsell_on_confirm.sql` | 2026-11-30, branch `wa-upsell-on-confirm` | applied — owner (Arabic brief, "execute and deploy without tests"): the bot no longer sends the add-on offer during the chat; it goes once the staff changes the order to `confirmed`. pg_dump `zeinz-before-097-2026-11-30.dump` (18.5 MB, Documents; pg_restore --list 1,495 entries) first, then psql `--single-transaction -f` (12:07:46–12:07:49 UTC). Prod bodies of the three replaced functions were checked identical to 091/095 before. Verified: verify_migrations.sql row 097 = yes, other rows unchanged, CLI history still 37, anon/authenticated cannot execute the new functions, the 10 existing events untouched. `pg_net` installed; `wa_upsell_events` records skips (`skipped_window` / `skipped_opted_out` / `skipped_no_offer` / `skipped_cancelled`; offer columns nullable for skips, check keeps them for sent/accepted/declined; one offer per order = partial unique index `wa_upsell_events_order_once`); `wa_upsell_record_sent` requires a confirmed order; `wa_upsell_respond` accepts on pending or confirmed; `wa_bot_run_context` pending offer on pending or confirmed orders; `wa_upsell_confirmed_context`, `wa_upsell_record_skip` (service role); trigger `trg_orders_wa_upsell_on_confirm` (after update of status, to confirmed, with wa_conversation_id) → pg_net → wa-bot `upsell_confirmed`, key = Vault secret `wa_bot_service_key` (missing secret = warning, status change never fails). No tests run. Down: `rollbacks/097_wa_upsell_on_confirm.down.sql` | 2026-11-30 12:07 UTC |
