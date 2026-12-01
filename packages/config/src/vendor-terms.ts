/**
 * The vendor-terms words for a provider's plan credential, summed up from docs/providers.md,
 * which quotes the vendors' terms and links the sources (NIC-820). The CLI shows them before
 * storing a provider's credential (`lgtmoose auth claude`, `auth codex`, ...); the dashboard's
 * token form (NIC-1231) shows the same words. A person's own token (`auth claude --mine`,
 * NIC-1230) has its own warning, in @lgtmoose/person-credentials.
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
