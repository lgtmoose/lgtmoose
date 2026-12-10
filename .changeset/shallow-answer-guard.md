---
"lgtmoose": patch
---

A review batch whose model answered without a Read, Grep, Glob or Bash call touching any of the batch's changed files now fails as `shallow` and falls back to the next provider. With no provider left, the batch fails, so a review nobody read can't approve. It applies to reviewer batches: the check reads only Claude Code and Agent SDK tool-call events, so Codex and Grok Build runs aren't checked.
