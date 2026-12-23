---
"lgtmoose": patch
---

LGTMoose reads its own earlier comments back whole and without their boilerplate. The verifier no longer gets the "Prompt for AI agents" section of LGTMoose's own comments, which crowded out the finding. A finding whose title names `<!--` no longer hides the rest of the summary from later reviews, and learning from past reviews no longer keeps the end of that prompt when a finding mentions `</details>`. Comments by people and other bots are read as before.
