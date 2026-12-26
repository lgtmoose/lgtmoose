---
"lgtmoose": patch
---

On a PR that changes only skipped files and deletes every generated file it touches, a Claude Code or Agent SDK reviewer must now search for at least one of the deleted files, by its path or name. An answer from a run that searched for none is asked for again, and can't approve the PR if the retry searches for none either. Before, nothing was checked there.
