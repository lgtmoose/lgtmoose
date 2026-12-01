# Security

LGTMoose reads untrusted text (pull requests, comments, code) with a model, and holds credentials that can write to GitHub. It rests on one rule: the model only reads and returns JSON; plain code holds every credential and makes every decision.

- **[SECURITY.md](https://github.com/lgtmoose/lgtmoose/blob/main/SECURITY.md)** is the security policy: how to report a vulnerability, what's in scope, and the threat model. The threat model lists each threat with the control that handles it and the tests that prove it, and the risks that remain.
- **[Architecture: security controls](architecture.md#security-controls)** summarises the controls, including the prompt-injection detector.
- **[Learning](learning.md)** has the write policy for learnings, the main way an attacker could try to steer future reviews.
- **[Commands](commands.md)** says who may run each command, and who may clear a blocking finding.
- **[Providers](providers.md)** covers vendor terms, and why a required human approval should stay on protected branches.

## Reporting a vulnerability

Report it privately through the repository's **Security → Report a vulnerability** page on GitHub, not in a public issue. SECURITY.md has what to include and how fast to expect an answer.

## PR authors' own tokens

With `personalCredentials.claude` on, a PR can be reviewed on its author's own Claude token ([Credentials](credentials.md#pr-authors-own-claude-tokens)). A provider's credential is injected by ECS from its task definition; a person's can't be, since there's one task definition for everyone. The token instead reaches its one sandbox task through a sealed, one-time handoff. This is the ChatGPT refresh write-back (a presigned URL per batch, guarded by the lease) run the other way, with the token encrypted by KMS so that only the right task role can open it:

- **Only the broker reads people's tokens.** Its role alone may `GetSecretValue` on `lgtmoose/person/*`. The person's sandbox task definition has no secret, and its execution role gets none. The control task only names the PR's author by user ID; it can't read their token.
- **Only the personal sandbox role can open a handoff.** The broker seals the token with KMS `Encrypt`, under a key of its own (`PersonalHandoffKey`), with the encryption context `{ run, batch, person }`. The personal sandbox task role is the only role with `kms:Decrypt` on that key, and the broker the only one with `kms:Encrypt`. Both grants carry a condition that the context has exactly those keys, each present. The control task, the Step Functions role, the presigner and every other sandbox get neither. KMS refuses a ciphertext under any other context, so a handoff copied to another batch doesn't open, and the sandbox also checks the context names its own batch before asking.
- **Nothing that opens it travels with the task.** The RunTask overrides (what DescribeTasks shows) and the state machine's state and execution history hold the batch's presigned `urls.json` and nothing else: no key, no token. Someone who can read DescribeTasks or the execution history, and fetch the handoff through its URL, gets ciphertext they can't decrypt. So does someone who can read the bucket.
- **One read, then gone.** The sandbox reads the handoff before anything else, deletes it at once through its presigned DELETE, and only then decrypts it. A second reader finds nothing, and a sandbox that finds nothing fails its attempt rather than run without it (its lease is given back, and the batch is tried again or goes to the provider chain). The URLs last 15 minutes at most. The broker deletes any handoff left when the lease is given back, and when it takes over an expired or stopped lease; the bucket expires `credentials/handoffs/` after a day as a backstop.
- **Only what needs to touch the handoff can.** The broker writes and deletes it. The presigner role may sign only a GET and a DELETE for it, never a PUT. The control task, which may read and write the rest of the bucket, has an explicit Deny on `credentials/handoffs/*`. The prefix is outside `runs/`, so no run object's grant reaches it.
- **Only the CLI sees the token.** The sandbox reaches KMS through a VPC endpoint, decrypts the token, and passes it to Claude Code as `CLAUDE_CODE_OAUTH_TOKEN` in the CLI's own environment, never its own. The CLI, and anything it starts, gets no AWS variable at all (no container-credentials URI or token), so it can't reach the task role that may decrypt handoffs. The harness redacts the token from transcripts, errors and output, as it does every credential, and the broker's audit log records user IDs and version IDs, never values. The state machine's logs include no execution data.
- **Nobody stores or removes another person's token.** `lgtmoose auth claude --mine` and `auth remove --mine` take no ID: GitHub says who's running them, from their own GitHub token, and they must be a person in an allowed org. The token is stored under that numeric user ID only.
- **Bots, forks and authors without a token** use the provider chain unchanged: the prepare step names no person for their batches, so no lease is taken and no secret is read.
- **Whose request spends the author's plan.** Any review of the PR runs on its author's token: the review, the recheck and the ticket checks, whoever started it (a push, or a maintainer's `@lgtmoose review` or `full review`), since it's the review of the author's own PR. A reply judgement or an `@lgtmoose explain` that someone other than the author asked for runs on the provider chain, so another person's question never spends the author's plan.
- **What remains.** The personal sandbox task role can decrypt any handoff whose context names a run, batch and person: a task that could fetch another batch's handoff could open it. Each task gets only its own batch's URLs, and the model in it can't make network requests. AWS account administrators can read any secret directly, or grant themselves the key, as for every credential.
- **Under docker compose** there's no KMS: the runner seals each handoff with a fresh AES-256-GCM key and gives the container that key, which `docker inspect` shows. Whoever can use the Docker socket already holds the host and its secrets directory, so this adds nothing they couldn't read.

## For operators

- Keep a required human approval on protected branches. LGTMoose's approval should be a signal, not the only gate: an injection the detector misses could still talk the reviewer into reporting nothing.
- Make the `LGTMoose` check run a required status check, so an open blocking finding blocks the merge.
- Prefer credentials made for automation: Amazon Bedrock, API keys, or Cursor service accounts. See [Providers](providers.md).
- The [AWS smoke test](smoke-test.md) deploys to a throwaway account and checks that webhooks are verified and reach the queue.
