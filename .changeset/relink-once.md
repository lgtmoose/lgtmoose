---
"lgtmoose": patch
---

A finding with no review comment on GitHub, such as one posted in the review's body, no longer makes LGTMoose list the pull request's review comments on every review and every reply in its threads. It looks once for each review that posts the finding, and again only if the list couldn't be read or the review finished less than 10 minutes before. This adds a nullable column to `findings`.
