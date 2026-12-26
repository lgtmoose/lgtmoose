---
"lgtmoose": patch
---

With the priority queue, when a review asked for on a draft pull request fails to start and is tried again after a push, the queue's `LGTMoose` check run on the older commit is now closed as superseded once the review ends. Before, it stayed in progress there.
