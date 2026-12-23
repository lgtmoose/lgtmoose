---
"lgtmoose": patch
---

A review that waits for CI is resumed once when the pooled priority queue is at capacity. If a check finished while the queue was full, and another after a slot freed, the later one started the review and the queued one then started a second, paid for again. Now the one that starts takes the queued one's place, along with any label added to it.
