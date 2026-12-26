---
"lgtmoose": patch
---

A comment whose job always fails no longer costs a pull request its other comments. With docker compose, it held back every later comment there for good: now it's given up on after about half an hour, moved to the `dead` queue and logged. On AWS, up to four later comments could be given up on with it, untried: the conversation function now takes one comment at a time. The reconciler looks for missed comments only within `reconcileLookbackHours`, also where LGTMoose has handled a comment before, so it doesn't queue such a comment for ever.
