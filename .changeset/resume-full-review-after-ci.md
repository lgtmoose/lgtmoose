---
"lgtmoose": patch
---

A full review that waits for CI on a commit LGTMoose already reviewed now runs when a check suite or commit status webhook says its checks passed. That covers the full review LGTMoose queues for a large pull request whose approval waits for one, and a `full review` from an author without write access. Before, the pull request kept its "Waiting for CI" check and got no approval until someone commented `full review` again. On a fork's pull request whose CI reports only check suites (GitHub names no pull request in a fork's `check_suite` event), with a check that never finishes, or after a missed webhook, the reconciler doesn't resume it: comment `full review` there, as before.
