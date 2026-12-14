---
"lgtmoose": patch
---

A finding in the review body on a file the pull request doesn't change, a broken use of a regenerated file, now keeps standing on later runs while its line is there, instead of going outdated at the next push. The recheck can close it, and a resumed run keeps it.
