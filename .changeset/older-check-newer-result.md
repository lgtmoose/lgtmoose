---
"lgtmoose": patch
---

When the base branch changes a pull request's diff and the new review finishes before an older recheck, override or verify run on the same commit, the older run's `LGTMoose` check run shows the newer result too. Before, it completed later as "Stopped", which could hold back an approved pull request. It passes only when the newer approval still stands.
