---
"lgtmoose": patch
---

When the post step dies after its COMMENT review but before it dismisses LGTMoose's earlier request for changes, the retry now dismisses it, unless a newer LGTMoose review requests changes. Before, GitHub kept showing "changes requested".
