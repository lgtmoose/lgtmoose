---
"lgtmoose": patch
---

A repository with capital letters in its name no longer gets a second record for the same pull request when a verify run finishes or a sample review starts. On such a repository, the decision a verify run asks for on a reviewed commit is now made; before, it was skipped because the commit looked unreviewed.
