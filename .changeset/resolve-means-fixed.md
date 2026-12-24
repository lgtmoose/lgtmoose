---
"lgtmoose": minor
---

When a pull request's author resolves the thread of a finding they can't clear (a blocking or protected one), LGTMoose now reads it as saying the finding is fixed, as `lgtmoose findings ack <id> fixed` does, instead of as a decline that didn't count (NIC-2273). The next review, or `@lgtmoose review` on a commit already reviewed, rechecks it. If the recheck can't confirm the fix, the finding stays open with the recheck's reason and who can decline it. A thread resolved on a draft or a pull request labelled `skip-lgtmoose`, or by a bot, isn't read this way. Resolving alone still closes nothing that holds a merge, starts no run, and changes nothing for a resolve that counts as a decline.
