---
"lgtmoose": patch
---

When GitHub fails for a moment (a server error, a rate limit, the network) as a run dismisses LGTMoose's own earlier request for changes or approval, the run now tries again, up to three times in all. Before, the earlier review stayed until another run.
