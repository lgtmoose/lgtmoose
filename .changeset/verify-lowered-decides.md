---
"lgtmoose": patch
---

A verify run without `verify.blocking` that fails the scenario of an open blocking finding again raises it as should-fix, and now asks for the pull request's decision again, so the LGTMoose check no longer stays red until the next review. When such a run closes or lowers a blocking finding, its comment says so instead of saying that its findings don't change the decision.
