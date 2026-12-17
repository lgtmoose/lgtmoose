---
"lgtmoose": patch
---

The coworker now holds at most `writes.perPersonPerSourcePerHour` writes (30 by default) for one person and one source in an hour. Past that, that person's new write to the source is refused and nothing is held, so a routine or a runaway turn cannot flood a source with writes. Other people's writes to it go on.
