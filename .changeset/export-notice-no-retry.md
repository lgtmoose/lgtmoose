---
"lgtmoose": patch
---

When `/coworker export` names a user Slack doesn't know or won't show the coworker, and the DM saying why nothing was exported can't be sent, the coworker now logs it instead of telling you to try `/coworker export` again in a minute, which would fail the same way for that id.
