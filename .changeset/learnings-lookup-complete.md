---
"lgtmoose": patch
---

With `learnings.embeddings` on, a review batch always gets the nearest learnings that apply to it, up to its limit of 15. Before, in a deployment with thousands of learnings, Postgres could answer the lookup from the vector index, which reads a fixed number of learnings across all repositories, so a prompt could get fewer learnings than exist, or none.
