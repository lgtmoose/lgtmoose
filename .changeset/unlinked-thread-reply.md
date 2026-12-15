---
"lgtmoose": patch
---

A reply on a review thread LGTMoose started where no finding can be linked to the thread, even after the re-link, is no longer dropped silently. LGTMoose answers it in the thread with how to decline the finding by its ID (the dashboard's Decline, or `lgtmoose findings ack <id> declined --reason "…"`), and `ignore`, `remember` and `explain` there give the same answer instead of "This thread isn't one of my findings." It also logs a warning with the repo, PR and comment, counted by the `UnlinkedFindingThread` metric and the new `UnlinkedFindingThreadAlarm`. Replies on threads someone else started stay unanswered.
