# Automation track 1 — decisions

Each entry: the ambiguity, the choice (the safest one that changes current
behaviour the least), and why. Brief of 2026-12-02.

## General

1. **Branch in a separate worktree.** `feat/automation-track1` lives in
   `.claude/worktrees/automation-track1` (the owner runs parallel sessions in
   the main folder; switching branches there is forbidden by the house rules).
2. **Migration numbers 098–101.** 097 is the last on `main`; no other branch
   or worktree reserves 098+ (checked all worktrees and backup dump names).
3. **"No change while every switch is off" is enforced in code, not only in
   data.** Every new behaviour reads `automation_settings` and checks
   `mayAutoSend()`; an unreadable settings row means *everything off*
   (`AUTOMATION_OFF`). The only always-on parts are the ones the brief says
   are always on: B (price editing in the panel) and the read-only panel /
   report pages.
4. **Test mode = the bot whitelist.** `test_mode` (default true) limits every
   new automatic message to `bot_settings.whitelist_numbers`. A message is also
   limited while the bot itself is in whitelist mode. For a number that test
   mode does not allow, the code falls back to the **old behaviour** (plain
   bot reply, plain follow-up) — customers see nothing new.
5. **Push notifications use `notifyAdminsPush` (OneSignal), not the
   `send-push-notification` Edge Function.** That function on the project is
   another app's ("Tiris Gym", hard-coded external id, not in the repo, never
   called by ZEINZ — verified 2026-11-14). Every admin push of ZEINZ already
   goes through `notifyAdminsPush`; the team is alerted the same way, through
   the Next.js internal endpoint (`automation_alert`).
6. **One scheduler: a Netlify scheduled function every minute**
   (`wa-automation-tick-scheduled`) → wa-bot `automation_tick`. Same mechanism
   as the follow-ups and campaigns (no pg_cron on the database). A 5-minute
   reminder needs a 1-minute tick; with every switch off the tick is one
   settings read.
7. **The webhook stays light.** The only addition to `ycloud-webhook` is in the
   background part (after the event is stored and the 200 is decided): the
   route of each new customer message. Agent numbers are read at most once per
   60 s per isolate (`automation_agent_phones`, cached like the takeover
   hours); a failed read keeps the previous set; any routing error falls back
   to the sales bot. The request path still makes one database call.
8. **Automatic messages are recorded with sender `system`** (the bot reads
   them as `[رسالة آلية]`), `raw.purpose` says which automation sent them.

## A — confirmation

9. **The summary + buttons replace the bot's own confirmation text** for the
   order the bot just created (sending "شكراً لتأكيد طلبك" and then "اضغط
   تأكيد الطلب" would contradict itself). If the buttons cannot be sent
   (test mode, WhatsApp refuses them), the bot's original text goes instead.
10. **Delivery time in the summary**: "اليوم خلال ساعات" before 16:00
    Nouakchott, else "غداً صباحاً"; interior: "خلال 1 إلى 3 أيام". The shop
    rules leave {وقت التوصيل} to the model; a fixed rule is safer than a
    guess. "24 ساعة" is avoided (banned phrase of the reply check).
11. **Call list timing**: the brief says "after the second reminder" without a
    delay. Default 60 minutes after the first send (`confirm_call_list_minutes`,
    editable). With reminders off, orders still reach the call list after that
    time. When a reminder cannot be sent (window closed, opted out, test mode),
    the order goes straight to the call list.
12. **The call list** is a section at the top of "طلبات للتأكيد"
    (`/admin/whatsapp/orders`), the page the team already uses for these
    calls.
13. **"تأكيد الطلب" = `confirmed` through `updateOrderStatusWithEffects`**
    (Purchase, LeadSubmitted, stock, history) via the internal endpoint. A tap
    on an order of another chat, a cancelled or already-confirmed order gets a
    polite text and changes nothing.
14. **Customer taps "نعم، أكّد طلبي" / "عندي سؤال" and district rows run the
    normal bot** (the tapped title reads exactly as if typed). Only
    confirm/edit, the upsell answer and "خارج نواكشوط" go to the button handler.
15. **`voice_clip_id`** fields exist (`confirm_voice_clip_id`,
    `no_answer_voice_clip_id`) and stay empty; nothing sends audio yet.

## B — price

16. **No conditions, as asked.** If the order is already settled with an agent
    (or its wallet payment confirmed), the price is still changed and logged
    (`settled_before = true`), but the append-only treasury ledger is not
    rewritten: the panel tells the staff member to adjust the difference in
    the treasury by hand.
17. **Purchase value**: the Purchase event reads `total_price` when it is
    sent, so an unsent Purchase carries the new value with no extra code. An
    already-sent Purchase is never re-sent; the difference is a
    `meta_event_log` row (`purchase` / `skipped` /
    `price_changed_after_purchase`).
18. **Silent log** is a new append-only table `order_price_changes`
    (`owner_edit_log` is written only inside an owner edit session and never
    copies order data).

## D — interior

19. **Interior = the area names a place of part ب of the rule «أسماء
    المقاطعات والولايات»** (plus a built-in copy of that list). Any other name
    counts as Nouakchott — the shop rule says so, and it never charges a fee
    by mistake.
20. **The station fee is inside `total_price`** (`station_fee` keeps the
    amount apart). It is shown in the summary, the bot's confirmation and the
    agent's message.
21. **The agent never owes the cash of a wallet order**: the treasury view
    lists it as a fee-only line (kind `return_fee`, collected 0, his fee
    counted) — the agent's cash due (`treasury_agent_holdings.cash_held`)
    only sums `sale` lines. The settlement function is unchanged.
22. **Wallet payment confirmation** writes one sales transaction (kind
    `normal`, `order_role = sale`) in the chosen account and sets
    `payment_state = paid`; requires `manage_treasury`.

## E/F — delivery agents

23. **Agents are `treasury_parties` rows** (type `delivery_agent`) with the new
    columns `whatsapp_phone`, `default_delivery_fee`, `is_available`,
    `available_since`, `dispatch_enabled`. An agent receives offers only when
    `dispatch_enabled` (set on «المندوبون») AND he wrote «بدء» today.
24. **Only orders confirmed after the switch was turned on are offered**
    (`agents_dispatch_enabled_at`, written by the settings form): switching it
    on never sends old confirmed orders to agents.
25. **Offers leave on the minute tick** (at most ~1 min after `confirmed`),
    whatever confirmed the order (customer button or staff). One path, no
    extra trigger.
26. **An agent who starts work later** gets the orders still offered and
    unclaimed (an order confirmed before anyone started is not lost). The team
    is alerted once per order (no agent / nobody accepted in time).
27. **Availability resets at midnight Nouakchott** (`available_since` before
    today's 00:00 UTC) — checked every minute, same effect as 23:59.
28. **Agent numbers never reach the sales bot**: while dispatch is on, the
    webhook routes them to the agents handler; no lead / LeadSubmitted (those
    come only from the bot's tools). While dispatch is off, nothing changes.
29. **Agent on `order_status_history`**: new column `changed_by_agent_id`,
    written on the row the status change itself created (`changed_by` stays
    null = automated, as the column comment says). Every delivery step is also
    in the append-only `order_delivery_events`.
30. **Delivered → `shipped`** (its existing meaning: delivered, cash with the
    agent). `delivery_cost` = the agent's default fee only when none is set (the
    panel can still change it; profit follows).
31. **Delivery-state filters** (غير مقبول، مؤجل، لم يرد) are in the orders list
    (new «التوصيل» select) and on «المندوبون»; each order row shows the
    delivery state and the agent.
32. **«لم يرد» to the customer** goes in the open window; when it is closed the
    template `zeinz_delivery_calling` (Utility, not yet approved) is tried, and
    if refused the team is alerted. After two attempts the team is alerted.
    Postponed orders whose agent's window is closed: template
    `zeinz_agent_postponed_due`, else an alert.
33. **"Other date"** accepts dd/mm[/yyyy] [hh[:mm]], اليوم / غداً / بعد غد +
    hour, or an hour alone; no time = 09:00; must be in the future and ≤ 60
    days. Two failures → the team is alerted (same for the amount).
34. **The amount typed by the agent** (Arabic or Latin digits, «أوقية»
    optional, thousands separators) is confirmed with a button, applied through
    the panel's price logic (B: `order_set_price`, source `agent`), then the
    order is shipped.
35. **A staff price change while an agent holds the order** sends him «تحديث
    المبلغ» (only while dispatch is on and the order is accepted / no answer /
    postponed).

## C — negotiation

36. **"Original price" = the price the bot quotes** (`discount_price` when
    set, else `price` — what `wa_bot_catalog` gives the bot). `bot_last_price`
    must be below it (checked on save); null = no negotiation on the product.
37. **No existing rule is edited.** Three active rules say "no discount"
    («بيانات المنتجات والأسعار»، «أسلوب الإقناع»، «القوالب الثابتة»). While the
    switch is on, wa-bot applies four text replacements
    (`automation_settings.negotiation_rule_patches`) to the rules it sends the
    model and appends the alternative rule (`negotiation_rule_text`); with the
    switch off the model sees the rules exactly as today. Migration 100
    snapshots every active rule mentioning «تخفيض» in `bot_rules_history`
    first (the owner's "keep the old version").
38. **The decision is code, the model only words it**: `check_price_offer`
    reads `wa_negotiation_quote`, runs `negotiate()` and stores the state
    (objections without a number, "last price" said once, agreed price) in
    `wa_negotiations`. The database refuses an agreed price below
    `bot_last_price`. `create_order` uses the agreed price only while the
    switch is on, for 48 h, and never below the last price.
39. **Interior + negotiation**: the station fee is added to every number the
    customer sees; the agreed price stored is per unit without the fee (the fee
    is added again when the order is created). The tool reads the interior
    list built into the code (same list as the shop rule).
40. **The offered price is per piece in new ouguiya**; the model converts old
    ouguiya (÷10) as the Hassaniya dictionary rule already says.

## G — daily report

41. **The page is always available** («التقرير اليومي», `view_orders`); only
    the owner's WhatsApp summary is behind `daily_report_enabled` (and needs
    `owner_report_phone`). It goes once per day (`last_report_on`
    compare-and-set) at `daily_report_hour` (22 by default) on the minute tick;
    a closed window uses template `zeinz_daily_report`, else nothing.
42. **Definitions** (one Nouakchott day = UTC day, by `ordered_at`):
    confirmation rate = (confirmed + shipped + internal_return) ÷ orders of the
    day; delivery rate = (shipped + internal_return) ÷ the confirmed ones;
    cancellations by reason = orders cancelled that day (history), by
    `cancel_reason`; postponed / not accepted = current counts; discounted
    orders = the day's orders whose unit price is below the quoted catalog
    price, average discount per product; agent cash due =
    `treasury_agent_holdings.cash_held` (unsettled sales); delivery fees = sum
    of `delivery_cost` of his unsettled lines.

## Deployment

43. **Migrations applied through the Supabase MCP after a pg_dump** (house
    rule: dump first, saved outside the repo). If the dump cannot be taken
    (no `SUPABASE_DB_URL`), the migrations are NOT applied and the step is
    listed under «يحتاج تدخلاً يدوياً».
44. **Edge Functions deployed with the jsDelivr import of the pushed commit**
    (house practice since 2026-11-28): `wa-bot` and `ycloud-webhook` keep JWT
    verification OFF as today.
