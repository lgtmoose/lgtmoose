---
"lgtmoose": patch
---

Deciding again on a reviewed commit (`review`, `override` or a verify result) no longer takes back an approval because the review's stored files expired. The review's completeness, merge base, ticket-gap count and ticket flag are kept in the database; named checks whose results expired are asked again. A check that isn't answered then no longer takes an older pass when a later decision on the commit wasn't recorded. Commits reviewed before this version still need `full review` once the review's file expired.
