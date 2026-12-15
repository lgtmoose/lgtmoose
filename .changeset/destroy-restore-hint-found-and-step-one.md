---
"lgtmoose": patch
---

`lgtmoose destroy` now names the coworker's final snapshot as a restore point "as of this destroy" only when this run found its database. When an earlier destroy had already deleted the database, it names that destroy's snapshot instead. While a restore is set up, the line before the prompt and the refusal with the coworker off now ask for all of step 1 of the restore runbook: the pause, the log lines, the people list's changes and the month's spend. Before, they asked only for the log lines.
