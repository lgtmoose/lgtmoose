---
"lgtmoose": patch
---

On a PR that changes only skipped files, some of them generated, a Claude Code or Agent SDK reviewer must now look at one or more of the changed generated files, as a reviewer must for the files of any other batch. An answer that looked at none is asked for again, and can't approve the PR if the retry looks at none either. There is no check when every changed generated file is deleted.
