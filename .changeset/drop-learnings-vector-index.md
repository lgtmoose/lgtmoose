---
"lgtmoose": patch
---

The upgrade drops the vector index on learnings, which no query has used since the learnings lookup became exact, so storing an embedding is cheaper.
