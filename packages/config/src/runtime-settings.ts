import { z } from "zod";
import { budgetsSchema } from "./budgets.js";
import {
  AUTH_METHODS,
  DEFAULT_TIER_EFFORT,
  DEFAULT_TIER_MODELS,
  CREDENTIAL_SCOPES,
  HARNESSES,
  PROVIDER_ID_PATTERN,
  TIERS,
  checkAccessProviders,
  checkReconcileLookback,
  cloudAuthRefusal,
  deployConfigSchema,
  personalProviders,
  providerEffortSchema,
  providerModelsSchema,
  providerThinkingTokensSchema,
  type AuthMethod,
  type DeployConfig,
  type Harness,
  type Tier,
} from "./deploy.js";

/**
 * Runtime settings (NIC-1408): deploy config values an owner can change without a redeploy. The
 * deploy file stays the default; the database holds overrides, one per key, and the control tasks
 * and the dashboard API read them when their work starts. The effective config is the file's
 * values with the overrides on top, parsed by the same zod schema, so defaults and range checks
 * still apply. Infrastructure settings (anything CDK needs at synth time) are never here.
 */

/**
 * The keys an override may set: dotted paths into the deploy config. Explicit, so adding a
 * runtime setting is a deliberate one-line change here (and the schema below, for a new section).
 */
export const RUNTIME_SETTING_KEYS = [
  "budgets.perPullRequest.runsPerDay",
  "budgets.perPullRequest.costPerDayUsd",
  "budgets.perRepoMonthlyUsd",
  "budgets.monthlyUsd",
  "budgets.verifyPerRepoMonthlyUsd",
  "budgets.prices.fast.input",
  "budgets.prices.fast.output",
  "budgets.prices.fast.cacheRead",
  "budgets.prices.fast.cacheWrite",
  "budgets.prices.standard.input",
  "budgets.prices.standard.output",
  "budgets.prices.standard.cacheRead",
  "budgets.prices.standard.cacheWrite",
  "budgets.prices.deep.input",
  "budgets.prices.deep.output",
  "budgets.prices.deep.cacheRead",
  "budgets.prices.deep.cacheWrite",
  "shadow",
  "maxReplyJudgements",
  "maxExplanations",
  "fullBeforeApproval",
  "commandHint",
  "reviewDebounceSeconds",
  "reconcileLookbackHours",
  "feedback.acceptanceThreshold",
  "feedback.minSamples",
  "feedback.maxCommentsPerRun",
  "learnings.maxPendingPerAuthor",
  "learnings.repeatThreshold",
  "tickets.maxPerPullRequest",
  "tickets.detailsOnPublicRepos",
  "commandAliases",
  "batchStaggerSeconds",
  "access.whenMissing",
  "access.whenLimited",
  "access.bots",
] as const;

/**
 * A provider's per-tier tuning an owner may override (NIC-1469), as
 * `providers.<id>.<field>.<tier>`, such as `providers.claude.models.standard`. Which provider,
 * harness, auth and credentials a deployment has stays in the deploy file: those build the
 * sandbox task definitions, their IAM and the egress allowlist.
 */
export const PROVIDER_SETTING_FIELDS = ["models", "effort", "thinkingTokens"] as const;
export type ProviderSettingField = (typeof PROVIDER_SETTING_FIELDS)[number];

const PROVIDER_SETTING_KEY =
  /^providers\.([a-z][a-z0-9-]{0,31})\.(models|effort|thinkingTokens)\.(fast|standard|deep)$/;

export type ProviderSettingKey = `providers.${string}.${ProviderSettingField}.${Tier}`;

export type RuntimeSettingKey = (typeof RUNTIME_SETTING_KEYS)[number] | ProviderSettingKey;

/** A provider setting's parts, or undefined for any other key. */
export function providerSettingOf(
  key: string,
): { providerId: string; field: ProviderSettingField; tier: Tier } | undefined {
  const match = PROVIDER_SETTING_KEY.exec(key);
  if (match === null) return undefined;
  return {
    providerId: match[1] ?? "",
    field: match[2] as ProviderSettingField,
    tier: match[3] as Tier,
  };
}

/**
 * Auth methods whose models stay in the deploy file: a Bedrock task role may invoke only the
 * pinned models, and Bedrock and Vertex tasks get the pins as `ANTHROPIC_DEFAULT_*_MODEL`
 * (`providerModelEnv`), both made at deploy.
 */
const DEPLOY_MODEL_AUTH: readonly AuthMethod[] = ["bedrock", "vertex"];

/**
 * A provider as the runtime settings see it: what it is, and its per-tier tuning. `credentials`
 * only for the access rule (`checkAccessProviders`).
 */
const runtimeProviderSchema = z.object({
  harness: z.enum(HARNESSES),
  auth: z.enum(AUTH_METHODS),
  credentials: z.enum(CREDENTIAL_SCOPES).default("shared"),
  models: providerModelsSchema,
  effort: providerEffortSchema,
  thinkingTokens: providerThinkingTokensSchema,
});

export type RuntimeProvider = z.output<typeof runtimeProviderSchema>;

const deploy = deployConfigSchema.shape;

/**
 * The deploy config's sections that hold runtime settings, with the deploy config's schemas and
 * its cross-field rule on them. `reconcileIntervalMinutes` is here only for that rule: the
 * schedule is infrastructure, so it can't be overridden.
 */
export const runtimeConfigSchema = z
  .object({
    budgets: budgetsSchema,
    shadow: deploy.shadow,
    maxReplyJudgements: deploy.maxReplyJudgements,
    maxExplanations: deploy.maxExplanations,
    fullBeforeApproval: deploy.fullBeforeApproval,
    commandHint: deploy.commandHint,
    reviewDebounceSeconds: deploy.reviewDebounceSeconds,
    reconcileIntervalMinutes: deploy.reconcileIntervalMinutes,
    reconcileLookbackHours: deploy.reconcileLookbackHours,
    feedback: deploy.feedback,
    learnings: deploy.learnings,
    tickets: deploy.tickets,
    commandAliases: deploy.commandAliases,
    batchStaggerSeconds: deploy.batchStaggerSeconds,
    access: deploy.access,
    /** The deploy file's providers by id (`runtimeProvidersOf`): only their tuning is a setting. */
    providers: z.record(z.string().regex(PROVIDER_ID_PATTERN), runtimeProviderSchema).default({}),
  })
  .superRefine((config, ctx) => {
    checkReconcileLookback(config, ctx);
    const providers = Object.values(config.providers);
    const personal = providers.filter((provider) => provider.credentials === "personal").length;
    checkAccessProviders(config.access, personal, providers.length - personal, ctx);
  });

/**
 * The deploy file's providers by id, for the runtime settings: shared and personal, and the
 * deprecated `personalCredentials` one (`claude-personal`), each with its harness, auth and
 * per-tier tuning. Never its credentials.
 */
export function runtimeProvidersOf(
  config: Pick<DeployConfig, "providers" | "personalCredentials">,
): Record<string, RuntimeProvider> {
  const listed = new Set(config.providers.map((provider) => provider.id));
  const legacy = personalProviders(config).filter((provider) => !listed.has(provider.id));
  return Object.fromEntries(
    [...config.providers, ...legacy].map((provider) => [
      provider.id,
      {
        harness: provider.harness,
        auth: provider.auth,
        credentials: provider.credentials,
        ...(provider.models === undefined ? {} : { models: provider.models }),
        ...(provider.effort === undefined ? {} : { effort: provider.effort }),
        ...(provider.thinkingTokens === undefined
          ? {}
          : { thinkingTokens: provider.thinkingTokens }),
      },
    ]),
  );
}

/** The deploy config with its providers by id (`runtimeProvidersOf`), as the runtime schema reads it. */
export function runtimeSourceOf(config: DeployConfig): Record<string, unknown> {
  return { ...config, providers: runtimeProvidersOf(config) };
}

/**
 * The deploy config's runtime sections but `budgets` (which goes as `LGTMOOSE_BUDGETS`), as the
 * dashboard gets them (`RUNTIME_FILE_ENV`): the file's values that overrides go on top of.
 */
export function runtimeFileOf(config: DeployConfig): Record<string, unknown> {
  const sections = Object.entries(runtimeConfigSchema.parse(runtimeSourceOf(config)));
  return Object.fromEntries(sections.filter(([section]) => section !== "budgets"));
}

/** The dashboard's variable holding `runtimeFileOf`, as JSON. */
export const RUNTIME_FILE_ENV = "LGTMOOSE_RUNTIME_FILE";

/**
 * The control task's variable holding `runtimeProvidersOf`, as JSON: what prepare tunes. The
 * reconciler has the shared ones, whose models price the runs it settles.
 */
export const RUNTIME_PROVIDERS_ENV = "LGTMOOSE_RUNTIME_PROVIDERS";

export type RuntimeConfig = z.output<typeof runtimeConfigSchema>;

/**
 * Whether `key` has a runtime setting's shape: one of `RUNTIME_SETTING_KEYS`, or a provider
 * setting (`providers.<id>.<field>.<tier>`) for any id. `runtimeSettingKeys` has the ones a
 * deployment has.
 */
export function isRuntimeSettingKey(key: string): key is RuntimeSettingKey {
  return (
    (RUNTIME_SETTING_KEYS as readonly string[]).includes(key) || PROVIDER_SETTING_KEY.test(key)
  );
}

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

/** The file's providers by id, as the runtime settings see them. */
function providersIn(file: unknown): Json {
  return asObject(asObject(file)?.providers) ?? {};
}

/** Whether a provider's models stay in the deploy file (`DEPLOY_MODEL_AUTH`). */
function modelsAtDeploy(provider: unknown): boolean {
  const auth = asObject(provider)?.auth;
  return DEPLOY_MODEL_AUTH.some((method) => method === auth);
}

/**
 * Keys an organization can't set in Cloud mode: `access.*`, for people's own credentials,
 * `budgets.prices.*`, since every organization's spend counts toward one cap (NIC-2435), and
 * `reviewDebounceSeconds`, since the dispatcher has one push wait for all of them (NIC-2493). A
 * stored price or push wait is ignored (`applyRuntimeSettings`), where a stored `access.*` fails
 * the task.
 */
const CLOUD_DEPLOY_ONLY = ["access.", "budgets.prices.", "reviewDebounceSeconds"] as const;

/**
 * The runtime settings `file` (as `applyRuntimeSettings` takes it) has: `RUNTIME_SETTING_KEYS`,
 * then each of its providers' fields per tier, but `models` for one on Bedrock or Vertex.
 */
export function runtimeSettingKeys(
  file: unknown,
  options: { cloud?: boolean } = {},
): RuntimeSettingKey[] {
  const baseKeys =
    options.cloud === true
      ? RUNTIME_SETTING_KEYS.filter(
          (key) => !CLOUD_DEPLOY_ONLY.some((prefix) => key.startsWith(prefix)),
        )
      : [...RUNTIME_SETTING_KEYS];
  const providers = Object.entries(providersIn(file)).flatMap(([id, provider]) =>
    PROVIDER_SETTING_FIELDS.filter(
      (field) => field !== "models" || !modelsAtDeploy(provider),
    ).flatMap((field) =>
      TIERS.map((tier): ProviderSettingKey => `providers.${id}.${field}.${tier}`),
    ),
  );
  return [...baseKeys, ...providers];
}

/**
 * Why `file` has no runtime setting `key`, for a change's refusal; undefined when it has. A
 * provider setting needs the provider in the deploy file, and `models` one not on Bedrock or
 * Vertex.
 */
export function runtimeSettingRefusal(
  file: unknown,
  key: string,
  options: { cloud?: boolean } = {},
): string | undefined {
  if (!isRuntimeSettingKey(key)) return `no runtime setting ${key}`;
  if (options.cloud === true && key.startsWith("access.")) {
    return `Cloud mode disallows personal-credentials runtime setting "${key}".`;
  }
  if (options.cloud === true && key.startsWith("budgets.prices.")) {
    return `Cloud mode disallows runtime setting "${key}": prices are set in the deploy config only, since every organization's spend counts toward the deployment's cap.`;
  }
  if (options.cloud === true && key === "reviewDebounceSeconds") {
    return `Cloud mode disallows runtime setting "${key}": the push wait is set in the deploy config only, since it's the same for every organization.`;
  }
  const setting = providerSettingOf(key);
  if (setting === undefined) return undefined;
  const providers = providersIn(file);
  const provider = providers[setting.providerId];
  if (provider === undefined) {
    const known = Object.keys(providers);
    return `no provider "${setting.providerId}" in the deploy config. Known ids: ${known.length === 0 ? "none" : known.join(", ")}`;
  }
  if (setting.field === "models" && modelsAtDeploy(provider)) {
    return `${setting.providerId}'s models are set in the deploy config only: a Bedrock or Vertex provider's model pins and permissions are made at deploy`;
  }
  return undefined;
}

/** The value at a dotted key, or undefined. */
export function settingAt(config: unknown, key: string): unknown {
  let current: unknown = config;
  for (const part of key.split(".")) current = asObject(current)?.[part];
  return current;
}

/** A copy of `config` with `value` at the dotted key, making the objects on the way. */
function withSetting(config: Json, key: string, value: unknown): Json {
  const [head, ...rest] = key.split(".");
  if (head === undefined) return config;
  if (rest.length === 0) return { ...config, [head]: value };
  return { ...config, [head]: withSetting(asObject(config[head]) ?? {}, rest.join("."), value) };
}

/**
 * Why a runtime config (file or overrides) is disallowed in Cloud mode, or undefined when allowed.
 * Checks `access` overrides/sections, `providers.*.auth`/`credentials` overrides, and every
 * provider's `auth`/`credentials` against `cloudAuthRefusal` (never inspects secrets/PII).
 */
export function cloudRuntimeRefusal(
  file: unknown,
  overrides: Readonly<Record<string, unknown>> = {},
): string | undefined {
  for (const key of Object.keys(overrides)) {
    if (key === "access" || key.startsWith("access.")) {
      return `Cloud mode disallows personal-credentials runtime setting "${key}".`;
    }
    if (/^providers\.[^.]+\.(auth|credentials)$/.test(key)) {
      return `Cloud mode disallows overriding provider auth or credentials ("${key}").`;
    }
  }
  const root = asObject(file);
  if (root?.access !== undefined) {
    return "Cloud mode disallows personal-credentials access policy.";
  }
  for (const [id, rawProvider] of Object.entries(providersIn(file))) {
    const provider = asObject(rawProvider);
    if (provider === undefined) continue;
    const scope = provider.credentials;
    if (scope === "personal") {
      return `Cloud mode disallows personal credentials on provider "${id}".`;
    }
    const harness = provider.harness;
    const auth = provider.auth;
    if (
      typeof harness === "string" &&
      typeof auth === "string" &&
      (HARNESSES as readonly string[]).includes(harness) &&
      (AUTH_METHODS as readonly string[]).includes(auth)
    ) {
      const refusal = cloudAuthRefusal({
        harness: harness as Harness,
        auth: auth as AuthMethod,
        credentials: "shared",
      });
      if (refusal !== undefined) return `Provider "${id}": ${refusal}.`;
    }
  }
  return undefined;
}

/**
 * The effective runtime config: `file` (the deploy file's values, as the control tasks get them)
 * with each override on top, parsed by `runtimeConfigSchema`. An override for a key `file` has
 * no setting for (`runtimeSettingKeys`: one a later release dropped, a provider the deploy file no
 * longer has, or in Cloud mode a price or the push wait) is ignored. Invalid: zod's message.
 */
export function applyRuntimeSettings(
  file: unknown,
  overrides: Readonly<Record<string, unknown>>,
  options: { cloud?: boolean } = {},
): { success: true; config: RuntimeConfig } | { success: false; message: string } {
  if (options.cloud === true) {
    const refused = cloudRuntimeRefusal(file, overrides);
    if (refused !== undefined) return { success: false, message: refused };
  }
  let merged = asObject(file) ?? {};
  if (options.cloud === true && merged.shadow === undefined) {
    merged = { ...merged, shadow: false };
  }
  const known = new Set<string>(runtimeSettingKeys(file, options));
  for (const [key, value] of Object.entries(overrides)) {
    if (known.has(key)) merged = withSetting(merged, key, value);
  }
  const parsed = runtimeConfigSchema.safeParse(merged);
  if (!parsed.success) return { success: false, message: z.prettifyError(parsed.error) };
  if (options.cloud === true) {
    const refused = cloudRuntimeRefusal(parsed.data, overrides);
    if (refused !== undefined) return { success: false, message: refused };
  }
  return { success: true, config: parsed.data };
}

/**
 * `applyRuntimeSettings` for a task that reads only some runtime settings: `file` holds the
 * sections it reads, and only the overrides in those sections apply. An override for a setting
 * it doesn't read, or in a section it has off (`tickets` left out), can't fail it.
 */
export function applyRuntimeSettingsTo(
  file: Readonly<Record<string, unknown>>,
  overrides: Readonly<Record<string, unknown>>,
  options: { cloud?: boolean } = {},
): ReturnType<typeof applyRuntimeSettings> {
  if (options.cloud === true) {
    const refused = cloudRuntimeRefusal(file, overrides);
    if (refused !== undefined) return { success: false, message: refused };
  }
  const read = Object.entries(overrides).filter(([key]) =>
    Object.hasOwn(file, key.split(".")[0] ?? ""),
  );
  return applyRuntimeSettings(file, Object.fromEntries(read), options);
}

/**
 * A runtime setting's description and default, from the schema's `.describe()` and default. A
 * provider setting's default is its harness's (`file` has the provider), as the sandbox uses it.
 */
export function runtimeSettingInfo(
  key: RuntimeSettingKey,
  file?: unknown,
  options: { cloud?: boolean } = {},
): {
  description?: string;
  default?: unknown;
} {
  const setting = providerSettingOf(key);
  if (setting !== undefined) return providerSettingInfo(setting, providersIn(file));
  let node: Json | undefined = asObject(
    z.toJSONSchema(runtimeConfigSchema, { io: "input", unrepresentable: "any" }),
  );
  for (const part of key.split(".")) node = asObject(asObject(node?.properties)?.[part]);
  const defaultValue = options.cloud === true && key === "shadow" ? false : node?.default;
  return {
    ...(typeof node?.description === "string" ? { description: node.description } : {}),
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
  };
}

const CLAUDE_HARNESSES: readonly string[] = ["claude-code", "agent-sdk"];

function providerSettingInfo(
  { providerId, field, tier }: NonNullable<ReturnType<typeof providerSettingOf>>,
  providers: Json,
): { description: string; default?: unknown } {
  const harness = asObject(providers[providerId])?.harness;
  const claude = typeof harness === "string" && CLAUDE_HARNESSES.includes(harness);
  switch (field) {
    case "models": {
      const model =
        typeof harness === "string" && Object.hasOwn(DEFAULT_TIER_MODELS, harness)
          ? DEFAULT_TIER_MODELS[harness as keyof typeof DEFAULT_TIER_MODELS][tier]
          : undefined;
      return {
        description: `${providerId}'s model for the ${tier} tier: a model name or alias. Not set: the harness default (for Codex and Grok Build, ${tier === "deep" ? "the standard tier's model if set, else the CLI's own" : "the CLI's own model"}).`,
        ...(model === undefined ? {} : { default: model }),
      };
    }
    case "effort":
      return {
        description: `${providerId}'s effort for the ${tier} tier: low, medium, high, xhigh or max. Claude Code takes it as --effort. Codex takes it as its reasoning effort, running xhigh and max as high; not set, it uses low, medium and high for fast, standard and deep. Grok Build ignores it.`,
        ...(claude ? { default: DEFAULT_TIER_EFFORT[tier] } : {}),
      };
    case "thinkingTokens":
      return {
        description: `${providerId}'s cap on thinking tokens for the ${tier} tier, 1024 to 128000. Not set: the model's own thinking. Claude Code ignores it on adaptive-thinking models, such as Sonnet 5.5, where effort is the setting that matters. Codex and Grok Build ignore it.`,
      };
  }
}
