import { PLAN_CREDENTIAL_HEADER } from "@lgtmoose/config";

/**
 * The warning before a person stores their own Claude token (NIC-1230), summed up from
 * docs/providers.md, which quotes Anthropic's terms and links the sources. The CLI shows it for
 * `lgtmoose auth claude --mine`; the dashboard's form for a person's token (NIC-1231) shows the
 * same words. A provider's plan credential has its own (`claudeOauthTermsAdvice` in
 * @lgtmoose/config).
 */

/**
 * What Anthropic's terms say about a person storing their own plan token for reviews of their
 * own pull requests, and how to take it back. Unlike a provider's, there's no provider config to
 * change: the token is theirs, and so is the choice.
 */
export function personalTokenAdvice(cli: string): string {
  return `It's your own Claude plan: Pro, Max and Ultra fall under Anthropic's consumer terms, which
forbid making your account available to anyone else; Team and Enterprise fall under its
commercial terms. Claude Code documents setup-token for running Claude yourself in scripts and
CI. Your token reviews only the pull requests you open, and their runs draw on your plan's
usage limits. Whether your plan allows this automated use is for you to check: if it doesn't,
or you'd rather not, don't store it, and your pull requests stay on the shared providers.
Removing it stops LGTMoose using it at once; its secret is deleted 7 days later, unless you
store a new token first (under docker compose, its file is deleted at once). Removing doesn't
revoke it with Anthropic: do that too (claude.ai settings) if it may have leaked.
To remove it at any time:
  ${cli} auth remove --mine`;
}

/**
 * The warning before a person stores their own Claude token: what it's used for (reviews of the
 * pull requests they open, on their plan), what the terms say, and how to remove it.
 */
export function personalTokenWarning(cli: string): string {
  return (
    `\n${PLAN_CREDENTIAL_HEADER}\nLGTMoose will use it to review the pull requests you open, ` +
    `on your own Claude plan, when the deployment turns personal tokens on. Other people's ` +
    `pull requests never use it.\n${personalTokenAdvice(cli)}\n` +
    "Details and sources: docs/providers.md. Go on only if your plan's terms allow this use.\n\n"
  );
}
