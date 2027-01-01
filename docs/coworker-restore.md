# Restoring the coworker's database

Restore the LGTMoose coworker's database from a backup: pick a snapshot, set `coworker.restoreFromSnapshot`, deploy, then redo the forgets the snapshot predates.

The database holds the people list, the turn queue, the tool gateway's runs and audit log, spend, channel settings and who has had the privacy notice. [What the coworker keeps](coworker-privacy.md) lists it all. RDS backs it up daily and keeps each backup 7 days, so you can restore to any time in about the last 7 days, and no further back than the coworker's logs reach (step 3).

A restore builds a new database from a snapshot. The stack then moves every function to it and deletes the current database, keeping a final snapshot of it. Nothing is copied into the current database.

This page is for AWS. Under Docker Compose, see [Restoring a backup](coworker-self-hosting.md#restoring-a-backup).

## 1. Pause the coworker

In Slack, an admin runs `/coworker pause`, or uses the admin page's pause switch. No new turn starts until an admin runs `/coworker resume`. Wait as long as the turn worker's timeout, the larger of `coworker.caps.maxSeconds` and 120 seconds, plus the stack's one-minute margin (`WORKER_TIMEOUT_MARGIN_SECONDS`), so no turn or approved write is still running.

The pause is a row in the database, so the restored database has the snapshot's pause, usually none. The deploy pauses the restored database itself, once migrated and before any function moves to it: the admin page shows it paused by `restore:` and the snapshot's identifier or ARN, as `restoreFromSnapshot` names it, or by whoever paused the snapshot, which the deploy keeps. When the deploy pauses it, rather than keeping a pause the snapshot held, it posts a line to `coworker.alertChannel`, if you set one, naming the snapshot and `/coworker resume`. A post that fails is only logged, and the deploy goes on. Keep the current database paused, as step 1 left it, through the deploy and step 6, so neither answers during the deploy.

Then save every one of these log lines the logs still hold, from the coworker stack's log groups in CloudWatch, before you pick the time to restore to, and ask the admins not to forget anyone, change the people list, change a channel's settings, change a routine or turn writes off or on until step 6:

- `coworker: an admin forgot a person` and `coworker: forgetting a person for an admin`, in the export function's log (`ExportLogs`);
- `coworker: an admin turned the coworker on in a channel`, `... off in a channel`, `coworker: an admin turned follow-ups on in a channel`, `... off in a channel` and `coworker: an admin ran /coworker allow in a channel`, in the chat endpoint's log (`ChatEndpointLogs`);
- `coworker: an admin turned writes off` and `... writes on`, with the source they name (`all` for every write), in the chat endpoint's log (NIC-1900);
- `coworker: an admin added a person to the people list` and `... removed a person from the people list`, with the person's Slack user id, in the chat endpoint's log (NIC-2056);
- `coworker: an admin added a routine`, `... deleted a routine`, `... made a routine's webhook` and `... turned a routine's webhook off`, with the routine's number, in the chat endpoint's log;
- `coworker: a person disconnected a source`, with their Slack user id and the source, in the chat endpoint's log (NIC-2159).

The coworker's function logs keep `logRetentionDays` when it is set, else a week on the lean profile and a month otherwise, so save them now. A change older than the logs can't be found again. An automatic pause, which the coworker sets when a channel it answers in is made public, writes no line at all; step 6 deals with it.

A person removed by email has `an email` in place of the user id in their line: ask the admin it names which one. An admin also runs `/coworker people list` now and keeps the reply, to check the restored list against.

An admin also runs `/coworker spend` now and keeps the month's spend: the deploy deletes the database that holds it.

## 2. Find the database

On top of what `lgtmoose deploy` needs, the AWS profile and region need `cloudformation:ListStackResources`, `cloudformation:GetTemplate`, `cloudformation:DescribeStackEvents`, `cloudformation:DescribeStacks`, `cloudformation:ContinueUpdateRollback`, `cloudwatch:DescribeAlarmHistory`, `logs:DescribeLogGroups`, `logs:FilterLogEvents`, `rds:DescribeDBInstances`, `rds:DescribeDBSnapshots`, `rds:ModifyDBInstance`, `rds:CreateDBSnapshot`, `rds:CopyDBSnapshot`, `rds:RestoreDBInstanceToPointInTime`, `rds:DeleteDBInstance`, `rds:DeleteDBSnapshot`, `rds:DeleteDBSubnetGroup` and `kms:CreateGrant` and `kms:DescribeKey` on the database's key, `secretsmanager:ListSecrets`, `secretsmanager:DeleteSecret`.

```bash
aws cloudformation list-stack-resources --stack-name Lgtmoose-Coworker --query 'StackResourceSummaries[?ResourceType==`"AWS::RDS::DBInstance"` && !starts_with(ResourceStatus, `"DELETE_"`)].PhysicalResourceId' --output text
```

That prints the instance's identifier. Later steps call it `<instance>`. Also note every database in the region now, so step 4 can tell a new one apart: `aws rds describe-db-instances --query "DBInstances[].DBInstanceIdentifier" --output text`. Its subnet group, which later steps call `<subnet group>`:

```bash
aws rds describe-db-instances --db-instance-identifier <instance> --query "DBInstances[0].DBSubnetGroup.DBSubnetGroupName" --output text
```

## 3. Pick a snapshot

Each daily backup is a snapshot named `rds:<instance>-<date>`:

```bash
aws rds describe-db-snapshots --db-instance-identifier <instance> --snapshot-type automated --query "DBSnapshots[].[DBSnapshotIdentifier,SnapshotCreateTime,AllocatedStorage]" --output table
```

The time the data is from is the restore time, which step 6 and After the restore count from. Write it down: a daily backup's `SnapshotCreateTime` as the list above shows it, or the `--restore-time` you give below. A copy, or a snapshot you make, has its own later creation time; don't count from that. Pick a time no older than the logs reach back: now less the coworker's function log retention (`logRetentionDays`, else a week on the lean profile and a month otherwise), whether or not step 1 found any lines. Before that, the logs no longer say who was forgotten, so an older snapshot can bring back a forgotten person's rows with no line to forget them again. If that retention went up in that time, as with a larger `logRetentionDays`, lines that expired before the change don't come back: the logs reach back to the later of now less the current retention and the change less the retention before it.

The deploy deletes the current database and, with it, these daily backups. Copy the one you pick to a snapshot of your own, and restore from the copy. Name it, as any snapshot you make here, with the restore time's date and time in letters, digits and hyphens only, such as `coworker-restore-2026-12-12-0930`, and pick a name no snapshot has. Never delete an older one to reuse its name, because it can be the one `restoreFromSnapshot` names:

```bash
aws rds copy-db-snapshot --source-db-snapshot-identifier rds:<instance>-<date> --target-db-snapshot-identifier coworker-restore-<date>-<time>
aws rds wait db-snapshot-available --db-snapshot-identifier coworker-restore-<date>-<time>
```

The wait gives up after about 30 minutes; if it does, run it again until it returns. Don't go on while the copy's `Status` isn't `available`.

The new database takes its storage size from the snapshot you restore, and grows on its own up to `coworker.databaseMaxStorageGiB`, 50 GiB unless you set it. RDS needs that maximum at least 10% above the snapshot's size, or the deploy fails and rolls back, and the current database stays. Read the snapshot's size, in GiB:

```bash
aws rds describe-db-snapshots --db-snapshot-identifier coworker-restore-<date>-<time> --query "DBSnapshots[0].AllocatedStorage"
```

If it is more than 45, set `coworker.databaseMaxStorageGiB` to at least that size times 1.1, rounded up, in the same deploy as the restore.

To restore a time between two backups, make a snapshot at that time:

1. Restore the time to a new instance in the database's subnets, which have no route to the internet:

   ```bash
   aws rds restore-db-instance-to-point-in-time --source-db-instance-identifier <instance> --target-db-instance-identifier coworker-restore-source --restore-time <UTC time, such as 2026-12-12T09:30:00Z> --db-subnet-group-name <subnet group> --no-publicly-accessible
   ```

2. When it's available, snapshot it. It can start its first backup soon after; if the snapshot is refused because the instance isn't available, wait and run it again. Each `aws rds wait` command in this step gives up after about 30 minutes; if one does, run it again until it returns:

   ```bash
   aws rds wait db-instance-available --db-instance-identifier coworker-restore-source
   aws rds create-db-snapshot --db-instance-identifier coworker-restore-source --db-snapshot-identifier coworker-restore-<date>-<time>
   ```

3. When the snapshot is available, delete the instance:

   ```bash
   aws rds wait db-snapshot-available --db-snapshot-identifier coworker-restore-<date>-<time>
   aws rds delete-db-instance --db-instance-identifier coworker-restore-source --skip-final-snapshot
   aws rds wait db-instance-deleted --db-instance-identifier coworker-restore-source
   ```

   Wait until it's gone before step 5: while it uses the database's subnet group, the deploy can't delete that group, and leaves it outside the stack.

A snapshot you copy or make never expires. Keep it while `restoreFromSnapshot` names it: see Old copies in [After the restore](#after-the-restore).

## 4. Let CloudFormation delete the current database

The database has deletion protection. Turn it off, or CloudFormation can't delete it and leaves it running outside the stack:

```bash
aws rds modify-db-instance --db-instance-identifier <instance> --no-deletion-protection --apply-immediately
```

The new database has deletion protection from the start. A deploy that fails, or whose approval prompt you decline, may or may not have restored. Check as below before you change anything. Stopping `lgtmoose deploy` once it runs doesn't stop CloudFormation's update, so check as below.

When `lgtmoose deploy` reports an error, you stopped it, or you declined a prompt, first wait until the coworker stack's status doesn't end in `_IN_PROGRESS` (`aws cloudformation describe-stacks --stack-name Lgtmoose-Coworker --query "Stacks[0].StackStatus" --output text`). If it's `UPDATE_ROLLBACK_FAILED`, the rollback stopped and the stack can hold both databases: keep the coworker paused, and have an admin run `/coworker pause` again in case the functions are on a database that isn't, run `aws cloudformation continue-update-rollback --stack-name Lgtmoose-Coworker`, and wait again. If it stops on the migrations again (the `AWS::CloudFormation::CustomResource` whose logical id starts with `Migrations`), run it once more with `--resources-to-skip <its logical id>`. Then check which database it holds: run step 2's `list-stack-resources` command again. The deploy can fail on another stack, before the coworker stack is touched, or after its update finished. A rollback onto a database restored earlier leaves its pause as it is: each restore's pause is recorded in its database, and the rollback doesn't pause it again. A database restored before the coworker kept that record can still be paused as `restore:` and that restore's snapshot; once the checks below are done, an admin runs `/coworker resume` if it is the database you keep.

- **Both `<instance>` and another.** The rollback is still stuck. Keep the coworker paused (an admin runs `/coworker pause` again), change nothing, and run `continue-update-rollback` again as above; if it keeps failing, get help before you delete anything.
- **One instance, not `<instance>`.** The restore went through: go on to step 6. Never delete that database, or the secret its tag names.
- **`<instance>` alone.** Nothing was restored. Turn its deletion protection back on (`aws rds modify-db-instance --db-instance-identifier <instance> --deletion-protection --apply-immediately`), and put `restoreFromSnapshot` back as it was before this restore before any other deploy: take it out if no restore ever went through, else set it to the last restore's text. Remove `replaceRestoredDatabase` too, unless you try again now: left set, it lets a later deploy replace the restored database unasked. Left as it is, the next deploy restores while nobody watches; taken out after an earlier restore, the next deploy is refused (NIC-1730), or, with `replaceRestoredDatabase` left set, replaces the database with an empty one. If you aren't trying again, an admin runs `/coworker resume`. After a rollback, the new database can be left behind, outside the stack, because of its deletion protection. It holds the snapshot's rows. List the databases:

  ```bash
  aws rds describe-db-instances --query "DBInstances[].DBInstanceIdentifier" --output text
  ```

  One other than `<instance>` whose name contains `restoreddatabase`, and that isn't in the list you noted in step 2, is the leftover; it is never the instance `list-stack-resources` prints now. Its `lgtmoose:credentials-secret` tag names its secret; no other database uses it:

  ```bash
  aws rds describe-db-instances --db-instance-identifier <leftover> --query "DBInstances[0].TagList[?Key=='lgtmoose:credentials-secret'].Value" --output text
  ```

  Note its subnet group (`DBSubnetGroup.DBSubnetGroupName` in the same output), which the rollback couldn't delete either. Turn off the leftover's deletion protection as above, delete it with `aws rds delete-db-instance --db-instance-identifier <leftover> --final-db-snapshot-identifier coworker-leftover-<date>-<time>`, naming the snapshot with today's date and time. The functions may have used it before the rollback and written audit rows there, so keep that snapshot and its secret as the old database's final snapshot is kept in [After the restore](#after-the-restore). When `aws rds wait db-instance-deleted --db-instance-identifier <leftover>` returns, delete the subnet group with `aws rds delete-db-subnet-group --db-subnet-group-name <its subnet group>`.

  A deploy the restore guard refused (its reason says the database was restored from a snapshot, NIC-1730) built nothing, not even a secret: put the config back as the reason says. Any other deploy that fails before the new database exists, for example on a mistyped snapshot name, leaves only its secret: one of the coworker stack's secrets whose name contains `RestoredDatabase`, created during the failed deploy. List them with their creation times, and delete only that one. Never delete an older one: it can be the running database's secret, which every function reads (the `lgtmoose:credentials-secret` tag on the database `list-stack-resources` prints names it), or an earlier restore's, which its final snapshot needs:

  ```bash
  aws secretsmanager list-secrets --filters Key=tag-key,Values=lgtmoose:stack Key=tag-value,Values=Lgtmoose-Coworker --query "SecretList[?contains(Name, 'RestoredDatabase')].[Name,CreatedDate]" --output table
  ```

## 5. Deploy with the snapshot

Set the snapshot's identifier, or its ARN, in `lgtmoose.config.ts`:

```ts
coworker: {
  // ...
  restoreFromSnapshot: "coworker-restore-<date>-<time>",
},
```

The deploy doesn't ask before it replaces a database the stack built empty, on its first deploy or after a start-over (`replaceRestoredDatabase` with no `restoreFromSnapshot`): only a restored database is guarded (NIC-1776). So restoring to undo a start-over replaces the database the coworker has used since, as a first restore does, and the rows written to it since are kept only in its final snapshot. Follow every step from step 1 for it, as for any restore.

If an earlier restore went through, `restoreFromSnapshot` already names its snapshot, and the deploy refuses to replace the database it restored unless you confirm it (NIC-1730). Set `replaceRestoredDatabase` to the text `restoreFromSnapshot` held, exactly as written:

```ts
coworker: {
  // ...
  restoreFromSnapshot: "coworker-restore-<date>-<time>",
  replaceRestoredDatabase: "<the text restoreFromSnapshot held>",
},
```

Run `lgtmoose deploy`. CloudFormation then:

1. creates a new database from the snapshot, with a new password in a new secret;
2. runs the coworker's migrations on it, which add any tables newer than the snapshot, and pauses it until an admin runs `/coworker resume`, keeping a pause the snapshot held. While the deploy's own pause holds, the weekly spend summary isn't posted, since the spend stops at the snapshot; a person's pause the snapshot held doesn't stop it, so the next Monday's summary can show the snapshot's spend. A skipped run isn't repeated: if the summary that runs at 09:00 UTC on a month's first Monday (in UTC) finds the deploy's pause, the month before's final figures aren't posted (or, with no alert channel set, logged), and no later scheduled run gives them;
3. moves every function to the new database's secret and address;
4. deletes the old database, keeping a final snapshot of it.

If the deploy reports an error, you stop it, or you decline a prompt, follow the checks in step 4 before you change anything.

Once a restore went through, keep `restoreFromSnapshot` set, exactly as written, and keep the snapshot it names: the stack names the database after the text, so the same snapshot written as an ARN or in another case restores again. Keeping it isn't a backup: a later change that has to replace the database rebuilds it from that snapshot, back to the restore time's rows, losing everything since, and fails if the snapshot is gone. So `lgtmoose deploy` refuses such a change before it deploys anything (NIC-1772): while the coworker's stack holds a restored database, it has the CDK prepare a change set for that stack, and refuses if the change set replaces that database, or says it may (CloudFormation's `Conditional`), then deletes the change set either way. To make such a change, restore from a fresh snapshot in the same deploy: follow this page from step 1, restoring to now, with `replaceRestoredDatabase` set to the text `restoreFromSnapshot` holds. The new snapshot renames the database, so the deploy removes the old one rather than replacing it, and the restore guard below asks for that. The check doesn't cover a deploy that doesn't go through `lgtmoose deploy`, such as `cdk deploy` run by hand, a rollback, or a deploy from a checkout older than the check. While the config being deployed names a snapshot, a deploy can also pause the coworker as `restore:` and that snapshot, as a restore does: its migrations step pauses when it is created, as on the first deploy after the coworker's stack was deleted (by `lgtmoose destroy` or by hand), or when the database endpoint it is given differs from the one it had, as when a change replaces the database. A deleted stack or a replaced database is rebuilt from that snapshot, back to the restore time's rows; other pauses, such as a rollback's below, leave the rows as they are. A rollback deploys the earlier config again, so when that config named a snapshot and the failed deploy had already given the migrations step a new endpoint, it reaches the earlier database too. That database records the snapshot it was paused for, so the rollback leaves it as it is (NIC-1803); only one restored before the coworker kept that record is paused again. The record is by the snapshot's name, so never delete the snapshot and take a new one under the same name: a database rebuilt from that new snapshot holds the record and isn't paused. A pause the database already has stays as it is. When the deploy pauses, it posts a line to `coworker.alertChannel`, if you set one, and the coworker stays paused until an admin runs `/coworker resume`. Each of these pauses skips the weekly spend summary as step 2 says: one that holds at 09:00 UTC on a month's first Monday loses the month before's final figures too. If you turned off deletion protection to restore again but deploy the same text, nothing is restored: turn the current database's protection back on. Changing it to another snapshot, or writing it another way, restores again, and removing it replaces the database with an empty one, even with deletion protection on. After a restore the deploy refuses either, before it builds a new database, unless `replaceRestoredDatabase` names the text `restoreFromSnapshot` held (NIC-1730). The check reads which database the stack holds, so it also covers the first deploy of a coworker version that has it, and a rollback goes back to the database the stack still holds. It doesn't cover a deploy of an older coworker version without it, which removes the check before that deploy replaces anything. Set `replaceRestoredDatabase` only to restore again, as in step 5, or to start over empty, never to undo an edit you didn't mean, and remove it once that deploy has gone through. To restore again, turn off deletion protection first, as in step 4.

## 6. Check and resume

1. Check that the coworker is paused, by anyone: the admin page says so. If it isn't, an admin runs `/coworker pause` before anything else.
2. Check that the old database is gone: `aws rds describe-db-instances --db-instance-identifier <instance>` should say it isn't found. If its `DBInstanceStatus` is `deleting`, wait with `aws rds wait db-instance-deleted --db-instance-identifier <instance>`. If it still runs, run step 2's `list-stack-resources` command again. If it still prints `<instance>`, the deploy didn't finish: don't delete it, and see step 4. If it prints another instance, `<instance>`'s deletion protection was on, and the deploy left it outside the stack: turn the protection off as in step 4, delete it with `aws rds delete-db-instance --db-instance-identifier <instance> --final-db-snapshot-identifier coworker-old-<date>-<time>`, and treat that snapshot as its final snapshot below. In that case, once it's gone, also delete the subnet group it used, which the deploy couldn't: `aws rds delete-db-subnet-group --db-subnet-group-name <subnet group>`.
3. The admin runs `/coworker spend`. The month's spend should match the restore time, plus any turns answered if the coworker was resumed before this step.
4. While paused, the admin runs again each forget made since the restore time first, then each channel setting change, then each `/coworker writes off` or `on` with its source (`/coworker writes` then shows what is off), and then the people list changes saved in step 1 are made again, the same way, leaving out an added line when a later forget line names the same person (see [After the restore](#after-the-restore)). A forget finds the person's entry in the people list, so replay it before removing that entry; an entry a forget removed needs no other change when the replay's summary says it removed them from the people list. Whatever else the summary says, if the saved line has `personRemoved: true`, ask whoever made the first forget which entry it removed, and remove it again.
5. Before resuming, the admin runs `/coworker routine list` in each workspace, decides which routines to delete, and gives each one listed with its webhook on a new secret, or turns that webhook off (see Routines in [After the restore](#after-the-restore)). Then have every disconnect since the restore time made again (see Sign-ins there). Once that is done, the admin runs `/coworker resume` and ask the coworker one question. An answer means the worker reads the new database.
6. Check all of the coworker's alarms since the deploy started. Their names contain `TurnWorkerErrorAlarm`, `ChatEndpointErrorAlarm`, `ExportErrorAlarm`, `PruneErrorAlarm`, `SummaryErrorAlarm`, `RoutineErrorAlarm`, `ChatApiServerErrorAlarm`, `TurnDeadLetterAlarm`, `ReplyTimeAlarm`, `TurnQueueWaitAlarm`, `TurnBacklogAlarm`, `TurnLengthAlarm`, `FailedTurnsAlarm`, `SpendNearCapAlarm` and `DatabaseStorageAlarm`. An error alarm clears itself after five minutes with no errors, so read their history, not only their state now: `aws cloudwatch describe-alarm-history --history-item-type StateUpdate --start-date <the deploy's start, in UTC, like 2026-12-12T09:30:00Z> --query "AlarmHistoryItems[?starts_with(AlarmName, 'Lgtmoose-Coworker')].[Timestamp,AlarmName,HistorySummary]" --output table`. On a restore, CloudFormation changes each function's role to read only the new database's secret before it moves the function to it. In between, a copy still on the old settings is refused the old secret when it reads it. The chat endpoint then answers Slack, or the admin page, with an error, which can raise the chat API's server-error alarm. The turn worker logs that it couldn't load its settings and hands its message back to the queue, raising no alarm. An export, prune, summary or routine run that starts in between fails, which raises its error alarm. At the end of the deploy, a copy still on the old settings can also fail to reach the old database while CloudFormation deletes it. So these alarms can fire while the deploy runs. Turns back from the snapshot are answered late, so `ReplyTimeAlarm` and `TurnQueueWaitAlarm` can also fire for a short time after the resume. A function that keeps failing after the deploy finished is a real problem, and so is a raised dead-letter alarm: check each function's log for failures after the deploy's end. The dead-letter alarm stays on until its queue is emptied: [Check and resume](coworker-revoke.md#5-check-and-resume) in the guide for changing credentials shows how. Whatever a turn or a command wrote to the old database during the deploy isn't in the new one; only the old database's final snapshot keeps it (see Old copies in [After the restore](#after-the-restore)). An export or prune run refused during the deploy is retried, though, and can go through on the new database: the export queue hands back a request whose run threw for up to an hour, and Lambda retries a prune run that throws. A retried weekly summary skips while the restore's pause holds. Slack retries an event that got a 500 too, but the retry reaches the paused coworker, which only says it's paused: people ask again after the resume.

## After the restore

- **Forgets.** The snapshot holds everything deleted after the restore time. Rows `/coworker forget` deleted after that time are back, and so are rows the daily prune deleted, until its next run. Run each forget made since the restore time again, in step 6, from the lines saved in step 1 and any the logs gained since. Each forget logs `forgetting a person for an admin` before it deletes anything, and `an admin forgot a person` once it's done. One with only the first line may have deleted the rows all the same, so run it again too. A saved line whose `lookup` is `no-email`, `unknown` or `not-visible` came from a forget that didn't check the people list (lines saved before `not-visible` existed show `unknown` for a user Slack won't show), and lines saved before that field have none. If the reply says it couldn't check the people list, for example because Slack doesn't return the user at all, the replay removed the rows kept under the user id but not the people-list entry or older tool calls under it, which the audit log's retention deletes. That reply can also say nothing changed: check the id against the saved line. Either way, if the saved line has `personRemoved: true`, ask whoever made the first forget which entry it removed, and remove it again.
- **People.** The people list is as it was at the restore time: people removed since can use the coworker again, and people added since can't. Make each change saved in step 1 again with `/coworker people add` or `remove`, in step 6, then check `/coworker people list` against the one kept in step 1.
- **Settings.** Channel settings, such as which channels the coworker answers in, their pauses and their follow-ups, and which writes are turned off, are as they were at the restore time. Make each change since then again, in step 6, from the lines saved in step 1 and any the logs gained since. A channel the snapshot recorded as private pauses on its next question once it's public. One the snapshot has no record of, such as a channel turned on after it, doesn't: replaying `/coworker on` there forgets it was private. Ask who made channels public since the restore time. In each one the coworker answers in, run `/coworker off`, and turn it back on (`/coworker on`, then `/coworker allow`) only once an admin decides it may answer there.
- **Routines.** Routines are as they were at the restore time, and none runs until `/coworker resume`. One deleted since then is back and runs again after the resume, and one added since then is gone. The lines saved in step 1 say which, by number, but not what a missing one asked. An admin who knows the routines reads the list before resuming, deletes any that shouldn't run (`/coworker routine delete`), and has any that are missing added again. Webhooks go back too: one turned off since then, or given a new secret, works with its old secret again. So before resuming, an admin runs `/coworker routine webhook <number>` for each routine the restored list shows with its webhook on (with `body` after the number, for one that should [read its requests](coworker-routine-webhooks.md#let-the-run-read-the-body)), and gives the new secret to whatever calls it, or adds `off` to turn it off. A routine added again needs a new webhook, under its new number. Each routine's spend this month, which its own cap checks, goes back to the restore time as well.
- **Sign-ins.** A sign-in to a custom source that someone disconnected since the restore time is back, and still works unless the source revoked it. The coworker would read that source as them again, in their own questions and in routines they created. So before the resume, ask each person in the lines saved in step 1, and in any the logs gained since, to run `/coworker disconnect <source>` again, which works while the coworker is paused. For someone who can't or doesn't, an admin runs `/coworker people remove` and then, if they still use the coworker, `/coworker people add`: that deletes all their sign-ins, so they connect the others again. Use it as a last resort: a later `/coworker forget` can then miss their older tool calls, which stay in the audit log until `coworker.auditRetentionDays` have passed. The lines don't show a disconnect made before the coworker wrote them, nor the sign-ins the coworker deleted because Slack deactivated an account: `/coworker forget` deletes those with the rest of what it keeps about that person.
- **Turns.** Turns queued after the restore time aren't in the new database. Slack has their messages; ask the people to ask again. Turns that were waiting or running at the restore time are back, though most were answered after it: the coworker answers them again, late, and records their spend again, or posts its paused notice in their threads while paused.
- **Notices and alerts.** People who got the privacy notice after the restore time get it again with their next answer, and spend alerts sent since then can be sent again.
- **Spend.** Spend recorded after the restore time is gone, so the month's spend that `coworker.monthlyCapUsd` checks is too low. The amount lost is the spend saved in step 1 less the snapshot's spend for the month. Step 6 shows the snapshot's spend, plus any turns answered before it if the coworker was resumed early, so the spend saved in step 1 less what step 6 shows is the least it can be, and exact if the coworker stayed paused. If the snapshot is from an earlier month, the amount lost is everything spent this month before the restore. Lower the cap by the amount lost for the rest of the month, and raise it back with a deploy when the next month starts. The config refuses a cap below `coworker.caps.maxCostUsd`, so lower that too if the cap would fall under it. If the amount lost reaches the cap, keep the coworker paused until the month ends. The weekly spend summary reads the same restored spend. Once an admin resumes, the final figures it gives on a month's first Monday for the month before leave out any of that month's spend the restore lost, though they are called final: add the amount lost for that month when you read them. Final figures posted before the restore came from the old database and are right.
- **Old copies.** These stay until you delete them:
  - the old database's final snapshot: of the snapshots this lists, the one created during the deploy, which isn't the one `restoreFromSnapshot` names:

    ```bash
    aws rds describe-db-snapshots --db-instance-identifier <instance> --snapshot-type manual --query "DBSnapshots[].[DBSnapshotIdentifier,SnapshotCreateTime]" --output table
    ```

  - the old database's secret, which the final snapshot's `lgtmoose:credentials-secret` tag names: `aws rds describe-db-snapshots --db-snapshot-identifier <final snapshot> --query "DBSnapshots[0].TagList[?Key=='lgtmoose:credentials-secret'].Value" --output text`;
  - the snapshot you copied or made in step 3, named `coworker-restore-<date>-<time>`, which `aws rds describe-db-snapshots --db-snapshot-identifier coworker-restore-<date>-<time>` shows.

  Each holds the rows as they were, so forgets don't reach them. The old database's final snapshot is also the only copy of what was written between the restore time and the deploy, such as the tool gateway's runs and audit log, which `coworker.auditRetentionDays` would otherwise keep. Keep it, and its secret, until `coworker.auditRetentionDays` have passed since the deploy, and delete them then; delete them sooner only if a forget requires it. Keep the snapshot `restoreFromSnapshot` names, as step 5 says. To delete it, first restore from a newer snapshot, or, after `lgtmoose destroy`, follow the next paragraph. After `lgtmoose destroy`, once you remove `restoreFromSnapshot` and `replaceRestoredDatabase` from the config, a snapshot you copied or made in step 3 is no longer needed: delete it, because it still holds forgotten people's rows. A final snapshot the key named is kept as final snapshots are, below; for one `lgtmoose destroy` made, count `coworker.auditRetentionDays` from that destroy.

  After a second restore, the snapshot the first restore named is no longer needed: delete it, unless `restoreFromSnapshot` names it now, by identifier or ARN. After `lgtmoose destroy` without `--purge`, you needn't restore first to delete the snapshot `restoreFromSnapshot` named when you ran destroy. Before the coworker is deployed again, delete it once both hold, unless it is a final snapshot, which is kept as below: no config you deploy from names it, and the snapshot the key names instead, if any (such as the final snapshot destroy kept), is `available` (`aws rds describe-db-snapshots --db-snapshot-identifier <snapshot> --query "DBSnapshots[0].Status" --output text`). After `--purge` there is no final snapshot, so the old one may be the last copy of the data. Never delete the snapshot the key names, even when it is a final snapshot whose time has passed. Keep each final snapshot, and the secret its `lgtmoose:credentials-secret` tag names, until `coworker.auditRetentionDays` have passed since the deploy or the `lgtmoose destroy` that made it, whichever restore it came from. `aws rds describe-db-snapshots --snapshot-type manual --query "DBSnapshots[].[DBSnapshotIdentifier,DBInstanceIdentifier,SnapshotCreateTime]" --output table` lists every snapshot to choose from.

## Practise a restore

Run steps 1 to 6 once on a stack you can disrupt, from the latest daily backup. Each restore replaces the database, so every function moves to a new secret and address. A practice run is how you learn how long that takes, and shows that the migrations can sign in to the restored database with its new password.
