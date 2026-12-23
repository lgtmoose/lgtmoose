---
"lgtmoose": patch
---

Comments, commands and reconciled reviews now work on AWS in a repository whose owner and name together are too long for an SQS message group ID (128 characters, with the pull request number). SQS refused those messages.
