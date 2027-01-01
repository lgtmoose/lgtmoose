import type { DeployConfig } from "@lgtmoose/config";

/** One Service Quotas entry: its name and its value in this account and region. */
export interface Quota {
  name: string;
  value: number | undefined;
  /** Whether it is AWS's default: the account's own isn't known, and can be lower. */
  isDefault?: boolean;
}

/** Lists a service's quotas in one region. Tests swap in a fake. */
export type QuotaLister = (serviceCode: string) => Promise<Quota[]>;

/** Amazon Bedrock's service code in Service Quotas. */
export const BEDROCK_SERVICE_CODE = "bedrock";

/**
 * The bedrock-mantle endpoint's per-model quotas, as Bedrock names them: "[bedrock-mantle endpoint]
 * Input tokens per minute for <model>" and the same for output, or "Bedrock Mantle input tokens…"
 * as AWS wrote it before (NIC-2694). Each is per model and per region.
 */
const MANTLE_QUOTA =
  /^(?:\[bedrock-mantle endpoint\]|Bedrock Mantle) (input|output) tokens per minute for (.+)$/i;

/** Where to ask for more: Bedrock doesn't take these increases through Service Quotas. */
export const QUOTA_INCREASE_URL =
  "https://console.aws.amazon.com/support/home#/case/create?issueType=service-limit-increase";

/**
 * A model id or a quota's model name, reduced to compare the two: lower case, letters and digits
 * only, without a cross-region prefix (`us.`), the `anthropic` vendor or a version suffix
 * (`-v1:0`, `-20250514`). So `anthropic.claude-sonnet-4-5` and "Anthropic Claude Sonnet 4.5" match.
 */
export function modelKey(model: string): string {
  return model
    .toLowerCase()
    .replace(/^(us|eu|apac|jp|au|global)\./, "")
    .replace(/-v\d+(:\d+)?$/, "")
    .replace(/-\d{8}$/, "")
    .replace(/[^a-z0-9]/g, "")
    .replace(/^anthropic/, "");
}

/**
 * Checks the coworker's Bedrock quotas before a deploy (NIC-1491): new accounts start low. Only
 * when the coworker is on and its model runs on Bedrock; otherwise returns nothing.
 *
 * Each model request counts its input and its `maxTokens` against the input quota, so an input
 * quota under twice `maxTokens` allows fewer than two requests a minute, and an output quota under
 * `maxTokens` can't fit one full reply. Either is a warning; otherwise a note gives both values.
 * When no quota names the model, a note says where to look. The deploy goes ahead in every case.
 */
export async function coworkerQuotaNotes(
  config: DeployConfig,
  list: QuotaLister,
): Promise<string | undefined> {
  const coworker = config.coworker;
  const model = coworker.model;
  if (!coworker.enabled || model?.provider !== "bedrock") return undefined;

  const key = modelKey(model.id);
  const found: Partial<Record<"input" | "output", number>> = {};
  const defaults = new Set<"input" | "output">();
  for (const quota of await list(BEDROCK_SERVICE_CODE)) {
    const match = MANTLE_QUOTA.exec(quota.name);
    if (match === null || quota.value === undefined) continue;
    if (modelKey(match[2]!) !== key) continue;
    const kind = match[1]!.toLowerCase() as "input" | "output";
    // Should AWS list both names: the account's own value, or else the lower one.
    const [isDefault, had] = [quota.isDefault === true, found[kind]];
    const wasDefault = defaults.has(kind);
    if (had !== undefined && (isDefault === wasDefault ? quota.value >= had : isDefault)) continue;
    found[kind] = quota.value;
    if (isDefault) defaults.add(kind);
    else defaults.delete(kind);
  }

  const where = `Service Quotas in ${config.region} (Amazon Bedrock, search "mantle")`;
  if (found.input === undefined && found.output === undefined) {
    return `Note: couldn't find the coworker's Bedrock Mantle quotas for ${model.id}. Check them in ${where} before people use it.\n`;
  }

  const problems: string[] = [];
  if (found.input !== undefined && found.input < 2 * model.maxTokens) {
    problems.push(
      `  - input: ${tokens(found.input)} tokens a minute, under two requests of ${tokens(model.maxTokens)} (coworker.model.maxTokens)`,
    );
  }
  if (found.output !== undefined && found.output < model.maxTokens) {
    problems.push(
      `  - output: ${tokens(found.output)} tokens a minute, under one reply of ${tokens(model.maxTokens)}`,
    );
  }
  const caveat =
    defaults.size === 0
      ? ""
      : ` AWS gave only its default for the ${[...defaults].join(" and ")} quota, and a new account's own can be lower: check it in ${where}.`;
  const values = `input ${tokens(found.input)}, output ${tokens(found.output)} tokens a minute`;
  if (problems.length === 0) {
    return `The coworker's Bedrock Mantle quotas for ${model.id}: ${values}.${caveat}\n`;
  }
  return [
    `Warning: the coworker's Bedrock Mantle quotas for ${model.id} are too low; its turns will be throttled:`,
    ...problems,
    ...(caveat === "" ? [] : [` ${caveat}`]),
    `  Ask AWS Support for an increase (${QUOTA_INCREASE_URL}): Amazon Bedrock, endpoint bedrock-mantle, ${config.region}, ${model.id}.`,
    "Deploying anyway.",
    "",
  ].join("\n");
}

function tokens(value: number | undefined): string {
  return value === undefined ? "unknown" : value.toLocaleString("en-US");
}
