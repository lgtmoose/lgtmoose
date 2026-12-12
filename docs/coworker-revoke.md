# Revoking the coworker's credentials

Revoke and replace every credential the LGTMoose coworker holds: its Slack tokens and secrets, the model key, tool tokens and the database password.

Follow it when a credential may have leaked, when someone who could read one leaves, or to rotate them on a schedule. It says where each one lives.

## What the coworker holds

Everything the coworker holds from outside AWS is in one secret: the chat secret. Its description is "LGTMoose coworker: the chat app's credentials". It is JSON:

| Key                   | What it is                                                                  | Where it comes from                                     |
| --------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------- |
| `slack.botToken`      | The Slack app's bot token (`xoxb-`)                                         | The Slack app's OAuth & Permissions page                |
| `slack.botUserId`     | The bot's user id. Not a secret                                             | The app's install                                       |
| `slack.signingSecret` | Checks that a request comes from Slack                                      | The Slack app's Basic Information page, App Credentials |
| `slack.clientId`      | The Slack app's OAuth client id, for the admin page. Not a secret           | The Slack app's Basic Information page, App Credentials |
| `slack.clientSecret`  | The Slack app's OAuth client secret, for the admin page                     | The Slack app's Basic Information page, App Credentials |
| `anthropicApiKey`     | The team's Anthropic API key, when `coworker.model.provider` is `anthropic` | The Claude Console                                      |
| `sources.<name>`      | Each tool source's token, one for each `coworker.sources` entry             | The service that runs that MCP server                   |

The coworker uses no Slack app-level token (`xapp-`) and holds no plan credential.

Two credentials are not in the chat secret:

- **Bedrock.** With `coworker.model.provider` set to `bedrock`, the worker calls the model through its IAM role. There is no key to revoke. To cut it off, set the provider to `anthropic` or turn the coworker off.
- **The database password.** RDS generated it, in its own Secrets Manager secret. The coworker's functions read it, and so can anyone in the account allowed `secretsmanager:GetSecretValue` on it. The database has no public address. Replace it when such a person leaves: see [The database password](#the-database-password).

The tool gateway's run tokens live in the coworker's database. Each expires with its turn, so there is nothing to revoke.

## 1. Pause the coworker

In Slack, an admin runs `/coworker pause`, or uses the admin page's pause switch. No new turn starts until an admin runs `/coworker resume`. Turns already running finish.

The pause is stored in the database, so it holds while the credentials change. Slash commands stop working from the moment the signing secret is regenerated until the chat endpoint reads the new one (step 4).

## 2. Find the secret and the functions

The deploy's AWS profile and region need `secretsmanager:ListSecrets`, `secretsmanager:GetSecretValue`, `secretsmanager:PutSecretValue`, `lambda:ListFunctions` and `lambda:UpdateFunctionConfiguration`.

```bash
aws secretsmanager list-secrets --filter Key=description,Values="LGTMoose coworker" --query "SecretList[].ARN"
```

```bash
aws lambda list-functions --query "Functions[?starts_with(FunctionName, 'Lgtmoose-Coworker-')].FunctionName"
```

## 3. Revoke and replace each credential

Revoke each credential at its source first, so a leaked copy stops working, then collect the new values. The coworker can't answer between the two; it's paused.

- **Bot token.** In the Slack app's settings, on OAuth & Permissions, choose **Revoke All OAuth Tokens**. Reinstall the app to the workspace and copy the new Bot User OAuth Token. The bot user id stays the same.
- **Signing secret.** On Basic Information, under App Credentials, choose **Regenerate** next to Signing Secret, and copy the new one.
- **Client secret.** On the same page, choose **Regenerate** next to Client Secret, and copy the new one. Everyone signed in to the admin page is signed out: its cookies are keyed from the client secret.
- **Anthropic API key.** In the Claude Console, under API keys, disable or delete the key, then create a new one in the same workspace.
- **Each tool token.** Revoke it in the service that issued it, and create a new one with the same access.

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
3. An admin runs `/coworker resume`, then asks the coworker one question for each tool source, about something only that source can tell. An answer with that source's data means the bot token, the model key and that source's token work. An answer without it doesn't: the coworker answers anyway when a source fails.
4. Check that the coworker's alarms are quiet: its functions' error alarms, the chat endpoint's 5xx alarm and the dead-letter alarm.

A message sent to the coworker between revoking the bot token and step 4 fails every try, and can set off the dead-letter alarm once. A turn still running when you revoke the bot token loses its reply without an error; to avoid that, wait `coworker.caps.maxSeconds` after pausing before you revoke.

If a check fails, pause again and compare each value in the secret with its source:

- **`/coworker spend` shows an error from Slack.** The signing secret is wrong, which logs nothing, or missing, which the chat endpoint's log says.
- **The admin page answers 404.** `slack.clientId` or `slack.clientSecret` is missing. If it answers 500, read the chat endpoint's log first. If sign-in fails, the client secret is wrong.
- **The question gets no reply at all.** The bot token is wrong. The worker's log says it couldn't read who asked or where, with Slack's error.
- **The reply is "Something went wrong, so I stopped."** The model key is wrong. Nothing is logged.
- **The answer has none of a source's data.** That source's token is wrong. Nothing is logged.

The worker's log names a key in the secret only when it is missing or empty, and never logs a value.

## The database password

To replace it, set a new password on the RDS instance, then write it into the database secret. This also needs `rds:DescribeDBInstances`, `rds:ModifyDBInstance` and `secretsmanager:DescribeSecret`.

1. In the RDS console, modify the coworker's instance (tagged `lgtmoose:credentials-secret`) and set a new master password. Apply it immediately.
2. In Secrets Manager, open the secret that tag names, and change `password` to the new one. Leave the other keys as they are.
3. Run step 4 for every function. Until then, a warm container can't open new connections.
