---
"lgtmoose": patch
---

When LGTMoose approved a commit and a later decision on that same commit is only a comment because of something it knows now, such as a reopened or newly raised should-fix finding, it dismisses its approval. Before, GitHub kept the approval, and since the check is neutral the pull request could still be merged on it. An approval stays while a decision only waits (a draft, a full review), and so does one of an earlier commit.
