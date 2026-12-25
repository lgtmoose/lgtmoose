---
"lgtmoose": patch
---

The `spend cap alert` log lines for a repository now compare with its organization's monthly cap per repository when that's the lowest cap. A finding the verifier didn't check because of a spend cap now says so, instead of "the check did not finish". When a repository reaches its own `budgets.monthly_usd`, the review's summary now says to raise it in `.lgtmoose.yaml`, not in the deployment's config. A finding that a spend cap kept from being rechecked no longer says that only whoever runs the deployment can raise the cap.
