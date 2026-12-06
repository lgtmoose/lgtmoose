---
"lgtmoose": patch
---

`@lgtmoose verify-plan` starts one planner run per head at a time. Repeated requests on a head with no plan start no new run while its plan run is making the plan: the plan that run posts on the pull request answers them all. Once a head's plan run has ended with no plan kept, the requests after it start one more between them, and a redelivery of the request that started a run starts nothing. A request during a review of the head still starts its own run, since the review may keep no plan.
