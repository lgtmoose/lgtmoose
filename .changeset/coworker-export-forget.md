---
---

Admins can answer a privacy request with `/coworker export @person`, which sends them a JSON file by DM of what the coworker keeps about that person, and `/coworker forget @person confirm`, which removes the person from the people list, deletes their tool calls and privacy notice record, and blanks their user id on spend rows. The `/coworker` command now escapes mentions (`should_escape`), so a Slack app created from an earlier manifest needs its manifest updated for `@person` to work; until then, give the person's Slack user id.
