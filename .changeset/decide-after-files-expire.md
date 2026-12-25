---
"lgtmoose": patch
---

Deciding again on a reviewed commit (`review`, `override` or a verify result) no longer takes back an approval because the review's stored files expired. It uses the merge base, ticket-gap count and ticket flag now kept in the database, and the last decision's named-check results. Commits reviewed before this version still need `full review`.
