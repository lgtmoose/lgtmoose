---
"lgtmoose": minor
---

A pull request's page in the dashboard now starts with what LGTMoose decided, at which commit and when, what's holding approval, and what to do next. It also says when a newer run has started, and shows the latest three runs.

The words of `lgtmoose findings --format md` and "Copy for agent" change to match the page. With nothing left to fix, they say "LGTMoose has nothing left to ask for at that commit" in place of "It approves: nothing holds the pull request up". They also say when approval is held for a reason they don't know. They name every severity that holds approval among the findings open now, with the outdated ones about money or security that the decision counted, and say what checks a fix. When every finding is declined or closed, they say when to ask for a new review, and that something not listed may still hold approval.
