---
"lgtmoose": minor
---

A pull request's page in the dashboard now starts with what LGTMoose decided, at which commit and when, what's holding approval, and what to do next. It also says when a newer run has started, and shows the latest three runs.

The words of `lgtmoose findings --format md` and "Copy for agent" change to match the page. With nothing left to fix, they say "LGTMoose has nothing left to ask for at that commit" in place of "It approves: nothing holds the pull request up". They also say when approval is held for a reason they don't know, and when a finding was raised or reopened after a decision that counted none. With blocking and should-fix findings they name both, and once every finding is answered they say to comment `review` for a new review.
