---
"lgtmoose": patch
---

Add `docs/cloud.md` ("Getting started with LGTMoose Cloud") linked from `docs/index.md` and emit PII-free CloudWatch EMF onboarding funnel telemetry across `install`, `dashboard_sign_in`, `first_review` (with `timeToFirstReviewMs`), and `first_accepted_finding` in `apps/control`.
