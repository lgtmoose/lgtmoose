# @lgtmoose/verify-runner

The executor for opt-in verify runs. It starts a pull request's app, carries out scenarios in
headless Chromium, and writes one result. It trusts neither the app nor the scenarios: the app is
untrusted pull request code, and the scenarios are written by a model.

```bash
verify-runner <input.json> <result.json>
```

It exits 0 when it wrote a result, whatever the verdicts; 2 when the input was refused (a blocked
result is still written); and 1 when no result could be written. Screenshots go in `screenshots/`
next to the result.

This package is only the executor. The isolated task it runs in, its network policy and the
environment storage are separate work; until then nothing in LGTMOOSE calls it.

## Scenarios

Scenarios use the format in [`@lgtmoose/verify-scenarios`](../../packages/verify-scenarios),
version 1:

```json
{
  "version": 1,
  "scenarios": [
    {
      "id": "cart-total",
      "title": "Adding two items shows a total of 20",
      "steps": [
        { "action": "navigate", "url": "/" },
        { "action": "fill", "target": { "label": "Quantity" }, "value": "2" },
        { "action": "click", "target": { "role": "button", "name": "Add to cart" } },
        { "action": "expect_text", "target": { "testId": "total" }, "text": "Total: 20" }
      ]
    }
  ]
}
```

| Action           | Fields                                                    |
| ---------------- | --------------------------------------------------------- |
| `navigate`       | `url`                                                     |
| `click`          | `target`                                                  |
| `fill`           | `target`, `value`                                         |
| `select`         | `target`, `option` (an option's value or label)           |
| `press`          | `key` (`Enter`, `Tab`, `a`, `Control+A`...), `target?`    |
| `wait_for`       | `target`, `state?` (`visible`, `hidden`, `attached`, ...) |
| `expect_visible` | `target`                                                  |
| `expect_text`    | `target`, `text`, `exact?`                                |
| `expect_url`     | `url`, `match?` (`exact` or `prefix`)                     |
| `expect_status`  | `url`, `status`, `method?` (`GET` or `HEAD`)              |
| `screenshot`     | `name`, `fullPage?`                                       |

A `target` is one of `{ "role", "name"?, "exact"? }`, `{ "label", "exact"? }`,
`{ "text", "exact"? }` or `{ "testId" }`. The runner builds Playwright's `getByRole`, `getByLabel`,
`getByText` and `getByTestId` from it, which match their argument as plain text. Nothing in a
scenario is ever run as code.

Parsing refuses:

- unknown actions and unknown fields, at every level;
- CSS, XPath or selector-engine syntax (`>>`, `css=`, `xpath=`, `js=` ...), a role that isn't an
  ARIA role, and a test id that isn't a plain identifier;
- `javascript:`, `data:` and every other non-http(s) URL, protocol-relative URLs, backslashes,
  and credentials in URLs;
- absolute URLs that aren't on the app's own origin (`app.baseUrl`); paths such as `/cart` are
  the normal form;
- script markup (`<script`) and script URLs in any text, and control characters;
- more than 20 scenarios, more than 40 steps, text over 500 characters, URLs over 2048, and a JSON
  document over 256 KiB.

The runner parses each scenario on its own, so one that's refused is reported as blocked
(`scenario_invalid`, with the parse errors) while the others still run.

## Input

```json
{
  "version": 1,
  "checkoutDir": "/work/checkout",
  "app": {
    "cwd": "web",
    "setup": ["npm ci", "npm run build"],
    "start": "npm start",
    "baseUrl": "http://127.0.0.1:3000",
    "requiredEnv": ["DATABASE_URL"]
  },
  "ready": { "url": "/health", "timeoutMs": 60000 },
  "env": { "DATABASE_URL": "postgres://test:test@db.example/test", "PORT": "3000" },
  "scenarios": { "version": 1, "scenarios": [] },
  "limits": {
    "totalTimeoutMs": 600000,
    "stepTimeoutMs": 10000,
    "maxScreenshots": 10,
    "maxAppOutputBytes": 65536,
    "maxConsoleErrors": 50,
    "maxFailedRequests": 50
  }
}
```

- `checkoutDir`: an absolute path to the unpacked archive of the pull request's head.
- `app.setup`: commands that run to completion first, in order. `app.start`: the command that
  starts the app. A string runs with `/bin/sh -c`; an array is an argv run directly, which is how a
  prebuilt image's entrypoint is given. All of them run in `app.cwd`, a path inside the checkout.
- `app.baseUrl`: the app's origin, on loopback (`127.0.0.1`, `localhost` or `[::1]`).
- `app.requiredEnv`: variables that must be set and non-empty, or the run is blocked before the
  app starts.
- `ready`: a `url` (a path or a URL on the app's origin) that answers 2xx or 3xx, or a `port` that
  accepts a connection, and how long to wait for it.
- `env`: the app's whole environment.
- `limits`: all optional; the defaults are shown. `totalTimeoutMs` covers setup, start-up and every
  scenario.

## Result

```json
{
  "version": 1,
  "status": "completed",
  "summary": { "pass": 1, "fail": 1, "blocked": 0 },
  "scenarios": [
    {
      "id": "cart-total",
      "title": "Adding two items shows a total of 20",
      "verdict": "fail",
      "message": "Step 4 failed: Expected the element with test id \"total\" to contain \"Total: 20\", but it didn't within 10000 ms.",
      "durationMs": 10412,
      "steps": [
        {
          "index": 3,
          "action": "expect_text",
          "step": { "action": "expect_text", "target": { "testId": "total" }, "text": "Total: 20" },
          "status": "fail",
          "durationMs": 10002,
          "message": "Expected the element with test id \"total\" to contain \"Total: 20\", but it didn't within 10000 ms.",
          "detail": "It showed: \"Total: 30\""
        }
      ],
      "screenshots": [
        { "name": "cart", "path": "screenshots/cart-total--cart.png", "mayShowEnvValues": true }
      ],
      "evidence": {
        "untrusted": true,
        "consoleErrors": [{ "text": "TypeError: x is undefined", "url": "http://127.0.0.1:3000/" }],
        "failedRequests": [
          { "method": "GET", "url": "http://127.0.0.1:3000/api/cart", "status": 500 }
        ],
        "dropped": { "consoleErrors": 0, "failedRequests": 0 }
      }
    }
  ],
  "appOutput": {
    "untrusted": true,
    "text": "listening on 3000\n",
    "bytes": 18,
    "truncated": false
  },
  "timing": { "startedAt": "2026-12-08T12:00:00.000Z", "readyMs": 1840, "totalMs": 24117 }
}
```

(The example shows one step of four.) Every step is listed with `pass`, `fail`, `skipped` (after
a failure) or `blocked` (the time ran out).

A scenario's `verdict` is `pass`, `fail` or `blocked`. Blocked means the scenario couldn't be
carried out, so it says nothing about the app, and never counts as a pass. Its `reason` is one of:

| Reason                | When                                                                       |
| --------------------- | -------------------------------------------------------------------------- |
| `input_invalid`       | The runner input doesn't match the contract (`blocked.errors` says where). |
| `scenarios_invalid`   | The scenario document, or every scenario in it, couldn't be parsed.        |
| `scenario_invalid`    | This scenario couldn't be parsed (`errors`).                               |
| `env_missing`         | A variable in `app.requiredEnv` is missing or empty.                       |
| `checkout_missing`    | The checkout (or `app.cwd`) isn't a directory.                             |
| `setup_failed`        | A setup command exited with an error.                                      |
| `app_exited`          | The app exited before it was ready, or during an earlier scenario.         |
| `app_not_ready`       | The ready check didn't pass in time.                                       |
| `browser_unavailable` | Headless Chromium couldn't start.                                          |
| `host_refused`        | A step failed while a connection to another origin was refused.            |
| `time_limit`          | The run's total time ran out.                                              |
| `runner_error`        | The browser failed in a way the scenario didn't cause.                     |

When nothing could run, `status` is `blocked` and `blocked` gives the reason for the whole run;
every scenario is listed as blocked with it.

## Security

- **Only the given environment.** The app and its setup commands get exactly `env`, plus
  `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` when `env` doesn't set one.
  Nothing from the runner's own environment reaches them. Chromium is launched with an empty
  environment too.
- **Redaction.** Every `env` value is replaced with `[REDACTED]` in everything the runner writes:
  the result (step echoes, messages, details, console text, failed request URLs, app output) and
  its own log lines. A value of 6 characters or more is replaced wherever it appears; a shorter
  one where it stands as a whole token (not next to a letter, digit or `_`). A value's
  URL-encoded and JSON-escaped forms, and each line of a multi-line value, are replaced too.
  Numbers in the result (durations, status codes, counts) are left as they are. Even a refused
  input has its `env` values redacted from the errors.
- **Screenshots** are images, which text redaction can't reach. Each is flagged
  `mayShowEnvValues: true`, and the count is capped by `limits.maxScreenshots`.
- **The app's output is untrusted.** Its stdout and stderr are capped (the first and last halves
  of `limits.maxAppOutputBytes` are kept), stripped of terminal escapes and control characters,
  and kept in `appOutput`, apart from the verdicts. Console errors and failed requests are capped
  in count and length and kept in each scenario's `evidence`. A step's `detail` can quote the
  page, so it's untrusted too; `verdict`, `reason` and `message` are the runner's own.
- **Process groups.** Every command starts in its own process group. When the run ends, the
  runner sends the group SIGTERM, then SIGKILL after 3 seconds, so nothing the app forked
  survives it.
- **Isolation between scenarios.** Each scenario gets a fresh browser context: no cookies, storage
  or service workers carry over.
- **Not here:** the network policy. The runner doesn't restrict where the app or the browser can
  connect; its task's egress rules do. It only reports a refused connection to another origin as
  `host_refused`.

## Tests

```bash
pnpm --filter @lgtmoose/verify-runner test
```

The fixtures in `fixtures/` are tiny Node HTTP servers with no dependencies: `working`,
`seeded-bug` (the cart total counts one item too many), `never-ready` (never listens, and forks a
child to prove the whole group is killed) and `needs-env` (prints its whole environment, then
exits without `SHOP_API_KEY`).

The browser tests run when Playwright's Chromium can start, and are skipped otherwise. With
`LGTMOOSE_TEST_BROWSER=1` a browser that won't start fails them instead. CI's
`verify runner (Chromium)` job installs it with:

```bash
pnpm --filter @lgtmoose/verify-runner exec playwright install --with-deps --only-shell chromium
```
