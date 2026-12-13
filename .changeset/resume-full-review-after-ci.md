---
"lgtmoose": patch
---

A full review that waits for CI on a commit LGTMoose already reviewed now runs once CI passes. That covers the full review LGTMoose queues for a large pull request whose approval waits for one, and a `full review` from an author without write access. Before, the pull request kept its "Waiting for CI" check and got no approval until someone commented `full review` again.
