---
"lgtmoose": patch
---

A batch that fails after paying for one or more turns is now recorded with the tokens and cost those turns reported, on Claude Code, the Agent SDK, Codex and Grok Build, and for every kind of batch. Before, only a `shallow` answer was: one with an invalid answer, or that hit a time limit or a usage limit after a finished turn, counted at a default price, and one that then moved to the next provider didn't count its first attempt at all. Recorded spend, and what counts toward your caps, can go up or down for such batches. Failed review batches count in full there, but not in the average that estimates a review's cost.

This also stops the deployment being charged for a PR author's own plan in one case: the author's attempt used some of their plan and fell back, and the shared provider's attempt after it left no output. The batch now counts at the default price. A `shallow` answer on the author's plan could already cause this.

A turn that was cut off still can't be counted; `docs/costs.md` lists what else can't.
