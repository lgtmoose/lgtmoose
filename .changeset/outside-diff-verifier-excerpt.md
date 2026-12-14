---
"lgtmoose": patch
---

The verifier now sees the code around a broken use of a regenerated file in a file the pull request doesn't change, read from that file at head, and is told the finding is outside the diff. Finishing a review reads the base's generated-file settings and each such file once.
