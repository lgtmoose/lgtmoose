---
"lgtmoose": patch
---

The reviewer now asks about failure paths when a pull request touches external calls, money, retries, locks or recovery code: unknown outcomes of external writes, writes after an irreversible step, lock and idempotency key scope, records acted on after a config change, and limits that code doesn't enforce, including in code added to fix an earlier finding.
