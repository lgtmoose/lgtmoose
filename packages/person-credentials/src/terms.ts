/**
 * The vendor-terms words for a Claude subscription token (`oauth-token`), summed up from
 * docs/providers.md, which quotes Anthropic's terms and links the sources (NIC-820). The CLI shows
 * them before storing a provider's token (`lgtmoose auth claude`) or a person's own
 * (`lgtmoose auth claude --mine`); the dashboard's token form (NIC-1231) shows the same words.
 */

/** The first line of every plan-credential warning. */
export const PLAN_CREDENTIAL_HEADER =
  "Warning: this stores a credential tied to one person's subscription plan.";

/** What Anthropic's terms say about a Claude plan token, and the documented alternatives. */
export function claudeOauthTermsAdvice(cli: string): string {
  return `Pro, Max and Ultra plans fall under Anthropic's consumer terms, which forbid making your
account available to anyone else; Team and Enterprise fall under its commercial terms.
Neither says a bot may review other people's pull requests on one person's seat. Anthropic
documents API keys for automation. On a Max, Ultra or Team plan, a key from the plan's linked
Console organization may draw on the plan's monthly API credits (see docs/providers.md for
when they apply; requests stop when they run out, unless the organization has other credits or auto-reload). To use one, set this
provider's auth to "api-key" in lgtmoose.config.ts, run the command below, then ${cli} deploy:
  ${cli} auth api-key --provider anthropic
Bedrock (auth "bedrock", then ${cli} deploy) needs no key at all.`;
}

/**
 * What Anthropic's terms say about a person storing their own plan token for reviews of their
 * own pull requests (NIC-1230), and how to take it back. Unlike `claudeOauthTermsAdvice`, there's
 * no provider config to change: the token is theirs, and so is the choice.
 */
export function personalTokenAdvice(cli: string): string {
  return `It's your own Claude plan: Pro, Max and Ultra fall under Anthropic's consumer terms, which
forbid making your account available to anyone else; Team and Enterprise fall under its
commercial terms. Claude Code documents setup-token for running Claude yourself in scripts and
CI. Your token reviews only the pull requests you open, and their runs draw on your plan's
usage limits. Whether your plan allows this automated use is for you to check: if it doesn't,
or you'd rather not, don't store it, and your pull requests stay on the shared providers.
You can remove it at any time (recoverable for 7 days):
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
