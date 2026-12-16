---
"lgtmoose": patch
---

The coworker's `/coworker connect <source>` replies with a link, seen only by the person who asked, that connects them to a custom MCP source: Sign in with Slack, then the source's own sign-in. `/coworker disconnect <source>` deletes their grant. The chat endpoint serves the connect pages and reads the grant key, and the Slack app manifest has the new redirect URL (the stack's ConnectRedirectUrl output).
