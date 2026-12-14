---
"lgtmoose": patch
---

A pull request that changes only skipped files, some of them generated (a schema sync, say), now gets one review batch with no files: the reviewer searches for the hand-written code that uses the changed generated files and checks it. A broken use goes in the review body, as on any other pull request. Before, no reviewer ran on such a pull request.
