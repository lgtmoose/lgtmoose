---
"lgtmoose": patch
---

When two runs of a pull request share an event time, the one recorded last now decides whether the pull request waits on its author's credentials. Before, a reviewed pull request could stay listed as waiting and be queued again, and one that was waiting could be left out.
