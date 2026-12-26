# Upgrading

Upgrade a self-hosted LGTMoose AWS deployment from git or a published release tag while preserving your config, GitHub App, secrets, and credentials.

LGTMoose hasn't cut a release yet: you upgrade your checkout and deploy it again. Once releases exist, you can also check out a release's tag and deploy its published images (see [Releasing](releasing.md)); `deploy` warns when your checkout is older than the latest release.

```bash
git pull
```

```bash
pnpm install
```

```bash
pnpm lgtmoose deploy
```

`deploy` rebuilds the container images and updates every stack in place. Your `lgtmoose.config.ts`, the GitHub App, its secrets and the provider credentials are left as they are. If you've forked the repository, merge upstream into your fork first, and keep your own changes (private rule packs in `packages/roles/rulepacks/private/`, say) in their own files.

CDK keeps the availability zones it looked up in `infra/cdk/cdk.context.json`, with your AWS account ID, so git ignores that file. To commit it in a private fork, so that every checkout deploys with the same zones, use `git add -f infra/cdk/cdk.context.json`.

Instead of a fork, you can keep only your config in a small private repository and deploy a release from it with GitHub Actions: see [Deploying from GitHub Actions](deploy-from-github-actions.md), and [The deployment repository template](deployment-repo.md) for one that opens a pull request for each newer release. Private rule packs need images built from a checkout that has them (`images: { source: "build" }`): a release's images don't have them.

## What happens during a deploy

The stacks deploy in dependency order:

1. `Lgtmoose-Meta`, `Lgtmoose-Network` and `Lgtmoose-Data`.
2. Inside `Lgtmoose-Data`, **database migrations** run as a custom resource whenever a file in `packages/db/migrations` changed. They finish before any stack that reads the database is updated.
3. `Lgtmoose-Api` (the gateway) and `Lgtmoose-Proxy` (the egress proxy).
4. `Lgtmoose-Workflow`: the review state machine, the dispatcher, the conversation Lambda, the reconciler, the credential broker and the task definitions.
5. With the coworker on, `Lgtmoose-Coworker`, after every other stack. If it fails, the reviewer's stacks are already up to date, but `deploy` stops before the next step.
6. Finally, `deploy` points the GitHub App's webhook at the gateway's URL.

**A deploy can replace a NAT instance.** The `lean` profile's NAT and the coworker's are EC2 instances that start from Amazon's latest Amazon Linux 2023 image, looked up at each deploy. When Amazon has published a newer one, the deploy replaces the instance, and what sits behind it can't reach the internet until the new one has started and run its setup. Reviews and the coworker's answers can fail meanwhile, and their alarms can go off. Deploy outside busy hours. The `standard` profile's NAT gateways aren't affected.

A review that's running while the Data stack updates finishes on the old code, against the new schema. Most migrations only add to the schema, which that code can work with. [Going back](#going-back) lists those that break older code: when your upgrade crosses one, deploy while no reviews are running. A failed migration fails the Data stack's update, and CloudFormation rolls it back before anything that depends on it changes.

## Notes for specific changes

- **With several tenants, a tenant is matched by GitHub's account ID.** This only affects a deployment with several tenants. A sign-in or a token request gets a role in a tenant only when the account ID GitHub gives with that role is the tenant's stored one (`github_account_id`). A tenant with none stored is refused to everyone, as someone who isn't a member is, and the dashboard logs `tenant refused: no GitHub account ID is stored for it` with its tenant ID. Before you upgrade, list any, which only reads:

  ```sql
  select id, github_installation_id
  from tenants
  where github_account_id is null
    and github_installation_id is not null
    and status <> 'deleted';
  ```

  `installation.created` carries the ID, so redelivering that event (the GitHub App's settings, then Advanced) stores it and keeps the tenant's plan and status. It also stores the login the event has, which is the old one if the account was renamed since; only requests with the `x-lgtmoose-tenant` header go by the stored login. GitHub redelivers only recent events (the past 3 days). For an older installation, read `account.id` from GitHub's `GET /app/installations/{installation_id}` and store it in that one row's `github_account_id`.

- **A grok-build provider needs six more egress hosts.** The egress proxy now allows the agent hosts Grok Build's server assigns (`agent.*` and `agentn.*` under `api5.cursor.sh`). On AWS, `deploy` updates the proxy. Under docker compose, `LGTMOOSE_EGRESS_HOSTS` in `.env` still holds the old list, so with a grok-build provider in the config the runner refuses to start after the upgrade. Follow [Applying a config change](compose.md#applying-a-config-change): run the egress-hosts command, update `LGTMOOSE_EGRESS_HOSTS`, and recreate the runner and the egress proxy.

- **The S3 gateway endpoint moves from the Network stack to the Data stack.** The sandbox subnets have no route to S3, and reviews can't pull their images, from the Network stack's update until the Data stack's update succeeds. If the Data stack's update fails and rolls back, the Network stack stays updated and the gap lasts until a Data stack deploy succeeds, so fix the failure and run `pnpm lgtmoose deploy` again promptly; deploy while no reviews are running.

- **Verify runs are opt-in and off by default.** A deployment can let listed repositories start a pull request's app with `@lgtmoose verify` (`verify` in `lgtmoose.config.ts`, at most 50 repositories and 20 hosts, and a `verify:` block in `.lgtmoose.yaml` on the base branch, listed by the default branch's block too; see [Verify runs](verify.md)). On AWS an accepted request starts the isolated runner, and its result is posted as a comment on the pull request. Under docker compose nothing starts the runner yet: the request is recorded as `blocked` with the reason "runner not deployed". With `verify` left out, the stacks are unchanged apart from the migration. `lgtmoose verify env set|list|remove` stores each named environment in Secrets Manager as `lgtmoose/verify/<owner>/<repo>/<env>`, or under docker compose in `secrets/verify/`; use test or staging credentials only. No new GitHub permission or event. The deploy adds the `verify_runs` table and the `verify_run_status` type (migration 0044).

- **The learnings sync PR is opt-in and needs write access.** A repository can turn on a monthly PR that writes its learnings to `.lgtmoose/learnings.md` (`learnings.sync.enabled: true` in `.lgtmoose.yaml`, see [The learnings sync PR](learning.md#the-learnings-sync-pr)). It needs the App to have **Contents: Read and write** and **Pull requests: Read and write**, which `lgtmoose setup` doesn't ask for. To use it, change the App's permissions in its settings on GitHub (Settings, Developer settings, GitHub Apps, your App, Permissions & events), then have each installation's owner accept them. Until then, the sync logs and skips the installation, and nothing else changes. The deploy adds the `learning_syncs` and `learning_sync_checks` tables (migration 0043) and a `LearningsSyncFunction` Lambda with a daily schedule.

- **Named checks are questions in `.lgtmoose.yaml` on the base branch.** A `checks` list asks pass/fail questions about the whole pull request. Each has a mode: `off` (not run), `warning` (a failure or an inconclusive result is a should-fix) or `error` (either blocks the merge). Inconclusive never counts as a pass. The questions are read from the base branch, so a pull request can't change its own. Someone with write access clears a failed check with `@lgtmoose override <name>`; the pull request's author can only when `decline.blocking_by` lets them decline a blocking finding. The override counts while the question and the mode stay the same. On a commit that's already reviewed, the decision is made again with it; otherwise the next decision applies it. No new GitHub permission. Overrides, and the checks each posted decision settled, are kept in the database (`named_check_overrides` and `named_check_decisions`, migration 0042), so they don't expire with the artifact bucket's objects. The conversation Lambda gets no new access to the bucket.

- **Reading a failing check needs no new permission.** Once a review starts, LGTMoose reads the failed check runs at that commit, required checks that have not passed, and failed commit statuses, and gives the reviewer their titles, summaries, annotations and status descriptions. That uses the Checks permission the App already has: `checks: write` includes reading check output and annotations. Commit-status descriptions use `statuses: read`, already requested. No new permission and no new event. An App that cannot read Checks still reviews; it just has no CI evidence. The sandbox never calls GitHub for this. See [Waiting for CI](commands.md#waiting-for-ci).

- **Waiting for CI notices a check suite and a commit status, not each check run.** `review.wait_for_checks` (see [Waiting for CI](commands.md#waiting-for-ci)) reads the PR's check runs and commit statuses. A new App from `lgtmoose setup` subscribes to **Check suite** and **Status**, and **Commit statuses** is read-only. It does not subscribe to **Check run**: one suite is one event per workflow, and a run is one event per job. For an App made before, in its settings on GitHub (Settings, Developer settings, GitHub Apps, your App, Permissions & events): set **Commit statuses** to read-only, subscribe to **Check suite** and **Status**, and drop **Check run**. Then each installation's owner accepts the new permission on the installation's page. An App that still sends check runs is ignored, apart from [GitHub's Re-run button](commands.md#githubs-re-run-button), which GitHub sends without the subscription. Until Status is subscribed, CI that only sets commit statuses is noticed by the reconciler, at its interval. A named check that passes while other jobs in the same suite are still running is noticed when that suite completes, or by the reconciler within five minutes. A different suite completing still wakes the wait. Repositories that don't set `wait_for_checks` are unaffected.

- **A Re-run pressed during this deploy can raise the `DeadLetterAlarm`.** The gateway is updated before the dispatcher. If someone presses [Re-run](commands.md#githubs-re-run-button) on the `LGTMoose` check in between, the old dispatcher doesn't know the message and puts it on the job queue's dead-letter queue (`JobDeadLetterQueue` in `Lgtmoose-Api`). After the deploy, redrive it with the job queue as the custom destination, or purge the dead-letter queue if nothing else in it matters and press Re-run again. The alarm clears once the queue is empty.

- **The model alarms have fixed names.** Each provider's model alarm is now named `Lgtmoose-Workflow-ModelAlarm-<provider id>`, so `aws cloudwatch describe-alarms --alarm-name-prefix Lgtmoose-Workflow-ModelAlarm` finds them. CloudFormation can't rename an alarm, so the next deploy replaces each one: the old, generated name (`Lgtmoose-Workflow-ModelAlarm<id>…`) goes and the new one starts in `INSUFFICIENT_DATA` until the next health check. Alarms that notify through `alarms.email` or `alarms.topicArn` need nothing. Update anything of your own that refers to the old name, such as a dashboard or a composite alarm.
- **The images no longer contain npm.** The control, egress proxy and sandbox images drop npm, npx, corepack and yarn from their final stage, which removed advisories in npm's bundled packages. The sandbox's agent CLIs are installed at build time and still run. If you added your own steps to these Dockerfiles that call npm at runtime, install what you need in the build stage instead.
- **Declining a finding takes a fourth argument.** `lgtmoose_decline_finding` now takes `p_author_allowed`: whether the API found, live, that `decline.blocking_by` lets the PR's author decline a blocking finding (NIC-1203). The three-argument version stays for one release, so a dashboard still on the old code keeps working during the deploy: it calls the new one with `false`, which refuses the author as before. The dashboard login keeps EXECUTE on both. The next release drops the three-argument version; nothing of yours should call it.
- **Deploy personal credentials when no reviews are in flight.** This release changes how a person's credential is handed to its sandbox task (a handoff per personal provider, sealed under a new context), and replaces the personal sandbox task definitions. A batch on a person's credential that's running during the upgrade can't open its handoff: its personal attempt fails and the batch falls back to the shared providers. It started before the access gate, which applies only to runs that start after the upgrade. Deploy when no reviews are running, or re-run the ones that were (`@lgtmoose review`). People's stored credentials aren't affected.
- **Moving from `personalCredentials` to personal providers changes what a limit does.** With the deprecated `personalCredentials: { claude: true }`, a batch whose author's token hits a limit goes to the shared providers at once. Once you mark a provider `credentials: "personal"` instead, `access.whenLimited` applies, and its default, `"next-personal"`, tries the author's next stored personal provider and then waits for one to come free: up to about 65 minutes (5 minutes between tries, past the hour a used-up plan's credential sits out), then the batch ends unreviewed, waiting on the author's credentials, and never uses the shared providers. In a big run only some batches wait (6 of 8 with one personal provider, 6 of 20); the rest try the author's credentials once and end the same way when those are limited, and in a very big run (past 150 batches with one personal provider, the verifier's included) the rest end that way without trying. A run waits about that long once, not once per batch: once one batch has waited out every round, the run's later batches still try the author's credentials, and end the same way when they're all limited again, rather than wait. Set `access: { whenLimited: "shared" }` to keep the old behaviour. See [the access policy](configuration.md).
- **A personal provider can't be called `person`.** This only affects you if you deployed from `main` and named a personal provider (`credentials: "personal"`) `person`: rows recorded on a PR author's token before personal providers have that id, and the dashboard reads them as the author's credential. A shared provider may keep the name. `deploy` refuses such a config. Under docker compose, everything that reads `lgtmoose.config.json` uses the same rules and refuses it: the runner and the dashboard don't start, and the egress-hosts command (`egress-hosts.js`) fails. To switch over:
  1. Rename the provider, along with any `roles` that refer to it, and deploy (under docker compose, apply the config as in [Applying a config change](compose.md#applying-a-config-change)). Each person's credential is stored under the provider's id, so each stores theirs again under the new one (for a Claude token, `pnpm lgtmoose auth claude --mine --id <new id>`; under docker compose, add `--secrets-dir deploy/compose/secrets/person`). Until they do, an author with no other personal provider's credential stored has nothing stored as far as reviews go, so `access.whenMissing` applies to their PRs: with the default, `"block"`, they get no review. If the deployment has a shared provider, you can set `access.whenMissing` to `"notify"` for the switch-over (keep any other `access` keys you set). That reviews those PRs on the shared providers meanwhile, and posts [the credentials comment](access.md#the-credentials-comment) on each affected PR, asking its author to store theirs (unlike `"block"`, no check run). Set it back once people have stored theirs. A deployment with only personal providers can't (`deploy` refuses `"notify"` without a shared provider): those authors' PRs get no review until they store theirs again.
  2. Remove the old credentials. The Contributors page doesn't list them (it reads `person` rows as the old personal Claude provider's), so each person runs `pnpm lgtmoose auth remove --mine --id person`, which removes `lgtmoose/person/<user id>/person` (add `--secrets-dir deploy/compose/secrets/person` under docker compose). With `--secrets-dir`, the CLI reads the compose config, `deploy/compose/lgtmoose.config.json`, never `lgtmoose.config.ts`, and ignores `LGTMOOSE_CONFIG`. Under compose you can also delete each `deploy/compose/secrets/person/lgtmoose__person__<user id>__person` file and its `.login` and `.auth`; see [credentials under docker compose](credentials.md#under-docker-compose).
- **Config keys.** New keys always have defaults. A removed or renamed key fails `deploy` with its path, so you can fix `lgtmoose.config.ts` before anything changes. The [configuration reference](configuration.md) lists every key.
- **`standard` uses RDS PostgreSQL, not Aurora.** The `standard` profile used to create Aurora Serverless v2. It now uses the same RDS instance as `lean` (see [Switching profile](#switching-profile)). A deployment that already runs `standard` on Aurora can't be updated in place: CloudFormation would refuse to change the database's resource type. Stay on the older version, or move the data with a snapshot and restore first. No `standard` deployment is known to exist yet.
- **Alarms can notify you.** Set `alarms.email` (LGTMoose creates an SNS topic and subscribes the address; confirm the email AWS sends) or `alarms.topicArn` (an existing topic). Every alarm in every stack then notifies it.
- **Release images.** `images: { source: "release", … }` deploys a release's published images, pinned by digest, instead of building them. The default, `build`, is unchanged. See [Releasing](releasing.md#deploying-a-release).
- **More files count as generated, and "fixed" claims are checked wherever the fix is.** A file marked `linguist-generated` in the base commit's `.gitattributes`, or with a generated header such as openapi-typescript's ("This file was auto-generated by …") in both the base and the head, is now skipped like other generated files, so no findings are raised on it. So is a file a `package.json` script in the base commit writes inside that package (`--output`, `--outfile`, `--out-file`, or `-o` for curl, wget, openapi-typescript, protoc, compilers and quicktype), such as `openapi-typescript ./openapi.json -o ./src/generated.d.ts`. A folder a script writes into (`--outDir`, an `openapi-generator -o` folder) isn't: list it in `skip` or mark it `linguist-generated`. Mark one `-linguist-generated` to have it reviewed again, or list it in `include`; list a hand-written codegen input in `skip` to skip it. Only tool-style headers count now (`Code generated … DO NOT EDIT`, `@generated`, "This file was generated by <tool>" with a do-not-edit clause), not a bare "DO NOT EDIT". A finding someone marked fixed is now checked after any change to the PR's own files since it was raised, including findings on the old side of the diff, and closes only when the check names a file that holds the fix and that a review read; a protected-category finding still needs that file to be related to it. A claim the check couldn't settle isn't checked again until a push or a new claim (migrations 0029 and 0030). A bare import of one of the repository's own workspace packages now relates files, as a relative import does.
- **Shadow mode.** `shadow: true` is the default. Upgrading never turns it off; set `shadow: false` yourself when you want reviews posted.
- **Runs record their decision.** Every run that succeeds now records what it decided and the open findings it counted, which the dashboard and `lgtmoose findings` and `lgtmoose runs` show. The migration fills in older runs' decision from the review they posted or recorded, without counts, where that's certain: a COMMENT review is told apart by its default status label, so one with a repository's own labels, or from a skipped decision, stays unknown, as does an older quiet run's. `lgtmoose findings --format json` now prints `{ "decision": …, "findings": [ … ] }` instead of a bare list of findings.
- **Going live retires shadow findings.** Once `shadow` is `false`, the first run on a PR retires the findings raised in shadow mode that have no comment and nobody answered (status `shadow`): they were never posted, so they no longer count towards the decision. Comment `@lgtmoose full review` on PRs still open from shadow mode to raise any that are still there. A finding someone answered after it was last raised (a reply, a resolve, an answer from the findings CLI or dashboard) isn't retired. Each PR's summary says how many were retired, until a full review runs. Once shadow mode is off, the dashboard also stops counting unanswered shadow findings on PRs that never get a live run, such as those merged during the shadow period; they stay in the database.
- **Runs record whether they were in shadow mode.** The migration that adds this marks every run as a shadow run, including runs older code is still finishing during the deploy; a run on the new version records its own mode when it posts. LGTMoose is alpha, shadow mode is the default, and no install is known to have run live. If yours did go live (`shadow: false`) before this version, say which runs were live before any review runs on the new version. Otherwise the first live run on each PR retires that PR's findings from those runs.

  Pause the GitHub App's webhook (its settings, Advanced) before you deploy. Once the deploy's migration has finished, run these two statements, then turn the webhook back on. In the first, put the time you first deployed with `shadow: false`: runs from your shadow period before that stay shadow runs.

  ```sql
  UPDATE review_runs SET shadow = false WHERE created_at >= '<time you went live>';
  ```

  ```sql
  UPDATE pull_requests SET review_shadow = false WHERE last_review_id IS NOT NULL;
  ```

  If a review ran on the new version before you did, it may have retired findings it shouldn't have. This reopens the findings retired since the upgrade, after you've run the two statements above:

  ```sql
  UPDATE findings SET status = 'open' WHERE status = 'shadow' AND id IN (SELECT finding_id FROM finding_events WHERE type = 'shadow_retired' AND created_at >= '<upgrade time>');
  ```

  A finding that was outdated (its line gone) comes back open, and the PR's next review marks it outdated again. The review and label that run already posted stay on the PR until its next review.

## Switching profile

Change `profile` in `lgtmoose.config.ts` and run `pnpm lgtmoose deploy`. Both profiles use the same RDS PostgreSQL instance, so the database is modified in place and keeps its data:

- **`lean` → `standard`**: the instance grows from `db.t4g.micro` to `db.t4g.small`, gains a Multi-AZ standby, and keeps 14 days of backups instead of 7. The NAT instance is replaced by a NAT gateway in each AZ, the sandbox subnet and VPC endpoints spread to both AZs, the proxy runs two tasks, logs are kept longer, and the standard alarms are added.
- **`standard` → `lean`**: the reverse. Logs already older than the shorter retention are deleted.

What to expect:

- **A short database outage.** RDS applies the class change during the deploy, not in the next maintenance window. The database restarts, which takes a few minutes; adding the Multi-AZ standby doesn't stop it. Reviews that hit the restart fail, and run again on the next push or an `@lgtmoose review` comment. The reconciler queues only those that failed before their run was recorded. Switch outside busy hours.
- **NAT and endpoints are replaced, not modified.** They hold no data. Outbound traffic from the app subnets and the sandbox pauses briefly while the new ones come up.
- **Nothing is replaced that holds data.** The database, its subnet group, its parameter group and the artifact bucket keep their CloudFormation logical IDs, and none of the properties that would make CloudFormation replace the database (engine, database name, encryption, master user, subnet group) differ between the profiles. `infra/cdk/lib/data-stack.test.ts` checks this. The database is also snapshotted if CloudFormation ever deletes or replaces it, and deletion protection stays on.

Before switching, you can check for yourself: `pnpm --filter @lgtmoose/cdk exec cdk diff Lgtmoose-Data` should list the database as modified, never as `[-]` destroyed or `requires replacement`.

**Aurora isn't offered.** Earlier versions planned Aurora Serverless v2 for `standard`. Aurora is a different resource type (`AWS::RDS::DBCluster`), which CloudFormation can only switch to by deleting the instance and creating a new, empty cluster, so a profile switch would have lost data. Moving to Aurora would need a snapshot and restore; that isn't scripted.

## Going back

To go back to an earlier version, check out that commit and deploy it. Migrations aren't rolled back, so an older version runs against the newer schema. Most migrations only add to it, but some change what older code depends on. Before you deploy, look for these files in the older checkout. If one is missing, this breaks:

- **`packages/db/migrations/0049_tenants-and-tenant-id.sql`** (2026-12-11): reviews. It adds the tenant to the database's unique keys, and older code's writes, such as recording a pull request, name the old keys and fail. The next one, `0050_rls-and-security-definer.sql`, also hides every row from code that doesn't set its tenant, unless its database login bypasses row security. Don't go back past either.
- **`packages/db/migrations/0065_verify-run-app.sql`** (2026-12-16): `@lgtmoose verify`. It adds the app to the unique key of verify runs, so older code can't record a new one. Reviews still work.
- **`apps/coworker/migrations/0012_source-grant-slack-user.sql`** (2026-12-16), with the coworker on: connecting a source with your own sign-in. Each stored sign-in now needs a Slack user ID, which older code doesn't write.

One more thing that isn't a migration: going back past the version that records each attempt's model calls (`modelCalls`, 2026-12-26) is best done while no reviews are running. Older code refuses the newer output of a batch that is still running, so that batch is tried again or fails. Upgrading to it needs no wait.

This list covers the migrations up to `0077` in `packages/db/migrations` and `0028` in `apps/coworker/migrations`. For a later one, read its SQL file.

## Removing it

`pnpm lgtmoose destroy` deletes the stacks. It keeps a final snapshot of the database, the secret that unlocks it and the artifact bucket. `pnpm lgtmoose destroy --purge` deletes those too, after redeploying the Data stack from your checkout to change what deletion keeps; the database's CloudWatch logs expire on their own. Neither touches the GitHub App or its secrets. With the coworker on, both do the same for its stack, database and secret (if a stack can't be updated, `--purge` keeps its data and destroy says so); a restore's copies of its database stay ([After the restore](coworker-restore.md#after-the-restore)). Destroy refuses to start while a coworker stack is left from before `coworker.enabled` was turned off: turn the coworker back on, with the settings it needs such as `coworker.model`, so destroy deletes that stack, then turn it off again; or delete the stack yourself, as [the next section](#deleting-a-leftover-coworker-stack-by-hand) describes ([Removing the coworker](coworker-privacy.md#copies) says what that keeps); its database's CloudWatch logs expire on their own, as the reviewer's do.

### Deleting a leftover coworker stack by hand

Turning the coworker back on and running `pnpm lgtmoose destroy` is safer, since destroy finds the database, turns off its protection, deletes the stack and says what it kept: use these steps only when you can't, or when `pnpm lgtmoose deploy` sends you here because a failed coworker stack still holds its database: destroy would delete the reviewer too. Run the commands with the deploy's AWS profile and region; an error means stop. They need `cloudformation:GetTemplate`, `cloudformation:ListStackResources`, `cloudformation:DescribeStacks`, `cloudformation:DeleteStack`, `rds:DescribeDBInstances`, `rds:DescribeDBSnapshots` and `rds:ModifyDBInstance`, and the rights to delete the stack's resources that `pnpm lgtmoose destroy` needs.

1. **Check for a failed `--purge`.** Read what deleting the stack does with its database:

   ```bash
   aws cloudformation get-template --stack-name Lgtmoose-Coworker --query 'TemplateBody.Resources.*|[?Type==`"AWS::RDS::DBInstance"`].DeletionPolicy' --output text
   ```

   `Snapshot` means the delete keeps a final snapshot of the database and its secret. `Delete` means an earlier `pnpm lgtmoose destroy --purge` that failed left the stack set to delete them with no snapshot: unless you mean to delete the coworker's data, don't delete the stack by hand. Turn the coworker back on and run `pnpm lgtmoose deploy`, which sets the stack to keep them again, then `pnpm lgtmoose destroy`; if the deploy can't update the stack, or it is the deploy that sent you here, don't delete the stack: stop and get help.

2. **Save what a restore needs.** Deleting the stack deletes the coworker's function logs. If a later deploy may restore the coworker's database (`coworker.restoreFromSnapshot` is set, or you may set it), first do [step 1 of the restore runbook](coworker-restore.md#1-pause-the-coworker): save the log lines it lists from the function logs, and keep the replies of `/coworker people list` and `/coworker spend`. Reading the logs needs `logs:DescribeLogGroups` and `logs:FilterLogEvents`.

3. **Turn off the database's deletion protection.** Find the instance the stack holds:

   ```bash
   aws cloudformation list-stack-resources --stack-name Lgtmoose-Coworker --query 'StackResourceSummaries[?ResourceType==`"AWS::RDS::DBInstance"` && ResourceStatus!=`"DELETE_COMPLETE"`].PhysicalResourceId' --output text
   ```

   It should print one identifier, `<instance>` below. Nothing printed means the stack holds no database, as after a first deploy that failed before creating it: go on to step 4, and there is no final snapshot to find in step 5. If it prints more than one, stop and get help. Note the secret its `lgtmoose:credentials-secret` tag names, then turn its protection off, or the stack's delete fails:

   ```bash
   aws rds describe-db-instances --db-instance-identifier <instance> --query "DBInstances[0].TagList[?Key=='lgtmoose:credentials-secret'].Value" --output text
   aws rds modify-db-instance --db-instance-identifier <instance> --no-deletion-protection --apply-immediately
   ```

4. **Delete the stack**, and wait for it. If the wait fails, the stack's events say why: stop and get help.

   ```bash
   aws cloudformation delete-stack --stack-name Lgtmoose-Coworker
   aws cloudformation wait stack-delete-complete --stack-name Lgtmoose-Coworker
   ```

5. **Find the final snapshot.** It is the newest manual snapshot of `<instance>`, created during the delete:

   ```bash
   aws rds describe-db-snapshots --db-instance-identifier <instance> --snapshot-type manual --query "DBSnapshots[].[DBSnapshotIdentifier,SnapshotCreateTime]" --output table
   ```

   Its secret is the one you noted in step 3. Both hold the coworker's data, the tool gateway's runs and audit log included, which forgets no longer reach. Keep them until `coworker.auditRetentionDays` have passed since the delete, then delete them (`rds:DeleteDBSnapshot`, `secretsmanager:DeleteSecret`); delete them sooner only if a forget requires it. Never delete a snapshot while `coworker.restoreFromSnapshot` names it. A restore's older copies stay too: [After the restore](coworker-restore.md#after-the-restore) lists them.

6. **Finish.** If `pnpm lgtmoose deploy` sent you here, fix what made the coworker's stack fail and run it again. If the coworker had been in use, first set `coworker.restoreFromSnapshot` to the final snapshot from step 5, even when it names an older one, and read [After the restore](coworker-restore.md#after-the-restore): with the key unset, that deploy starts the coworker with an empty database, and with an older snapshot, with that one's data. The stack's chat secret went with it, so [fill in the new one](coworker-slack-app.md), and update the Slack app if you had made it. Otherwise, run `pnpm lgtmoose destroy` for the other stacks. While `coworker.restoreFromSnapshot` is set, the next deploy with the coworker on rebuilds its database from that snapshot and pauses the coworker: [Removing the coworker](coworker-privacy.md#copies) says what that brings back.
