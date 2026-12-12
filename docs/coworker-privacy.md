# What the coworker keeps

What the LGTMoose coworker reads when someone asks it something, what it keeps about each person, and how long. It never stores the text of a message.

## What it reads

The coworker reads only when someone asks it: a mention in a channel where an admin turned it on, or a DM. For each question it reads:

- the question and its thread, from Slack, by the message's id;
- the channel's details: whether it is private, and whether it is shared with another workspace;
- the asker's Slack profile: their email, to find them in the people list, and whether they are a guest or from another workspace.

The question and its thread go to the model provider for that turn (`coworker.model.provider`: Anthropic's API or Amazon Bedrock), under that provider's terms. A tool the model calls gets the arguments the model gives it. The coworker's own database and logs never hold the text.

## What it keeps

In its database:

| What               | About a person                                                                      | How long                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| The people list    | Email and name, added by an admin                                                   | Until an admin removes them                                                               |
| The tool audit log | When they called which tool, the arguments' names (never their values), the outcome | `coworker.auditRetentionDays`, 90 days by default                                         |
| Run records        | Their Slack user id and the tools a turn may call                                   | Until the turn's token expires, and at most a day more                                    |
| Spend rows         | Their Slack user id, the channel, and what each turn cost                           | The user id is blanked after 13 months; the cost and channel stay, so totals still add up |
| The turn queue     | Slack ids of the asker, the channel, the thread and the message                     | 7 days from the question, once the turn has ended                                         |
| Channel switches   | Who turned the coworker on in a channel, and who paused it everywhere               | While it is on in that channel, and while it is paused                                    |

A daily job deletes and blanks rows as they age.

Its logs in CloudWatch name Slack user and channel ids in some lines, never message text. They expire after a week on the `lean` profile and after a month otherwise.

## Copies

- **Backups.** The database is backed up daily, and each backup is kept 7 days. A row deleted or blanked today is gone from every backup within 7 days.
- **Removing the coworker.** `lgtmoose destroy` keeps a final snapshot of the database until you delete it. `lgtmoose destroy --purge` doesn't keep one.
- **In Slack.** The coworker's replies, and the spend CSV files it sends admins, stay in Slack under your workspace's retention settings.
