---
"lgtmoose": minor
---

A full review (a pull request's first, or a full one) now has a walkthrough in its summary: two sentences on what the pull request does and a table of its changes by area, written in one more fast-tier batch from the title, the description and the file list. It never changes the decision; a spend cap drops it quietly, and one that fails leaves the summary without it. Incremental reviews have none. Turn it off with `walkthrough.enabled: false` in `.lgtmoose.yaml`.
