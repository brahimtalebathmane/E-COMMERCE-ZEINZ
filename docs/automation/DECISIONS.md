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
    (LeadSubmitted, stock, history; Purchase only after delivery since 139) via the internal endpoint. A tap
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

---

# Fixes track (owner brief 2026-12-03)

## Process

45. **Branch `claude/automation-track1-fixes-3z1roo`**, not `feat/automation-track1-fixes`:
    the session may only push to the branch it was given.
46. **No pg_dump, so 102–106 are not applied to production.** The session has
    no database password and no computer attached, so a dump cannot be taken.
    Rule 43 applies: no migration without a dump first. Deploying `wa-bot` /
    `ycloud-webhook` and merging to `main` wait for the migrations: the new
    code calls 102–106 functions. Until then, production keeps the code and
    schema of 2026-12-02. Listed under «يحتاج تدخلاً يدوياً».
47. **`git push` refused (403, no GitHub access to the repository from this
    session).** The five commits are on the local branch only. Listed under
    «يحتاج تدخلاً يدوياً».
48. **Each phase passed the gate before its commit:** both typechecks, lint,
    every test, the PGlite migration suite and the build. Supabase security
    advisors were run after phases 2 and 4: every finding predates this work.
    The two new tables (`agent_message_links`, `agent_pending_notes`) are
    service-role only. Like the existing tables of that kind, they add an
    "RLS enabled, no policy" INFO once applied.
49. **Bot rules:** only 102 edits `bot_rules` rows. These are exact
    sentences, each rule is snapshotted in `bot_rules_history` first, and
    every before/after pair is kept in `automation_rule_edits`. The rule
    changes of 103 and 106 are not written to the rows. They live in
    `automation_settings.switch_rule_patches`, keyed by the switch, and the
    engine applies them in memory only while that switch is on and the number
    may receive automation. Switching off restores the original text at once.
    104 replaces `negotiation_rule_text` only where it is still the 100
    default; the old text is kept in `automation_rule_edits` ('104').

## Language, interior, delivery time (phase 1, 102)

50. **French = `wa_conversations.language = 'fr'`.** Every automatic text has
    an Arabic and a French version in `automation/texts.ts`. Any other value
    gets Arabic.
51. **Interior:** the customer pays the product price only. The station fee is
    our cost, added to `delivery_cost` (agent fee + station fee). It applies
    only while `interior_fee_enabled` is on; with the switch off, interior
    orders behave as before. The summary says «سيتم إيصال طلبك إلى محطة النقل
    خلال ساعات» and never gives a number of days.
52. **Delivery time:** an order placed 08:00–21:59 Nouakchott gets «خلال ساعة
    أو ساعتين». Before 08:00 it gets «صباح اليوم», and from 22:00 «صباح الغد»
    (French: «dans une à deux heures», «ce matin», «demain matin»).

## Agents, postponement, cancellation (phase 2, 103)

53. **Short codes** `A1…A999, B1…, Z999, AA1…` are given to new orders only, and
    every agent message starts with the order's code. Existing orders keep
    their id prefix.
54. **A reply is tied to the order of the message it quotes**
    (`agent_message_links`, by wamid). Without a quote, the answer goes to the
    question the agent was asked (his session). If the provider returns no
    wamid, the link is skipped and the session still works.
55. **Every typed amount or date is confirmed before it is recorded,** with
    buttons: [تأكيد، ليس هذا الطلب، إعادة الكتابة] for an amount and
    [تأكيد، تعديل، ليس هذا الطلب] for a date. «ليس هذا الطلب» records nothing
    and sends «طلباتي».
56. **Typed postponement:** Arabic, Hassaniya or French; Arabic or Latin digits;
    a weekday, a date, or "بعد N ساعة"; at least 1 hour ahead and at most 7
    days. When the text is too soon or too far, the agent is told the limit.
    After two failed attempts the team gets a `parse_failed` push and the
    session ends.
57. **Open-order limit (128: default none; a number = optional limit).** By
    default an agent can take and accept any number of open orders; the first
    agent to accept takes the order (`dispatch_claim_order`, unchanged). The
    setting stays: empty = no limit, a number = an agent at it gets no new
    offers and keeps the orders he holds. «طلباتي» lists all his open orders:
    up to 10 in one message; more = pages of 9 + «المزيد…» (the last page
    leads back to the first), title «📋 طلباتك المفتوحة (N) — صفحة X من Y»,
    payload `za:ag:mine:<page>` (old `za:ag:mine` = first page; a page that no
    longer exists shows the nearest one). On «بدء العمل» with no limit the auto
    re-offer sends up to 50 waiting orders (the SQL candidates cap): a batch
    size, not a limit on what he accepts.
58. **Cancel note:** asked for after an agent cancels, and kept if it arrives
    within 10 minutes (once). A cancellation without a note shows «بلا ملاحظة»
    in red in the order panel and is counted in the report.
59. **Customer cancel (`customer_cancel_enabled`):**
    - The model calls `request_order_cancellation`. After its short reply, the
      shop sends «نعم، ألغِ طلبي» / «لا، أريده».
    - Only the tap cancels, through `orderAction` (the existing status path,
      CancelledLead included).
    - The cancellation is recorded with `cancel_source = customer` and its note.
      Open offers are closed, an agent who accepted is told, and the team gets
      a `customer_cancel` push.
    - A delivered order is handed off, as before. With the switch off, the old
      behaviour applies (handoff).
60. **«المؤكدة» / «المؤجلة» lists and the staff postponement are always on**
    (dashboard only). The due reminder is claimed by compare-and-set, so
    overlapping ticks push it once. With dispatch on, the agent holding the
    order gets its details again.

## Negotiation (phase 3, 104)

61. **The decision is code; the model only says the sentence.**
    `check_price_offer` asks where the customer is before any discount. The
    reason for the discount is said word for word. The discount is given once
    per chat (`already_discounted`), and never to an interior customer. A French
    chat gets the French sentences and the French district name.
62. **The agreed price is applied by `createBotOrder` only for Nouakchott**
    (`!wilaya`). An interior order always uses the catalog price.

## Notifications and report (phase 4, 105)

63. **Every push has a kind and a switch** (`notify_kinds`, defaults
    `NOTIFY_KINDS`):
    - The kinds listed in the brief are on by default.
    - «كل طلب جديد عادي» and «فشل حدث Meta» are off by default (the brief:
      stop the others).
    - An unknown kind stays on.
    - If the setting cannot be read (before 105, a database error), every push
      goes: a read problem never silences an alert.
    - Chat kinds open the chat. The others open `/admin/orders?open=<id>`,
      which opens the order directly.
64. **Report definitions** (one Nouakchott day = UTC day):
    - Sales and profit are counted on orders shipped that day: profit = total −
      unit cost × quantity − `delivery_cost`.
    - A slow human reply is measured from the first customer message after the
      previous outbound message to the staff reply.
    - Staff replies carry no author in `wa_messages`, so slow replies are not
      attributed to a person. Price edits, confirmations and status changes
      are attributed (from `order_price_changes` / `order_status_history`).
    - Thresholds are editable in «الأتمتة» (defaults 15 min / 30 min / 2 h /
      1 day / 24 h).
65. **The owner's WhatsApp message** is short: a summary, the open-problem
    count, the staff-error count, and a link to the page. Before 105 it falls
    back to the old summary.

## Usage video (phase 5, 106)

66. **Sent by link (the public-assets URL).** The `usage_video_media_id`
    column exists and is used when filled, but no YCloud media upload is
    built: WhatsApp fetches a public link reliably, and a provider media id
    expires.
67. **16 MB is checked three times:** in the browser, in the server action on
    the stored object (deleted when over), and by a database constraint. The
    browser uploads straight to storage with a signed upload URL, because
    Netlify functions refuse large request bodies.
68. **Order:** the video goes, then the summary waits for the video's `sent`
    status (polled every 0.5 s), or 10 s at most; the summary is always last.
    A chat that already got the video (not failed) is not sent it again; the
    order still counts as "with video".
69. **On request**, `send_product_video` sends the video during the bot's run,
    before the reply text. If the run is then discarded (a person replied),
    the video stays sent. The customer asked for it, so this is accepted.
70. **The automation page shows only the switches whose column exists**, so a
    switch whose migration is not applied cannot be saved by mistake.
71. **Targeted backup instead of pg_dump** (deployment 2026-12-03). This
    session had no database password, so pg_dump could not run. Before the
    migrations, the only existing data that 102–106 change was saved:
    the 4 replaced functions, the 27 `bot_rules` rows and the
    `automation_settings` row. That file is `backups/pre-102-106-backup.json`,
    which is kept out of git. Everything else the migrations do is additive
    (new columns, functions and keys), and `supabase/rollbacks/` reverses it.

## Meta event timing (2026-12-25, migration 139)

72. **Purchase on delivery, from the database.** Most deliveries are recorded
    by `record_delivery_collection`, which changes the status inside SQL, so
    the Purchase cannot start from one app path. An AFTER UPDATE OF status
    trigger queues one `meta_purchase` job per order (dedupe key), and the
    minute tick sends it through `/api/cron/meta-purchase`. The trigger
    swallows every error: a delivery never fails because of Meta.
73. **event_time = shipped_at**, never "now", on the pixel and the WhatsApp
    dataset. Past Meta's 7-day limit (minus an hour) the job ends with
    `event_too_old`. The CTWA click window is measured from the order, and a
    click after the order is never credited to it.
74. **LeadSubmitted only on confirmation**, event_time = the first change to
    confirmed, still once per click id. The bot's area step and order creation
    send nothing; `/api/internal/wa-bot` `lead_submitted` answers skipped so a
    wa-bot build from before the change sends nothing either.
75. **CancelledLead for a return before delivery** (confirmed →
    internal_return), decided inside `dispatchMetaEvent` from
    order_status_history so every path agrees. A return after delivery keeps
    its Purchase and sends nothing. Returns before 139 never get one.
76. **No double Purchase.** An order whose Purchase went out at confirmation
    under the old rule has `meta_purchase_sent`: it is never queued, and a job
    for it would end `already_sent`.
77. **One order, several products (140, 2026-12-26).** The main product stays in
    orders.product_id / quantity / unit_price / unit_cost_price, the others in
    upsell_items ({product_id, name_ar, quantity, unit_price, unit_cost, kind
    item|upsell, offer_id}); no order_items table. order_items_v / order_lines()
    are the one reader. A product is never on two lines (quantity grows).
78. **Adding to an open order.** The bot's add_to_order (and the app's add_item)
    use order_add_item on a pending / confirmed order of the same chat; a
    delivered, cancelled or returned order gets a new order. Only a product the
    customer clearly asked for; a question about a product is not a request.
    Pending: new summary with the buttons; confirmed: new summary without them.
79. **Stock start time.** order_lines_settings.extra_lines_stock_from: extra
    lines of an order delivered before it never move stock (the counts may have
    corrected them), on later edits and returns too.
80. **Money.** A new total is shared over the lines by their value (rounding on
    the main line); one-product orders exactly as before. Profit: each product
    from its own line; counts, rates, delivery cost and ad cost per order on the
    main product. Meta: one event per type and order, contents = every line.

81. **Seven statuses (160, 2027-01-02).** The team sees قيد الانتظار، لا يرد،
    مؤجل، مؤكد، تم التسليم، مرتجع، ملغى. Before confirmation «لا يرد» and
    «مؤجل» are statuses (no_answer, customer_postponed); after confirmation
    they are marks on a confirmed order (call_outcome / delivery_state no_answer,
    postponed_until) shown as «لا يرد» / «مؤجل» with a green «مؤكد» badge: a mark
    never changes the status. One definition: SQL `order_display_status`,
    mirrored by `src/lib/orders/display-status.ts`. requires_human_intervention
    and closed_incomplete are gone (161); «مرتجع داخلي» reads «مرتجع» (the value
    stays internal_return).
82. **One automatic cancel.** `orders.auto_cancel_at` / `auto_cancel_kind`:
    «لا يرد» 48 h after the FIRST mark (later attempts never move it), «مؤجل»
    48 h after the reminder actually reached the customer (before confirmation)
    or after the agent's due time (after). A reminder that did not reach the
    customer starts nothing: «لم يصل التذكير» and one team push. Any customer
    message, a confirmation, delivery, cancel, a new postponement, staff back to
    pending or a payment stops it (trigger + `order_auto_cancel_resume`). The
    tick claims with a 10-minute lease and cancels through the app's own path
    (`order_action cancel`, re-checked by `order_auto_cancel_check` just before);
    never-confirmed orders send no CancelledLead. No customer message; the agent
    holding it is told to bring the product back. At deploy no order was
    cancelled retroactively: existing timers start from the deploy.
83. **Every cancel has a reason.** Staff pick one (refused, price, changed_mind,
    unreachable, wrong_number, other) + an optional note, single or bulk;
    `updateOrderStatusWithEffects` refuses a staff cancel without it.
    Automatic: unreachable / no_reply_after_reminder with cancel_source auto.
84. **«تعديل الطلب» is a list, not a state.** المكان، الكمية، وقت التوصيل،
    السعر، ضغطت بالخطأ; opening it changes nothing; the bot applies the place and
    the quantity itself (update_order, quantity offers), the time through
    «مؤجل», the price through the negotiation rule; «تأكيد الطلب» keeps working.
85. **Typed «yes».** نعم / ايه / أكد / أكدلي / تمام / موافق / ok / oui /
    confirmer (and one-letter typos of the longer words), alone, right after our
    summary, a reminder or «هل نؤكد؟», confirm through the button's own path.
    With a question, an objection, a delay or a negation the bot answers and asks
    «هل نؤكد طلبك؟» again.
86. **Night orders.** Summary + first reminder after 5 min as in the day; a
    summary sent 22:00–07:59 gets its last reminder at 08:30 and reaches the
    call list at 09:30. At most two reminders per order.
87. **Confirm-button watchdog.** A «تأكيد الطلب» tap whose order is still
    pending 2 minutes later is handled again once (confirm_tap_retries); if that
    fails the team is told. Cause of the Dec 29–30 outage: extend.ts read
    base.handlers.button at tap time after the runtime replaced it with its own
    wrapper (endless recursion, wa-bot built from 4d35dc1), fixed in d2d1338.
