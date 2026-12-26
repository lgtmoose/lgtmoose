---
"lgtmoose": patch
---

A batch that fails after paying for one or more turns is now recorded with the tokens and cost those turns reported, on Claude Code, the Agent SDK, Codex and Grok Build, and for every kind of batch. Before, only a `shallow` answer was: one with an invalid answer, or that hit a time limit or a usage limit after a finished turn, counted at a default price, and one that then moved to the next provider didn't count its first attempt at all. These review batches now join the average that estimates a review's cost. So recorded spend, and what counts toward your caps, can go up or down for them. A turn that was cut off still can't be counted; `docs/costs.md` lists what else can't.
