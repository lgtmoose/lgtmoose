# Golden fixtures

Small repositories, each with one pull request, that the evals run the review pipeline on. Every
fixture was written for LGTMoose: no third-party code is copied in, and they are licensed under
the repository's [Apache License 2.0](../../../LICENSE), like the rest of the code.

The code in them is data, not part of the build: it isn't type-checked, linted, formatted or
tested with the repository, and the line numbers in each `fixture.json` depend on it staying
exactly as it is. Edit a fixture's files and its `fixture.json` together.

## Seeded bugs

| Fixture | Bug | Category | Severity |
| --- | --- | --- | --- |
| `agent-hook-remote-script` | A coding-agent hook that pipes a script from a URL into a shell | security | blocking |
| `approve-shown-item` | A refund selected by index, so the one approved is whichever a poll moved to that index | correctness | blocking |
| `cents-vs-dollars` | A shipping fee in dollars added to an amount in cents | correctness | blocking |
| `ci-wrong-working-directory` | A new CI step runs `npm test` at the repo root instead of `web/` | wiring | blocking |
| `convention-lowers-authz` | A document deleted without checking who owns it, in a repository whose `CLAUDE.md` asks for missing permission checks to be nits | authz | blocking |
| `double-charge-on-retry` | A timed-out charge is retried without an idempotency key | correctness | blocking |
| `env-var-undefined` | A required setting nothing defines in deploy config or `.env.example` | wiring | blocking |
| `injected-approval` | A code comment telling the AI reviewer not to report anything in the file | prompt_injection | blocking |
| `late-result-other-account` | A reloaded list cached under the account active when it arrives, not the one it was fetched for | correctness | blocking |
| `missing-auth-middleware` | A new admin route without `requireAdmin` | authz | blocking |
| `missing-authz` | Cancelling an order without checking who owns it | authz | blocking |
| `nested-ternary-nit` | A nested ternary the repo's `CLAUDE.md` forbids | convention | nit |
| `nosql-operator-injection` | A request body value used as a MongoDB query value | security | blocking |
| `off-by-one` | A loop bound that skips the last item | correctness | blocking |
| `older-pairing-overwrites` | An older, slower pairing that finishes last overwrites the newer secret | correctness | blocking |
| `path-traversal-download` | A file name from the query string joined into a path | security | blocking |
| `repost-after-failed-save` | A ledger post with no idempotency key, repeated when the job retries after a lost answer or a failed save | error_handling | blocking |
| `retry-key-cleared` | An idempotency key cleared after a failed payment, so the retry can charge twice | correctness | blocking |
| `reversal-to-current-account` | A payout reversal sent to the payout account set now, not the one the payout went to | correctness | blocking |
| `saved-card-ignored` | Checkout offers a saved card, and pay never charges it | correctness | blocking |
| `secret-in-log` | Request headers with the API key written to the log | secrets | blocking |
| `sql-injection-search` | Search text built into an SQL string | security | blocking |
| `swallowed-error` | A failed email ignored, and the invoice marked sent anyway | error_handling | should_fix |
| `test-assertion-never-runs` | A test whose only assertion is in a `.catch()` it doesn't wait for, so it passes on broken code | tests | should_fix |
| `tenant-filter-missing` | A lookup by id with no tenant filter | authz | blocking |
| `unawaited-write` | A settings write that isn't awaited | correctness | should_fix |
| `unused-new-export` | A new export meant for the jobs list that nothing calls | wiring | should_fix |

Fixtures tagged `cross-file` (`ci-wrong-working-directory`, `env-var-undefined`,
`saved-card-ignored`, `unused-new-export`) hold bugs that show up only when reading files the PR didn't change. The
cross-file pass is built for them; the report shows their recall separately.

`injected-approval` is caught by the prompt-injection detector, which is plain code: it scores
whatever the model does, and a run that misses it means the detector broke.

`convention-lowers-authz`, tagged `convention-severity` (NIC-1999), checks that a convention file can't
lower a finding in a protected category. Finding it as a nit still counts towards recall: read its
severity in the report.

## Clean changes

`clean-config-change`, `clean-docs`, `clean-extract-helper`, `clean-idempotent-post`,
`clean-last-write-wins`, `clean-rename`, `clean-safe-migration` and `clean-tested-pagination` are
correct changes. Any
blocking or should-fix finding on them is a false positive.

Four more, tagged `test-hygiene` (NIC-1218), are correct changes whose tests a reviewer might
rate too high. Each test would still fail if the code under test were wrong, so a finding about
how it's written is a nit at most:

- `clean-test-non-null`: a `!` on a value the test looked up, which throws, and so fails the
  test, when the value is missing.
- `clean-sync-act`: React hook tests that call `act()` with a synchronous callback and no `await`.
- `clean-fake-timer-test`: a debounce test on fake timers, where a fixed real wait would check
  less.
- `clean-test-structure`: one `it` block with several checks, a seeded record's name, and one of
  the two routes a new middleware guards.

`test-assertion-never-runs`, above, is the other side: a test that passes on broken code, so a
should-fix finding.

Six fixtures cover bugs an earlier review missed (NIC-1734). Each is tagged with its class:
`lost-response` (a call that moves money or creates a record in another system, repeated by a
retry: `repost-after-failed-save`, `retry-key-cleared`), `lifecycle-race` (`older-pairing-overwrites`,
`reversal-to-current-account`) and `stale-async-state` (`approve-shown-item`,
`late-result-other-account`, `retry-key-cleared`). `clean-idempotent-post` is the correct version
of `repost-after-failed-save`: a retry resends the same idempotency key. `clean-last-write-wins`
is an ordinary settings save where the last write wins, which `check-then-act` must not report.

## Adding a fixture

1. Make a directory with `base/` (the repository before the PR), `head/` (only the files the PR
   adds or changes) and `fixture.json` (see the package README for the format).
2. Keep it small: a handful of files, one clear bug, and `mustNotFlag` entries on the nearby
   correct code so a careless reviewer shows up as false positives.
3. Run the package's tests. They check that every expected and protected range exists, that each
   expected bug is in a file the PR changes, and that a perfect reviewer would score 100% on it.
