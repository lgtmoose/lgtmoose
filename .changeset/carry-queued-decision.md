---
"lgtmoose": patch
---

A push no longer drops an `@lgtmoose review` that waits in the pooled priority queue only to recheck fix claims or decide again on a reviewed commit: the push's own run reviews the new commit for whoever asked, as it does when it stops that review's run. If that person is at their daily limit, someone else's push still goes ahead as its own.
