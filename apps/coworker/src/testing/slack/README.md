# Slack requests for the replay test

`src/chat/slack/replay.integration.test.ts` sends each file here to the deployed chat endpoint
(`createChatHandler`), with the real turn queue and channel table on Postgres (NIC-1693).

Each file is one request as Slack sends it:

- `path`: the endpoint path, such as `/slack/events`.
- `json`: a JSON body (the Events API), or `form`: a form body. A `form` field whose value is an
  object is sent as JSON text, as Slack sends an interaction's `payload`.
- `headers`, optional: more headers, such as the retry headers Slack adds to a retried event.

The test signs each request with a test signing secret when it sends it, so no file holds a
signature or a secret.

The files follow the shapes in Slack's API documentation, with the fields Slack sends that the
coworker doesn't read, except `dm-mention.json`. That one is the DM in `dm-message.json` as an
`app_mention` under another event id, which `dedupeKeys` (`src/queue/keys.ts`) expects for a DM
that mentions the app. Slack's documentation doesn't show it, and no recording has yet. None of the
files are recordings yet. Once the test workspace exists (NIC-1480), replace a file with the same
request recorded there; give it the same ids, or change the test's expectations to match.

`replay/` holds the same kinds of requests with what each must do, which
`src/chat/slack/replay.test.ts` replays with a fake database on every pull request (NIC-1888).
