---
"lgtmoose": minor
---

`lgtmoose findings <repo>#<pr> --gate --wait` waits until LGTMoose has decided on the pull request's head, then prints and exits as `--gate` does, so a script or coding agent needs no polling loop. After a push, `--head <sha>` keeps the previous commit's decision from counting. It returns at once when the head's review failed or waits for a person, and exits 3 when `--timeout` (30 minutes by default) is up first.
