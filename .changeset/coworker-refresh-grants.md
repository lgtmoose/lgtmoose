---
"lgtmoose": patch
---

The coworker refreshes a person's sign-in to a custom MCP source just before its access token expires, and stores the new one. A sign-in the source won't refresh counts as not connected, so the person is offered none of its tools until they run `/coworker connect` again.
