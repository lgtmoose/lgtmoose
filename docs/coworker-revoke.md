# Revoking the coworker's credentials

Revoke and replace every credential the LGTMoose coworker holds: its Slack tokens and secrets, the model key, tool tokens and the database password.

Follow it when a credential may have leaked, when someone who could read one leaves, or to rotate them on a schedule. It says where each one lives.

## What the coworker holds

The team credentials the coworker holds from outside AWS are in one secret: the chat secret. Its description is "LGTMoose coworker: the chat app's credentials". It is JSON:

| Key                   | What it is                                                                                                                     | Where it comes from                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `slack.botToken`      | The Slack app's bot token (`xoxb-`)                                                                                            | The Slack app's OAuth & Permissions page                |
| `slack.botUserId`     | The bot's user id. Not a secret                                                                                                | The app's install                                       |
| `slack.signingSecret` | Checks that a request comes from Slack                                                                                         | The Slack app's Basic Information page, App Credentials |
| `slack.clientId`      | The Slack app's OAuth client id, for the admin page. Not a secret                                                              | The Slack app's Basic Information page, App Credentials |
| `slack.clientSecret`  | The Slack app's OAuth client secret, for the admin page                                                                        | The Slack app's Basic Information page, App Credentials |
| `anthropicApiKey`     | The team's Anthropic API key, when `coworker.model.provider` is `anthropic`                                                    | The Claude Console                                      |
| `sources.<name>`      | The team's token for each GitHub, Linear or Sentry source in `coworker.sources`                                                | The service that runs that MCP server                   |
| `writeSources.<name>` | Optional. The team's token for a source's approved writes, kept apart from its read token. A source without one runs no writes | The service that runs that MCP server                   |

A custom source has no entry: each person signs in to it ([custom sources](coworker-custom-sources.md)).

The coworker uses no Slack app-level token (`xapp-`) and holds no plan credential.

Four credentials are not in the chat secret:

- **Bedrock.** With `coworker.model.provider` set to `bedrock`, the worker calls the model through its IAM role. There is no key to revoke. To cut it off, put a working `anthropicApiKey` in the chat secret, set the provider to `anthropic` with that API's `coworker.model.id` and `coworker.model.pricing`, and deploy: that takes the permission off the role. Turning the coworker off in the config doesn't: its stack keeps running. An `anthropicApiKey` left in the chat secret from before is unused but still valid: once the coworker answers on Bedrock, take it out, and disable the key unless something else uses it. Under docker compose the worker has an AWS access key instead, if you [set it up](coworker-self-hosting.md#using-bedrock). Delete a leaked one in IAM first. AWS may still accept it for a few moments.
- **The database password.** Secrets Manager generated it when the stack created the database, and keeps it in the database's own secret. The coworker's functions read it, and so can anyone in the account allowed `secretsmanager:GetSecretValue` on it. The database has no public address. Replace it when such a person leaves: see [The database password](#the-database-password).
- **People's sign-ins to custom sources.** They live in the coworker's database, each encrypted with the grant key: a secret the stack generates, described "LGTMoose coworker: the key that seals people's sign-ins to custom sources". The coworker's registration at each source is stored the same way. To stop the coworker using every stored sign-in at once, put a new value of 64 random letters and digits in the grant key secret in step 3, as you do for the chat secret. Every stored sign-in and registration then fails to open: the coworker registers again, and each person connects again with `/coworker connect`. A new key doesn't end the tokens at the sources, and the coworker can't revoke them afterwards: a leaked token works until it expires or the person removes the coworker's access in the source's own settings.
- **Routine webhooks' secrets.** They live in the coworker's database, encrypted with the grant key. A leaked one lets its holder start that one routine, at most every five minutes, and write the text its run reads, if the routine reads its requests. To replace it, an admin runs `/coworker routine webhook <number>` again, with `body` if its runs should keep reading requests, or adds `off` to end it. A new grant key ends them all: see [Starting a coworker routine from a webhook](coworker-routine-webhooks.md).

The tool gateway's run tokens live in the coworker's database. Each expires with its turn, so there is nothing to revoke.

## 1. Pause the coworker

In Slack, an admin runs `/coworker pause`, or uses the admin page's pause switch. No new turn starts until an admin runs `/coworker resume`. Turns already running finish.

If a credential may have leaked, revoke it now: go on to the next steps at once, and accept that running turns can lose their replies.

Otherwise, before you revoke anything, wait the turn worker's timeout, the larger of `coworker.caps.maxSeconds` and 120 seconds, plus a minute, so no turn or approved write is still running: a turn still running when the bot token is revoked loses its reply without an error, and an approved write loses its message to the asker.

The pause is stored in the database, so it holds while the credentials change. Slash commands stop working from the moment the signing secret is regenerated until the chat endpoint reads the new one (step 4).

## 2. Find the secret and the functions

The deploy's AWS profile and region need `secretsmanager:ListSecrets`, `secretsmanager:GetSecretValue`, `secretsmanager:PutSecretValue`, `lambda:ListFunctions` and `lambda:UpdateFunctionConfiguration`.

```bash
aws secretsmanager list-secrets --filter Key=description,Values="LGTMoose coworker" --query "SecretList[].[Description,ARN]" --output text
```

It prints each secret's description and ARN: the chat secret, and the grant key secret.

```bash
aws lambda list-functions --query "Functions[?starts_with(FunctionName, 'Lgtmoose-Coworker-')].FunctionName"
```

## 3. Revoke and replace each credential

Revoke each credential at its source first, so a leaked copy stops working, then collect the new values. The coworker can't answer between the two; it's paused.

- **Bot token.** In the Slack app's settings, on OAuth & Permissions, choose **Revoke All OAuth Tokens**. Reinstall the app to the workspace and copy the new Bot User OAuth Token. The bot user id stays the same, but check that the bot is still in its channels ([step 5](#5-check-and-resume)).
- **Signing secret.** On Basic Information, under App Credentials, choose **Regenerate** next to Signing Secret, and copy the new one.
- **Client secret.** On the same page, choose **Regenerate** next to Client Secret, and copy the new one. Everyone signed in to the admin page is signed out: its cookies are keyed from the client secret.
- **Anthropic API key.** In the Claude Console, under API keys, disable or delete the key, then create a new one in the same workspace.
- **Each tool token.** Revoke it in the service that issued it, and create a new one with the same access.
- **People's sign-ins to custom sources**, if one may have leaked. Ask each person who connected a source to remove the coworker's access in that source's own settings: only that ends a leaked token. Then put a new value in the grant key secret, so the coworker stops using the stored copies.

Write the new values into a file outside any repository, with every key the secret had, then store it and delete the file:

```bash
aws secretsmanager put-secret-value --secret-id <chat secret ARN> --secret-string file://chat-secret.json
```

```bash
rm chat-secret.json
```

## 4. Make every function read the new secret

The worker reads the chat secret once, when a container starts. The chat endpoint does too, except for the signing secret, which it reads again every 5 minutes. Warm containers keep the old values until AWS replaces them. The export and the weekly summary read it on every run. Change each function's configuration, which replaces its containers on the next request:

```bash
aws lambda update-function-configuration --function-name <function name> --description "Credentials replaced <date>"
```

Run it for each function from step 2. The worker and the chat endpoint need it; for the others it does no harm.

## 5. Check and resume

1. In Slack, run `/coworker spend`. An answer means the signing secret works.
2. Sign in to the admin page. Getting in means the client secret works.
3. If you reinstalled the Slack app, check that the bot is still a member of each channel it works in: those where people ask it, those its routines post to, and `coworker.alertChannel`. Invite it again (`/invite @Coworker`) where it isn't. Do this before you resume: in a channel the bot isn't in, a routine's next run pauses it for good, and follow-ups are turned off.
4. An admin runs `/coworker resume`, then asks the coworker one question for each tool source, about something only that source can tell. For a custom source, ask as someone who has connected it; after a new grant key, connect it again first. An answer with that source's data means the bot token, the model key and that source's token work. An answer without it doesn't: the coworker answers anyway when a source fails.
5. Check that the coworker's alarms are quiet: its functions' error alarms, the chat endpoint's 5xx alarm, the failed-turns alarm and the dead-letter alarm. The failed-turns alarm needs three failed turns within an hour, so one question that failed in check 4 doesn't raise it.

A message sent to the coworker between revoking the bot token and step 4 can fail until the worker reads the new token. If it fails every try, its wake-up goes to the dead-letter queue, which can be after check 5, and the dead-letter alarm stays on until that queue is emptied. Check 5 then fails for that reason alone.

To empty the queue, first fix what made the worker fail. The messages in it only wake the worker, and the questions are in the database, so emptying it loses none. The deploy's AWS profile and region need `cloudformation:DescribeStacks` and `sqs:PurgeQueue`:

```bash
aws sqs purge-queue --queue-url "$(aws cloudformation describe-stacks --stack-name Lgtmoose-Coworker --query "Stacks[0].Outputs[?OutputKey=='TurnDeadLetterQueueUrl'].OutputValue" --output text)"
```

The alarm clears within about ten minutes. If it comes back, the worker still fails: read its log.

If a check fails, pause again and compare each value in the secret with its source. Then read the log of the function that served the check: the chat endpoint for checks 1 and 2, the worker for check 4. The worker's log names a missing or empty key, and the chat endpoint's names a missing signing secret, never their values. When Slack's requests don't match the signing secret, the chat endpoint logs `coworker: refused a request with a Slack signature` with the reason `bad-signature`, at most once a minute. The reason `stale` means that the clock of the machine it runs on is more than five minutes off. A missing client id or client secret isn't logged: the admin page answers 404. A source that refuses its token fails before any question reaches it: the worker logs `coworker: a tool source failed to list its tools` with the source and a `code` or `status` such as 401. A token that works but has no access to one project fails later: the worker logs `coworker: a tool call failed` with the tool and the error's kind, where `ToolReportedError` means that the source answered with an error of its own. A wrong value isn't always logged.

## The database password

To replace it, set a new password on the RDS instance, then write it into the database secret. Pause the coworker first, as in [step 1](#1-pause-the-coworker), and when you're done do the checks in [step 5](#5-check-and-resume), which end by resuming it. Run the commands with the deploy's AWS profile and region, as in [step 2](#2-find-the-secret-and-the-functions); an error means stop. This also needs `cloudformation:ListStackResources`, `cloudformation:DescribeStacks`, `rds:DescribeDBInstances`, `rds:ModifyDBInstance` and `secretsmanager:DescribeSecret`. Steps 2 and 3 use the RDS and Secrets Manager consoles, which can need more read permissions than these to show their pages.

1. Check that the coworker's stack isn't changing. This must print a status ending in `_COMPLETE`; if it ends in `_IN_PROGRESS`, wait and run it again, and for any other status stop and get help:

   ```bash
   aws cloudformation describe-stacks --stack-name Lgtmoose-Coworker --query "Stacks[0].StackStatus" --output text
   ```

   Then find the instance the stack holds. The reviewer's database and a restore's leftovers carry the same `lgtmoose:credentials-secret` tag, so don't go by the tag:

   ```bash
   aws cloudformation list-stack-resources --stack-name Lgtmoose-Coworker --query 'StackResourceSummaries[?ResourceType==`"AWS::RDS::DBInstance"` && !starts_with(ResourceStatus, `"DELETE_"`)].PhysicalResourceId' --output text
   ```

   It should print one identifier, `<instance>` below. If it prints nothing, or more than one identifier, on one line or several, stop and get help. Note the secret its tag names, by its full ARN; if this prints nothing, stop and get help:

   ```bash
   aws rds describe-db-instances --db-instance-identifier <instance> --query "DBInstances[0].TagList[?Key=='lgtmoose:credentials-secret'].Value" --output text
   ```

2. In the RDS console, modify `<instance>` and set a new master password. Apply it immediately.
3. In Secrets Manager, open the secret with exactly that ARN, not one with a similar name, and change `password` to the new one. Leave the other keys as they are.
4. Do [Make every function read the new secret](#4-make-every-function-read-the-new-secret) for every function that [step 2](#2-find-the-secret-and-the-functions) lists. Until then, a warm container can't open new connections.

This replaces only the password of the database the stack holds. A failed restore can leave another database outside the stack, with its own password in its own secret, and this section doesn't change it. To find and delete one, see the restore runbook's [step 4](coworker-restore.md#4-let-cloudformation-delete-the-current-database).

## Under docker compose

When the coworker runs with docker compose ([Running the coworker with docker compose](coworker-self-hosting.md)), its credentials are files in `deploy/coworker/secrets`, not Secrets Manager, and its services read them when they start. Run these commands in `deploy/coworker`.

1. Pause the coworker, as in [step 1](#1-pause-the-coworker). Then stop the worker, which lets the turn under way finish and starts no other:

   ```bash
   docker compose stop worker
   ```

2. Revoke each credential at its source and collect the new values, as in [step 3](#3-revoke-and-replace-each-credential). If the worker uses Bedrock, also delete its AWS key in IAM and create a new one for the same user.
3. Write the new chat secret over the old one, with every key it had. `sudo tee` keeps the file's owner and mode; `sudo -v` first, so sudo doesn't ask for a password while you paste. Paste the JSON, then press Ctrl-D:

   ```bash
   sudo -v
   sudo tee secrets/coworker-chat > /dev/null
   ```

   For a new grant key, write one the same way:

   ```bash
   openssl rand -hex 32 | sudo tee secrets/coworker-grant-key > /dev/null
   ```

   For a new AWS key, if the worker uses Bedrock, write `secrets/coworker-aws` again with `sudo tee`, as in [Using Bedrock](coworker-self-hosting.md#using-bedrock).

4. Start both services again, so they read the new files:

   ```bash
   docker compose restart chat worker
   ```

5. Do the checks in [step 5](#5-check-and-resume), which end by resuming the coworker. Check 5 doesn't apply: there are no alarms. Read the logs with `docker compose logs chat worker` instead.

### The database password under docker compose

Postgres set the password when it first created its data, so a new one is set in Postgres, then written into both secret files. Pause the coworker and stop the worker first, as in step 1 above.

1. Let sudo keep your password for the steps below, then make the new password, and keep this shell open until step 3:

   ```bash
   sudo -v
   ```

   ```bash
   password=$(openssl rand -hex 24); echo "$password"
   ```

2. Set it in Postgres. The `\password` prompt asks for it twice; paste it each time:

   ```bash
   docker compose exec postgres psql -U coworker -d coworker -c '\password coworker'
   ```

3. Write it into both files, then forget it. This is one command: it forgets the password only once both files are written. If it stops with an error, the password is still on your screen; run `sudo -v` and this command again:

   ```bash
   printf '%s' "$password" | sudo tee secrets/postgres-password > /dev/null &&
     printf '{"host":"postgres","port":5432,"username":"coworker","password":"%s"}' "$password" |
     sudo tee secrets/coworker-db > /dev/null &&
     unset password && clear
   ```

4. Start both services again with `docker compose restart chat worker`, and do the checks in step 5 above.

The password is never on a command line, so it doesn't show in the process list or your shell's history. It is on your screen until `clear`.
