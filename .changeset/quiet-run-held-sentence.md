---
"lgtmoose": patch
---

A run with no new findings now posts a review when the reason approval is held has changed since LGTMoose's latest review, for example when a named money or security finding was fixed or became outdated while another finding still holds approval. Before, it posted nothing, and the pull request kept showing the old reason. With the same event, label and reason, it still posts none.
