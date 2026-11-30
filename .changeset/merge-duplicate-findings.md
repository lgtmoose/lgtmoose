---
"lgtmoose": minor
---

Post one finding when a review raises the same issue in several places (NIC-1220). Once every batch's findings are in, findings with the same rule category and a similar title or body on nearby lines of one file, or a near-identical title and body anywhere (a schema bug on `openapi.json` and the `.d.ts` generated from it), are merged into one, posted at its most specific place (not a generated-looking file), with the other places listed in its body and stored in `findings.also_at` (migration 0033). Its fingerprint is the one at that place, so it stays the same across runs, and a re-raise at any of its places matches it. It stays open while any place still has the problem, and the recheck considers every place. Protected categories and prompt-injection findings are never merged.
