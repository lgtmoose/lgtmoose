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

With `personalCredentials.claude` on, a PR can be reviewed on its author's own Claude token ([Credentials](credentials.md#pr-authors-own-claude-tokens)). A provider's credential is injected by ECS from its task definition; a person's can't be, since there's one task definition for everyone. The token instead reaches its one sandbox task through a sealed, one-time handoff. This is the ChatGPT refresh write-back (a presigned URL per batch, guarded by the lease) run the other way, with the token encrypted as well:

- **Only the broker reads people's tokens.** Its role alone may `GetSecretValue` on `lgtmoose/person/*`. The person's sandbox task definition has no secret, its task role reads no secret, and its execution role gets none. The control task only names the PR's author by user ID; it can't read their token.
- **The token is never in the task definition, the RunTask overrides or DescribeTasks.** The overrides carry the batch's presigned `urls.json` and a key. The key is 32 random bytes, made for this lease only. The token is in the artifact bucket, sealed with AES-256-GCM under that key, bound to the run and batch (an object moved to another batch's key doesn't open). Neither half holds the token: someone who can read the bucket gets ciphertext, and someone who can read DescribeTasks gets a key and a URL to an object that's already gone.
- **One read, then gone.** The sandbox reads the handoff before anything else, deletes it at once through its presigned DELETE, and only then opens it. A second reader finds nothing, and a sandbox that finds nothing fails its attempt rather than run without it (its lease is given back, and the batch is tried again or goes to the provider chain). The URLs last 15 minutes at most. The broker deletes any handoff left when the lease is given back, and when it takes over an expired or stopped lease; the bucket expires `credentials/handoffs/` after a day as a backstop.
- **Only what needs to touch the handoff can.** The broker writes and deletes it. The presigner role may sign only a GET and a DELETE for it, never a PUT. The control task, which may read and write the rest of the bucket, has an explicit Deny on `credentials/handoffs/*`. The prefix is outside `runs/`, so no run object's grant reaches it.
- **Only the CLI sees the token.** The sandbox passes it to Claude Code as `CLAUDE_CODE_OAUTH_TOKEN` in the CLI's own environment, never its own, and removes the key from its environment once read. The harness redacts it from transcripts, errors and output, as it does every credential, and the broker's audit log records user IDs and version IDs, never values. The state machine's logs include no execution data.
- **Nobody stores or removes another person's token.** `lgtmoose auth claude --mine` and `auth remove --mine` take no ID: GitHub says who's running them, from their own GitHub token, and they must be a person in an allowed org. The token is stored under that numeric user ID only.
- **Bots, forks and authors without a token** use the provider chain unchanged: the prepare step names no person for them, so no lease is taken and no secret is read.
- **What remains.** Anyone who can read DescribeTasks and fetch the presigned `urls.json` within the few seconds before a sandbox takes its handoff could take it first. The sandbox then fails loudly, and the attempt is recorded. That window is the same one the ChatGPT write-back has, and such a person can usually read the batch's checkout the same way. AWS account administrators can read any secret directly, as for every credential.

## For operators

- Keep a required human approval on protected branches. LGTMoose's approval should be a signal, not the only gate: an injection the detector misses could still talk the reviewer into reporting nothing.
- Make the `LGTMoose` check run a required status check, so an open blocking finding blocks the merge.
- Prefer credentials made for automation: Amazon Bedrock, API keys, or Cursor service accounts. See [Providers](providers.md).
- People's own Claude tokens (NIC-1230) are each stored under their owner's numeric GitHub user ID. On the [dashboard](dashboard.md#contributors-and-your-own-claude-token), a signed-in person can add, replace or remove only their own: the API takes the ID from their session, never from the request, and the change is a same-origin POST with the session, like any other. The dashboard API may create, replace, tag, describe and delete `lgtmoose/person/*` secrets and nothing else, and is denied reading any of them. The token never reaches an API answer, the page after it's sent, or a log. Owners of an allowed org see everyone's token status in that org's repositories, everyone else only their own, and nobody a token. Under docker compose the dashboard writes them in `secrets/person/`, the only part of `secrets/` it mounts besides its own.
- The [AWS smoke test](smoke-test.md) deploys to a throwaway account and checks that webhooks are verified and reach the queue.
