---
"lgtmoose": minor
---

Pull requests from the bots you name can be reviewed automatically. List a coding agent's login in the new `autoReviewBots` deploy setting, such as `["claude[bot]"]`, and the PRs it opens, marks ready or pushes to start a review as a person's do. It's empty by default, and gives the bot nothing else. Set `review.auto_pause_after` with it, since a bot may push again after every review. With personal providers, these PRs also need `access.bots: "shared"`. See docs/commands.md.
