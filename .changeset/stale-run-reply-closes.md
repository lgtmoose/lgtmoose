---
"lgtmoose": patch
---

A run that turns out stale when it posts no longer closes findings because of people's replies. Before, the post step closed a finding when the reply judge agreed with a reply (a fix, a decline or a dispute), then found the run stale and wrote nothing: the finding stayed closed and the person who replied never got an answer. The closes are now made only once the run is known to count, and a stale run leaves the reply for the next run to answer.
