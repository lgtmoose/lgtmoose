---
---

The coworker's chat endpoint serves its Slack app manifest at `/slack/manifest`, with the stack's own URLs (NIC-1691). The stack outputs the address as `SlackAppManifestUrl`, so creating the app no longer means replacing a placeholder URL by hand.
