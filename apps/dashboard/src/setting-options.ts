import schema from "@lgtmoose/config/schema/lgtmoose.config.schema.json" with { type: "json" };
import type { SettingsSectionId } from "./format.js";
import type { Setting } from "./types.js";

/**
 * What the Settings page knows about each runtime setting besides the API's answer: its section,
 * its label, and the control that fits its type. The allowed values and ranges come from the
 * deploy config's JSON schema (@lgtmoose/config's `schema/lgtmoose.config.schema.json`, generated
 * from the same zod schema the API checks a change against), read at build time. The API still
 * checks every change; these only pick the control and catch a number out of range early.
 */

/** The part of a JSON schema node the page reads. */
interface SchemaNode {
  type?: string;
  enum?: readonly unknown[];
  minimum?: number;
  maximum?: number;
  maxItems?: number;
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  additionalProperties?: SchemaNode | boolean;
}

const ROOT = schema as SchemaNode;

const PROVIDER_KEY = /^providers\.([^.]+)\.(models|effort|thinkingTokens)\.(fast|standard|deep)$/;

/**
 * A setting's schema node: a dotted path into the deploy config, or for a provider setting
 * (`providers.<id>.<field>.<tier>`), the field's per-tier value in the providers list.
 */
export function schemaOf(key: string): SchemaNode | undefined {
  const provider = PROVIDER_KEY.exec(key);
  if (provider !== null) {
    const field = ROOT.properties?.providers?.items?.properties?.[provider[2] ?? ""];
    const value = field?.additionalProperties;
    return typeof value === "object" ? value : undefined;
  }
  let node: SchemaNode | undefined = ROOT;
  for (const part of key.split(".")) node = node?.properties?.[part];
  return node;
}

/**
 * Claude Code's model aliases (`MODEL_ALIAS_FAMILIES` in @lgtmoose/config, and `default`, its
 * own pick for the account). A test checks this list against it.
 */
export const MODEL_ALIASES = ["haiku", "sonnet", "opus", "best", "opusplan", "default"] as const;

/** A number's unit: shown before (`$`) or after (`seconds`) the field. */
export interface Unit {
  prefix?: string;
  suffix?: string;
}

/** The control a setting gets. */
export type Control =
  | { kind: "switch" }
  | { kind: "select"; options: readonly string[] }
  /** A provider's model: an alias from the list, or any name (`aliases` empty: a name only). */
  | { kind: "model"; aliases: readonly string[] }
  | { kind: "number"; min?: number; max?: number; integer: boolean; unit?: Unit }
  | { kind: "tags"; max?: number }
  | { kind: "text" };

function unitOf(key: string): Unit | undefined {
  if (key.startsWith("budgets.prices.")) return { prefix: "$", suffix: "/ M tokens" };
  if (key.endsWith("Usd")) return { prefix: "$" };
  if (key.endsWith("Seconds")) return { suffix: "seconds" };
  if (key.endsWith("Hours")) return { suffix: "hours" };
  if (key.endsWith("runsPerDay")) return { suffix: "runs" };
  if (PROVIDER_KEY.exec(key)?.[2] === "thinkingTokens") return { suffix: "tokens" };
  return undefined;
}

function numberControl(key: string, node: SchemaNode | undefined): Control {
  const unit = unitOf(key);
  return {
    kind: "number",
    integer: node?.type === "integer",
    ...(node?.minimum === undefined ? {} : { min: node.minimum }),
    ...(node?.maximum === undefined ? {} : { max: node.maximum }),
    ...(unit === undefined ? {} : { unit }),
  };
}

/**
 * The control for a setting, by its schema type: a switch for a boolean, a select for a choice,
 * a model select for a provider's model, a number field with its range and unit, tags for a list.
 * A key the schema doesn't have (one a newer API sends) falls back to its value's type.
 */
export function controlOf(setting: Setting): Control {
  const node = schemaOf(setting.key);
  const provider = PROVIDER_KEY.exec(setting.key);
  if (provider?.[2] === "models") {
    // A Claude harness's default is an alias; Codex and Grok Build take their CLI's model names.
    const claude = MODEL_ALIASES.some((alias) => alias === setting.default);
    return { kind: "model", aliases: claude ? MODEL_ALIASES : [] };
  }
  if (node?.enum !== undefined) return { kind: "select", options: node.enum.map(String) };
  const sample = setting.value ?? setting.default;
  if (node?.type === "boolean" || typeof sample === "boolean") return { kind: "switch" };
  if (node?.type === "array" || Array.isArray(sample)) {
    return { kind: "tags", ...(node?.maxItems === undefined ? {} : { max: node.maxItems }) };
  }
  if (node?.type === "integer" || node?.type === "number") return numberControl(setting.key, node);
  if (node?.type === "string" || typeof sample === "string") return { kind: "text" };
  return numberControl(setting.key, node);
}

/** A number's range for the page, such as "0 to 120 seconds"; undefined without one. */
export function rangeText(control: Extract<Control, { kind: "number" }>): string | undefined {
  if (control.min === undefined || control.max === undefined) return undefined;
  const at = (value: number) => `${control.unit?.prefix ?? ""}${value.toLocaleString("en-US")}`;
  const suffix = control.unit?.suffix === undefined ? "" : ` ${control.unit.suffix}`;
  return `${at(control.min)} to ${at(control.max)}${suffix}`;
}

/** Why a number can't be sent, or undefined when it can. */
export function numberProblem(
  text: string,
  control: Extract<Control, { kind: "number" }>,
): string | undefined {
  const number = Number(text);
  if (text.trim() === "" || !Number.isFinite(number)) return "Enter a number.";
  if (control.integer && !Number.isInteger(number)) return "Enter a whole number.";
  const below = control.min !== undefined && number < control.min;
  const above = control.max !== undefined && number > control.max;
  if (below || above) return `Enter a number from ${control.min ?? "-∞"} to ${control.max ?? "∞"}.`;
  return undefined;
}

const LABELS: Readonly<Record<string, string>> = {
  "budgets.perPullRequest.runsPerDay": "Runs per PR per day",
  "budgets.perPullRequest.costPerDayUsd": "Cost per PR per day",
  "budgets.perRepoMonthlyUsd": "Monthly cap per repository",
  "budgets.monthlyUsd": "Monthly cap",
  "budgets.verifyPerRepoMonthlyUsd": "Verify compute per repository per month",
  shadow: "Shadow mode",
  maxReplyJudgements: "Replies judged per run",
  maxExplanations: "Explanations per PR per run",
  fullBeforeApproval: "Full review before a large PR's approval",
  commandHint: "Hint at the working handle",
  reviewDebounceSeconds: "Wait for the next push",
  reconcileLookbackHours: "Reconciler lookback",
  "feedback.acceptanceThreshold": "Acceptance threshold",
  "feedback.minSamples": "Findings before a category is judged",
  "feedback.maxCommentsPerRun": "Comments read per run",
  "learnings.maxPendingPerAuthor": "Pending learnings per author",
  "learnings.repeatThreshold": "Repeats before a learning is proposed",
  "tickets.maxPerPullRequest": "Tickets checked per PR",
  "tickets.detailsOnPublicRepos": "Ticket details on public repositories",
  commandAliases: "Command aliases",
  batchStaggerSeconds: "Batch stagger",
  "access.whenMissing": "No credential stored",
  "access.whenLimited": "Credential hit a limit",
  "access.bots": "Bots and forks",
};

const PROVIDER_FIELDS: Readonly<Record<string, string>> = {
  models: "model",
  effort: "effort",
  thinkingTokens: "thinking cap",
};

/** A setting's name for people, such as "Monthly cap per repository"; the key otherwise. */
export function settingLabel(key: string): string {
  const provider = PROVIDER_KEY.exec(key);
  if (provider !== null) {
    const tier = provider[3] ?? "";
    return `${tier.charAt(0).toUpperCase()}${tier.slice(1)} ${PROVIDER_FIELDS[provider[2] ?? ""] ?? ""}`;
  }
  return LABELS[key] ?? key;
}

/** A card of runtime settings on the Settings page. */
export interface SettingsCard {
  id: string;
  /** The section it's in. */
  section: SettingsSectionId;
  title: string;
  description: string;
}

export const SETTINGS_CARDS: readonly SettingsCard[] = [
  {
    id: "models",
    section: "models",
    title: "Models and providers",
    description:
      "Which model each provider runs per tier, how hard Claude Code thinks, and how many thinking tokens it may use. Which providers exist stays in the deploy file.",
  },
  {
    id: "budgets",
    section: "spend",
    title: "Budgets and prices",
    description:
      "Spend caps on estimated model cost, and the prices the estimate uses. A cap left unset doesn't apply.",
  },
  {
    id: "mode",
    section: "reviews",
    title: "Mode",
    description: "Whether reviews are posted to GitHub or only recorded.",
  },
  {
    id: "pipeline",
    section: "reviews",
    title: "Pipeline and batching",
    description:
      "When reviews start, how batches share the prompt cache, and how feedback and learnings are read.",
  },
  {
    id: "commands",
    section: "commands",
    title: "Commands",
    description: "How LGTMoose answers @-commands and replies on its findings.",
  },
  {
    id: "tickets",
    section: "tickets",
    title: "Ticket checks",
    description: "How many linked tickets a review checks, and where their details may show.",
  },
  {
    id: "access",
    section: "access",
    title: "Access",
    description:
      "What happens to a pull request when a personal provider can't review it. Only applies when a provider uses personal credentials.",
  },
  {
    id: "other",
    section: "other",
    title: "Other",
    description:
      "Settings this page doesn't know by name, such as ones added after it was built. They work like the rest.",
  },
];

const COMMANDS = new Set([
  "commandAliases",
  "commandHint",
  "maxExplanations",
  "maxReplyJudgements",
]);
const PIPELINE = new Set([
  "reviewDebounceSeconds",
  "batchStaggerSeconds",
  "reconcileLookbackHours",
  "fullBeforeApproval",
]);

/** The id of the card a setting goes in. */
export function cardOf(key: string): string {
  if (key.startsWith("providers.")) return "models";
  if (key.startsWith("access.")) return "access";
  if (key.startsWith("budgets.")) return "budgets";
  if (COMMANDS.has(key)) return "commands";
  if (PIPELINE.has(key) || /^(feedback|learnings)\./.test(key)) return "pipeline";
  if (key.startsWith("tickets.")) return "tickets";
  if (key === "shadow") return "mode";
  return "other";
}

/** The section of the Settings page a setting is in. */
export function sectionOf(key: string): SettingsSectionId {
  const id = cardOf(key);
  return SETTINGS_CARDS.find((card) => card.id === id)?.section ?? "other";
}

const SUBGROUPS: Readonly<Record<string, string>> = {
  feedback: "Feedback",
  learnings: "Learnings",
};

/**
 * The heading a setting goes under inside its card: the provider's id, or Feedback and Learnings
 * in the pipeline. Undefined for the card's own settings.
 */
export function subgroupOf(key: string): string | undefined {
  const provider = PROVIDER_KEY.exec(key);
  if (provider !== null) return provider[1];
  return SUBGROUPS[key.split(".")[0] ?? ""];
}

/** A price setting's tier and field, such as `fast` and `cacheRead`, or undefined. */
export function priceOf(key: string): { tier: string; field: string } | undefined {
  const match = /^budgets\.prices\.([^.]+)\.([^.]+)$/.exec(key);
  if (match === null) return undefined;
  return { tier: match[1] ?? "", field: match[2] ?? "" };
}
