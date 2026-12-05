---
"lgtmoose": major
---

Cursor is now Grok Build: the `cursor-agent` harness is renamed `grok-build`, and `lgtmoose auth cursor` is now `lgtmoose auth grok-build`. A config with `harness: "cursor-agent"` no longer loads; set `harness: "grok-build"`. The deploy setting `LGTMOOSE_ALLOW_UNVERIFIED_CURSOR` (and the `lgtmoose:allowUnverifiedCursor` context key) is now `LGTMOOSE_ALLOW_UNVERIFIED_GROK_BUILD` (`lgtmoose:allowUnverifiedGrokBuild`).

Personal providers: mark a provider `credentials: "personal"`, with every auth method a person may store in `auth`, and each PR author can store their own credential for it: a Claude token or Anthropic API key (`lgtmoose auth claude --mine`, `api-key --mine --provider anthropic`), a ChatGPT sign-in, Codex access token or OpenAI API key (`codex --mine`, `api-key --mine --provider openai`), or a Grok Build API key (`grok-build --mine`). Their pull requests are reviewed on it, in config order. `lgtmoose auth list --mine` shows yours, and `auth remove --mine` removes them all or one with `--id`. Each personal provider gets a sandbox task definition of its own and its hosts on the egress allowlist; any of them adds the handoff KMS key and its VPC endpoint. Who gets reviewed with personal providers is the access gate's policy (see the access gate's changeset): by default an author with nothing stored isn't reviewed, and a bot's or a fork's pull request is skipped. A config may list only personal providers.

People's credentials are now stored per provider, as `lgtmoose/person/<user id>/<provider id>` (under docker compose, `lgtmoose__person__<user id>__<provider id>`). `provider_usage` rows for a person's attempts carry the personal provider's id beside `person_id`, and a personal provider's cooldown is `person:<user id>:<provider id>`. The `PersonalCredentialProblem` metric gains a `Provider` dimension.

**Moving off `personalCredentials` changes what a limit does.** `personalCredentials: { claude: true }` falls back to the shared providers at once when a person's token hits a limit. A provider with `credentials: "personal"` uses `access.whenLimited`, which defaults to `"next-personal"`: the author's next stored personal provider, then, once every one is limited, the batch waits for one to come free, for up to about 65 minutes (5 minutes between tries, past the hour a used-up plan sits out), then it ends unreviewed, waiting on the author's credentials: it never goes to the shared providers. In a big run only some batches wait (8 of 8 with one personal provider, 7 of 20); the rest try the author's credentials once and, when those are limited, end the same way, and in a very big run (past 150 batches with one personal provider, the verifier's included) the rest end that way without trying. To keep falling back to the shared providers at once, set:

```ts
access: { whenLimited: "shared" },
```

`personalCredentials: { claude: true }` is deprecated. It still works as before, as the personal Claude provider `claude-personal`; a config with both is refused, so remove it when you mark a provider personal. Its tokens are still read from `lgtmoose/person/<user id>`; run `lgtmoose migrate person-secrets` (with `--secrets-dir deploy/compose/secrets/person` under docker compose) to move them to `lgtmoose/person/<user id>/claude-personal`.
