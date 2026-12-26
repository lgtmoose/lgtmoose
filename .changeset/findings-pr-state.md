---
"lgtmoose": minor
---

`lgtmoose findings <repo>#<pr> --gate` says on stderr when the pull request is closed, merged or not found, or when GitHub couldn't be asked about it, and `--wait` stops at once for one that's closed, merged or not found. The dashboard's findings API gives this as `prState`, so deploy the dashboard to get it.
