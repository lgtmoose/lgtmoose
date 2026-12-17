---
"lgtmoose": patch
---

The coworker now holds at most `writes.perSourcePerHour` writes (30 by default) for one source in an hour. Past that, a new write to the source is refused and nothing is held, so a routine or a runaway turn cannot flood a source with writes.
