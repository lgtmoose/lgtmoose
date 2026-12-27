import { z } from "zod";
import {
  AUTH_METHODS,
  CREDENTIAL_SCOPES,
  HARNESSES,
  ROLES,
  TIERS,
  accessPolicy,
  chainFor,
  cloudAuthRefusal,
  personalChainForRole,
  personalProviders,
  type AuthMethod,
  type DeployConfig,
  type Harness,
  type ProviderConfig,
  type Role,
  LEGACY_PERSONAL_PROVIDER_ID,
} from "./deploy.js";
import { CLI_COMMAND } from "./model-checks.js";
import { assertPersonAccount, personCooldownKey, personProviderCooldownKey } from "./secrets.js";

/**
 * What the control task, the credential broker and the dashboard need of lgtmoose.config.ts for
 * personal providers, set by the stacks as one environment variable: the providers (no secrets,
 * only ids, harnesses, scopes, auth methods and a personal provider's concurrency), the
 * deprecated `personalCredentials` (without models), `access` and `roles`. Enough to call
 * `chainFor`, `personalProviders` and `personalChainForRole`. No consumer reads a model or a
 * thinking budget or effort here (each task gets its own), so they're left out: a Lambda's whole
 * environment must stay under 4 KB.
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
    // A shared provider's other methods and concurrency are nobody's here.
    authMethods: provider.credentials === "personal" ? provider.authMethods : [provider.auth],
    ...(provider.credentials !== "personal" || provider.concurrency === undefined
      ? {}
      : { concurrency: provider.concurrency }),
  }));
  return JSON.stringify({
    providers,
    personalCredentials: {
      claude: config.personalCredentials.claude,
      concurrency: config.personalCredentials.concurrency,
    },
    ...(config.access === undefined ? {} : { access: config.access }),
    roles: config.roles,
  });
}

/** `PERSONAL_PROVIDERS_ENV`'s value, or undefined when it's unset (no personal provider). */
export function readChainConfig(
  value: string | undefined,
  options: { cloud?: boolean } = {},
): ChainConfig | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    throw new Error(`${PERSONAL_PROVIDERS_ENV} isn't valid: it isn't JSON`);
  }
  const parsed = chainConfigSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`${PERSONAL_PROVIDERS_ENV} isn't valid: ${parsed.error.issues[0]?.message}`);
  }
  if (options.cloud === true) {
    if (
      parsed.data.personalCredentials.claude ||
      parsed.data.access !== undefined ||
      parsed.data.providers.some((provider) => cloudAuthRefusal(provider) !== undefined)
    ) {
      throw new Error(
        `${PERSONAL_PROVIDERS_ENV} isn't valid in Cloud mode: personal credentials and consumer plan auth are disallowed`,
      );
    }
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
 * workflow tries them (`personalChainForRole` for the reviewer), whether a limit on all of them
 * waits for a slot rather than moving on to the shared providers, and whether a limit waits on
 * the one that hit it (`whenLimited: "wait"`, `stayWhenLimited`) rather than trying the next, and
 * whether a limit or refusal goes straight to the shared providers (`whenLimited: "shared"`,
 * `moveOnWhenLimited`).
 * Undefined with no personal provider. The ids are every personal provider's, whatever the
 * policy: which ones the author stored is the broker's to find out at run time, and one they
 * didn't store is skipped, so "wait" uses the first one they have.
 */
export function personalChainOf(
  config: ChainConfig,
  role: Role = "reviewer",
):
  | {
      providers: string[];
      waitWhenLimited: boolean;
      stayWhenLimited: boolean;
      moveOnWhenLimited: boolean;
    }
  | undefined {
  const personal = personalProviders(config);
  if (personal.length === 0) return undefined;
  const decision = chainFor(config, {
    kind: "person",
    userId: 0,
    stored: personal.map((provider) => provider.id),
  });
  if (decision.kind !== "review" || decision.personal.length === 0) return undefined;
  return {
    providers: personalChainForRole(config, personal, role).map((p) => p.id),
    waitWhenLimited: decision.waitWhenLimited,
    stayWhenLimited: accessPolicy(config).whenLimited === "wait",
    // `whenLimited: "shared"`: a limit or refusal goes to the shared providers, not the next one.
    moveOnWhenLimited: accessPolicy(config).whenLimited === "shared",
  };
}

/**
 * The `provider_cooldowns` key of one person's credential for one personal provider:
 * `personProviderCooldownKey`. The personal Claude provider keeps `personCooldownKey`, the key it
 * had before personal providers, so a cooldown set across a deploy still counts. A person's
 * account past the first adds its number (`:2`), which no provider id can be.
 */
export function personChainCooldownKey(userId: number, providerId: string, account = 1): string {
  const key =
    providerId === LEGACY_PERSONAL_PROVIDER_ID
      ? personCooldownKey(userId)
      : personProviderCooldownKey(userId, providerId);
  return assertPersonAccount(account) === 1 ? key : `${key}:${account}`;
}

/**
 * The CLI command that stores a person's own credential for a personal provider, by auth method
 * (`lgtmoose auth … --mine`): the one the CLI's hints, the dashboard and the credentials notice
 * all show.
 */
export function mineCommand(provider: { id: string; harness: Harness }, auth: AuthMethod): string {
  const id = ` --id ${provider.id}`;
  // Grok Build has one command for each way it signs in.
  if (provider.harness === "grok-build") return `${CLI_COMMAND} auth grok-build --mine${id}`;
  if (auth === "api-key") {
    const vendor = provider.harness === "codex" ? "openai" : "anthropic";
    return `${CLI_COMMAND} auth api-key --provider ${vendor} --mine${id}`;
  }
  if (auth === "access-token") return `${CLI_COMMAND} auth codex --access-token --mine${id}`;
  if (provider.harness === "codex") return `${CLI_COMMAND} auth codex --mine${id}`;
  return `${CLI_COMMAND} auth claude --mine${id}`;
}

/** Which of a provider's auth methods a one-line hint names: a plan's sign-in before a key. */
export function mineAuthMethod(
  provider: Pick<ProviderConfig, "authMethods">,
): AuthMethod | undefined {
  const preferred: readonly AuthMethod[] = [
    "oauth-token",
    "chatgpt-login",
    "access-token",
    "api-key",
  ];
  return (
    preferred.find((method) => provider.authMethods.includes(method)) ?? provider.authMethods[0]
  );
}
