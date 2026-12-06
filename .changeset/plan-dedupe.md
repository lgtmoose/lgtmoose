---
"lgtmoose": patch
---

`@lgtmoose verify-plan` starts one planner run per head. Repeated requests on a head with no plan start no new run while its plan run is making the plan: the plan that run posts on the pull request answers them all. A request while a review of the head is past preparing starts none either: that review's planner batch makes the plan, which its summary shows and later requests post. Once a head's plan run has ended with no plan kept, the next request starts another.
