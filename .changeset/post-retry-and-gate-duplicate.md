---
"lgtmoose": patch
---

Two fixes to how LGTMoose posts a review. When the post step dies after its COMMENT review but before it dismisses LGTMoose's earlier request for changes, the retry now dismisses it, unless a newer LGTMoose review requests changes. The full review queued for a large PR's approval no longer posts a second review when a complete full review of the same commit already decided the same and it has nothing to add.
