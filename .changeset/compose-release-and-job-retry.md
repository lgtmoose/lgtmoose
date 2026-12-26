---
"lgtmoose": patch
---

On docker compose, giving a shared credential's slot back is tried again after 10 and then 20 seconds when the database fails, where before the slot could stay held for up to about 45 minutes. A learnings sync or a retention sweep that fails, or either of them or a credential check whose runner is killed or loses the database, runs again within about 10 minutes instead of at its next turn hours later. While it keeps failing, each wait is about twice the last, up to about one interval, so a job that's fixed late can still run some hours later than its usual turn.
