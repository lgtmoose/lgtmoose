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

/**
 * Commercial pool vendors ordered by Cloud precedence:
 * 1. Anthropic Commercial API
 * 2. Amazon Bedrock
 * 3. OpenAI API Platform (fallback)
 */
export const COMMERCIAL_POOL_VENDORS = ["anthropic", "bedrock", "openai"] as const;
export type CommercialPoolVendor = (typeof COMMERCIAL_POOL_VENDORS)[number];

export interface CommercialVendorAttestation {
  readonly vendor: CommercialPoolVendor;
  readonly displayName: string;
  readonly authMethod: "api-key" | "bedrock";
  readonly commercialTermsOnly: true;
  readonly trainsOnCustomerData: false;
  readonly zeroDataRetentionAvailable: true;
  readonly invocationLoggingOffByDefault: boolean;
  readonly retentionWindowDays: number;
  readonly summary: string;
  readonly termsUrls: readonly string[];
}

/**
 * Structured commercial data-use, zero-training, and retention verification registry (`NIC-1071`,
 * `NIC-1563`). Documents why consumer/subscription plans are barred from the Cloud pool and
 * summarizes each commercial vendor's default zero-training and retention guarantees.
 */
export const COMMERCIAL_VENDOR_ATTESTATIONS: Readonly<
  Record<CommercialPoolVendor, CommercialVendorAttestation>
> = {
  anthropic: {
    vendor: "anthropic",
    displayName: "Anthropic Commercial API",
    authMethod: "api-key",
    commercialTermsOnly: true,
    trainsOnCustomerData: false,
    zeroDataRetentionAvailable: true,
    invocationLoggingOffByDefault: false,
    retentionWindowDays: 30,
    summary:
      "Commercial Terms govern API keys: prompts and outputs are excluded from model training by default; standard trust-and-safety logs expire within 30 days, with Zero Data Retention (ZDR) available under enterprise agreements.",
    termsUrls: ["https://www.anthropic.com/legal/commercial-terms"],
  },
  bedrock: {
    vendor: "bedrock",
    displayName: "Amazon Bedrock",
    authMethod: "bedrock",
    commercialTermsOnly: true,
    trainsOnCustomerData: false,
    zeroDataRetentionAvailable: true,
    invocationLoggingOffByDefault: true,
    retentionWindowDays: 0,
    summary:
      "AWS Service Terms guarantee Amazon Bedrock never stores or uses customer prompts and completions to train base models; model invocation payload logging is disabled by default.",
    termsUrls: ["https://aws.amazon.com/service-terms/"],
  },
  openai: {
    vendor: "openai",
    displayName: "OpenAI API Platform",
    authMethod: "api-key",
    commercialTermsOnly: true,
    trainsOnCustomerData: false,
    zeroDataRetentionAvailable: true,
    invocationLoggingOffByDefault: false,
    retentionWindowDays: 30,
    summary:
      "OpenAI Business and API terms exclude API inputs and outputs from model training by default; standard abuse-monitoring logs are retained up to 30 days, with Zero Data Retention (ZDR) available for eligible organizations.",
    termsUrls: ["https://openai.com/policies/business-terms/"],
  },
};

export function commercialVendorAttestation(
  vendor: CommercialPoolVendor,
): CommercialVendorAttestation {
  return COMMERCIAL_VENDOR_ATTESTATIONS[vendor];
}
