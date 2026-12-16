---
"lgtmoose": patch
---

Coworker: `coworker.sources` takes custom MCP servers: a name the team picks, the server's https URL and `auth: "per-person"`. The worker reads each one with the asker's own sign-in, sealed with a grant key the stack generates; someone who hasn't connected a source is offered none of its tools.
