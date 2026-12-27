import {
  PERSONAL_PROVIDERS_ENV,
  RUNTIME_FILE_ENV,
  RUNTIME_PROVIDERS_ENV,
  TIERS,
  applyRuntimeSettingsTo,
  cloudRuntimeRefusal,
  isCloudModeEnv,
  modelFor,
  readChainConfig,
  runtimeConfigSchema,
  runtimeProvidersOf,
  runtimeSourceOf,
  type ChainConfig,
  type DeployConfig,
  type RuntimeConfig,
  type Tier,
} from "@lgtmoose/config";
import { DEFAULT_TENANT_ID } from "@lgtmoose/db";
import type { ProviderTuning } from "@lgtmoose/pipeline";
import { readCommandAliases, readCommandHint, type TicketSettings } from "./env.js";
import { log } from "./log.js";
import { readBudgets } from "./spend.js";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The runtime settings a task runs with (NIC-1408): `file` (the deploy file's values) with the
 * overrides in its sections on top, read from the database as the task, run or invocation
 * starts. Invalid overrides fail it, rather than running on values an owner didn't choose.
 */
export function runtimeWithOverrides(
  file: Readonly<Record<string, unknown>>,
  overrides: Readonly<Record<string, unknown>>,
  options: { cloud?: boolean; env?: Env } = {},
): RuntimeConfig {
  const cloud = options.cloud ?? isCloudModeEnv(options.env ?? process.env);
  const applied = applyRuntimeSettingsTo(file, overrides, { cloud });
  if (!applied.success) throw new Error(`The runtime settings are invalid: ${applied.message}`);
  return applied.config;
}

/**
 * `runtimeWithOverrides` for a component that goes on without an `invalid` section (NIC-1457): that
 * section's overrides are left out. What it holds then is the file's, not what an owner chose, so
 * the caller must skip what reads it. Throws when no section alone is to blame.
 */
export function runtimeWithValidOverrides(
  file: Readonly<Record<string, unknown>>,
  overrides: Readonly<Record<string, unknown>>,
): { runtime: RuntimeConfig; overrides: Record<string, unknown>; invalid: string[] } {
  const cloud = isCloudModeEnv(process.env);
  const sectionOf = (key: string) => key.split(".")[0] ?? "";
  const sectionsIn = (sections: readonly string[]) =>
    Object.fromEntries(
      Object.entries(overrides).filter(([key]) => sections.includes(sectionOf(key))),
    );
  const valid = (sections: readonly string[]) =>
    applyRuntimeSettingsTo(file, sectionsIn(sections), { cloud }).success;
  const sections = [...new Set(Object.keys(overrides).map(sectionOf))];
  const invalid = valid(sections) ? [] : sections.filter((section) => !valid([section]));
  const kept = sectionsIn(sections.filter((section) => !invalid.includes(section)));
  return { runtime: runtimeWithOverrides(file, kept, { cloud }), overrides: kept, invalid };
}

/**
 * What stands in for the sections whose invalid override needn't stop the dispatcher or the
 * conversation handler (NIC-2491). No hint; and a push waits the schema's default, not its
 * longest wait: a waiting run holds one of the runner's few execution slots under docker compose.
 */
const STAND_INS = {
  commandHint: false,
  reviewDebounceSeconds: runtimeConfigSchema.shape.reviewDebounceSeconds.parse(undefined),
};

/**
 * `runtimeWithOverrides`, but an invalid override in a section of `STAND_INS` is logged, by name,
 * and its stand-in used. One in any other section still throws.
 */
export function runtimeWithStandIns(
  file: Readonly<Record<string, unknown>>,
  overrides: Readonly<Record<string, unknown>>,
  tenantId: string = DEFAULT_TENANT_ID,
  emit: (message: string, fields: Record<string, unknown>) => void = log,
): RuntimeConfig {
  const { runtime, invalid } = runtimeWithValidOverrides(file, overrides);
  if (invalid.length === 0) return runtime;
  if (invalid.some((section) => !Object.hasOwn(STAND_INS, section))) {
    return runtimeWithOverrides(file, overrides);
  }
  emit("runtime settings invalid, going on without them", { tenantId, sections: invalid });
  const standIns = Object.entries(STAND_INS).filter(([section]) => invalid.includes(section));
  return { ...runtime, ...Object.fromEntries(standIns) };
}

/**
 * `runtimeWithValidOverrides` for the reconciler, whose jobs start control tasks (NIC-2489).
 * `sections` are the `invalid` ones and those a control task would fail on, given `controlFile`,
 * the deploy file's values it has.
 */
export function reconcileRuntime(
  file: Readonly<Record<string, unknown>>,
  controlFile: Readonly<Record<string, unknown>>,
  overrides: Readonly<Record<string, unknown>>,
): ReturnType<typeof runtimeWithValidOverrides> & { sections: string[] } {
  const own = runtimeWithValidOverrides(file, overrides);
  const control = runtimeWithValidOverrides(controlFile, overrides);
  return { ...own, sections: [...new Set([...own.invalid, ...control.invalid])] };
}

/**
 * The runtime config's sections each component reads. Only their overrides apply to it, so one
 * that a later release made invalid fails only the components that read it.
 */
export const RUNTIME_READS = {
  control: [
    "budgets",
    "shadow",
    "maxReplyJudgements",
    "maxExplanations",
    "fullBeforeApproval",
    "learnings",
    "tickets",
    "providers",
    "commandAliases",
    "batchStaggerSeconds",
    "access",
  ],
  conversation: ["shadow", "maxExplanations", "commandHint", "commandAliases", "learnings"],
  dispatch: ["reviewDebounceSeconds"],
  reconcile: [
    "budgets",
    // The models that price the runs it settles (`tierPrices`, NIC-2449).
    "providers",
    "shadow",
    "fullBeforeApproval",
    "reconcileIntervalMinutes",
    "reconcileLookbackHours",
    "feedback",
    "learnings",
  ],
  learningsSync: ["shadow", "commandAliases"],
  // The models that price a shared pool key's batches (`poolTokenPricer`, NIC-2455).
  broker: ["providers"],
} as const;

/** `file`'s sections among `sections`. */
export function sectionsOf(
  file: Readonly<Record<string, unknown>>,
  sections: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(file).filter(([section]) => sections.includes(section)));
}

/**
 * The deploy file's runtime settings in `sections`, as the Workflow stack sets them in each
 * task's and Lambda's environment. `tickets` only with ticket coverage on, so its overrides apply
 * only then.
 */
export function readRuntimeFile(env: Env, sections: readonly string[]): Record<string, unknown> {
  const cloud = isCloudModeEnv(env);
  const number = (name: string): number | undefined => {
    const value = env[name]?.trim();
    return value ? Number(value) : undefined;
  };
  const providers = jsonObject(env, RUNTIME_PROVIDERS_ENV);
  if (cloud) {
    const refused = cloudRuntimeRefusal({ providers });
    if (refused !== undefined) throw new Error(refused);
  }
  const access = readChainConfig(env[PERSONAL_PROVIDERS_ENV], { cloud })?.access;
  return sectionsOf(
    {
      budgets: readBudgets(env),
      // Shadow mode is the safe default for self-hosted ("true" unless "false"); Cloud installations
      // post real PR comments immediately ("false" unless explicitly overridden to "true").
      shadow: cloud
        ? env.LGTMOOSE_SHADOW?.trim() === "true"
        : env.LGTMOOSE_SHADOW?.trim() !== "false",
      maxReplyJudgements: number("LGTMOOSE_MAX_REPLY_JUDGEMENTS"),
      maxExplanations: number("LGTMOOSE_MAX_EXPLANATIONS"),
      // Unset: the schema's default, for a stack from before the setting.
      fullBeforeApproval: env.LGTMOOSE_FULL_BEFORE_APPROVAL?.trim() || undefined,
      commandHint: readCommandHint(env),
      commandAliases: readCommandAliases(env),
      batchStaggerSeconds: number("LGTMOOSE_BATCH_STAGGER_SECONDS"),
      // Only with personal providers, as the stack sets their chain config (NIC-1230).
      access,
      reviewDebounceSeconds: number("LGTMOOSE_REVIEW_DEBOUNCE_SECONDS"),
      // Not overridable: the deployed schedule, so the lookback rule is checked against it.
      reconcileIntervalMinutes: number("RECONCILE_INTERVAL_MINUTES"),
      reconcileLookbackHours: number("RECONCILE_LOOKBACK_HOURS"),
      feedback: {
        acceptanceThreshold: number("FEEDBACK_ACCEPTANCE_THRESHOLD"),
        minSamples: number("FEEDBACK_MIN_SAMPLES"),
        maxCommentsPerRun: number("FEEDBACK_MAX_COMMENTS"),
      },
      learnings: {
        maxPendingPerAuthor: number("LGTMOOSE_MAX_PENDING_LEARNINGS"),
        repeatThreshold: number("LGTMOOSE_LEARNINGS_REPEAT_THRESHOLD"),
      },
      // The providers' per-tier tuning, which prepare puts in each batch input (NIC-1469).
      providers,
      ...(env.LGTMOOSE_TICKETS?.trim() === "linear"
        ? {
            tickets: {
              provider: "linear",
              maxPerPullRequest: number("LGTMOOSE_TICKETS_MAX"),
              detailsOnPublicRepos: env.LGTMOOSE_TICKETS_PUBLIC_DETAILS?.trim() === "true",
            },
          }
        : {}),
    },
    sections,
  );
}

/**
 * A control task's `readRuntimeFile`, from the reconciler Lambda's environment, only to check
 * overrides against (NIC-2489). The Lambda has no value for a section whose override replaces it
 * whole, so its default stands in. Its providers are the shared ones: the personal ones, which
 * the access rule and their own tuning need, come from the chain config, without their tuning.
 */
export function readControlFile(env: Env): Record<string, unknown> {
  const file = readRuntimeFile(env, RUNTIME_READS.control);
  const chain = readChainConfig(env[PERSONAL_PROVIDERS_ENV], { cloud: isCloudModeEnv(env) });
  if (chain === undefined) return file;
  return {
    ...file,
    providers: { ...runtimeProvidersOf(chain), ...(file.providers as Record<string, unknown>) },
  };
}

/**
 * The deploy config's runtime sections as the docker compose runner reads them
 * (`runtimeSourceOf`), always with an `access` section, as `readRuntimeFile` gives the control
 * task: a config with no `access` block still takes its overrides (NIC-1470).
 */
export function composeRuntimeSource(config: DeployConfig): Record<string, unknown> {
  return { ...runtimeSourceOf(config), access: config.access };
}

/**
 * The personal providers' chain config (`LGTMOOSE_PERSONAL_PROVIDERS`) with the runtime settings'
 * `access` (NIC-1470), which the access gate, prepare and verify read.
 */
export function chainWith<Chain extends Pick<ChainConfig, "access">>(
  chain: Chain,
  runtime: Pick<RuntimeConfig, "access">,
): Chain {
  return runtime.access === undefined ? chain : { ...chain, access: runtime.access };
}

/** Ticket coverage with the runtime settings' limit and public-details switch. Off stays off. */
export function ticketsWith(
  tickets: TicketSettings | undefined,
  runtime: RuntimeConfig,
): TicketSettings {
  if (tickets === undefined || tickets.provider === "none" || runtime.tickets === undefined) {
    return tickets ?? { provider: "none" };
  }
  return {
    ...tickets,
    maxPerPullRequest: runtime.tickets.maxPerPullRequest,
    detailsOnPublicRepos: runtime.tickets.detailsOnPublicRepos,
  };
}

/**
 * `LGTMOOSE_RUNTIME_FILE` (`runtimeFileOf`): the deploy file's runtime sections but `budgets`, as
 * JSON, which the Dashboard stack sets. Unset or empty: the schema's defaults. Anything but a JSON
 * object fails the Lambda at start, rather than showing values the file doesn't set.
 */
export function readRuntimeFileJson(env: Env): Record<string, unknown> {
  const file = jsonObject(env, RUNTIME_FILE_ENV);
  if (isCloudModeEnv(env)) {
    const refused = cloudRuntimeRefusal(file);
    if (refused !== undefined) throw new Error(refused);
    if (file.shadow === undefined) {
      return { ...file, shadow: false };
    }
  }
  return file;
}

/** A variable holding a JSON object; unset or empty is `{}`. Anything else throws. */
function jsonObject(env: Env, name: string): Record<string, unknown> {
  const text = env[name]?.trim() ?? "";
  if (text === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${name} isn't valid JSON.`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${name} isn't a JSON object.`);
  }
  return value as Record<string, unknown>;
}

/**
 * A tier's model as the task definitions run it: its own, else the CLI's (empty). Deep without
 * its own keeps the standard tier's, as the verifier chains override `LGTMOOSE_MODEL` only with
 * a deep model they have.
 */
function tierModel(provider: RuntimeConfig["providers"][string], tier: Tier): string {
  const own = modelFor(provider, tier);
  if (own !== undefined) return own;
  return tier === "deep" ? (modelFor(provider, "standard") ?? "") : "";
}

/**
 * The providers' tuning as each batch input carries it (`BatchInput.providers`, NIC-1469): the
 * runtime settings' `models`, `effort` and `thinkingTokens`, with each tier's model worked out as
 * the task definitions work out `LGTMOOSE_MODEL` (`tierModel`). A sandbox task takes
 * its own provider's over its task definition's.
 */
export function batchProviders(
  providers: RuntimeConfig["providers"],
  options: { cloud?: boolean; env?: Env } = {},
): Record<string, ProviderTuning> {
  if (options.cloud ?? isCloudModeEnv(options.env ?? process.env)) {
    const refused = cloudRuntimeRefusal({ providers });
    if (refused !== undefined) throw new Error(refused);
  }
  return Object.fromEntries(
    Object.entries(providers).map(([id, provider]) => [
      id,
      {
        models: Object.fromEntries(TIERS.map((tier) => [tier, tierModel(provider, tier)])),
        ...(provider.effort === undefined ? {} : { effort: provider.effort }),
        ...(provider.thinkingTokens === undefined
          ? {}
          : { thinkingTokens: provider.thinkingTokens }),
      },
    ]),
  );
}
