---
"lgtmoose": patch
---

A verify run without `verify.blocking` that closes a blocking verify finding an earlier run raised now asks for the pull request's decision again, so the LGTMoose check no longer stays red until the next review. The verify docs say that listing a repository in `verify.repos`, or unlisting it, changes a pull request's scenarios only from the next push.
