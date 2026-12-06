---
"lgtmoose": minor
---

`lgtmoose findings <repo>#<pr> --gate` exits 0 when the latest decision approves at the pull request's head, 2 when blocking or should-fix findings hold it, and 1 otherwise, so a coding agent or CI can loop until LGTMoose is clean. No decision, or one on an older commit, never gives 0. The dashboard's findings API now gives the pull request's head on GitHub, read with your token, as `headSha`.
