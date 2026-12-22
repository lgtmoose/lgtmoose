# Starting a coworker routine from a webhook

Start one of the LGTMoose coworker's routines from another system, such as a deploy script, by sending a signed request to that routine's own webhook URL.

The request says when to run, and nothing else: the coworker uses its body only to check the signature, and never stores it or shows it to the model. The routine still runs on its schedule too.

## Turn it on

An admin finds the routine's number with `/coworker routine list`, then runs:

```text
/coworker routine webhook 3
```

The reply, which only that admin sees, has the webhook's URL and its secret. Copy the secret into the sending system's secret store: it isn't shown again. Running the command again makes a new secret, and the old one stops working at once. `/coworker routine webhook 3 off` turns the webhook off.

## Send a request

Send a `POST` with two headers:

- `X-Coworker-Timestamp`: the time now, in Unix seconds.
- `X-Coworker-Signature`: `v0=` and the hex HMAC-SHA256 of `v0:<timestamp>:<body>`, keyed with the secret. The body must be UTF-8 text, such as JSON, or empty.

For example, with the URL and the secret in `COWORKER_WEBHOOK_URL` and `COWORKER_WEBHOOK_SECRET`:

```bash
timestamp=$(date +%s)
body='{}'
signature=$(printf 'v0:%s:%s' "$timestamp" "$body" | openssl dgst -sha256 -hmac "$COWORKER_WEBHOOK_SECRET" | sed 's/^.* //')
curl -sS -X POST "$COWORKER_WEBHOOK_URL" \
  -H "X-Coworker-Timestamp: $timestamp" \
  -H "X-Coworker-Signature: v0=$signature" \
  --data-raw "$body"
```

`openssl` takes the secret as an argument, so other users of the same machine could see it in the process list while it runs. On a shared machine, sign the request in code instead.

## What the answer means

| Answer            | Meaning                                                                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `202 started`     | The routine is due. It starts within about a minute, if the coworker is on in its channel and the routine is under its monthly spend cap, and answers there.                    |
| `202 not started` | The request was signed correctly but starts nothing: the webhook started a run in the last five minutes, the request was sent before, or the coworker or the routine is paused. |
| `401`             | The signature is wrong, the timestamp is more than five minutes from now, or the routine has no webhook.                                                                        |
| `404`             | The path is wrong, or the coworker has no grant key.                                                                                                                            |
| `500`             | Something went wrong. Send the same request again: it still starts at most one run.                                                                                             |

A webhook's runs count toward the routine's monthly spend cap, `coworker.routineMonthlyCapUsd`, as its scheduled runs do.

A request that starts nothing isn't kept for later. Services that sign in their own way, such as GitHub and Sentry, can't call a webhook directly; send the request from a script or job they trigger.
