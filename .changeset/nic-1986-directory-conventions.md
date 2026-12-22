---
"lgtmoose": minor
---

Reviews also read `REVIEW.md`, `AGENTS.md` and `CLAUDE.md` in the directories above the changed files, and send each only to the batches that review a file under its directory: at most 10 files and 32 KiB per batch, nearest directories first. A repository that sets its own `conventions` list reads only the globs it lists.
