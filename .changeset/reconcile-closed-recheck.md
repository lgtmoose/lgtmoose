---
"lgtmoose": patch
---

The reconciler no longer records an open pull request as closed when it's missing from the sweep's open list: one opened after the list was read, or one skipped when another pull request closed between two of the list's pages. Each one missing from the list is read on its own first, five at a time, and only those still closed are recorded, so the dashboard's Waiting on credentials list doesn't hide an open one until the next sweep. Past 20 in a repository (a backlog, such as the first sweep after a deploy), only the 20 most recently updated are read and the rest are recorded closed unread, in one write.
