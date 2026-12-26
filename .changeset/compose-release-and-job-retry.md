---
"lgtmoose": patch
---

On docker compose, giving a shared credential's slot back is tried again after 10 and then 20 seconds when the database fails, where before the slot could stay held for up to about 45 minutes. A credential check, learnings sync or retention sweep that fails, or whose runner is killed, runs again within about 10 minutes, then less and less often while it keeps failing, instead of waiting for its next turn hours later.
