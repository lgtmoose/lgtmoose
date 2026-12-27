import {
  PLAN_CREDENTIAL_HEADER,
  isPlanCredential,
  type AuthMethod,
  type Harness,
} from "@lgtmoose/config";

/**
 * The warning before a person stores their own credential (NIC-1230), summed up from
 * docs/providers.md, which quotes the vendors' terms and links the sources. The CLI shows it for
 * `lgtmoose auth <harness> --mine`; the dashboard's form for a person's credential (NIC-1231)
 * shows the same words. A provider's plan credential has its own (`claudeOauthTermsAdvice` in
 * @lgtmoose/config).
 */

/**
 * Which credential the removal hint names: its provider (`--id`), and, under docker compose, the
 * secrets directory it's in (`--secrets-dir`). Without the directory, the command would look in
 * Secrets Manager.
 */
export interface RemoveTarget {
  providerId?: string | undefined;
  /**
   * Already quoted as one shell word (a plain path as it is, anything else single-quoted): it
   * goes into the printed command as it is.
   */
  secretsDir?: string | undefined;
  /** Which of the person's accounts, with several (`--account`), quoted as `secretsDir` is. */
  account?: string | undefined;
}

/** How to take it back, the same for every credential. */
function removal(
  cli: string,
  vendor: string,
  { providerId, secretsDir, account }: RemoveTarget,
): string {
  const id = providerId === undefined ? "" : ` --id ${providerId}`;
  const one = account === undefined ? "" : ` --account ${account}`;
  const dir = secretsDir === undefined ? "" : ` --secrets-dir ${secretsDir}`;
  // One of several isn't stored again in its secret.
  const deleted =
    account === undefined
      ? `its secret is deleted 7 days later, unless you
store a new one first (under docker compose, its file is deleted at once).`
      : `its secret is deleted 7 days later
(under docker compose, its file is deleted at once).`;
  return `Removing it stops LGTMoose using it at once; ${deleted} Removing doesn't
revoke it with ${vendor}: do that too if it may have leaked.
To remove it at any time:
  ${cli} auth remove --mine${id}${one}${dir}`;
}

/**
 * What Anthropic's terms say about a person storing their own plan token for reviews of their
 * own pull requests, and how to take it back. Unlike a provider's, there's no provider config to
 * change: the token is theirs, and so is the choice.
 */
export function personalTokenAdvice(cli: string, target: RemoveTarget = {}): string {
  return `It's your own Claude plan: Pro, Max and Ultra fall under Anthropic's consumer terms, which
forbid making your account available to anyone else; Team and Enterprise fall under its
commercial terms. Claude Code documents setup-token for running Claude yourself in scripts and
CI. Your token reviews only the pull requests you open, and their runs draw on your plan's
usage limits. Whether your plan allows this automated use is for you to check: if it doesn't,
or you'd rather not, don't store it, and your pull requests stay on the shared providers.
${removal(cli, "Anthropic (claude.ai settings)", target)}`;
}

/** What each kind of personal credential means for its owner, by harness/auth. */
function advice(cli: string, harness: Harness, auth: AuthMethod, target: RemoveTarget): string {
  switch (`${harness}/${auth}`) {
    case "claude-code/oauth-token":
      return personalTokenAdvice(cli, target);
    case "claude-code/api-key":
    case "agent-sdk/api-key":
      return `It's your own Anthropic API key: its use bills to your Console organization, under
Anthropic's commercial terms, which allow automated use. Your key reviews only the pull
requests you open.
${removal(cli, "Anthropic (Console, API keys)", target)}`;
    case "codex/chatgpt-login":
    case "codex/access-token":
      return `It's your own ChatGPT plan: OpenAI's terms forbid sharing account credentials or making your
account available to others. Codex documents a sign-in's auth.json, and access tokens on
Business and Enterprise, for running Codex yourself in CI. Your credential reviews only the
pull requests you open, and their runs draw on your plan's limits. Whether your plan allows
this automated use is for you to check.
${removal(cli, "OpenAI (sign out of Codex, or revoke the access token)", target)}`;
    case "codex/api-key":
      return `It's your own OpenAI API key: its use bills to your OpenAI organization, under OpenAI's
API terms, which allow automated use. Your key reviews only the pull requests you open.
${removal(cli, "OpenAI (platform API keys)", target)}`;
    default:
      return `It's your own Grok Build user API key: it bills to your own plan. SpaceXSI's consumer terms
and the Master Services Agreement forbid sharing a login (see docs/providers.md). Cursor's
Acceptable Use Policy also lists access through a bot or script; whether that covers this use
is for you to check. Your key reviews only the pull requests you open.
${removal(cli, "Grok Build", target)}`;
  }
}

/**
 * The warning before a person stores their own credential: what it's used for (reviews of the
 * pull requests they open, on their plan or account), what the terms say, and how to remove it.
 * Plan credentials get the plan-credential header too. Without `credential`, the personal Claude
 * token's, as before personal providers. With `secretsDir` (docker compose), the removal hint
 * names it, so it removes the file there and not a secret in Secrets Manager.
 */
export function personalTokenWarning(
  cli: string,
  credential?: { harness: Harness; auth: AuthMethod } & RemoveTarget,
): string {
  const { harness, auth } = credential ?? {
    harness: "claude-code" as const,
    auth: "oauth-token" as const,
  };
  const plan = isPlanCredential({ harness, auth });
  const header = plan ? `${PLAN_CREDENTIAL_HEADER}\n` : "";
  const what = plan ? "on your own plan" : "on your own account";
  return (
    `\n${header}LGTMoose will use it to review the pull requests you open, ${what}, when ` +
    `the deployment has this personal provider. Other people's pull requests never use it.\n` +
    `${advice(cli, harness, auth, credential ?? {})}\n` +
    "Details and sources: docs/providers.md." +
    (plan ? " Go on only if your plan's terms allow this use." : "") +
    "\n\n"
  );
}
