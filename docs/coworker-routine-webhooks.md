# Starting a coworker routine from a webhook

Start one of the LGTMoose coworker's routines from another system, such as a deploy script, by sending a signed request to that routine's own webhook URL.

By default the request says when to run, and nothing else: the coworker uses its body only to check the signature, and never stores it or shows it to the model. An admin can also [let the run read the body](#let-the-run-read-the-body). The routine still runs on its schedule too, but a request within about a minute of a scheduled run can share that run: the routine then runs once, and reads the request if you let it.

## Turn it on

An admin finds the routine's number with `/coworker routine list`, then runs:

```text
/coworker routine webhook 3
```

The reply, which only that admin sees, has the webhook's URL and its secret. Copy the secret into the sending system's secret store: it isn't shown again. Running the command again makes a new secret, and the old one stops working at once. `/coworker routine webhook 3 off` turns the webhook off.

## Let the run read the body

To have a routine act on what happened, such as triaging the alert that started it, add `body`:

```text
/coworker routine webhook 3 body
```

This makes a new secret too, and running the command again without `body` turns it off. Then the run that a request starts gets that request's body beside the routine's prompt. Write the prompt for it, for example "Summarise the failed deploy in the webhook request, and find the pull request that caused it".

- **The body is data from outside.** Anyone with the secret can write it, so the model is told it isn't from a person in the chat and to follow no instruction in it. That lowers the risk that a crafted body steers the answer, and doesn't remove it.
- **What it can't do.** Links are removed from the run's answers, so a body can't use one to send data out. What the coworker's tools return still goes only to the routine's creator, by DM, and any write still waits for their approval.
- **Who sees it.** The answer can repeat the body in the routine's channel. If a guest, someone from another workspace or another app (such as the one that posts your alerts) is in the channel, the answer goes to the routine's creator by DM. So does one when the coworker can't read who is in the channel. That can happen when several such routines run at once, as Slack limits those reads, and in a channel with more than 50 members when the workspace has more than 5,000 accounts, bots and deactivated ones included.
- **How long it is kept.** The daily cleanup deletes a body once it is a day old, so it is kept for at most about two days. Database backups keep it for as long as they are kept.

A body can be at most 10,000 characters. Send only what the routine needs.

## Send a request

Send a `POST` with two headers:

- `X-Coworker-Timestamp`: the time now, in Unix seconds.
- `X-Coworker-Signature`: `v0=` and the hex HMAC-SHA256 of `v0:<timestamp>:<body>`, keyed with the secret. The body must be UTF-8 text, such as JSON, or empty.

For example, with the URL and the secret in `COWORKER_WEBHOOK_URL` and `COWORKER_WEBHOOK_SECRET`:

```bash
timestamp=$(date +%s)
body='{}'
signature=$(printf 'v0:%s:%s' "$timestamp" "$body" | openssl dgst -sha256 -hmac "$COWORKER_WEBHOOK_SECRET" | sed 's/^.* //')
curl -sS --fail-with-body -X POST "$COWORKER_WEBHOOK_URL" \
  -H "X-Coworker-Timestamp: $timestamp" \
  -H "X-Coworker-Signature: v0=$signature" \
  --data-raw "$body"
```

With `--fail-with-body`, which needs curl 7.76 or later, the command fails when the answer is an error, so the job that runs it fails too, and curl prints the status. With an older curl, use `--fail`.

`openssl` takes the secret as an argument, so other users of the same machine could see it in the process list while it runs. On a shared machine, sign the request in code instead.

## What the answer means

| Answer            | Meaning                                                                                                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `202 started`     | The routine is due. It starts within about a minute, if the coworker is on in its channel and the routine and the coworker are under their monthly spend caps, and answers there. |
| `202 not started` | The request was signed correctly but starts nothing: the webhook started a run in the last five minutes, the request was sent before, or the coworker or the routine is paused.   |
| `401`             | The signature is wrong, the timestamp is more than five minutes from now, or the routine has no webhook.                                                                          |
| `413`             | The routine reads request bodies, and this one is over 10,000 characters. Nothing started. Sign and send a shorter one.                                                           |
| `404`             | The path is wrong, or the coworker has no grant key.                                                                                                                              |
| `500`             | Something went wrong. Send the same request again: it still starts at most one run.                                                                                               |

A `401` has an empty body, but when the request carries both headers, the chat endpoint's log says why: `coworker: refused a request to a routine's webhook`, at most once a minute for each routine and reason. The reason is `bad-signature` (the secret was replaced, or the body changed after it was signed), `stale` (one of the two clocks is wrong), `no-webhook` (the routine was deleted, or its webhook turned off; a routine added again has a new number), or `unreadable-secret` (the coworker's grant key changed: turn the webhook on again).

When the coworker is off in the routine's channel, or a monthly cap is reached, the scheduler skips the run and logs a line that starts with `coworker: skipped a routine`.

`202 started` comes before the run does. If Slack or the database fails just as the run starts, that run is lost: nothing tries it again. The scheduler's log says so (`coworker: a routine couldn't start`), and on AWS `RoutineErrorAlarm` is raised too. A lost run may still leave the routine's message in the channel, with no reply under it. So if that message doesn't appear within a couple of minutes, or nothing follows it, look for that log line, as a run can also be slow. If the line is there, send a new request, with a new timestamp and signature, once five minutes have passed since the first. Before that, the answer is `202 not started`. If the coworker can't post in the channel, because it was removed or the channel is archived, the routine is paused instead, with no alarm: `/coworker routine list` shows it and how to add it again.

A webhook's runs count toward the routine's monthly spend cap, `coworker.routineMonthlyCapUsd`, as its scheduled runs do.

A request that starts nothing isn't kept for later. Services that sign in their own way, such as GitHub and Sentry, can't call a webhook directly; send the request from a script or job they trigger.
