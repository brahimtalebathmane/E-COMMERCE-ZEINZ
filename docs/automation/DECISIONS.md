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

(Phases E/F, C and G are recorded below as they are built.)
