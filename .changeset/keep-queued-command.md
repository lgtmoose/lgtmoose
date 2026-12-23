---
"lgtmoose": patch
---

A `review` or `full review` command that waits in the pooled priority queue still runs when a verify result, an `override` or a reply arrives for the same commit. Before, that job could replace it in the queue, or cancel it.
