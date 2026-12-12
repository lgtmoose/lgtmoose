---
"lgtmoose": patch
---

Implement the full DSAR tenant deletion lifecycle, fail-closed 5-store purge runner (`rows`, `artifacts`, `secrets`, `kms`, `learnings`), scheduled post-delay purge sweep in `reconcile-lambda`, multi-tenant IAM permissions, and verifiable PII-free SHA-256 `DeletionCompletionReceipt` (`NIC-1559`).
