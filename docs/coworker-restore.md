# Restoring the coworker's database

Restore the LGTMoose coworker's database from a backup: pick a snapshot, set `coworker.restoreFromSnapshot`, deploy, then redo the forgets the snapshot predates.

The database holds the turn queue, the tool gateway's runs and audit log, spend, channel settings and who has had the privacy notice. [What the coworker keeps](coworker-privacy.md) lists it all. RDS backs it up daily and keeps each backup 7 days, so you can restore to any time in about the last 7 days.

A restore builds a new database from a snapshot. The stack then moves every function to it and deletes the current database, keeping a final snapshot of it. Nothing is copied into the current database.

## 1. Pause the coworker

In Slack, an admin runs `/coworker pause`, or uses the admin page's pause switch. No new turn starts until an admin runs `/coworker resume`. Wait `coworker.caps.maxSeconds` plus a minute, so no turn is still running.

The pause is a row in the database, so the restored database has the snapshot's pause, usually none. Step 6 pauses again.

## 2. Find the database

The deploy's AWS profile and region need `cloudformation:ListStackResources`, `rds:DescribeDBInstances`, `rds:DescribeDBSnapshots`, `rds:ModifyDBInstance`, `rds:CreateDBSnapshot`, `rds:CopyDBSnapshot`, `rds:RestoreDBInstanceToPointInTime` and `rds:DeleteDBInstance`.

```bash
aws cloudformation list-stack-resources --stack-name Lgtmoose-Coworker --query "StackResourceSummaries[?ResourceType=='AWS::RDS::DBInstance'].PhysicalResourceId" --output text
```

That prints the instance's identifier. Later steps call it `<instance>`. Its subnet group, which later steps call `<subnet group>`:

```bash
aws rds describe-db-instances --db-instance-identifier <instance> --query "DBInstances[0].DBSubnetGroup.DBSubnetGroupName" --output text
```

## 3. Pick a snapshot

Each daily backup is a snapshot named `rds:<instance>-<date>`:

```bash
aws rds describe-db-snapshots --db-instance-identifier <instance> --snapshot-type automated --query "DBSnapshots[].[DBSnapshotIdentifier,SnapshotCreateTime,AllocatedStorage]" --output table
```

The deploy deletes the current database and, with it, these daily backups. Copy the one you pick to a snapshot of your own, and restore from the copy:

```bash
aws rds copy-db-snapshot --source-db-snapshot-identifier rds:<instance>-<date> --target-db-snapshot-identifier coworker-restore-<date>
```

The stack builds the new database with 20 GiB of storage. A snapshot whose `AllocatedStorage` is larger can't be restored this way: the deploy fails and rolls back, and the current database stays.

To restore a time between two backups, make a snapshot at that time:

1. Restore the time to a new instance in the database's subnets, which have no route to the internet:

   ```bash
   aws rds restore-db-instance-to-point-in-time --source-db-instance-identifier <instance> --target-db-instance-identifier coworker-restore-source --restore-time <UTC time, such as 2026-12-12T09:30:00Z> --db-subnet-group-name <subnet group> --no-publicly-accessible
   ```

2. When it's available, snapshot it:

   ```bash
   aws rds create-db-snapshot --db-instance-identifier coworker-restore-source --db-snapshot-identifier coworker-restore-<date>
   ```

3. When the snapshot is available, delete the instance:

   ```bash
   aws rds delete-db-instance --db-instance-identifier coworker-restore-source --skip-final-snapshot
   ```

A snapshot you copy or make never expires: delete it after step 6 (see [After the restore](#after-the-restore)).

## 4. Let CloudFormation delete the current database

The database has deletion protection. Turn it off, or CloudFormation can't delete it and leaves it running outside the stack:

```bash
aws rds modify-db-instance --db-instance-identifier <instance> --no-deletion-protection --apply-immediately
```

The new database has deletion protection from the start. If the deploy fails, CloudFormation rolls back and keeps the current database: turn its deletion protection back on.

```bash
aws rds modify-db-instance --db-instance-identifier <instance> --deletion-protection --apply-immediately
```

If the rollback itself fails because it can't delete the new database, turn off the new database's deletion protection, then run `aws cloudformation continue-update-rollback --stack-name Lgtmoose-Coworker`.

## 5. Deploy with the snapshot

Set the snapshot's identifier, or its ARN, in `lgtmoose.config.ts`:

```ts
coworker: {
  // ...
  restoreFromSnapshot: "coworker-restore-<date>",
},
```

Run `lgtmoose deploy`. CloudFormation then:

1. creates a new database from the snapshot, with a new password in a new secret;
2. runs the coworker's migrations on it, which add any tables newer than the snapshot;
3. moves every function to the new database's secret and address;
4. deletes the old database, keeping a final snapshot of it.

Keep `restoreFromSnapshot` set, exactly as written: the stack names the database after the text, so the same snapshot written as an ARN restores again. Changing it to another snapshot restores again. Removing it replaces the database with an empty one. Either way, turn off deletion protection first, as in step 4.

## 6. Check and resume

1. An admin runs `/coworker pause` again, so no turn starts before the checks are done.
2. The admin runs `/coworker spend`. The month's spend should match the snapshot's time.
3. The admin runs `/coworker resume` and asks the coworker one question. An answer means the worker reads the new database.
4. Check that the coworker's alarms are quiet: its functions' error alarms and the dead-letter alarm.

## After the restore

- **Forgets.** The snapshot holds everything deleted after it was taken. Rows `/coworker forget` deleted after that time are back, and so are rows the daily prune deleted, until its next run. Run each forget made since the snapshot's time again.
- **Settings.** Channel settings, such as which channels the coworker answers in and their pauses, are as they were at the snapshot's time. Make each change since then again.
- **Turns.** Turns queued after the snapshot's time aren't in the new database. Slack has their messages; ask the people to ask again.
- **Old copies.** These stay until you delete them:
  - the old database's final snapshot, which `aws rds describe-db-snapshots --db-instance-identifier <instance> --snapshot-type manual` lists;
  - the old database's secret, which the final snapshot's `lgtmoose:credentials-secret` tag names;
  - the snapshot you copied or made in step 3.

  Each holds the rows as they were, so forgets don't reach them. Delete them once the restore checks out.

## Practise a restore

Run steps 1 to 6 once on a stack you can disrupt, from the latest daily backup. Each restore replaces the database, so every function moves to a new secret and address. A practice run is how you learn how long that takes.
