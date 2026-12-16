# @lgtmoose/verify-runner

The executor for opt-in verify runs. It starts a pull request's app, carries out scenarios in
headless Chromium, and writes one result. It trusts neither the app nor the scenarios: the app is
untrusted pull request code, and the scenarios are written by a model.

```bash
verify-runner <input.json> <result.json>
```

Exit codes:

| Code | When                                                                              |
| ---- | --------------------------------------------------------------------------------- |
| 0    | A result was written, whatever its verdicts.                                      |
| 2    | The input was refused (`input_invalid`). A blocked result is still written.       |
| 3    | SIGTERM, SIGINT or SIGHUP stopped the run (`stopped: true`). A result is written. |
| 1    | No result could be written (bad usage, or the result file couldn't be written).   |

Screenshots go in `screenshots/` next to the result.

This package is the executor. Its image (`Dockerfile`, with Playwright's Chromium headless
shell) runs twice in each verify runner task, beside the app's container, with no task role, its
own security group and egress proxy: see [the runner](../../docs/verify.md#the-runner).
`src/task.ts` picks the part from `LGTMOOSE_VERIFY_PART`. `fetch` GETs the checkout, or after a
setup task the `/work` it packed (unpacked into `/work`), and the
input, which the control task wrote with the run's environment in its `env` (redacted like any
other `env` value) and the run's `nonce`, and writes the app's start script to `/work/run`, which
sets the variables for the app; the app's container runs it in the deployment's base image.
`executor` watches the app's output and exit code in `/work/run` (`src/app-container.ts`),
carries out the scenarios, and PUTs the result with the input's `nonce` copied into it. The app
never mounts the input's volume, so it can't learn the nonce.

The image also runs twice in each verify setup task (`src/setup-task.ts`, NIC-1382; see
[setup tasks](../../docs/verify.md#setup-tasks)). `setup-fetch` GETs the checkout and the setup
input (the setup commands only) and writes the setup script to `/work/run`
(`src/setup-container.ts`). `carrier`, once the setup container has stopped, packs
`/work/checkout` and `/work/home` when setup succeeded and PUTs them. It counts the bytes as it
packs and stops at 4 GiB, exiting 11; a disk that fills first is its own failure, exit 1.

## Scenarios

Scenarios use the format in [`@lgtmoose/verify-scenarios`](../../packages/verify-scenarios),
version 2. Version 1 documents still run; they have no `fromEnv`.

```json
{
  "version": 2,
  "scenarios": [
    {
      "id": "cart-total",
      "title": "Adding two items shows a total of 20",
      "steps": [
        { "action": "navigate", "url": "/" },
        { "action": "fill", "target": { "label": "Quantity" }, "value": "2" },
        { "action": "click", "target": { "role": "button", "name": "Add to cart" } },
        { "action": "screenshot", "name": "cart" },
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
| `fill`           | `target`, and `value` or `fromEnv` (version 2)            |
| `select`         | `target`, `option` (an option's value or label)           |
| `press`          | `key` (`Enter`, `Tab`, `a`, `Control+A`...), `target?`    |
| `wait_for`       | `target`, `state?` (`visible`, `hidden`, `attached`, ...) |
| `expect_visible` | `target`                                                  |
| `expect_text`    | `target`, `text`, `exact?`                                |
| `expect_url`     | `url`, `match?` (`exact` or `prefix`)                     |
| `expect_status`  | `url`, `status`, `method?` (`GET` or `HEAD`)              |
| `screenshot`     | `name`, `fullPage?`                                       |

A `fill` step types `value` as written, or the value of the run's `env` variable that `fromEnv`
names. `fromEnv` takes only a name that starts with `VERIFY_LOGIN_` and goes on with 1 to 64
capital letters, digits or underscores (`VERIFY_LOGIN_PASSWORD`). The value is an `env` value, so
it's redacted from the result like every other. Before the scenario starts, the runner blocks it as
`env_missing` when the variable is missing or empty, and as `env_value_short` when its value has
fewer than 8 characters, not counting leading and trailing whitespace. The step echo and messages
name the variable, never its value. Every screenshot taken after the step masks the field.

A `target` is one of `{ "role", "name"?, "exact"? }`, `{ "label", "exact"? }`,
`{ "text", "exact"? }` or `{ "testId" }`. The runner builds Playwright's `getByRole`, `getByLabel`,
`getByText` and `getByTestId` from it, which match their argument as plain text. Nothing in a
scenario is ever run as code.

Parsing refuses:

- unknown actions and unknown fields, at every level, and `fromEnv` in a version 1 document;
- a `fill` with both `value` and `fromEnv`, or neither, and a `fromEnv` name without the
  `VERIFY_LOGIN_` prefix;
- CSS and XPath selectors (a `css` or `xpath` field is an unknown field), a selector given as a
  string, a role that isn't an ARIA role, and a test id that isn't a plain identifier. Text that
  only looks like selector-engine syntax, such as `{ "text": "Next >>" }`, is fine: `getBy*`
  matches it as text;
- `javascript:`, `data:` and every other non-http(s) URL, protocol-relative URLs, backslashes,
  and credentials in URLs;
- absolute URLs that aren't on the app's own origin (`app.baseUrl`); paths such as `/cart` are
  the normal form;
- script markup (`<script`) and script URLs in any text (so a scenario can't type an XSS
  payload into a form), and control and invisible characters (the set the runner strips from page
  text, below);
- more than 20 scenarios, more than 40 steps, text over 500 characters, URLs over 2048, and a JSON
  document over 256 KiB.

The runner parses each scenario on its own, so one that's refused is reported as blocked
(`scenario_invalid`, with the parse errors) while the others still run. Parse errors are the
parser's own words. The only scenario text they quote is an unknown field's name, at any level
(a step, or its `target`), and only when it's short and identifier-like (`"force"`); any other
is described by its length. A URL's scheme is named only when it's a well-known one (`file:`);
any other is refused as "must use the http or https scheme". Each error is
stripped of control and invisible characters and cut to 300 characters, and there are at most 20
(plus a count of the rest).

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
  "env": { "DATABASE_URL": "postgres://test:test@db.example/test" },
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
- `app.baseUrl`: the app's origin: http on loopback (`127.0.0.1`, `localhost` or `[::1]`). https
  isn't accepted: an app on loopback would serve a certificate nothing trusts, and the runner
  never turns certificate checks off, in the ready probe or in the browser.
- `app.requiredEnv`: variables that must be set and non-empty, or the run is blocked before the
  app starts.
- `ready`: a `url` (a path or a URL on the app's origin) that answers 2xx or 3xx, or a `port` that
  accepts a connection, and how long to wait for it. Each probe gets at most 2 seconds, and none
  runs past the timeout, so an app that answers slowly can't hold the run.
- `env`: the app's whole environment. Every value is redacted from the result, so keep values
  that also appear as ordinary text (a port number such as `3000`) out of it where you can: a
  short value is redacted wherever it stands as a whole token.
- `limits`: all optional; the defaults are shown. `totalTimeoutMs` covers setup, start-up and every
  scenario.
- `nonce`: optional. The runner ignores it; in a verify run task, the executor copies it into the
  result, so the control task can tell the result is that run's.

In a verify run task (`LGTMOOSE_VERIFY_APP_DIR` set), the app's container runs `app.setup` and
then `app.start` from its start script, so setup time counts against `ready.timeoutMs` too.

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
      "message": "Step 5 failed: Expected the element with test id \"total\" to contain \"Total: 20\", but it didn't within 10000 ms.",
      "durationMs": 10412,
      "steps": [
        {
          "index": 4,
          "action": "expect_text",
          "step": { "action": "expect_text", "target": { "testId": "total" }, "text": "Total: 20" },
          "status": "fail",
          "durationMs": 10002,
          "message": "Expected the element with test id \"total\" to contain \"Total: 20\", but it didn't within 10000 ms.",
          "detail": "It showed: \"Total: 30\""
        }
      ],
      "screenshots": [
        { "name": "cart", "path": "screenshots/01-04-cart.png", "mayShowEnvValues": true }
      ],
      "evidence": {
        "untrusted": true,
        "consoleErrors": [{ "text": "TypeError: x is undefined", "url": "http://127.0.0.1:3000/" }],
        "failedRequests": [
          { "method": "GET", "url": "http://127.0.0.1:3000/api/cart", "status": 500 }
        ],
        "refusedOrigins": [],
        "dropped": { "consoleErrors": 0, "failedRequests": 0, "refusedOrigins": 0 }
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

(The example shows the last of the scenario's five steps above.) A scenario that ran lists every
step:

- `pass` or `fail` for each step that ran;
- `blocked` for the step during or before which the run's time ran out or the run was stopped;
- `skipped` for every step after a failed or blocked one, and for every step not reached when the
  browser failed under the scenario (`runner_error`), which can be all of them.

A scenario blocked before it could run (by the run as a whole, or refused when parsed) lists no
steps.
A screenshot's path is unique by position: `<scenario>-<step>-<name>.png`, numbered from 01. Its
name is the scenario's text, so it's redacted like the rest of the step echo: a name that holds an
env value is `[REDACTED]` in the result and `redacted` in the file name.

Scenario ids in the result are unique. The first parsed scenario with an id keeps it, and a
refused scenario keeps a well-formed id that no parsed scenario uses. Any other scenario, such as
a duplicate, gets `<id>#<position>` (or `scenario#<position>`). `#` can't appear in a valid id, so
these never collide with one.

A scenario's `verdict` is `pass`, `fail` or `blocked`. Blocked means the scenario couldn't be
carried out, so it says nothing about the app, and never counts as a pass. Its `reason` is one of:

| Reason                | When                                                                                                                                                                                                                                                                                         |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input_invalid`       | The input doesn't match the contract (`blocked.errors` says where), or an argv setup or start command couldn't be started (not found, not executable). A string command runs under `sh`, so a missing program there exits 127: `setup_failed` for setup, `app_exited` for the start command. |
| `scenarios_invalid`   | The scenario document, or every scenario in it, couldn't be parsed.                                                                                                                                                                                                                          |
| `scenario_invalid`    | This scenario couldn't be parsed (`errors`).                                                                                                                                                                                                                                                 |
| `env_missing`         | A variable in `app.requiredEnv`, or one a `fill` step's `fromEnv` names, is missing or empty.                                                                                                                                                                                                |
| `env_value_short`     | A variable a `fill` step's `fromEnv` names has fewer than 8 characters, leading and trailing whitespace aside.                                                                                                                                                                               |
| `checkout_missing`    | The checkout (or `app.cwd`) isn't a directory.                                                                                                                                                                                                                                               |
| `setup_failed`        | A setup command exited with an error.                                                                                                                                                                                                                                                        |
| `app_exited`          | The app exited before it was ready, or during an earlier scenario.                                                                                                                                                                                                                           |
| `app_not_ready`       | The ready check didn't pass in time.                                                                                                                                                                                                                                                         |
| `browser_unavailable` | Headless Chromium couldn't start.                                                                                                                                                                                                                                                            |
| `host_refused`        | A step failed, and it depended on another origin that was refused (see below).                                                                                                                                                                                                               |
| `time_limit`          | The run's total time ran out: during setup, during the ready wait (when it, not `ready.timeoutMs`, was the shorter limit), or before or during the scenario (a step cut short by it is blocked, not failed).                                                                                 |
| `aborted`             | SIGTERM, SIGINT or SIGHUP stopped the run before or during the scenario.                                                                                                                                                                                                                     |
| `runner_error`        | The browser or the runner failed in a way the scenario didn't cause, the browser or the page closing or crashing during a step included. The message gives only the error's kind or Playwright's first line, cleaned.                                                                        |

In a verify run task, the runner doesn't run setup itself: a failing setup command ends the app's
container, which reads as `app_exited` (or `app_not_ready`), never `setup_failed`.

When the run as a whole is blocked (nothing could run, or it was stopped), `status` is `blocked`
and `blocked` gives the reason. Scenarios that had already finished keep their verdicts, and every
other scenario is listed as blocked with that reason.

When a stop signal was received at any point, the result has `"stopped": true` and the runner
exits 3, whatever else happened. A run that wasn't blocked is blocked as `aborted`. A run already
blocked for another reason (a setup command that failed as the signal came, or the runner's own
failure, `runner_error`) keeps that reason, and its message ends with "The run was stopped." A
signal that arrives once the result is made, while it's written, still makes the runner exit 3,
though the result doesn't record it.

**`host_refused`.** A refusal is a connection refused, a proxy or tunnel failure, or a name that
didn't resolve (`net::ERR_NAME_NOT_RESOLVED`, which is how a network without DNS for a host refuses
it), for a host off loopback other than the app's. Loopback is `127.0.0.0/8`, `[::1]`, `localhost`
and every name under it (`app.localhost`), with or without a trailing dot, as Chromium resolves
them, the unspecified addresses `0.0.0.0` and `[::]`, which connect to the local host on Linux, and
`127.0.0.0/8` as an IPv4-mapped address (`[::ffff:127.0.0.1]`). Nothing on loopback is behind the
egress policy, so a refused connection there is the app's own failure and is never counted. A failed
scenario is blocked only when the failing step depended on a refusal. That means one of these was
refused during the failing step or the step before it:

- a navigation of the page itself (not of an iframe);
- a WebSocket;
- a data request: `fetch`, XHR or EventSource. Analytics sent this way count too, since the runner
  can't tell them apart from the page's own data.

A refused stylesheet, font, image, script, iframe or `navigator.sendBeacon` ping never excuses a
failure. Refused origins are listed in `evidence.refusedOrigins`, the first 20 distinct ones,
each cut to 1000 characters; `evidence.dropped.refusedOrigins` counts the other distinct origins.
The runner remembers at most 200 distinct origins a scenario; past that, each refusal of an origin
it doesn't remember is counted, and an origin not cleaned within the evidence budget (see
Security) is counted too. The scenario's `message`
names no host, since the page chose it: it says a host the step needed was refused.

## Security

- **Only the given environment.** The app and its setup commands get exactly `env`, plus
  `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` when `env` doesn't set one.
  Nothing from the runner's own environment is passed to them. Chromium is launched with an empty
  environment too. Run on its own, this keeps values out by accident, not by force: the runner
  starts the app as its own user, so the app can read the runner's environment
  (`/proc/<pid>/environ`) and the input file, which holds every `env` value; and Chromium runs
  without its own sandbox. In a verify run task the app runs in its own container instead
  (NIC-1358): it mounts only `/work` and its own `/tmp`, never the volume the input is downloaded
  to, and gets the `env` values from the start script fetch writes, on top of its base image's
  environment. It still shares the task's network and `/work` with the executor (see
  [Security](../../docs/verify.md#security)). An `env` value, a command or an argv holding NUL
  is refused as `input_invalid`, with a message that doesn't quote it. The input
  is checked before the redactor is built, and the redactor of a refused input reads only as many
  `env` values, and only as long, as a valid input may hold, so an `env` past the limits is
  refused as `input_invalid` too. Node's own
  spawn errors, which can quote a value, are never written: the runner says what went wrong in its
  own words.
- **Redaction.** Every `env` value is replaced with `[REDACTED]` in what the runner writes. That
  covers:

  - the scenario text echoed in steps, and titles;
  - the page and app text: step details, console text, failed request URLs and errors, and app
    output;
  - whatever the runner's messages and log lines quote from the scenario or the page.

  The runner's own words (such as "exit code 3"), enums (`verdict`, `reason`, `status`,
  `action`...), ids, paths and numbers are never redacted, so a short value such as `pass` or `1`
  can't blank them out.

  - **Length.** A value of 6 characters or more is replaced wherever it appears. A shorter one is
    replaced only where it stands as a whole token, not next to a letter, digit or `_`.
  - **Forms matched:**
    - as it is, and JSON-escaped (decoded in a view of the text, so a JSON-escaped value needs no
      form of its own);
    - percent-encoded, fully or partly, with or without `+` for a space (as `fetch`, `encodeURI`
      and GET forms write it);
    - with backslash escapes: `\uXXXX`, `\xXX`, and the single-character escapes of JSON and
      JavaScript (`\/` as PHP writes it, `\"`, `\'`, `\\`, `\n` ...); and escaped twice, in
      text that wasn't percent-encoded, so JSON inside JSON and a value Python's `ensure_ascii`
      escaped and then escaped again (`\\u00e9`) are caught too;
    - percent-encoded twice (a URL holding the value, itself encoded into a `next=` parameter);
    - with percent encoding and backslash escapes mixed in one value (`secr\u0065t%76alue`);
    - for values of 6 characters or more, base64 (standard and URL-safe), at any of the three
      alignments inside longer base64, with the characters that also hold the bytes around the
      value left as they are, and wrapped at 64 or 76 columns, as `openssl base64` and `base64`
      write it;
    - each line of a multi-line value (lines ended by LF, CRLF or CR alone), trimmed, in every
      form of text the whole value is matched in (as it is, and plain with its whitespace
      collapsed, and decoded from the text the same ways), but not its base64 on its own. A
      line under 6 characters isn't matched on its own; a short value's forms are matched only
      as a whole token, however long a form is;
    - trimmed, and with each run of whitespace inside it matching any run of up to 8 whitespace
      characters, so a value with a trailing space or `\r` that the app trims, or a tab that a
      page's text shows as a space, is still caught. The trimmed value's base64 is matched too
      (a trimmed password sent as Basic auth).
  - **Plain text first, then one search.** Page and app text is made plain before anything
    searches or cuts it, in one pass: terminal escapes and control strings go whole, with what
    they carry, and so do controls and invisible characters (see "The app's output is untrusted"
    below). Detection, redaction and cuts then work on the plain text only, and nothing maps a
    match back to the original. So a value split by a zero-width character or a terminal escape
    (`db-pa`, `ESC [0m`, `ssword`) is joined before it's searched and caught, even when it's
    encoded too; a hidden payload, such as an OSC 8 link's target or a window title, never reaches
    the output, a value in it included; and a cut can't fall inside an escape. The plain text is
    searched as it is and decoded in every way above, and with the line breaks of wrapped base64
    joined: only inside a block, after exactly 64 or 76 base64 characters at the end of a line and
    before another. Each match is marked over the plain text as it's found (4 bytes a character,
    however many matches there are), and the marks are applied once. So a value that holds
    another value (a database URL and its port) is caught whole even when it's split: no match is
    applied before the others are found. Overlapping values are replaced as one stretch. An
    escape written right before a value can read the value's first characters as its own (`ESC [`
    directly before `K...`, where the `K` ends the escape, or ESC alone before `[b...`, which
    begins a CSI sequence ended by the `b`): what's left of each long form (the value, its plain,
    trimmed and collapsed forms, its lines and its base64) is matched too. A step's `detail` is cleaned before its whitespace is collapsed, so a character that is
    stripped (U+FEFF, U+2028) never shows as a space inside a value.
  - **One margin.** The longest stretch of text one value can take up, in any form (see below), is
    the margin. Where reading stopped short of the end of a text, part of a value can run past
    it, and no form matches that part any more. So what's shown always stops that margin short of
    where reading stopped (where bytes of the app's output were dropped, too), and a value that
    runs across where it stops is left out whole. The margin is counted in the plain text, so
    nothing that was taken out (a run of invisible characters inside a value) counts, and a short
    value such as `1` beside a long one doesn't change it.
  - **Caps.** Text shown is at most its cap (plus the `…` or the line that marks a cut), even when
    redaction made it longer than the cap, and a cut never goes through a `[REDACTED]` marker: it
    moves back before one.
  - **Page text.** `cleanCut` reads the cap plus the margin, more while the plain text is shorter
    than the cap, but never more than 4 Mi characters plus the margin. So a page that logs megabytes
    costs no more than one that logs a line.
  - **The app's output.** Each end of the output keeps a fixed number of raw bytes: half the cap,
    the margin in bytes (up to 4 MiB), and 1 MiB of slack for output that redaction or stripping
    shortens. With the cap at most 1 MiB, an end never holds more than 5.5 MiB, and a write only
    copies bytes, so a flood of output can't exhaust memory or hold up a signal. The output is
    read once the app and the browser have been stopped. Each end is read in a window that
    doubles until its cleaned text, less the margin, holds half the cap, or until it holds the
    whole end. Each window is made plain, then searched whole, once; then only as much of it is
    rendered as the cut needs. An escape or control string that the window's end cuts short is
    taken out to that end. Where the window starts at a cut (the tail's start), what's left of a
    control string before its end, or of a CSI sequence, is taken out too, so a cut shows no part
    of an escape and no part of a link's target. Output that's read whole (under the cap, or where the two ends meet) is searched
    once too. The work is done in small steps of at most 64 Ki characters each (decoding, making
    the text plain, each search, the render), and the read yields to other events once 20 ms
    have passed since it last did, on one clock for the whole read, so a signal is seen within
    about that long. The read has 15 seconds. A stop signal that arrives
    while it reads, or the end of that time, stops it: then none of the output is shown, only a
    line that says how many bytes weren't read and why. A signal that came before the read
    doesn't stop it. 20 MB of output with a 32 KiB value and short values on every token reads in
    about a second, with a few hundred megabytes at most (a test holds it to 768 MB). A flood of escape or control-string introducers is read in linear time: 4 Mi
    characters of U+0090 take about a second.
    Output that strips to almost nothing (a flood of control characters), or a margin larger than
    an end keeps (values hundreds of kilobytes long in total), shows less than the cap.
  - **The longest form.** A character of a value can stand for up to 36 characters of text (a
    `\uXXXX` escape escaped again, or a 4-byte character percent-encoded twice), and a space in
    a value for a run of up to 8 whitespace characters, each up to 36. The margin is counted from the forms themselves, base64
    included.
  - **Cost per place.** Forms are indexed by their first 6 characters: for each start, the
    distinct lengths of the forms that have it. Each place in the text looks up its start, then
    each length once: a form of up
    to 32 characters by the text of that length there, a longer one by a hash of that stretch of
    the text, in constant time. So a place costs one lookup per distinct length in its group,
    not one compare per form, and the index holds one entry per start: a value that repeats one character (4 KiB of zeros, in a page of
    zeros) is found in linear time, and so is an indented value whose thousand lines start with
    the same spaces (each line is matched trimmed, too). The work is linear in the text times
    the number of distinct lengths that share a start. Each line gives at most 5 forms (as it
    is, plain and collapsed, and what three shapes of escape leave of it), and k distinct
    lengths that share a start need lines adding up to about k²/10 characters, so a value of n
    characters gives at most about √(10n): about 570 for a value of 32 KiB built for it, about
    6,000 for all the env a 4 MiB input can hold. An ordinary value has one or two lengths per start. The forms that
    share a start are hashed, in steps, the first time the text holds its first characters, so the many
    forms that never come up (a PEM key's base64 at each alignment) cost nothing.
  - **Building it.** The worst env a valid 4 MiB input can hold (94 values of 32 KiB of short
    lines, each with a zero-width space, a run of spaces and a tab) is indexed in about 2 to 3
    seconds, holding under 200 MB (a test holds it to 512 MB). A run builds it in steps that let
    other events in, so a signal during the build stops the run.
  - **Any length.** The matcher is a plain multi-string search, not a regular expression, so a
    value of any length allowed (32 KiB) works, and no error can quote a value. Nothing takes one
    argument per form, so hundreds of thousands of forms (the lines of 200 values, and what an
    escape leaves of each) don't overflow the stack. Each lookup counts as work, so a group of
    many lengths still gives the event loop a turn.
  - **Not covered:** other encodings (hex, HTML entities, compression or encryption), a value the
    app deliberately transforms (reversed, or split across lines other than wrapped base64), a value percent-encoded and then
    backslash-escaped, so that the `%` itself is escaped (`secr\u002565tvalue`), escapes or percent
    encoding nested deeper than listed above (escaped three times, percent-encoded three times, or
    escaped twice inside percent encoding), a short value inside a longer word or written right
    against a long value (`<long value>1`, where the `1` isn't a whole token), the base64 of a short
    value, a value split by an escape that reads one of its characters as its own (`ESC` written
    right before a letter inside the value), the first characters an escape takes from a value's
    percent-encoded or backslash-escaped form (those are matched by decoding, not as forms), and an escape or invisible character that is itself encoded inside a value (`\u200b` or `%E2%80%8B` for
    a zero-width space, a surrogate pair split around an escape), and a value that holds a
    character the plain text leaves out (a zero-width space, DEL, a C1 or C0 control other than
    tab and newline) when it's also printed escaped (JSON-encoded with a control such as `\f`
    escaped, or with the left-out character escaped while its whitespace is changed). Those
    take a value built from unusual characters; a value printed in a normal way is covered
    above. A value escaped and then
    percent-encoded (`%5Cu0065`) is caught. Redaction is a guard against accidental leaks, not
    against an app that's trying to leak.

- **Screenshots** are images, which text redaction can't reach. Each is flagged
  `mayShowEnvValues: true` and written with mode 0600, like the result, set explicitly, in a
  `screenshots` folder that the runner creates with mode 0700. A folder that was already there
  keeps its own mode. At the start of each run, on every path (an input it refuses, or a run
  stopped before it starts, too), the runner removes its own earlier screenshots
  from that folder (files named like `01-08-cart-total.png`), and nothing else, so screenshots
  from an earlier run never sit beside a new result. The count is capped by
  `limits.maxScreenshots`, and only screenshots actually taken count against it.
- **The app's output is untrusted.** Its stdout and stderr are capped (the first and last halves of
  `limits.maxAppOutputBytes` are kept, cut by bytes at a character boundary), and stripped of
  terminal escapes (OSC sequences, such as a title or an OSC 8 hyperlink, and DCS, SOS, PM and APC
  strings go whole, with what they carry: an OSC string ends at BEL or ST, and the others only at
  ST, so a BEL inside one is part of what it carries; one the text cuts short goes to the end), C0 and C1 controls, and invisible characters: every
  format character (bidirectional, zero-width, the soft hyphen, tag characters, annotation marks),
  every default-ignorable character (the variation selectors, U+FE0F included, so an emoji shows in
  its default style; the combining grapheme joiner; the Mongolian free variation selectors; Hangul
  fillers), the line and paragraph separators, and lone surrogates. The scenario format refuses the
  same characters. It's kept in `appOutput`, apart from the verdicts. Console errors and failed
  requests are cleaned the same way, capped in count and length, and kept in each scenario's
  `evidence`. They're held raw while the scenario runs, each text a copy of its first 256 KiB (so a
  16 MB console error doesn't stay in memory), and cleaned once it ends, refused origins included.
  Cleaning yields between items, so it sees a stop signal, and has its own budget for each scenario:
  2 seconds, cut short by the run's deadline, but at least half a second. The budget holds inside an
  item too: an item still being cleaned when it runs out is dropped. What isn't cleaned by then, or
  once the run is stopped, is dropped and counted in `evidence.dropped`, never shown raw. A step's
  `detail` can quote the page, so it's untrusted and cleaned too, within a second: past that, it
  says only that it couldn't be cleaned in time. `verdict` and `reason` are the runner's own.
  `message` is the runner's wording, and quotes only the scenario's own text (a selector, an
  expected text, a URL path), redacted. It never quotes the page or the app: not an error, not a
  hostname. A `host_refused` message says a host was refused, and `evidence.refusedOrigins` says
  which.
- **Process groups.** Every command starts in its own process group. When a command or the run ends,
  the runner sends the group SIGTERM, waits up to 3 seconds for the whole group to exit (not only
  the process it started), then sends SIGKILL to whatever is left. A setup command's leftover
  background processes get the same once the command exits: a setup step can't leave a process
  running beside the app. A group that's already gone gets no signal, since its id can be reused,
  and the same check comes before every SIGKILL. If the runner itself dies without running its exit
  handlers (out of memory, or SIGKILL), a small reaper process it started, in a group of its own,
  sees its pipe to the runner close and SIGKILLs every group still running. It forgets a group as
  soon as that group's leader exits (the runner itself still stops what's left of it). If the reaper
  can't start, the runner says so on stderr and goes on. Run the runner under an init
  (`docker run --init`, or tini as PID 1), so the reaper and anything orphaned are reaped. Chromium
  exits by itself when its pipe to the runner closes. A process that leaves the group (with
  `setsid`, or by daemonizing into a new session) escapes this. Containing those is the runner's
  container's job (NIC-1321): it is torn down after every run.
- **Signals.** SIGTERM, SIGINT and SIGHUP stop the run at once, in any phase: setup, the ready
  wait or a step. Every process group is stopped, unfinished scenarios are blocked as `aborted`,
  the result is written with `"stopped": true`, and the runner exits 3. Any signal received does
  this, whenever it came: a run that ended before it is blocked as `aborted` (its scenarios keep
  their verdicts), and a run already blocked for another reason keeps that reason, with a note
  that it was stopped. The app's output is still read when the signal came first; a signal that
  arrives while the output is read cuts the read short, and the output is shown only as a line
  that says it wasn't read. Chromium is launched without Playwright's own
  signal handlers, so a signal never closes the browser under a running step.
- **Isolation between scenarios.** Each scenario gets a fresh browser context: no cookies, storage
  or service workers carry over.
- **Not here:** the network policy. The runner doesn't restrict where the app or the browser can
  connect; its task's egress rules do. It only reports a refusal as `host_refused` when a failing
  step depended on it.

## Tests

```bash
pnpm --filter @lgtmoose/verify-runner test
```

The fixtures in `fixtures/` are tiny Node HTTP servers with no dependencies: `working`, `seeded-bug`
(the cart total counts one item too many), `never-ready` (never listens), `slow-headers` (answers a
byte every 500 ms and never finishes its headers), and `needs-env`. Without `SHOP_API_KEY`,
`needs-env` prints its whole environment and exits. With it, it leaks the key every way it can: in
its output (raw, encoded, base64, escaped), on the page, in console errors, in a raw `fetch` and in
a GET form. `working` and `never-ready` can fork a child, to prove the whole group is killed both
when a run ends normally and when it's stopped. A fixture never outlives its test
(`fixtures/lifetime.mjs`): it exits once the process that started it is gone, and after five minutes
in any case; the child it forks stops after two minutes. The test files also stop every process
group a run started, and every runner they started, when they end, even after a failed or timed-out
test.

The tests cover every blocked reason (`time_limit` during setup, the ready wait and a step;
`runner_error` with a browser that fails under the scenario, and with one closed during a step;
`app_exited` after the app exits mid-run; the app's group killed when the runner dies of SIGKILL), a
seeded fuzz test of redaction (random values, ASCII, Cyrillic, CJK and emoji, 21 encodings, values
inside values, short values as tokens of their own, filler, caps, chunked output, and megabytes of
output with values where bytes are dropped; what it checks decodes percent encoding, escapes and
base64 at every alignment), a bound on the memory and time a large log takes to read, floods of
control-string introducers read in linear time (twice the text, twice the work), cuts that fall
anywhere inside a CSI sequence or an OSC 8 link at either end of the output, a value split by an
escape, what's left of a value or its base64 after an escape takes its first characters, no
step of the output read doing more than 64 Ki characters of work (each pass reports the work it
did since its last step, and about 3 MB is driven through each pass: the hashed path with a form
longer than a step, percent decoding, unescaping twice, the collapsed view and rendering many
matches; disabling any one pass's step fails a test), a redactor from about 218k line forms before what an escape leaves of each, an indented value
of 1000 lines matched in work linear in the text, each lookup in a group counted as work,
`envValuesOf` keeping every value a valid input holds and no more, an input
it refuses blocked as `input_invalid` with a huge `env`, a deadline seen at the first
step past it, whichever step that is, the read's 20 ms pacing on a mocked clock and a signal seen
at the next paced check, the reaper forgetting a group when its leader exits, `ready.port`, the caps on console
errors and failed requests and their dropped counts, page errors, each step option (`expect_url` by
prefix, `wait_for` hidden and detached, `press` on a target, a full-page screenshot), private
screenshots, only the runner's own old screenshots removed from a reused folder (on early returns
too), the process group's grace period, signals during setup, the ready wait, a step and while the
output is read, the CLI's exit codes and that a result is always written, Chromium's empty
environment, and redaction in every encoding above. They also cover each kind of refused request: a
fetch and a WebSocket excuse a failing step; an iframe, a `sendBeacon` ping, images and anything on
loopback don't. Third-party hosts are `*.invalid` names, which never resolve.

The browser tests run when Playwright's Chromium can start, and are skipped otherwise. With
`LGTMOOSE_TEST_BROWSER=1` a browser that won't start fails them instead. CI's
`verify runner (Chromium)` job installs it with:

```bash
pnpm --filter @lgtmoose/verify-runner exec playwright install --with-deps --only-shell chromium
```
