# Recorded Slack requests, with what each must do

`src/chat/slack/replay.test.ts` replays each file here through the deployed chat endpoint
(`createChatHandler`), with a fake Slack Web API, fake SQS and a fake database (NIC-1888). It runs
in the coworker's `vitest run`, so every pull request that changes the coworker runs it, forks too.
Adding a case is adding a file.

Each file is one case:

- `description`: what the case shows.
- `steps`: requests sent in order to one endpoint, which keeps its queue between them. Each has:
  - `note`, optional: a name for the step in a failure.
  - `request`: the request as Slack sends it, in the format of `../README.md` (`path`, `json` or
    `form`, and optional `headers`, such as `x-slack-retry-num`).
  - `signedWith`, optional: sign with another secret, as a forger would.
  - `signedSecondsAgo`, optional: sign this many seconds before now (301 is too old).
  - `expect`: what the endpoint must do.
    - `status`, and `body` (exact) or `bodyJson` (fields the JSON body must hold), and optional
      `bodyIncludes` (text the body must contain).
    - `queued`: each job put on the turn queue, without `version`, `platform` and `receivedAt`.
    - `wakes`: how many times it woke a worker.
    - `slack`: the Slack methods called, in order, with params they must have sent. A param given
      as an object is compared with the JSON text sent.
    - `database`: the statements run outside the turn queue, by table and params. A param that is
      the replay's clock is given as `"<now>"`.
    - `exports`: how many messages went to the export queue.

Whatever `expect` leaves out must not happen. Any request to somewhere other than the fake Slack
API, such as a model or a tool, fails the step: the endpoint answers within Slack's three seconds and
leaves the slow work to the worker.

The test signs each request when it sends it, with a test secret and the current time, so no file
holds a signature or a secret. `docs/coworker-slack-app.md` says how to record a new case.
