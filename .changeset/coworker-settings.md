---
---

The deploy config gains the coworker's settings: its model (the team's Anthropic API key or Bedrock), a monthly spend cap ($100 by default), per-turn caps, tool sources, allowed tools and link hosts. The worker reads them with its chat secret (`readWorkerSettings`).
