---
"lgtmoose": patch
---

Each inline finding comment ends with a collapsed "Prompt for AI agents": the finding's place, severity, category, title and body in a code block, after a fixed instruction, to paste into a coding agent. The review body groups findings that can't go inline by file, each file in a section, open by default, with its path and count, and ends with one prompt covering every finding it lists. The prompts come from a template with no model call. A prompt is left out when the comment or body would be over GitHub's size limit with it, before any finding is.
