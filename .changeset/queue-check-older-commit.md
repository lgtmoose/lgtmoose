---
"lgtmoose": patch
---

With the priority queue, when a review asked for on a draft pull request starts on a newer commit than the one it was queued for (the author pushed while it waited, or before a retry), the queue's `LGTMoose` check run on the older commit is now closed as superseded once the review ends. Before, it stayed in progress there.
