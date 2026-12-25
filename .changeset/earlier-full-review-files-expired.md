---
"lgtmoose": patch
---

A large pull request approved because an earlier commit's full review still counts keeps that approval when it's decided again (`review`, `override` or a verify result) after that review's stored files expired. The full review also still counts then at a new commit with the same change. The review's base branch and a SHA-256 of the repository's config are now kept in the database, next to its commits. Full reviews from before this version still need a new `full review` once their files expired.
