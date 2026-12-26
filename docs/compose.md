# docker compose

Self-host LGTMoose on a single Docker Compose host without AWS, running the gateway, runners, egress proxy, Postgres, and optional dashboard locally.

This setup lives in [deploy/compose/compose.yaml](https://github.com/lgtmoose/lgtmoose/blob/main/deploy/compose/compose.yaml). Reviews behave as on AWS: the same code runs, with Postgres in place of SQS, S3 and Step Functions, and one Docker container per batch in place of a Fargate task. A review's batches aren't staggered, though: `batchStaggerSeconds` does nothing here.

Read [The Docker socket](#the-docker-socket) before you run it.

## What runs

| Service               | Does                                                                                                                        | Reaches                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `gateway`             | Verifies GitHub's webhooks and queues jobs                                                                                  | The internet (inbound, on `GATEWAY_PORT`), Postgres as a login that may only add jobs                    |
| `runner`              | The dispatcher, the review workflow, prepare and post, `@lgtmoose` commands and replies, and the schedules                  | Postgres, GitHub, the secrets directory, the Docker socket                                               |
| `dashboard`           | The [dashboard](dashboard.md)'s page and API, on one origin. Optional: the `dashboard` profile                              | The internet (inbound, on `DASHBOARD_PORT`, and GitHub), Postgres as its own login, `secrets/dashboard/` |
| `egress-proxy`        | Lets sandboxes reach the model APIs in `LGTMOOSE_EGRESS_HOSTS`, and nothing else                                            | The internet (outbound), the sandbox network                                                             |
| `verify-egress-proxy` | Lets [verify runners](verify.md#the-runner) reach `LGTMOOSE_VERIFY_HOSTS`, and nothing else. Optional: the `verify` profile | The internet (outbound), the verify network                                                              |
| sandboxes             | One per batch, started and removed by the runner: run the reviewer on that batch                                            | The sandbox network only: the egress proxy is their one way out                                          |
| `postgres`            | Jobs, runs, findings, learnings, artifacts                                                                                  | The internal database network only                                                                       |

On a schedule, the runners also:

- run the reconciler every `reconcileIntervalMinutes`, with retiring unused learnings and reading feedback;
- check the stored credentials every 6 hours;
- once a day, run the [learnings sync](learning.md#the-learnings-sync-pr) for the repositories that turn it on;
- once a day, delete artifacts and ended runs older than 30 days, as the S3 lifecycle rule does on AWS.

With several runners, each of these runs on one of them at a time, about once per interval
between them (see [More than one runner](#more-than-one-runner)).

## Setting it up

You need Docker with the compose plugin, a GitHub App (`lgtmoose setup` creates one; you need
its App ID, private key and webhook secret), and a credential for each provider.

1. In `deploy/compose`, copy the examples and fill them in:

   ```bash
   cp .env.example .env
   ```

   ```bash
   cp lgtmoose.config.example.json lgtmoose.config.json
   ```

   The config is the same as `lgtmoose.config.ts` for AWS (see [configuration](configuration.md)),
   as JSON. `region` is required but unused here. Bedrock and Vertex providers, and Bedrock
   embeddings, need a cloud account and are refused: use an API key or plan token.

2. Put the secrets in `deploy/compose/secrets/`, one file each, readable only by you. A secret's
   file is its name with `/` written as `__`:

   | File                                                               | Holds                                                                                                                                                                                                         |
   | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `lgtmoose__github-app`                                             | JSON: `{ "appId": 123, "privateKey": "-----BEGIN RSA PRIVATE KEY-----…" }`                                                                                                                                    |
   | `lgtmoose__provider__<id>`                                         | Each provider's credential, as `lgtmoose auth` would store it (see [credentials](credentials.md))                                                                                                             |
   | `lgtmoose__tickets__linear`                                        | The Linear API key, if `tickets.provider` is `linear`                                                                                                                                                         |
   | `lgtmoose__embeddings__openai`                                     | The OpenAI key, if `learnings.embeddings.provider` is `openai`                                                                                                                                                |
   | `person/lgtmoose__person__<user id>__<provider id>`                | A PR author's own credential for a personal provider, in the `person/` subdirectory (see [credentials](credentials.md#under-docker-compose))                                                                  |
   | `verify/lgtmoose__verify__<owner>__<repo>__<env>`                  | A [verify run](verify.md)'s named environment, written by `lgtmoose verify env set --secrets-dir deploy/compose/secrets/verify`. Test or staging values only                                                  |
   | `verify/variables/lgtmoose__verify__<owner>__<repo>__<env>/<NAME>` | A verify environment's [secret variable](verify.md#settings-and-secret-variables), written by `lgtmoose verify env var set --secret --secrets-dir deploy/compose/secrets/verify`. Test or staging values only |

   A verify environment's settings, its public values, aren't secrets: `lgtmoose verify env var set`
   writes them to `deploy/compose/settings/verify/lgtmoose__verify__<owner>__<repo>__<env>/<NAME>`,
   beside `secrets/`, unless you choose another directory with `--settings-dir`. Git ignores
   `secrets/` and `settings/` here, so neither is committed.

   Set the modes on the directories and the files apart: `secrets/` has subdirectories
   (`person/`, `verify/`, `verify/variables/…`), and a directory set to 600 can't be opened.

   ```bash
   find secrets -type d -exec chmod 700 {} +
   ```

   ```bash
   find secrets -type f -exec chmod 600 {} +
   ```

   The runner's user (uid 10001) must be able to read them, and write them for a ChatGPT
   sign-in, whose refreshed `auth.json` is stored back. Either `chown 10001` the directory and
   files, or run the runner as your own user. The same goes for `secrets/person/`:
   `lgtmoose auth claude --mine --secrets-dir` creates it and `chown`s what it writes when run
   as root, and otherwise prints the `chown 10001` to run (see
   [credentials](credentials.md#under-docker-compose)).

3. Set `LGTMOOSE_EGRESS_HOSTS` to what your config needs, and `DOCKER_GID` to the socket's group:

   ```bash
   docker compose run --rm --no-deps --entrypoint node runner /app/dist/local/egress-hosts.js
   ```

   ```bash
   stat -c %g /var/run/docker.sock
   ```

   The first command builds the runner's image if there's none yet, which takes a few minutes.

   The runner refuses to start when `LGTMOOSE_EGRESS_HOSTS` doesn't match the config, so a
   provider added later can't fail every review quietly. Nothing checks `LGTMOOSE_VERIFY_HOSTS`
   (for [verify runs](verify.md)) against the config's `verify.hosts`, so keep the two the same
   yourself; the config's refusal of GitHub's hosts doesn't apply to it.

4. Build and start it:

   ```bash
   docker compose --profile build build
   ```

   ```bash
   docker compose up -d
   ```

   The runner applies the database migrations and creates the gateway's login on every start.
   The runner and the dashboard read `lgtmoose.config.json` only at start: after changing it,
   apply it as in [Applying a config change](#applying-a-config-change).

5. Point the App's webhook URL at `https://<your host>/webhooks/github` (see below).

Shadow mode is the default, as on AWS: reviews are recorded in the database, not posted, until
`"shadow": false` is in the config.

## Webhooks: a reverse proxy or a tunnel

GitHub has to reach the gateway over HTTPS. The gateway listens on `GATEWAY_BIND:GATEWAY_PORT`,
`127.0.0.1:3000` by default, so it isn't reachable from outside on its own:

- **A reverse proxy on the host** (Caddy, nginx, Traefik) terminates TLS and forwards
  `/webhooks/github` to `127.0.0.1:3000`. Set `TRUST_PROXY_HOPS=1`.
- **A tunnel** (Cloudflare Tunnel, ngrok, Tailscale Funnel) forwards a public HTTPS URL to
  `127.0.0.1:3000`. Set `TRUST_PROXY_HOPS=1`.
- **Directly**: set `GATEWAY_BIND=0.0.0.0` only with TLS in front some other way, and
  `TRUST_PROXY_HOPS=0`. With 0, a caller can't choose the client IP the gateway logs and
  rate-limits by through its own `X-Forwarded-For`; with more hops than you really have, it can.

Every delivery is checked against `GITHUB_WEBHOOK_SECRET` before anything else, so an exposed
gateway refuses forged webhooks either way.

## The dashboard

The [dashboard](dashboard.md) runs as the `dashboard` service: one Node server for the page and
its API, on one origin, with the same sign-in, sessions and checks as on AWS. It's in the
`dashboard` profile, so it starts only when you ask for it.

1. In the GitHub App's settings, note its **Client ID** and generate a **client secret**, and add
   the callback URL `https://<your dashboard host>/api/auth/callback` under **Identifying and
   authorizing users → Callback URL**.

2. Put the OAuth client in a directory of the dashboard's own, `secrets/dashboard/`. It sees
   only this directory: not the App's private key or any other secret.

   ```bash
   mkdir -p secrets/dashboard
   ```

   The file `secrets/dashboard/lgtmoose__github-app-oauth` holds JSON:
   `{ "clientId": "Iv1.…", "clientSecret": "…" }`. Then `chmod 700` the directory, `chmod 600`
   the file, and `chown 10001` both, as for `secrets/`: on its first start the dashboard
   generates its session signing key and stores it there, as
   `lgtmoose__dashboard-signing-key`. Delete that file to sign everyone out at the next start.
   Once `secrets/` belongs to uid 10001, only root can do this: put `sudo` before each command.

   The dashboard never mounts `secrets/person/`, where people's own credentials are
   (NIC-1230): it faces the internet, and a file it could write is one it could read. So under
   docker compose its [Contributors page](dashboard.md#contributors-and-your-own-credentials)
   (NIC-1231) shows each person's last use and fallbacks from the database, but not whether or
   when they stored a token, and it has no token form. People store and remove their own token
   with the CLI on this host, from the repository:

   ```bash
   pnpm lgtmoose auth claude --mine --secrets-dir deploy/compose/secrets/person
   pnpm lgtmoose auth remove --mine --secrets-dir deploy/compose/secrets/person
   ```

   With `--secrets-dir`, the CLI reads `deploy/compose/lgtmoose.config.json`, without its
   `$schema`. It never reads `lgtmoose.config.ts`, and ignores `LGTMOOSE_CONFIG`, which on the
   host points at the AWS deployment's config.

3. In `.env`, set `DASHBOARD_DB_PASSWORD` (16+ characters) and `DASHBOARD_ORIGIN`, the https
   address people open it at, without a path: `https://lgtmoose.example.com`. Sign-in redirects
   there, and changes are accepted only from it.

4. Start it with the others:

   ```bash
   docker compose --profile dashboard up -d
   ```

   The runner creates the dashboard's database login at start, so restart the runner if you
   set `DASHBOARD_DB_PASSWORD` after it started.

5. Point your reverse proxy's dashboard host at `DASHBOARD_BIND:DASHBOARD_PORT`,
   `127.0.0.1:3001` by default, over HTTPS, and set `TRUST_PROXY_HOPS` as for the gateway. The
   session cookie is `__Host-` and `Secure`, so the dashboard works over HTTPS only.

What it can do:

- **Its database login** (`lgtmoose_dashboard`) reads pull requests, findings, review runs,
  provider use and cooldowns, learnings and the spend ledger; creates, reads and deletes its own
  sessions; and
  approves or retires a learning (`status`, `updated_at` and `retired_at` on `learnings`, and a
  new `learning_events` row). It can ask for a [bootstrap from review history](learning.md#starting-with-your-history)
  (SELECT and INSERT on `learning_bootstraps`, and SELECT on `learning_bootstrap_items`), but not
  change one once asked. It reads two kinds of artifact, each through a view of just those
  artifacts: the feedback report (`dashboard_feedback_report`), and each head's verification
  plan for [`lgtmoose plan`](commands.md#the-verification-plan-outside-github-lgtmoose-plan)
  (`dashboard_verify_plans`). It can't read the `artifacts` table, which holds transcripts and
  run data. Of `learning_events` it reads only `learning_id`, `type` and `created_at`, for
  which learnings weren't followed, and of `finding_events` only `finding_id`, `type`, `human`
  and `created_at`, for whether a finding raised in shadow mode was answered since: not who did
  what, nor what they said. Of `pull_request_dispatches` it reads only `tenant_id`, `repo`,
  `number` and `closed_at`, for which pull requests waiting on credentials are still open: not
  who paused one, nor what else the runner keeps there. It can answer a finding for
  [`lgtmoose findings ack`](commands.md#findings-outside-github-lgtmoose-findings) only through
  two SECURITY DEFINER functions, `lgtmoose_claim_fix` and `lgtmoose_decline_finding` (and its
  older three-argument version, for a dashboard still on the old code during a deploy), which
  allow just those transitions on LGTMoose's own open or outdated findings; it can't write
  `findings` or `finding_events` itself. It reads and changes the runtime setting overrides in
  `settings` for [`lgtmoose settings`](commands.md#runtime-settings-lgtmoose-settings), and adds their records to `setting_events`,
  which it can't read, change or delete.
  It can't read the job queue or executions, change runs, or delete anything but sessions and
  setting overrides.
- **No Docker socket and no App private key.** The OAuth client and its signing key are the
  only secrets it holds. It also mounts `lgtmoose.config.json` read-only, for the
  [spend caps](costs.md#spend-caps) on the Usage page; the config holds no secrets. Who may approve or reject a learning is decided as on AWS, from what
  GitHub said about the person at sign-in.
- **The same headers as CloudFront sends** on every response, the page and the API: the same
  Content-Security-Policy, HSTS, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and
  `Referrer-Policy: no-referrer`. Only `GET` and `POST` reach the API, at 10 requests a second
  (bursts of 20) per client address, the address `TRUST_PROXY_HOPS` says to trust.

## More than one runner

Several runners can share one database and the host's Docker, for more reviews at once:

```bash
docker compose up -d --scale runner=2
```

Give `--scale runner=N` on every later `docker compose up` too: without it, `up` leaves one runner.

- **Jobs and reviews.** Runners take jobs, comment jobs and executions with `FOR UPDATE SKIP
LOCKED`, so each goes to one runner, and a PR's jobs are still handled one at a time, in order.
  `LGTMOOSE_MAX_EXECUTIONS` is per runner.
- **Heartbeats.** Each runner process registers in `local_runners` and beats every 10 seconds.
  Its executions record its ID, and its sandboxes carry its ID in the `lgtmoose.runner` label.
- **A runner that stops.** At start and every minute, each runner fails the executions of
  runners whose heartbeat is older than `LGTMOOSE_RUNNER_STALE_SECONDS` (120 by default), as a
  lost Fargate task fails its step on AWS, and removes their sandboxes. First it copies out any
  refreshed ChatGPT sign-in they hold, so the next review on that sign-in stores it. If a copy
  fails, the sandbox is removed all the same and that refresh is lost. The batches such a run
  never started cost nothing against the [spend caps](costs.md#spend-caps), once the reconciler
  settles it. That holds for a run a newer push had stopped before its runner did, too. A live
  runner's executions and sandboxes are never touched by another. Keep the threshold well above the
  heartbeat: a runner that can't reach the database for longer than it counts as stopped.
- **A runner told to stop.** On `docker compose stop`, `down` or a recreate, a runner takes no new
  work and ends its reviews at once: it kills their sandboxes, keeps a refreshed ChatGPT sign-in,
  fails their runs and closes their checks. A review that's already being posted may finish. This
  takes at most 9 seconds, within the 10 Docker allows. What isn't done by then, the next start or
  another runner's next minute ends, without waiting for the heartbeat threshold.
- **A review that's stopped.** When a newer push, a closed pull request or the like stops a review,
  its runner ends the sandboxes it has running, usually within about 5 seconds, and then closes its
  check. If a batch of it was waiting for a credential slot, that can take about 25 seconds more. The
  next review waits for those sandboxes' credential slots until then, so it starts on a ChatGPT
  sign-in the stopped one refreshed. If that runner has died or hangs, it waits four minutes after
  the stop at most. While runners of an older version run beside this one, they still take such a
  slot at once, and don't end their own sandboxes. A reply or an `explain` whose answer was cut
  short is left to the pull request's next run. If the new push starts none that answers it, the
  reconciler asks for one. On a closed pull request, it waits until that's reopened.
- **A review that breaks off.** When an error in a live runner ends a review early, such as a
  database error between two batches that is still there after two retries (about 30 seconds), that
  runner fails the run, closes its check and settles its batches the same way.
- **A database outage as a batch ends.** Storing a finished batch's output is tried again after 10
  and then 20 seconds, with its sandbox and credential slot kept until then. So are giving the slot
  back and storing its record, which holds what it spent. After a longer outage, the batch runs again
  on the next provider, if there is one, and what the first one spent isn't counted.
- **An execution that can't be ended.** When a database error keeps a runner from ending one, it
  logs `execution not ended`, goes on with the others, and tries again the next minute. It also
  ends any execution it holds but isn't running. Until one ends, a review of the same commit counts
  as its duplicate; a new push is reviewed as usual.
- **Schedules.** The reconciler, the credential check and the retention sweep each run behind a
  Postgres advisory lock, on one runner at a time, and only when they haven't run for half
  their interval, so they run about once per interval between all the runners. A learnings sync
  or a retention sweep that fails is run again after 5 to 10 minutes. So is either of them, or a
  credential check, whose runner is killed or loses the database. While a job keeps failing, each
  wait is about twice the last, up to about one interval, so one that's fixed late can still run
  some hours later than its usual turn. The reconciler is retried like that only when it runs less
  than once an hour.
- **A database connection that drops.** The runner, the gateway and the dashboard log
  `database connection dropped` (the gateway with a capital D) and go on, on a new connection. A
  query that was running fails. A scheduled job loses its lock with its connection: it runs to its
  end, but counts as failed. A long one can then overlap its next run. That's harmless for the
  reconciler, the credential check and the retention sweep. The learnings sync starts work for only
  4 minutes, so it's normally done before its retry can start.

## The Docker socket

**The runner holds the Docker socket, and the Docker socket is root on the host.** Whatever can
talk to it can start a container with the host's filesystem mounted and do anything. That's
the price of starting a sandbox per batch on one host. The design keeps it to one process:

- Only `runner` mounts the socket. The gateway, which faces the internet, doesn't. Neither do
  the sandboxes, which run model output.
- The runner makes exactly the calls in `apps/control/src/local/docker.ts`, and every sandbox
  it creates is: read-only root filesystem, all capabilities dropped, no new privileges, a pid
  limit, memory and CPU caps, its image's unprivileged user, and only the internal sandbox
  network (the runner refuses to start if that network isn't internal). No host path, no
  socket, no GitHub token, only its own provider's credential.
- A sandbox gets only its batch: the runner copies that batch's input and checkout into the
  container's own volume before it starts, and copies back only the files it may write (its
  output, transcripts and a refreshed sign-in), never more than 64 MB and never a symlink.
- Even so, a bug in the runner, or someone who gets code into the runner, has the host. Run
  this on a host or VM that does nothing else, keep the runner's image what you built from this
  repository, and keep the socket's group to the runner.

If you can't accept that, use the AWS deployment, where sandboxes are Fargate tasks and no
process holds a Docker socket, or run Docker rootless, so the socket is your user, not root.

## Credentials

A provider credential is in the sandbox's environment while it runs, and anyone who can use the
Docker socket can read it with `docker inspect`, as they can read the secrets directory. The
credential broker works as on AWS: each provider's credential is leased per sandbox, up to its
`concurrency` (always 1 for a ChatGPT sign-in), and a refreshed `auth.json` is written back
only by the lease holder, for the same account, into `secrets/`.

## Applying a config change

The runner and the dashboard read `lgtmoose.config.json` only at start, and the runner refuses
to start when `LGTMOOSE_EGRESS_HOSTS` in `.env` doesn't match the config, a personal provider's
hosts included. `docker compose up -d` doesn't recreate a container for a change to the mounted
config alone, and `docker compose restart` doesn't read a changed `.env`. So after changing the
config, in `deploy/compose`:

1. Run the egress-hosts command from [Setting it up](#setting-it-up), step 3, again.
2. If its list differs, update `LGTMOOSE_EGRESS_HOSTS` in `.env`.
3. If you changed `autoReviewBots`, set `AUTO_REVIEW_BOTS` in `.env` to the same logins, separated
   by commas, and add `gateway` to the end of the next command.
4. Recreate the runner and the egress proxy:

   ```bash
   docker compose up -d --no-deps --force-recreate runner egress-proxy
   ```

   - If you run the dashboard, add `dashboard` to the end.
   - If you run more than one runner, add `--scale runner=N` (see
     [More than one runner](#more-than-one-runner)): without it, `up` leaves one.

   `--no-deps` leaves Postgres alone.

## Upgrading and stopping

Read the [upgrade notes](upgrading.md#notes-for-specific-changes) first: some changes need a
step under docker compose too, such as renaming a provider or a secret's file. The runner, the
dashboard and the egress-hosts command read `lgtmoose.config.json` with the same rules as
`deploy`, so a config the new version refuses (such as a personal provider named `person`)
stops the runner and the dashboard from starting, and fails the egress-hosts command.

Pull or check out the new version, then rebuild and restart:

```bash
docker compose --profile build build
```

```bash
docker compose up -d
```

- If you run the dashboard, add `--profile dashboard` before `up`: without it, the dashboard stays
  on the old version.
- If you run more than one runner, add `--scale runner=N` to the end: without it, `up` leaves one.

`docker compose up -d` doesn't pick up a change to the mounted `lgtmoose.config.json` alone:
for that, see [Applying a config change](#applying-a-config-change).

The runner applies new migrations at start. A restart ends the reviews that are running, except one
already being posted. The reconciler doesn't run them again: push to the pull request or comment
`@lgtmoose review`. It does queue one that hadn't started, such as a push still in its wait, for
pull requests updated within `reconcileLookbackHours`. The batches they had started still count towards the
[spend caps](costs.md#spend-caps), those cut short at their estimate. To lose none, upgrade while no
review is running.

To stop the reviews that are running and keep new ones from spending, see
[Stop reviews now](costs.md#stop-reviews-now).

```bash
docker compose down
```

stops everything and keeps the database volume; `docker compose down -v` deletes it too.

## Not built yet

- Release images (`images.source: release`) apply to AWS only; compose builds from the checkout.
- Bedrock and Vertex providers, and Bedrock embeddings.
