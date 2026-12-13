---
"lgtmoose": patch
---

Review polish from the post-deploy audit. The summary's model usage line no longer escapes the `$` when it shows one cost, and an incremental review's file table labels its line counts "Lines in PR", since they are each file's whole change in the PR. A PR whose files are all in one folder no longer gets a one-row folder table that repeats the totals line. Reviewers now name every call site of a repeated problem, don't rate a misconfiguration that fails fast with a clear error as should fix by itself, and file an input-validation mismatch with no security impact under correctness. An approval on a head where a CI check failed still approves, and its review body now names the failed checks.
