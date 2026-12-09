# Agent instructions

Follow [CONTRIBUTING.md](CONTRIBUTING.md). The rules below are for agents that build and review pull requests in rounds.

## Review rounds

### Fix the scope before the first review

Before the first review round, write down what the pull request must guarantee and what it doesn't. Put this in the PR body, and include it in every reviewer prompt.

Examples:

- "Catches accidental permission changes by an honest author. Templates crafted to fool the test are out of scope."
- "Redacts secrets printed in normal ways. Engineered character combinations are out of scope."

If you can't state the scope in two sentences, ask the person who asked for the change before you build it.

### Reviewers label every finding

A reviewer labels each finding **in scope** or **out of scope**. It also says whether an ordinary change by an honest author could realistically cause it.

### Only in-scope findings block a merge

A pull request is clean when two things hold:

- a review round finds nothing in scope;
- CI is green on the reviewed commit.

A nit blocks only when it is in the pull request's own new code and has a concrete cost: wrong docs, a misleading name, or dead code. Such a nit counts as in scope.

### Triage out-of-scope findings

Triage each out-of-scope finding yourself:

- **Realistic:** an ordinary change could cause it. Open an issue with the finding and a suggested fix.
- **Contrived:** only an engineered input reaches it. Drop it, and list it once in the merge summary.

Never add a commit to the pull request for an out-of-scope finding.

### Stop and report

In each of these cases, stop and report to the person who asked for the change. Continue only when they say so.

- **Round 5:** after 5 review rounds on one pull request, report the remaining findings, whether each is in scope, and a recommendation: merge, narrow the scope, or split the pull request.
- **New mechanism:** before a fix adds a new mechanism, such as a parser, an evaluator, a new matching scheme or a redesign. A new mechanism brings new code to review.
- **Diff growth:** when the lines changed in the diff (added plus removed) have grown by more than half since round 1.

### Prefer narrowing the claim

When a finding can be fixed either by adding code or by narrowing the claim, narrow the claim. Narrowing the claim means changing the docs or adding the case to a "not covered" list. Add code only when the case is in scope and realistic.

### Report each round

Each status update gives the round number for each pull request. When a fix keeps causing the next round's findings, say so plainly and recommend stopping.
