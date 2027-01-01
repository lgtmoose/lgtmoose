# What the coworker keeps

What the LGTMoose coworker reads when someone asks it something, what it keeps about each person, and how long. It never stores the text of a message.

## What it reads

The coworker reads when someone asks it, with a mention in a channel or a DM, and in a channel where an admin turned on [follow-ups](#follow-ups). When someone asks, it first reads:

- the asker's Slack profile: their email, to find them in the people list, whether they are a guest or from another workspace, and their display name and time zone, for the model;
- the channel's details: whether it is private, and whether it is shared with another workspace.

It reads these before it checks whether an admin turned it on in the channel. So a mention in a channel where it is off is read this far, then refused. When it may answer, it also reads:

- the question and its thread, from Slack, by the message's id: the latest 50 messages, without files or other apps' messages, which it only counts or notes;
- the Slack display names of up to 5 people who wrote or are mentioned in what it read, and the names of up to 5 public channels mentioned there, for the model;
- everyone in the channel, and each member's profile (email, guest or not, workspace), to check that everyone who can see the thread may see the answer. In a channel with more than 50 members it reads these profiles from the workspace's account list, so it also receives those of people outside the channel, up to 5,000 accounts.

It reuses a profile it read for up to a minute, and a name it read for the model for up to an hour, only in memory while the worker runs, and never stores either in its database. So for up to an hour it can still name a channel that was just made private.

The question and its thread, with the Slack display names of the asker and of up to 5 other people who wrote or are mentioned in it (unless a name holds an email address), the names of up to 5 public channels mentioned in it, and when it was asked, and on which days a longer thread's messages were sent, in the asker's Slack time zone, go to the model provider for that turn (`coworker.model.provider`: Anthropic's API or Amazon Bedrock), under that provider's terms. In a DM, so does what became of the writes held for the asker earlier in that thread, or by the question that the thread's first message answers: each one's tool, when it was held and how it ended. A tool the model calls gets the arguments the model gives it. The coworker's own database and logs never hold the text. A write it holds for approval keeps the arguments the model gave, which can quote it (`coworker.writes`).

### Follow-ups

Follow-ups are off unless an admin (`coworker.admins`) runs `/coworker followups on` in a channel the coworker is on in. The coworker then posts a message there to say so. From that message on, it reads the channel's new messages about every half hour, as `conversations.history` returns them: at most the latest 200, and none older than a day. It looks for a question that has waited two hours with no reply, reaction or message from someone else soon after, and offers once, in the question's thread, to help. A question asked within half an hour after another of the same person's gets no offer. Before it offers, it looks up who asked, in Slack and on its people list, and offers nothing to someone it wouldn't answer. It makes at most three offers a day in a channel. While the month's spend leaves no room for another question, it reads and posts nothing this way.

Plain rules pick the question, so no message text goes to a model, and none is stored or logged. It answers only when someone then mentions it, as with any question. It never reads a channel shared with another workspace this way, even one in the same Enterprise Grid org, nor one it is off or paused in, or would pause in because it was made public after someone asked there. It doesn't read replies in threads, except those also sent to the channel. `/coworker followups off` or `/coworker off` stops it, and it stops by itself in a channel the bot isn't in or that is archived, and once Slack refuses its message in a read-only or thread-only channel.

## The notice

The first time the coworker has worked on a person's question and posted the outcome, it then sends them a short DM. The outcome is its answer, a note that it couldn't finish (an error from the model counts, so the note may say something went wrong), or a note that it can't share the answer here or by DM. A refusal before it starts (paused, not admitted, not an allowed asker, over the spend cap) sends no notice, and nor does a failure of the coworker's own that stops it before it posts an outcome. It says what it reads and keeps, and for how long: the audit log's time is the deployment's `coworker.auditRetentionDays`. It says backups, logs, other copies, and messages and files it posts in Slack can keep it longer, and some last until an operator deletes them ([Copies](#copies) and the logs above have how long). It tells them to ask one of the coworker's admins (`coworker.admins`) for an export or a delete, says a delete doesn't reach those copies or the question ids ([Export and delete](#export-and-delete) lists what it doesn't cover), and links to this page. It names the main things it keeps, not all of them; this page has the full list. It goes once per person; if the DM fails, its next posted outcome for them sends it again. A later change of `coworker.auditRetentionDays` doesn't send it again, so if you raise it, tell the people who use the coworker. The Home tab shows the new time.

The app's Home tab in Slack shows the same notice to whoever opens it, at any time, with how to ask the coworker and their sign-ins to custom sources, or, for someone the coworker doesn't answer, why not. The coworker builds it from the deployment's settings, that person's own sign-ins, and their Slack profile and place on the person list, as for a question. It stores nothing about the visit.

## What it keeps

In its database:

| What               | About a person                                                                                                                      | How long                                                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| The people list    | Email, added by an admin with `/coworker people add`                                                                                | Until an admin removes them                                                                                                      |
| The tool audit log | When they called which tool, the arguments' names (never their values), the outcome                                                 | `coworker.auditRetentionDays`, 90 days by default                                                                                |
| Run records        | Their Slack user id, the tools a turn may call, and the channel and thread it was asked in                                          | Until the turn's token expires, and at most a day more                                                                           |
| Spend rows         | Their Slack user id, the channel, the routine if the turn was a routine's run, and what each turn cost                              | The user id and the routine are blanked after 13 months; the cost and channel stay, so totals still add up                       |
| The turn queue     | Slack ids of the asker, the channel, the thread and the message                                                                     | About a week from the question, once the turn has ended                                                                          |
| Channel switches   | Who turned the coworker on in a channel, who paused it everywhere, and who turned writes off                                        | While it is on in that channel, while it is paused, and while writes stay off                                                    |
| Privacy notices    | Their Slack user and workspace ids, and when the notice was claimed for them, just before the DM                                    | While the database exists, so the notice goes out once                                                                           |
| Source sign-ins    | For each custom source they connected, its tokens, encrypted with the grant key                                                     | Until they run `/coworker disconnect`, their people-list entry is removed, or Slack deactivates the account that connected it    |
| Held writes        | A write tool call they asked for, held for their approval: the tool, its arguments, their ids, the channel and thread               | `coworker.auditRetentionDays` after the approval would expire                                                                    |
| Forgotten writes   | For each held write of someone forgotten: when it was held, the tool, the chat platform and how it ended. No ids, arguments or card | As the held write would have been kept                                                                                           |
| Routines           | A prompt an admin set to run on a schedule, the admin's Slack user id as its creator, and its workspace and channel                 | Until an admin deletes it with `/coworker routine delete`, or forgets its creator; Slack deactivating its creator only pauses it |
| Routine webhooks   | A routine's webhook secret, encrypted with the grant key, and when a request was last accepted and last started a run               | Until an admin turns the webhook off with `/coworker routine webhook <number> off`, or the routine is deleted                    |
| Webhook requests   | The body of a request that started a routine, only for a routine an admin lets read them. It holds whatever the calling system sent | About a day, at most two, or until the routine is deleted                                                                        |

For [follow-ups](#follow-ups) it also keeps which channels have them on, and the ids of the messages it offered on, for about two days. Neither names a person.

A daily job deletes and blanks rows as they age.

Outside the database, the export queue holds the Slack user id of an admin who asked for a spend CSV, an export or a forget, and for an export or a forget the person's user id, until it runs, and at most an hour.

The admin page shows people's and public channels' Slack names beside their ids. It reads them from Slack when an admin opens a page and keeps them only in memory, never in the database. A private channel or group DM shows only its id.

Its logs in CloudWatch name Slack user and channel ids in some lines, never message text. They expire after `logRetentionDays` when it is set. Otherwise the functions' logs expire after a week on the `lean` profile and a month otherwise, and the database's after a week. A longer `logRetentionDays` keeps these ids longer, and `/coworker forget` doesn't delete them.

Under Docker Compose the logs name the same ids and don't expire by age. `compose.yaml` caps them at about 50 MB a service, and removing the containers with `docker compose down` deletes them ([Running it day to day](coworker-self-hosting.md#running-it-day-to-day)).

## Export and delete

An admin (`coworker.admins`) answers a person's request with two commands. Slack shows each reply only to the admin.

- **`/coworker export @person`** sends the admin, by DM, a JSON file of what the coworker keeps about that person:
  - their people-list entry;
  - their tool calls in the audit log;
  - the spend rows that name them;
  - the channels they turned the coworker on in, a pause they made, and writes they turned off, everywhere or for a source;
  - when their privacy notice was sent;
  - the custom sources they connected, and when each sign-in was last stored. Never the tokens;
  - the writes held for their approval, with the arguments the model gave and the channel and thread each was asked in;
  - the routines they created, with each one's prompt, schedule and channel.
- **`/coworker forget @person`** first says what it deletes. Run it again as `/coworker forget @person confirm` to go ahead. In one transaction it:
  - removes them from the people list, so the coworker stops answering them until an admin adds them again;
  - deletes their tool calls from the audit log;
  - blanks their user id, and any routine, on spend rows (the cost and channel stay in the totals);
  - deletes the record of their privacy notice;
  - deletes their sign-ins to custom sources. The sources aren't told, so the coworker may still be listed in each source's own settings, where the person can remove it;
  - deletes the writes held for their approval. Of each it keeps only when it was held, the tool, the chat platform and how it ended, with no ids, arguments or card, so the admin page's Writes tab still shows that it happened, as asked by a forgotten person. The daily prune deletes that when it would have deleted the write (NIC-1902);
  - deletes the routines they created, so those no longer run for anyone. To keep one, have another admin add it again first (NIC-1972).

  The admin gets a DM saying what changed. Afterwards, for a person Slack shows with a confirmed email, an export finds nothing left about them, except an entry under an earlier email and the calls under it (below), their words quoted in a write someone else asked for (below), and channel switches, a pause and writes turned off that they made as an admin, which record that admin action while it stands.

Both find a person's people-list entry by the confirmed email Slack shows for them now, and only for an account in the coworker's own workspace: another workspace's account may show the same email as someone on the list. Their tool calls are found by that entry's id, and by the person ids in their user id's run records, which the daily prune deletes once the turn's token has expired. So for someone whose Slack account no longer shows a confirmed email, neither command finds their entry, and they find the tool calls under it, or under an earlier entry, only through run records the daily prune hasn't deleted yet; an admin removes the entry with `/coworker people remove <email>`, and the audit log's retention deletes the calls left. Forget's summary says when it couldn't check the people list; for someone with no confirmed email, it also says it could find tool calls under their entry, or an earlier one, only through run records the prune hasn't deleted (NIC-1763). It also says when it found no entry under the email Slack shows now. Both name any other entry that the person's sign-ins to custom sources, held writes or run records name, such as one from before their email changed (NIC-2263). Forget leaves that entry, since a colleague may have the email now: an admin removes it with `/coworker people remove <email>`, and the audit log's retention deletes the calls left under it. Someone who had the email before used the same entry from another Slack account (NIC-2281). Both commands leave out that account's held writes and sign-ins to custom sources (NIC-2537), and its tool calls while a run record says whose they are, up to about a day, and name the account; removing the entry still deletes every sign-in under it; older tool calls can't be told apart, and count as the person's. If both accounts are one person's, run the command for each on the same day. For a user id Slack doesn't know at all (`users.info` answers `user_not_found`), an export sends nothing and says so, while a forget still deletes the rows kept under the user id, as for someone with no confirmed email, and says it couldn't check the people list. When nothing is kept under the id, it says nothing changed and asks the admin to check the id (NIC-1741). When `users.info` answers `user_not_visible`, which Slack documents for a user it won't show the app, as it may for a Slack Connect user whose organization disconnected, a forget also deletes the rows kept under the user id (NIC-1762) and says Slack won't show the coworker the user, not that it doesn't know the id (NIC-1805); when nothing is kept under the id, it says nothing changed, without asking the admin to check the id. An export then sends nothing and says Slack won't show the user (NIC-1805).

Each command is logged with the admin's and the person's user ids and the counts, never the data. A mention needs the app's `/coworker` command to escape mentions, as the current manifest does ([the Slack app](coworker-slack-app.md)); otherwise give the person's Slack user id.

Not covered:

- run records and turn jobs, which hold only Slack ids and expire within a day and a week;
- the export queue and the logs, which hold only Slack ids and expire within an hour and after the log retention (above); these commands add log lines with the person's user id;
- a turn of theirs that is running during a forget, which can still write its own rows;
- their words quoted in a write someone else asked for: a held write's arguments can quote anyone in the thread, and it is kept and found under the asker alone, until `coworker.auditRetentionDays` after its approval would expire;
- an export's notice that it read nothing, for a user Slack doesn't know or won't show the coworker, when the post fails: the coworker logs that and sends the admin nothing else (NIC-1841);
- backups, which keep deleted rows for up to about 8 days, and the copies a restore keeps (below);
- what Slack and the model provider keep.

A forget that fails while Slack is down, so that the admin can't be told, runs again for up to an hour on AWS and about 13 minutes under Docker Compose. When the person was added to the people list again after the admin asked, such a run deletes nothing and tells the admin (NIC-2620).

A forget that runs again, because the queue delivered it twice or an admin ran it again, doesn't find what an earlier run deleted. Its summary counts only what was left or written since, such as by a turn of theirs that was running (above), so it often counts nothing. That doesn't mean the earlier run did nothing. For a user id Slack doesn't know, such a run says nothing changed and asks the admin to check the id, or that an earlier forget already deleted them.

## Copies

- **Backups.** The database is backed up daily, and can be restored to any time in about the last 7 days. To restore the start of that window, AWS also keeps the daily backup taken just before the window starts. So a row deleted or blanked today can stay in a backup for up to about 8 days. A restore brings back what the backup held, so [Restoring the coworker's database](coworker-restore.md#after-the-restore) says to run again each forget made since the backup's time, and to pick no time older than the coworker's logs reach ([Pick a snapshot](coworker-restore.md#3-pick-a-snapshot)). A later rebuild from the snapshot a restore keeps (below) goes back to that restore's time, past these 8 days.
- **After a restore.** A restore keeps the old database's final snapshot and its secret until an operator deletes them, and these don't expire. It also keeps the snapshot it restored from, which the operator must keep until a newer restore, or, after `lgtmoose destroy`, until `restoreFromSnapshot` and `replaceRestoredDatabase` are removed from the config, so forgotten people's rows in it stay until then; then delete it, unless it is a final snapshot, which is kept until `coworker.auditRetentionDays` have passed since its deploy, or since the `lgtmoose destroy` that made it ([Old copies](coworker-restore.md#after-the-restore)). A failed restore can also leave a database and its secret behind ([Restoring the coworker's database](coworker-restore.md#4-let-cloudformation-delete-the-current-database) says how to find and delete them; [After the restore](coworker-restore.md#after-the-restore) lists the rest).
- **Removing the coworker.** `lgtmoose destroy` deletes the coworker's stack with the others. It keeps a final snapshot of the coworker's database and the secret that unlocks it until you delete them; `lgtmoose destroy --purge` doesn't keep them, unless the coworker's stack can't be updated; destroy then says where to check. Either way, the chat secret (the Slack and API credentials) and the grant key are deleted: after another deploy, fill in the new chat secret and update the Slack app, whose URLs change ([Slack app setup](coworker-slack-app.md)). A restore's copies stay: [After the restore](coworker-restore.md#after-the-restore) lists them, and [step 4](coworker-restore.md#4-let-cloudformation-delete-the-current-database) a failed restore's leftovers. Delete them yourself. While `coworker.restoreFromSnapshot` is set, destroy says the next deploy with the coworker on, whether it is on now or turned on later, doesn't start it empty. That deploy rebuilds the database from the snapshot, back to the time the snapshot's data is from: rows written after that time aren't in it, and the rows of people forgotten since then are back, as are people removed from the people list since then. It pauses the coworker until an admin runs `/coworker resume`. The coworker's function logs are deleted whenever its stack is, so the log lines needed to redo the changes made since that time, such as forgets and people list changes, are gone unless someone saved them. Unless you mean to restore, remove `restoreFromSnapshot` and `replaceRestoredDatabase` before that deploy for an empty database. To restore, read [After the restore](coworker-restore.md#after-the-restore) for what the rebuild changes before anyone runs `/coworker resume`, and keep the snapshot while the key names it. Destroy refuses to start while a coworker stack is left from before you set `coworker.enabled: false`: turn the coworker back on, with the settings it needs such as `coworker.model`, so destroy deletes that stack as above, then turn it off again. If you delete that stack yourself instead, as destroy's message and [Deleting a leftover coworker stack by hand](upgrading.md#deleting-a-leftover-coworker-stack-by-hand) describe, its function logs go too, as with destroy, while its database's Postgres logs in CloudWatch, which RDS writes to a log group the stack doesn't own, stay until their retention (above) runs out (NIC-1852); and it keeps a final snapshot of its database, if it has one, and the secret that unlocks it until you delete them. Either way, a stack an interrupted `--purge` left set to delete its data keeps neither.
- **In Slack.** These stay in Slack under your workspace's retention settings, after the coworker's own copy is gone:
  - the coworker's replies;
  - the spend CSV files it sends admins;
  - the JSON files `/coworker export` sends admins, which a forget doesn't remove;
  - the weekly spend summary in `coworker.alertChannel`, which names the top people by cost;
  - the notes there that name the admin who paused or resumed it.
