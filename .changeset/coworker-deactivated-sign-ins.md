---
"lgtmoose": patch
---

The coworker deletes a person's sign-ins to custom sources when Slack deactivates or deprovisions the account that connected them. The Slack app's manifest gains the `user_change` event for this: update an existing app's manifest from the stack's `SlackAppManifestUrl`. Each sign-in now records the Slack account that connected it, and `/coworker export` and `/coworker forget` also find sign-ins by that account. Sign-ins stored before this change are deleted, so people connect their custom sources again.
