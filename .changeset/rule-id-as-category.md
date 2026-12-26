---
"lgtmoose": patch
---

A finding whose category names a rule instead (`missing-check` rather than `authz`) is now read as that rule's category, so it keeps what a protected category gives it: it's never dropped or lowered by the verifier, and it's only a duplicate of an exact match. A real category always wins over a rule with the same id, and a repository's own rule pack can't move or unprotect a built-in or private rule. An earlier finding stored under a rule's id is still matched when it's raised again.
