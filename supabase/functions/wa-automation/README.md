# wa-automation

Not separate code: a second deployment of `wa-bot/index.ts` (same pinned main commit),
called only by the Netlify scheduled functions (automation tick, follow-ups).
Customer replies stay on `wa-bot`, so a slow tick never shares an isolate or a
wall-clock budget with a live chat. Deploy both from the same main commit.
