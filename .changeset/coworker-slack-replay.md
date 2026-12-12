---
---

CI replays Slack requests through the coworker's chat endpoint, with the real turn queue and channel table on Postgres (NIC-1693). The requests are JSON files in `apps/coworker/src/testing/slack/`, in the shapes Slack's documentation gives: a mention, a retry, a DM, an edit, a file share, the bot's own reply, clicks, bad signatures and `/coworker on`. One more is the DM again as an `app_mention` under another event id, which the turn queue's dedupe expects but no Slack document or recording has shown.
