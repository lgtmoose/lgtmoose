import { z } from "zod";
import {
  AUTH_METHODS,
  CREDENTIAL_SCOPES,
  HARNESSES,
  ROLES,
  TIERS,
  chainFor,
  personalChainForRole,
  personalProviders,
  type DeployConfig,
  type ProviderConfig,
  type Role,
  LEGACY_PERSONAL_PROVIDER_ID,
} from "./deploy.js";
import { personCooldownKey, personProviderCooldownKey } from "./secrets.js";

/**
 * What the control task, the credential broker and the dashboard need of lgtmoose.config.ts for
 * personal providers, set by the stacks as one environment variable: the providers (no secrets,
 * only ids, harnesses, auth methods, concurrency and models), the deprecated
 * `personalCredentials`, `access` and `roles`. Enough to call `chainFor` and `personalProviders`.
 */
export const PERSONAL_PROVIDERS_ENV = "LGTMOOSE_PERSONAL_PROVIDERS";

export type ChainConfig = Pick<
  DeployConfig,
  "providers" | "personalCredentials" | "access" | "roles"
>;

const tiers = z.partialRecord(z.enum(TIERS), z.string());

const providerSchema = z.object({
  id: z.string(),
  harness: z.enum(HARNESSES),
  credentials: z.enum(CREDENTIAL_SCOPES),
  auth: z.enum(AUTH_METHODS),
  authMethods: z.tuple([z.enum(AUTH_METHODS)], z.enum(AUTH_METHODS)),
  concurrency: z.number().int().min(1).optional(),
  models: tiers.optional(),
  thinkingTokens: z.partialRecord(z.enum(TIERS), z.number().int()).optional(),
});

const chainConfigSchema = z.object({
  providers: z.array(providerSchema),
  personalCredentials: z.object({
    claude: z.boolean(),
    concurrency: z.number().int().min(1),
    models: tiers.optional(),
  }),
  access: z
    .object({
      whenMissing: z.enum(["block", "notify"]),
      whenLimited: z.enum(["next-personal", "wait", "shared"]),
      bots: z.enum(["skip", "shared"]),
    })
    .optional(),
  roles: z.partialRecord(z.enum(ROLES), z.string()),
});

/** The config's part `readChainConfig` gives back, as JSON for `PERSONAL_PROVIDERS_ENV`. */
export function chainConfigEnv(config: ChainConfig): string {
  const providers = config.providers.map((provider) => ({
    id: provider.id,
    harness: provider.harness,
    credentials: provider.credentials,
    auth: provider.auth,
    authMethods: provider.authMethods,
    ...(provider.concurrency === undefined ? {} : { concurrency: provider.concurrency }),
    ...(provider.models === undefined ? {} : { models: provider.models }),
    ...(provider.thinkingTokens === undefined ? {} : { thinkingTokens: provider.thinkingTokens }),
  }));
  return JSON.stringify({
    providers,
    personalCredentials: config.personalCredentials,
    ...(config.access === undefined ? {} : { access: config.access }),
    roles: config.roles,
  });
}

/** `PERSONAL_PROVIDERS_ENV`'s value, or undefined when it's unset (no personal provider). */
export function readChainConfig(value: string | undefined): ChainConfig | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = chainConfigSchema.safeParse(JSON.parse(value));
  if (!parsed.success) {
    throw new Error(`${PERSONAL_PROVIDERS_ENV} isn't valid: ${parsed.error.issues[0]?.message}`);
  }
  return parsed.data as ChainConfig;
}

/**
 * How many sandbox tasks one person's credential for `provider` may run at once: its
 * `concurrency`, else 2. A ChatGPT sign-in is always 1: a refresh retires the old refresh token.
 */
export function personalConcurrency(
  provider: Pick<ProviderConfig, "concurrency">,
  auth: ProviderConfig["auth"],
): number {
  if (auth === "chatgpt-login") return 1;
  return provider.concurrency ?? 2;
}

/**
 * A person's batch chain before the access gate: every personal provider, in the order the
 * workflow tries them (`personalChainForRole` for the reviewer), and whether a limit on all of
 * them waits for a slot rather than moving on to the shared providers. Undefined with no
 * personal provider. The ids are those of every personal provider, as if the author stored a
 * credential for each: the broker finds which they did.
 */
export function personalChainOf(
  config: ChainConfig,
  role: Role = "reviewer",
): { providers: string[]; waitWhenLimited: boolean } | undefined {
  const personal = personalProviders(config);
  if (personal.length === 0) return undefined;
  const decision = chainFor(config, {
    kind: "person",
    userId: 0,
    stored: personal.map((provider) => provider.id),
  });
  if (decision.kind !== "review" || decision.personal.length === 0) return undefined;
  return {
    providers: personalChainForRole(config, decision.personal, role).map((p) => p.id),
    waitWhenLimited: decision.waitWhenLimited,
  };
}

/**
 * The `provider_cooldowns` key of one person's credential for one personal provider:
 * `personProviderCooldownKey`. The personal Claude provider keeps `personCooldownKey`, the key it
 * had before personal providers, so a cooldown set across a deploy still counts.
 */
export function personChainCooldownKey(userId: number, providerId: string): string {
  return providerId === LEGACY_PERSONAL_PROVIDER_ID
    ? personCooldownKey(userId)
    : personProviderCooldownKey(userId, providerId);
}

/**
 * The personal provider whose Claude token the dashboard's Contributors page shows and stores:
 * the first personal claude-code provider that takes an OAuth token, in config order (the
 * deprecated config's `claude-personal` included). Other personal credentials are stored with
 * the CLI. Undefined when there's none.
 */
export function dashboardTokenProvider(
  config: Pick<DeployConfig, "providers" | "personalCredentials">,
): string | undefined {
  return personalProviders(config).find(
    (provider) =>
      provider.harness === "claude-code" && provider.authMethods.includes("oauth-token"),
  )?.id;
}
