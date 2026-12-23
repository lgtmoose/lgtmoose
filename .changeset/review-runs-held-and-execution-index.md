---
"lgtmoose": patch
---

After a force-push back to a commit that was already reviewed, a run with nothing new now posts again when the reason approval is held has changed or gone, so the pull request no longer keeps showing an old one (NIC-1800). Reviews posted before this upgrade have no reason recorded, so going back to one of those works as it did before. Finding the review run of an execution no longer reads the whole `review_runs` table (NIC-2100). Migration 0067 adds the column and an index on `review_runs`. While the index is built, reviews and dashboard pages that use that table wait, and then go on. On a test machine that took about 0.3 seconds for 200,000 rows.
