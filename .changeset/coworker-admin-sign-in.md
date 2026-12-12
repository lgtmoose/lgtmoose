---
---

The coworker serves an admin page at the stack's AdminPageUrl output. Only the Slack user ids in `coworker.admins` may sign in, with Slack. The chat secret needs the Slack app's `slack.clientId` and `slack.clientSecret`, and the app needs AdminRedirectUrl among its OAuth redirect URLs; without the two fields the page answers 404.
