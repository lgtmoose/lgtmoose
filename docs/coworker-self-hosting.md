# Running the coworker with docker compose

Run the coworker on one host of your own with docker compose: its chat and worker services and its own Postgres, behind your HTTPS proxy, with no AWS account.

The files are in `deploy/coworker`. The coworker answers the same way as on AWS: the same config, the same tools and the same checks on what it may read and post. What is different is listed under [What differs from AWS](#what-differs-from-aws).

## What runs

| Service    | What it does                                                                                                                                        | What it can reach                                                                    |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `chat`     | Takes Slack's events, commands and clicks, and serves the admin and connect pages. It queues turns, and runs `/coworker export` and `forget`.       | Your proxy, on `127.0.0.1` only; Postgres; the internet, for Slack.                  |
| `worker`   | Runs the turns, the approved writes, the routines, the daily prune and the weekly spend summary. It applies the database migrations when it starts. | Postgres; the internet, for Slack, the model's API and your sources. It has no port. |
| `postgres` | The coworker's database: its turn queue, spend, audit log and people's sign-ins to custom sources.                                                  | Nothing outside the host's internal database network.                                |

The chat and worker services run from one image, as uid 10001, with a read-only root filesystem, no new privileges and every Linux capability dropped. A turn wakes the worker through a Postgres notification, and the worker also looks at the queue every 30 seconds.

## Before you start

- A Linux host with Docker Engine (rootful) and Docker Compose v2. Rootless Docker and Podman need other owners for the secret files: see [step 2](#2-write-the-secrets).
- A host name Slack can reach over HTTPS, such as `coworker.example.com`, and a reverse proxy that terminates TLS for it.
- A Slack workspace where you can create an app.
- An API key for the model, which the coworker calls on your team's key. To use Bedrock instead, see [Using Bedrock](#using-bedrock).

## 1. Set the settings and the config

In `deploy/coworker`:

```sh
cp .env.example .env
cp coworker.config.example.json coworker.config.json
chmod 644 coworker.config.json
```

The services run as uid 10001, so the config must be readable by others. It holds no secrets.

In `.env`, set `COWORKER_PUBLIC_HOST` to your host name, with no scheme or path. Every `docker compose` command reads it from there.

`coworker.config.json` is the `coworker` section of the [configuration](configuration.md), as JSON. Set `model.id` and `model.pricing` from your provider's price list, `monthlyCapUsd`, and `admins`, the Slack user ids of the people who run the coworker. For each source in `sources`, list the tools it may call in `allowedTools`, such as `github__issue_read`: the source's name, two underscores, and the tool's name on the source's MCP server. Without one, the coworker can't use the source, and the worker's log says so. Servers rename tools: each time someone asks a question, the log also names each listed tool the source didn't list for that person or doesn't mark read-only, with the read-only tools it did list. A custom source may list different tools for each person, so check with someone else before you remove one. Leave `enabled` on.

If you raise `caps.maxSeconds` above 135, raise `COWORKER_STOP_GRACE_PERIOD` in `.env` to at least that plus 45 seconds, so that a stop lets the turn under way finish.

## 2. Write the secrets

The services read their secrets from files in `deploy/coworker/secrets`. The database password goes in two files: one for the coworker, one for Postgres to create the login with.

```sh
(
  umask 077
  mkdir secrets
  password=$(openssl rand -hex 24)
  printf '%s' "$password" > secrets/postgres-password
  printf '{"host":"postgres","port":5432,"username":"coworker","password":"%s"}' "$password" > secrets/coworker-db
  openssl rand -hex 32 > secrets/coworker-grant-key
  printf '{}' > secrets/coworker-chat
)
```

`umask 077`, inside the parentheses only, makes the directory and each file yours alone from the moment they are written. Docker mounts each file as root, so the containers never need to enter the directory.

The grant key seals people's sign-ins to [custom sources](coworker-custom-sources.md). If it changes, everyone has to connect again.

The chat secret, `secrets/coworker-chat`, holds the Slack app's credentials and the model's key. It starts as `{}`, a placeholder, and you fill it in at [step 5](#5-create-the-slack-app), once the Slack app exists.

Give each file to the container user that reads it, and to no one else. With rootful Docker:

```sh
sudo chown 10001:10001 secrets/coworker-*
sudo chown 999:999 secrets/postgres-password
sudo chmod 600 secrets/*
```

Docker mounts the files with the host's owners and modes. A service that can't read its secret says so in its log, naming the file.

**Rootless Docker** maps each container uid to a host uid from your range in `/etc/subuid`: container uid N is host uid start + N − 1. So uid 10001 is start + 10000, and uid 999 is start + 998, and the same for groups with `/etc/subgid`. **Podman** can set them for you: `podman unshare chown 10001:10001 secrets/coworker-*` and `podman unshare chown 999:999 secrets/postgres-password`. Neither setup is tested.

## 3. Put your HTTPS proxy in front

The chat service listens on `127.0.0.1:8080` (`COWORKER_HTTP_PORT` in `.env`) and never serves TLS. Send your host name to it from your proxy. With Caddy, which gets the certificate itself:

```text
coworker.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

The chat service keeps idle connections open for 180 seconds. If your proxy keeps its connections to it open longer than that, lower the proxy's setting. Caddy's default of 2 minutes and nginx's of 60 seconds are fine.

Rate limiting, if you want it, is the proxy's job. The chat service refuses request bodies over 1 MiB.

## 4. Start it

```sh
docker compose up -d --build
```

The chat service now serves the Slack app's manifest. Until the chat secret holds the Slack app's credentials, the worker stops at start, and Docker starts it again; its log says `the worker service couldn't start: the coworker's chat secret is invalid at: slack`. Slack's requests to the chat service fail too. That is expected until step 5.

## 5. Create the Slack app

1. Open `https://coworker.example.com/slack/manifest`, with your host name. It shows the coworker's manifest with your host's URLs in it.
2. Follow [The coworker's Slack app](coworker-slack-app.md#create-the-app) from step 3. At its step 5, write the JSON to `secrets/coworker-chat` instead of the AWS secret. The file belongs to uid 10001 now, so write it through `sudo tee`, which keeps its owner and mode: run `sudo -v` first, so sudo doesn't ask for a password while you paste, then `sudo tee secrets/coworker-chat > /dev/null`, paste the JSON, and press Ctrl-D.
3. Before its step 6, restart both services, so they read it: `docker compose restart chat worker`. Then check the worker's log with `docker compose logs worker`: it applies the database migrations, then says `the worker service is running`.
4. Go on to the end of those steps. The last one adds people: until an admin runs `/coworker people add @person`, the coworker answers nobody, admins included.

The admin page is at `https://coworker.example.com/admin`, and people connect to custom sources at the links the coworker sends them. Both use the redirect URLs that the manifest already lists.

## Running it day to day

- **Upgrading:** pull the new release, then run `docker compose up -d --build`. The worker applies any new migrations when it starts.
- **Stopping:** `docker compose stop`. The worker lets the turn under way finish and starts no other. A turn cut short anyway runs again once its lease runs out.
- **Changing a secret or the config:** write the new secret with `sudo tee`, as in step 5, or edit the config, then run `docker compose restart chat worker`. The services read both when they start. The database password is the exception: Postgres set it when it first created its data. To change it, or to replace every credential after a leak, follow [Revoking the coworker's credentials](coworker-revoke.md#under-docker-compose).
- **Logs:** `docker compose logs chat worker`. When the coworker says something went wrong, the worker's log has a line with the step that failed and the kind of error, never anyone's text. The worker's metrics are lines in its log in CloudWatch's embedded metric format. The logs name Slack user and channel ids in some lines. Docker keeps up to about 50 MB of them for each service, the oldest dropped first, with no limit on age. `docker compose down` removes the containers and their logs and keeps the database; `docker compose up -d` starts them again. To send the logs elsewhere, set `logging` for the services in a `compose.override.yaml`.
- **Backups:** the Postgres data is in the `coworker_postgres` volume. Back it up outside the checkout, readable by you alone, for example `(umask 077; docker compose exec -T postgres pg_dump -U coworker coworker > ~/coworker-$(date -u +%F-%H%M).sql)`, named with the time in UTC. A dump that was cut short, as when the disk is full, can still load with rows missing, so check that `tail -n 5` of the file shows `PostgreSQL database dump complete`. Keep the dump as carefully as the database: it holds what [What the coworker keeps](coworker-privacy.md) lists. Nothing deletes a dump, so delete old ones yourself: a person the coworker was told to forget is still in each dump from before. Next to the dumps, keep a list of each `/coworker forget`, with its time in UTC, until you have no dump from before it: after a restore each has to be made again, and the logs that show them go with the containers at an upgrade. Also keep a copy of `.env`, `coworker.config.json`, `secrets/` and, if you made one, `compose.override.yaml`. Keep it apart from the dumps: `secrets/coworker-grant-key` opens the sign-ins and webhook secrets in them, and without it everyone has to connect again.

### Restoring a backup

A restored database is as it was when you made the dump. Started as usual, the coworker would at once answer questions that were open then and run routines deleted since, and a person it was told to forget would be back. So start it paused, and redo what changed first. Use the release that made the dump, or a newer one. Run the commands in `deploy/coworker`.

1. Check that the dump is whole. This must print `PostgreSQL database dump complete`; if it doesn't, use another dump:

   ```sh
   tail -n 5 ~/coworker-<date>.sql
   ```

2. If the old coworker still answers in Slack, an admin runs `/coworker pause`, then `/coworker people list` and `/coworker spend`, and keeps both replies. Wait a few minutes, so that no answer is under way.
3. If the old computer still works, stop the coworker there, save its logs and dump its database, even if the coworker is broken or already stopped. Step 5 deletes that database:

   ```sh
   docker compose stop chat worker
   (umask 077; docker compose logs --no-log-prefix --timestamps chat worker > ~/before-restore-$(date -u +%F-%H%M).txt)
   docker compose up -d --wait postgres
   (umask 077; docker compose exec -T postgres pg_dump -U coworker coworker > ~/before-restore-$(date -u +%F-%H%M).sql)
   ```

   Check that the new dump is whole, as in step 1. If it isn't, or Postgres doesn't start, `docker compose logs postgres` says why: often the disk is full, or Postgres can't read `secrets/postgres-password`. Fix that and try again. If the data itself is damaged, restore on another computer, and keep this one as it is until the restored coworker works.

4. On a new computer, put the copies of `.env`, `coworker.config.json`, `secrets/` and `compose.override.yaml` in `deploy/coworker`, and give the files their owners and modes, as in [step 1](#1-set-the-settings-and-the-config) and [step 2](#2-write-the-secrets). Make sure the old computer's coworker never starts again, and point your host name at the new one.
5. Put the dump in an empty database, and pause the coworker in it. This deletes what the database holds now:

   ```sh
   docker compose up -d --wait postgres
   docker compose exec -T postgres dropdb -U coworker --maintenance-db=postgres --if-exists coworker
   docker compose exec -T postgres createdb -U coworker --maintenance-db=postgres coworker
   docker compose exec -T postgres psql -U coworker -d coworker -q -v ON_ERROR_STOP=1 --single-transaction < ~/coworker-<date>.sql
   docker compose exec -T postgres psql -U coworker -d coworker -c "insert into coworker_pauses (scope, paused_by) values ('all', 'restore:dump') on conflict do nothing"
   ```

   The last command prints `INSERT 0 1`, or `INSERT 0 0` if the coworker was paused when you made the dump. If any command fails, don't go on.

6. Run `docker compose up -d --build`. The worker applies any newer migrations. The admin page says that the coworker is paused.
7. While it's paused, do again what was done since the dump. Your list says who was forgotten; ask the admins about the rest, and look for [the lines that say what changed](coworker-restore.md#1-pause-the-coworker) in any logs you saved. First each forget, then the changes to channels, writes and people, then the routines, their webhooks and the sign-ins that people disconnected. Don't add a person again who was forgotten later. Anyone can disconnect a source, so tell everyone who connected one that their sign-ins are back as they were at the dump's time, and give them time to run `/coworker disconnect <source>` again. [After the restore](coworker-restore.md#after-the-restore) says how for each, and what to do about the month's spend. A forget made again can miss the tool calls of someone whose email Slack doesn't show or has changed since; the audit log keeps those until `coworker.auditRetentionDays` have passed.
8. An admin runs `/coworker resume`, and asks it one question.

Then delete the logs and the dump from step 3 once you don't need them. If you moved to a new computer, the old one still holds the old database: run `docker compose down -v` there, which deletes it, and delete its `secrets/` and dumps.

### When the model refuses a call

The person who asked sees a short notice, and the worker logs `coworker: the model call failed` with the `status` the provider answered with:

| Status   | What it means                                                                                                                                                      | What to do                                                                                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400      | The provider refused the request. That can be an empty credit balance, a spending limit you set in the Claude Console, or a model that doesn't take these settings | Check the balance and the limit, then `model.id`                                                                                                                          |
| 401      | The key is wrong or has been revoked                                                                                                                               | Put a working key in the chat secret                                                                                                                                      |
| 402      | There is a problem with billing                                                                                                                                    | Check billing in the Claude Console                                                                                                                                       |
| 403      | The account may not use the API or this model                                                                                                                      | Check the key's workspace. On Bedrock, check the permissions of the access key or role, and that the account has the model enabled, as in [Using Bedrock](#using-bedrock) |
| 404      | The provider doesn't know the model, or the account can't use it                                                                                                   | Check `model.id`                                                                                                                                                          |
| 429      | Too many requests at once. With the error `EnforcedSpendLimitReachedError` or `ContractSpendLimitReachedError`, a spending limit                                   | Wait a few minutes; for a spending limit, raise it with the provider or wait until it resets                                                                              |
| 503, 529 | The provider is overloaded                                                                                                                                         | Wait a few minutes                                                                                                                                                        |

With no `status` and the `reason` `no AWS credentials found`, the worker on Bedrock couldn't read its AWS key: check `secrets/coworker-aws` and the override, as in [Using Bedrock](#using-bedrock).

## Removing it

These steps delete the coworker's database, app and keys for good. If you may want it back, run only `docker compose down`, which keeps them.

1. Ask each person who connected a custom source to run `/coworker disconnect <name>`. Once the database is gone, only they can end the coworker's access, in the source's own settings.
2. In `deploy/coworker`, run `docker compose down -v`. It deletes the containers, their logs and the database.
3. In [your Slack apps](https://api.slack.com/apps), open the coworker's app and delete it, under **Basic Information**. Its messages stay in Slack.
4. Revoke what was made for the coworker alone: the model's API key or the Bedrock user's AWS key, and each source's tokens ([where each comes from](coworker-revoke.md#what-the-coworker-holds)).
5. Delete `secrets/`, `.env`, `coworker.config.json` and any `compose.override.yaml`, with the copies you kept of them, every dump, your list of forgets and any logs you saved. They name people, and a dump holds [what the coworker keeps](coworker-privacy.md) about them.
6. Remove the host's proxy entry and its DNS name, if nothing else uses them.

## Using Bedrock

The worker can call the model on Amazon Bedrock with an AWS access key instead of the team's API key. The setup below hasn't been run against Bedrock.

1. In `coworker.config.json`, set `model.provider` to `bedrock`, and set `model.id` and `model.pricing` for Bedrock. In an AWS account that hasn't used the model yet, first call it once yourself, as an admin, such as in the Bedrock console. Bedrock enables a model for the account at its first call, which takes `aws-marketplace:Subscribe` and `aws-marketplace:ViewSubscriptions` ([AWS: model access](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html)). The worker's key has neither, so its calls would fail with a 403, at once or some minutes later. Your own first call can work too and the next ones fail, when the account has no payment method that is valid for Marketplace, say: call it again after 15 minutes.
2. Create an IAM user whose only permission is `bedrock-mantle:CreateInference`, and write its access key to `secrets/coworker-aws` with `sudo tee`, as in [step 5](#5-create-the-slack-app):

   ```ini
   [default]
   aws_access_key_id = ...
   aws_secret_access_key = ...
   ```

   Then give the file to the worker: `sudo chown 10001:10001 secrets/coworker-aws` and `sudo chmod 600 secrets/coworker-aws`.

3. Next to `compose.yaml`, write `compose.override.yaml`, which docker compose reads by itself, with your region:

   ```yaml
   services:
     worker:
       environment:
         AWS_REGION: us-east-1
         AWS_SHARED_CREDENTIALS_FILE: /run/secrets/coworker-aws
       secrets:
         - coworker-aws

   secrets:
     coworker-aws:
       file: ./secrets/coworker-aws
   ```

4. Run `docker compose up -d --build`.
5. If the coworker ran on an Anthropic API key before, check that it still answers, then take `anthropicApiKey` out of `secrets/coworker-chat`, as in [step 5](#5-create-the-slack-app), and run `docker compose restart chat worker`. Then disable the key, unless something else uses it.

Only the worker gets the key. To replace it, write the new one to the same file, run `docker compose restart worker`, then delete the old one in IAM. If the key leaked, delete it in IAM first.

## What differs from AWS

- **Turns:** a workspace runs at most four turns at once, as on AWS. The worker runs at most six wake-ups at once, where AWS runs a Lambda for each wake-up message, so two are left for stops and approved writes while four turns run. When approved writes hold those two as well, a stop waits until a wake-up ends.
- **Exports and forgets:** `/coworker export` and `/coworker forget` run in the chat service. A run that can't read its settings or secrets, or a forget that fails while Slack can't take the DM that says so, is tried again for about 13 minutes, then only logged, and the admin isn't told; a retry still waiting when the chat service stops is dropped. Any other request that fails tells the admin, as on AWS. The admin gets no word of a retry, so don't run the command again within those 13 minutes: a forget run twice says the second time that nothing matched, and an export run twice sends the data twice.
- **Restores:** you restore a dump by hand, and pause the coworker in it yourself ([Restoring a backup](#restoring-a-backup)). On AWS, the deploy does both.
- **Missed summaries and routines:** a weekly summary whose Monday 09:00 UTC passed while the worker was down is skipped, not sent late. One that fails is tried twice more, after 1 and then 2 minutes, unless the worker stops meanwhile. A routine's runs missed while the worker was down aren't all made up: as on AWS, the first check after it is back starts the routine once, late. The worker checks for due routines once a minute.
- **No network:** while the worker can't reach Slack, as in the first minute after a power cut, questions, approved writes and due routines wait, and go on once Slack answers. It asks Slack again when the last answer is 20 seconds old, and starts nothing on one older than a minute, so work that starts within a minute after the network drops can still fail. The log says `coworker: Slack can't be reached; work waits`.
- **Metrics:** no CloudWatch alarms or dashboards. The metric lines are in the worker's log.
- **Database TLS:** off, for the coworker's own Postgres on the internal network only (`COWORKER_DATABASE_TLS`).
