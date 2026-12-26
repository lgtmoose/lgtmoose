---
"lgtmoose": minor
---

Promotion pull requests, such as `main` into `staging`, can skip the automatic review. List their target branches in the new `review.skip_target_branches` in `.lgtmoose.yaml`, such as `[staging, release/*]`: only `@lgtmoose review` or `full review` starts a review there, and the check waits, as with `review.trigger: command`. The setting is read from the target branch, so that branch needs it too, and older versions refuse a file that has it. When a pull request's base changes while its commit waits for a trigger, the new base's settings now decide whether to review it. See docs/commands.md.
