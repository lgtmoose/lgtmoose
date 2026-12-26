---
"lgtmoose": patch
---

A prepare step that failed after it reserved the run's spend and was retried now replaces its reservation with what the retry plans. Before, the first try's reservation stayed, so the spend caps counted too little or too much until the run settled, and the retry was checked against a cap that already counted its own first try, which could leave its review out under a cap with room for it. A retry that ends with nothing to review no longer leaves spend reserved.
