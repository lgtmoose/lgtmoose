---
"lgtmoose": minor
---

New findings are checked by the verifier before they're posted. It runs on the deep tier after the review batches. A rejection drops the finding, a failed or timed-out check keeps it marked unverified, and a blocking finding without a concrete trace is posted as should-fix. Findings in a protected category, including prompt injection, are never dropped or lowered, and a severity is never raised. The spend caps count the verifier, and the summary says how many findings were checked, dropped or changed. Evals accept `--roles verifier=…`.
