---
"lgtmoose": patch
---

The reconciler no longer records an open pull request as closed when it's missing from the sweep's open list: one opened after the list was read, or one skipped when another pull request closed between two of the list's pages. Each one missing from the list is read on its own first, up to 20 for each repository in a sweep, and only those still closed are recorded, so the dashboard's Waiting on credentials list doesn't hide an open one until the next sweep.
