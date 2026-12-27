import { z } from "zod";
import { budgetsSchema } from "./budgets.js";
import { BOT_LOGIN, isLgtmooseLogin } from "./contributors.js";
import { coworkerSchema } from "./coworker.js";
import { ConfigError, toConfigError } from "./errors.js";
import { hostname, isGitHubHost } from "./hosts.js";
import { SUPPORTED_LOG_RETENTION_DAYS } from "./retention.js";
import { verifyRunsDeploySchema } from "./verify-runs.js";

export { isGitHubHost };

/** Which auth methods each harness accepts. Mirrors the providers table in docs/architecture.md. */
export const HARNESS_AUTH = {
  "claude-code": ["oauth-token", "api-key", "bedrock", "vertex"],
  codex: ["chatgpt-login", "access-token", "api-key"],
  "grok-build": ["api-key", "service-account"],
  "agent-sdk": ["api-key", "bedrock", "vertex"],
} as const;

export type Harness = keyof typeof HARNESS_AUTH;
export type AuthMethod = (typeof HARNESS_AUTH)[Harness][number];

/**
 * A GitHub login: letters, digits and single hyphens, not at either end, at most 39 characters.
 * Written without `|` or `](`, so the configuration reference shows it as a plain code span.
 */
export const GITHUB_LOGIN = /^(?!-)(?!.*--)(?!.*-$)[A-Za-z0-9-]{1,39}$/;

export const HARNESSES = Object.keys(HARNESS_AUTH) as [Harness, ...Harness[]];
export const AUTH_METHODS = [...new Set(Object.values(HARNESS_AUTH).flat())] as [
  AuthMethod,
  ...AuthMethod[],
];

/**
 * Auth methods that use a person's subscription, so `lgtmoose auth` asks for confirmation
 * before storing them. A Codex access token is a ChatGPT plan's token: it signs in through
 * chatgpt.com, like a ChatGPT sign-in.
 */
export const PLAN_AUTH_METHODS: readonly AuthMethod[] = [
  "oauth-token",
  "chatgpt-login",
  "access-token",
];

/**
 * Whether a provider's credential belongs to a person's subscription plan: a plan auth method,
 * or a Grok Build user API key, which bills to that user's Grok Build plan. A Grok Build service-account
 * key belongs to the team.
 */
export function isPlanCredential(provider: { harness: Harness; auth: AuthMethod }): boolean {
  return (
    PLAN_AUTH_METHODS.includes(provider.auth) ||
    (provider.harness === "grok-build" && provider.auth === "api-key")
  );
}

/** Optional environment variable signaling the active deploy profile (`"cloud"` enables Cloud guards). */
export const CLOUD_PROFILE_ENV = "LGTMOOSE_PROFILE";

/** Whether the runtime environment is running in Cloud / multi-tenant mode. */
export function isCloudModeEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  return (
    env.MULTI_TENANT?.trim() === "true" ||
    env.CLOUD_INSTALLATIONS?.trim() === "true" ||
    env[CLOUD_PROFILE_ENV]?.trim() === "cloud"
  );
}

/**
 * Whether a provider uses consumer/subscription plan auth (`oauth-token`, `chatgpt-login`,
 * `access-token`, or `grok-build` `api-key`) or personal-credentials scope (`credentials:
 * "personal"`), all of which are disallowed in Cloud mode.
 */
export function isCloudDisallowedAuth(provider: {
  harness: Harness;
  auth: AuthMethod;
  credentials?: "shared" | "personal";
}): boolean {
  return provider.credentials === "personal" || isPlanCredential(provider);
}

/**
 * Explains why a provider's auth or credential scope is disallowed in Cloud mode, or returns
 * undefined when it is allowed (API key for Claude/Agent SDK/Codex, Bedrock, Vertex, or Grok Build
 * service account with shared credentials).
 */
export function cloudAuthRefusal(provider: {
  harness: Harness;
  auth: AuthMethod;
  credentials?: "shared" | "personal";
  authMethods?: readonly AuthMethod[];
}): string | undefined {
  if (provider.credentials === "personal") {
    return 'personal credentials ("credentials: \\"personal\\"") are disallowed in Cloud mode';
  }
  const methods = provider.authMethods ?? [provider.auth];
  const disallowed = methods.find((method) =>
    isPlanCredential({ harness: provider.harness, auth: method }),
  );
  if (disallowed !== undefined) {
    return `"${provider.harness}" with "${disallowed}" is a consumer/subscription auth method and is disallowed in Cloud mode`;
  }
  return undefined;
}

/** What a provider `id` may look like. Also the last part of its secret's name. */
export const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * A provider id no personal provider may use: `provider_usage` rows recorded on a PR author's
 * token before personal providers were named have it (`PERSON_USAGE_PROVIDER` in `@lgtmoose/db`)
 * beside their `person_id`, and the dashboard reads such a row as the author's credential, not as
 * a provider. A shared provider's rows have no `person_id`, so a shared provider may use it.
 */
export const RESERVED_PROVIDER_ID = "person";

/**
 * The id of the personal Claude provider the deprecated `personalCredentials: { claude: true }`
 * stands for. Its people's tokens are still read from the old `lgtmoose/person/<user id>` until
 * `lgtmoose migrate person-secrets` copies them to `lgtmoose/person/<user id>/<this id>`.
 */
export const LEGACY_PERSONAL_PROVIDER_ID = "claude-personal";

export const ROLES = [
  "reviewer",
  "crossFile",
  "verifier",
  "replyJudge",
  "ticketExtractor",
] as const;
export type Role = (typeof ROLES)[number];

/** Model tiers: cheap and quick, the default, and the strongest. */
export const TIERS = ["fast", "standard", "deep"] as const;
export type Tier = (typeof TIERS)[number];

/**
 * Effort levels, from least to most thinking: Claude Code's `--effort`, which the Codex harness
 * maps onto its reasoning effort.
 */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/**
 * Claude Code's `--effort` for a tier the provider's `effort` leaves out. Without the flag the
 * CLI picks its own default, which on some models thinks too little to find anything.
 */
export const DEFAULT_TIER_EFFORT: Readonly<Record<Tier, EffortLevel>> = {
  fast: "low",
  standard: "high",
  deep: "xhigh",
};

/** A model name or alias as the CLIs take it, e.g. `sonnet`, `claude-opus-5-5`, `gpt-5-codex`. */
const modelName = z
  .string()
  .regex(/^[\w.:@/[\]-]{1,128}$/, "use a model name or alias, without spaces or quotes");

/**
 * Models per tier when a provider's `models` leaves a tier out. Claude Code and the Agent SDK
 * take aliases that follow the newest model of each family, also on Bedrock and Vertex. Codex
 * and Grok Build are left to their CLI's own default model: Codex maps the tier to a reasoning
 * effort instead (see the harness).
 */
export const DEFAULT_TIER_MODELS: Readonly<
  Record<Harness, Readonly<Partial<Record<Tier, string>>>>
> = {
  "claude-code": { fast: "haiku", standard: "sonnet", deep: "opus" },
  "agent-sdk": { fast: "haiku", standard: "sonnet", deep: "opus" },
  codex: {},
  "grok-build": {},
};

/** The most sandbox tasks one credential can be configured for at once. */
export const MAX_CREDENTIAL_CONCURRENCY = 64;

/**
 * Whose credential a provider runs on. `shared`: one credential for the deployment (an API key,
 * Bedrock, Vertex, a service account), stored as `lgtmoose/provider/<id>`. `personal`: each PR
 * author stores their own (`lgtmoose auth <harness> --mine`), as `lgtmoose/person/<user id>/<id>`,
 * and it reviews only the PRs they open.
 */
export const CREDENTIAL_SCOPES = ["shared", "personal"] as const;
export type CredentialScope = (typeof CREDENTIAL_SCOPES)[number];

/**
 * Auth methods that are the deployment's own account, so never a person's credential: Bedrock,
 * Vertex, and a Grok Build service account (a team's key for automation).
 */
export const SHARED_ONLY_AUTH: readonly AuthMethod[] = ["bedrock", "vertex", "service-account"];

/** The most sandbox tasks one person's credential for one provider may run at once. */
export const MAX_PERSONAL_CONCURRENCY = 4;

/** Models per tier, overriding `DEFAULT_TIER_MODELS` for this provider's harness. */
export const providerModelsSchema = z
  .partialRecord(z.enum(TIERS), modelName)
  .optional()
  .describe(
    "Model per tier (fast, standard, deep). Tiers left out use the harness default: haiku, sonnet and opus for Claude Code and the Agent SDK, the CLI's own model for Codex and Grok Build (for `deep`, the standard tier's model if set). If you set `fast` to a model with effort support, see `effort`.",
  );

/**
 * A cap on thinking tokens per tier, passed to Claude Code as `MAX_THINKING_TOKENS`. Claude Code
 * ignores it on adaptive-thinking models, such as Sonnet 5.5, where effort applies instead. Unset
 * keeps the model's own thinking. Codex and Grok Build ignore it.
 */
export const providerThinkingTokensSchema = z
  .partialRecord(z.enum(TIERS), z.number().int().min(1024).max(128_000))
  .optional()
  .describe(
    "Cap on thinking tokens per tier (fast, standard, deep), at least 1024. Tiers left out keep the model's own thinking. The Claude Code and Agent SDK harnesses pass it to Claude Code as `MAX_THINKING_TOKENS`, which Claude Code ignores on adaptive-thinking models, such as Sonnet 5.5: there `effort` is the setting that matters. Codex and Grok Build ignore it.",
  );

/**
 * Effort per tier. Claude Code takes it as `--effort`, overriding `DEFAULT_TIER_EFFORT`, and
 * drops it for a model without effort support and lowers a level the model doesn't have. Codex
 * takes it as `model_reasoning_effort` (the harness's `CODEX_EFFORT_LEVELS`), overriding its own
 * defaults. Grok Build ignores it.
 */
export const providerEffortSchema = z
  .partialRecord(z.enum(TIERS), z.enum(EFFORT_LEVELS))
  .optional()
  .describe(
    "Effort per tier (fast, standard, deep): low, medium, high, xhigh or max. Claude Code and the Agent SDK pass it as --effort; tiers left out use low, high and xhigh, and Claude Code skips it for a model without effort support. Codex passes it as its reasoning effort, running xhigh and max as high; tiers left out use low, medium and high. Grok Build ignores it. The fast tier runs recheck, the reply judge, the ticket checker, named checks, verify-plan, the explainer, the walkthrough and the bootstrapper. On Claude Code its default model, `haiku` (Haiku 4.5 today), has no effort support, so low changes nothing there. Codex's default model does use it, so on Codex the fast tier runs at low unless you raise it. If the fast tier runs a model that has effort, such as `sonnet` or Codex's default, consider raising `fast` to `medium`: at low effort, recheck may close findings that weren't fixed.",
  );

const providerSchema = z
  .object({
    id: z
      .string()
      .regex(PROVIDER_ID_PATTERN, "use lowercase letters, digits and hyphens (max 32)")
      .describe(
        `Your name for the provider. Its credential is stored as lgtmoose/provider/<id>, and roles refer to it. A personal provider can't be called "${RESERVED_PROVIDER_ID}".`,
      ),
    harness: z
      .enum(HARNESSES, {
        // Cursor is now Grok Build: the old harness name is refused rather than mapped.
        error: (issue) =>
          issue.input === "cursor-agent"
            ? 'cursor-agent is now "grok-build": set harness: "grok-build"'
            : undefined,
      })
      .describe("The agent that runs the review: claude-code, codex, grok-build or agent-sdk."),
    credentials: z
      .enum(CREDENTIAL_SCOPES)
      .default("shared")
      .describe(
        "shared: one credential for the deployment, reviewing everyone's PRs. personal: each PR author stores their own (lgtmoose auth <harness> --mine), used only for the PRs they open.",
      ),
    auth: z
      .union([z.enum(AUTH_METHODS), z.array(z.enum(AUTH_METHODS)).min(1)])
      .describe(
        'How the harness signs in. Each harness accepts only some methods. A personal provider may list several: what a person may store for it, such as ["oauth-token", "api-key"].',
      ),
    models: providerModelsSchema,
    thinkingTokens: providerThinkingTokensSchema,
    effort: providerEffortSchema,
    /**
     * Google Cloud settings for `vertex` auth. The service-account key itself is the stored
     * credential (`lgtmoose auth`); its `project_id` is used when `projectId` is left out.
     */
    vertex: z
      .object({
        /** CLOUD_ML_REGION: `global`, a multi-region (`us`, `eu`) or a region (`us-east5`). */
        region: z
          .string()
          .regex(
            /^(global|us|eu|[a-z]+-[a-z]+\d+)$/,
            "use global, us, eu or a region like us-east5",
          )
          .default("global")
          .describe("CLOUD_ML_REGION: global, a multi-region (us, eu) or a region (us-east5)."),
        projectId: z
          .string()
          .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, "use a Google Cloud project ID")
          .optional()
          .describe(
            "Google Cloud project. Defaults to the stored service-account key's project_id.",
          ),
      })
      .strict()
      .optional()
      .describe('Google Cloud settings, for auth: "vertex" only.'),
    /**
     * How many sandbox tasks may use this provider's credential at once, across every review
     * (`credentialConcurrency` has the defaults). A ChatGPT sign-in can only be 1.
     */
    concurrency: z
      .number()
      .int()
      .min(1)
      .max(MAX_CREDENTIAL_CONCURRENCY)
      .optional()
      .describe("Sandbox tasks that may use this provider's credential at once, across reviews."),
  })
  .strict()
  // What the superRefine below says about the reserved id, for editors reading the JSON schema:
  // no personal provider called that.
  .meta({
    not: {
      properties: { credentials: { const: "personal" }, id: { const: RESERVED_PROVIDER_ID } },
      required: ["credentials", "id"],
    },
  })
  .superRefine((provider, ctx) => {
    const methods = Array.isArray(provider.auth) ? provider.auth : [provider.auth];
    const personal = provider.credentials === "personal";
    // Rows on a PR author's token recorded before personal providers have this id beside their
    // `person_id`, so a personal provider (whose rows have a `person_id`) can't have it. A shared
    // provider's rows have no `person_id`, so it may.
    if (personal && provider.id === RESERVED_PROVIDER_ID) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: `"${RESERVED_PROVIDER_ID}" is reserved for PR authors' own tokens recorded before personal providers: give the personal provider another id`,
      });
    }
    if (!personal && Array.isArray(provider.auth) && provider.auth.length !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["auth"],
        message:
          'a shared provider has one auth method; list several only with credentials: "personal"',
      });
    }
    if (personal) {
      for (const method of methods) {
        if (SHARED_ONLY_AUTH.includes(method)) {
          ctx.addIssue({
            code: "custom",
            path: ["auth"],
            message: `"${method}" is the deployment's own account, so it can't be personal: use credentials: "shared"`,
          });
        }
      }
      if (provider.concurrency !== undefined && provider.concurrency > MAX_PERSONAL_CONCURRENCY) {
        ctx.addIssue({
          code: "custom",
          path: ["concurrency"],
          message: `a personal provider's concurrency is per person, at most ${MAX_PERSONAL_CONCURRENCY}`,
        });
      }
    }
    if (!personal && methods.includes("chatgpt-login") && (provider.concurrency ?? 1) !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["concurrency"],
        message:
          "a ChatGPT sign-in runs one task at a time: a refresh rotates its tokens, so another task's copy would stop working",
      });
    }
    // Its people's old Claude tokens are read for this id: only a Claude token provider may use it.
    if (
      provider.id === LEGACY_PERSONAL_PROVIDER_ID &&
      (provider.harness !== "claude-code" || methods.some((method) => method !== "oauth-token"))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: `"${LEGACY_PERSONAL_PROVIDER_ID}" is kept for a claude-code provider with auth "oauth-token": its people's old Claude tokens are read for it`,
      });
    }
    const allowed: readonly string[] = HARNESS_AUTH[provider.harness];
    for (const method of methods) {
      if (!allowed.includes(method)) {
        ctx.addIssue({
          code: "custom",
          path: ["auth"],
          message: `${provider.harness} doesn't support "${method}". Use one of: ${allowed.join(", ")}`,
        });
      }
    }
    if (provider.vertex !== undefined && !methods.includes("vertex")) {
      ctx.addIssue({
        code: "custom",
        path: ["vertex"],
        message: 'vertex settings apply only to auth: "vertex"',
      });
    }
  })
  // `auth` comes out as one method, the first listed, so code that runs one credential reads it
  // as before; `authMethods` has every method a person may store for a personal provider.
  .transform(({ auth, ...provider }) => {
    const authMethods = [...new Set(Array.isArray(auth) ? auth : [auth])] as [
      AuthMethod,
      ...AuthMethod[],
    ];
    return { ...provider, auth: authMethods[0], authMethods };
  });

/** The images a release publishes, by their key in `images.digests`. */
export const RELEASE_IMAGES = {
  control: "lgtmoose-control",
  sandbox: "lgtmoose-sandbox",
  egressProxy: "lgtmoose-egress-proxy",
  verifyRunner: "lgtmoose-verify-runner",
} as const;

const imageDigest = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/, "use an image digest, sha256: and 64 hex characters");

/**
 * Where the task images come from. `build` builds them from this checkout, as before. `release`
 * uses a published release's images (docs/releasing.md), pinned by digest, never by tag: a tag
 * can be moved, a digest can't. CDK copies them into the deployment's own ECR, so tasks never
 * pull from the internet.
 */
export const imagesSchema = z
  .discriminatedUnion("source", [
    z
      .object({
        source: z.literal("build").describe("Build the images from this checkout, with Docker."),
      })
      .strict(),
    z
      .object({
        source: z
          .literal("release")
          .describe("Use a published release's images, copied into this deployment's ECR."),
        registry: z
          .string()
          .regex(
            /^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)*$/,
            "use a registry and namespace, such as ghcr.io/lgtmoose",
          )
          .default("ghcr.io/lgtmoose")
          .describe("Where the release's images are published."),
        version: z
          .string()
          .regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, "use a release version, such as 0.1.0")
          .describe("The release, such as 0.1.0. It's for the record: the digests decide."),
        digests: z
          .object({
            control: imageDigest.describe("The lgtmoose-control image's digest."),
            sandbox: imageDigest.describe("The lgtmoose-sandbox image's digest."),
            egressProxy: imageDigest.describe("The lgtmoose-egress-proxy image's digest."),
            verifyRunner: imageDigest
              .optional()
              .describe(
                "The lgtmoose-verify-runner image's digest. Needed only with verify runs enabled.",
              ),
          })
          .strict()
          .describe(
            "Each image's digest, from the release notes. Verify them first (docs/releasing.md).",
          ),
      })
      .strict(),
  ])
  .default({ source: "build" })
  .describe(
    "Where the control, egress proxy, sandbox and verify runner images come from: build (from this checkout, the default) or release (a published release, pinned by digest).",
  );

/**
 * The reconciler's lookback must cover its interval. Also checked on the runtime settings
 * (`runtimeConfigSchema`), where the lookback can be overridden and the interval can't.
 */
export function checkReconcileLookback(
  config: { reconcileLookbackHours: number; reconcileIntervalMinutes: number },
  ctx: z.RefinementCtx,
): void {
  if (config.reconcileLookbackHours * 60 < config.reconcileIntervalMinutes) {
    ctx.addIssue({
      code: "custom",
      path: ["reconcileLookbackHours"],
      message:
        "must cover at least reconcileIntervalMinutes, or webhooks missed between runs are never caught",
    });
  }
}

/**
 * Only personal providers is allowed: the access gate turns away a bot's, a fork's or a PR whose
 * author has nothing stored, and a batch that waits on its author never uses the shared
 * providers. Only the access values that send a PR to the shared providers need one. Also checked
 * on the runtime settings (`runtimeConfigSchema`), where `access` can be overridden.
 */
export function checkAccessProviders(
  access: { whenMissing: string; whenLimited: string; bots: string } | undefined,
  personal: number,
  shared: number,
  ctx: z.RefinementCtx,
): void {
  if (access === undefined || personal === 0 || shared > 0) return;
  for (const [key, value] of [
    ["whenMissing", access.whenMissing === "notify" ? "notify" : undefined],
    ["whenLimited", access.whenLimited === "shared" ? "shared" : undefined],
    ["bots", access.bots === "shared" ? "shared" : undefined],
  ] as const) {
    if (value === undefined) continue;
    ctx.addIssue({
      code: "custom",
      path: ["access", key],
      message: `"${value}" reviews on the shared providers, and there's no provider with credentials: "shared"`,
    });
  }
}

export const PROFILES = ["lean", "standard", "cloud"] as const;
export type Profile = (typeof PROFILES)[number];

/**
 * When a large pull request needs a full review before it's approved (NIC-2610):
 * `review.full_before_approval`, or the deployment's `fullBeforeApproval` where it's unset.
 */
export const FULL_BEFORE_APPROVAL = ["always", "after_large_changes", "never"] as const;
export type FullBeforeApproval = (typeof FULL_BEFORE_APPROVAL)[number];

export const deployConfigSchema = z
  .object({
    region: z
      .string()
      .regex(/^[a-z]{2}(-gov)?-[a-z]+-\d$/, "use an AWS region such as us-east-1")
      .default("us-east-1")
      .describe("AWS region for every stack and secret."),
    profile: z
      .enum(PROFILES)
      .default("lean")
      .describe(
        "lean: one NAT instance, RDS PostgreSQL on db.t4g.micro in one AZ, sandbox subnet and VPC endpoints in one AZ, one egress proxy task, short log retention. standard: a NAT gateway per AZ, RDS PostgreSQL on db.t4g.small with a Multi-AZ standby, two proxy tasks, longer retention and extra alarms. cloud: Multi-AZ and HA infrastructure like standard for multi-tenant LGTMoose Cloud deployments, where allowedOrgs may be omitted or empty. Switching between lean and standard or cloud is a redeploy that keeps the database; see docs/upgrading.md.",
      ),
    allowedOrgs: z
      .array(z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, "use a GitHub org or user"))
      .default([])
      .describe(
        "GitHub orgs or users whose repositories LGTMoose reviews. Required for lean and standard; may be omitted or empty when profile is cloud.",
      ),
    /**
     * Model providers, in fallback order: when a run hits a provider's rate or plan limit, it
     * moves to the next one.
     */
    providers: z
      .array(providerSchema)
      .min(1, "configure at least one model provider")
      .describe(
        "Model providers in fallback order: a rate limit, a used-up plan or a rejected credential moves a run to the next one.",
      ),
    /**
     * Which provider each role starts on. The rest of `providers` follow in order as fallbacks.
     * A role left out starts on the first provider.
     */
    roles: z
      .partialRecord(z.enum(ROLES), z.string())
      .default({})
      .describe(
        "The provider id each role starts on. A role left out starts on the first provider; the others follow as fallbacks.",
      ),
    maxConcurrency: z
      .number()
      .int()
      .min(1)
      .max(64)
      .default(4)
      .describe(
        "Most review batches of one PR run at once. Lower when the reviewer credential's concurrency is lower.",
      ),
    /**
     * How long batches after the first wait before they start. The first batch writes the
     * shared prompt into the cache; the rest then read it instead of writing it again. 0
     * starts every batch at once.
     */
    batchStaggerSeconds: z
      .number()
      .int()
      .min(0)
      .max(120)
      .default(30)
      .describe(
        "Seconds batches after the first wait before starting, so they read the first batch's prompt cache. 0 starts every batch at once.",
      ),
    /**
     * How often the reconciler compares open PRs with what the database recorded, catching
     * missed webhooks and drifted status labels. It makes no model calls.
     */
    reconcileIntervalMinutes: z
      .number()
      .int()
      .min(5)
      .max(1440)
      .default(30)
      .describe(
        "Minutes between reconciler runs, which catch missed webhooks and drifted status labels, and queue the full review a large PR's approval waits for (so approval can come up to this long after the run that held it).",
      ),
    /**
     * How far back the reconciler looks for missed webhooks: it queues a review only for a PR
     * updated within this many hours, so a first run (or a newly added repository) doesn't
     * review every old open PR, and looks for missed comments no further back. At least the
     * interval.
     */
    reconcileLookbackHours: z
      .number()
      .int()
      .min(1)
      .max(720)
      .default(24)
      .describe(
        "Hours back the reconciler queues reviews for (only PRs updated within this window) and looks for missed comments. At least the interval.",
      ),
    /**
     * Feedback signals (NIC-841): the reconciler reads 👍/👎 on LGTMoose's inline comments and
     * works out, per rule category, how often findings are accepted. Signals only: nothing
     * changes on its own. A category below the threshold is flagged for a person to look at.
     */
    feedback: z
      .object({
        acceptanceThreshold: z
          .number()
          .min(0)
          .max(1)
          .default(0.5)
          .describe("Acceptance below which a rule category is flagged for a person to look at."),
        minSamples: z
          .number()
          .int()
          .min(1)
          .max(10_000)
          .default(3)
          .describe(
            "Accepted plus rejected findings a category needs before it's judged. Acceptance is smoothed with a prior, so a small number doesn't flap.",
          ),
        maxCommentsPerRun: z
          .number()
          .int()
          .min(0)
          .max(1000)
          .default(100)
          .describe(
            "Most inline comments whose reactions one reconciler run reads (one GitHub call each). 0 stops reading them.",
          ),
      })
      .strict()
      .default({ acceptanceThreshold: 0.5, minSamples: 3, maxCommentsPerRun: 100 })
      .describe(
        "Feedback signals: how often findings are accepted per rule category, from fixes, declines and 👍/👎. Signals only; see docs/feedback.md.",
      ),
    /**
     * Where CloudWatch alarms notify. Without either, alarms still change state in CloudWatch but
     * nobody is told. Never hardcoded: set it here.
     */
    alarms: z
      .object({
        email: z
          .email()
          .optional()
          .describe(
            "An address subscribed to a new SNS topic for LGTMoose's alarms. AWS emails it a confirmation link first, and a second one for the coworker's alarms when it's on.",
          ),
        topicArn: z
          .string()
          .regex(
            /^arn:aws[a-z-]*:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}$/,
            "use an SNS topic ARN",
          )
          .optional()
          .describe("An existing SNS topic for alarms, such as one that already pages your team."),
      })
      .strict()
      .refine((alarms) => alarms.email === undefined || alarms.topicArn === undefined, {
        message: "set email or topicArn, not both",
      })
      .default({})
      .describe(
        "Where alarms notify: an email address (a new SNS topic) or an existing SNS topic. Without either, alarms only change state in CloudWatch.",
      ),
    /**
     * Where the control, egress proxy and sandbox images come from: built from this checkout (the
     * default), or a published release's images, pinned by digest (docs/releasing.md).
     */
    images: imagesSchema,
    /**
     * Spend caps (NIC-1079): the most estimated model cost per PR per day, per repository per
     * month and for the deployment per month, and the price table the estimate uses. Unset, no
     * cap applies. A repository's `.lgtmoose.yaml` can only lower its own.
     */
    budgets: budgetsSchema,
    /**
     * The most replies on LGTMoose's findings the reply judge reads in one run (a fast-tier
     * model call each). Replies past it wait for the next run.
     */
    maxReplyJudgements: z
      .number()
      .int()
      .min(0)
      .max(50)
      .default(10)
      .describe(
        "Most replies on LGTMoose's findings judged per run (one fast-tier model call each). 0 turns the reply judge off.",
      ),
    /**
     * The most `@lgtmoose explain` requests answered by the explainer in one run of a PR (a
     * fast-tier model call each, at most one per finding per head). Requests past it wait for
     * the next run.
     */
    maxExplanations: z
      .number()
      .int()
      .min(0)
      .max(20)
      .default(5)
      .describe(
        "Most `@lgtmoose explain` requests a model answers per PR per run (one fast-tier model call each, at most one per finding per commit). 0 keeps the stored-finding reply.",
      ),
    /** For repositories whose `.lgtmoose.yaml` doesn't set `review.full_before_approval` (NIC-2610). */
    fullBeforeApproval: z
      .enum(FULL_BEFORE_APPROVAL)
      .default("always")
      .describe(
        "When a large PR needs a full review before it's approved, for repositories that don't set review.full_before_approval: always, after_large_changes or never. Remove it from this file before going back to a version without it.",
      ),
    /**
     * Other handles that `@`-commands may use besides the App's own (NIC-1119). An App made with
     * `lgtmoose setup` is often called `lgtmoose-<org>`, while the docs say `@lgtmoose`. Add
     * `lgtmoose` here so `@lgtmoose review` works too. A handle never changes what a command may
     * do: that depends on who wrote it. GitHub also notifies whoever owns an alias's login.
     */
    commandAliases: z
      .array(
        z
          .string()
          // A regex, not a refine, so the JSON schema keeps the pattern and editors flag `@lgtmoose`.
          .regex(
            GITHUB_LOGIN,
            "aliases are GitHub logins: letters, digits and single hyphens, at most 39 characters",
          )
          .describe("A GitHub login: letters, digits and single hyphens, at most 39 characters."),
      )
      .max(5)
      .default([])
      .describe(
        "Other handles @-commands may use besides the App's own, such as lgtmoose when the App is lgtmoose-<org>. Up to 5 GitHub logins.",
      ),
    /**
     * Whether a comment that mentions `@lgtmoose` followed by a whole command, where the App is called
     * something else and `lgtmoose` isn't an alias, gets one reply per PR naming the handle that
     * works (NIC-1119). It assumes no other App called `lgtmoose` answers on these repositories;
     * turn it off if one does.
     */
    commandHint: z
      .boolean()
      .default(true)
      .describe(
        "Reply once per PR when a comment mentions @lgtmoose followed by a whole command where the App is called something else. Turn off if another App called lgtmoose answers on these repositories.",
      ),
    /**
     * Bots whose opened, reopened, ready and pushed PRs start reviews as a person's do (NIC-2117).
     * The gateway reads it, which can't read a repository's config (where `review.trusted_bots`
     * is), so it's a deployment setting. It gives a bot nothing else.
     */
    autoReviewBots: z
      .array(
        z
          .string()
          .regex(BOT_LOGIN, "autoReviewBots are bot logins, like claude[bot]")
          .refine((login) => !isLgtmooseLogin(login), "LGTMoose's own bot never starts a review"),
      )
      .max(20)
      .default([])
      .describe(
        "Bot logins, such as claude[bot], whose opened, reopened, ready-for-review and pushed PRs start automatic reviews, as a person's do. They get nothing else: no commands, and no label unless review.trusted_bots lists them. Set review.auto_pause_after with it: a bot may push again after every review. See docs/commands.md.",
      ),
    /**
     * How long a push's review waits for the next push before it starts (NIC-1077): a newer
     * push in that time stops it before it clones. The dispatcher reads it; it holds no GitHub
     * credential, so this is a deployment setting, not a repo one.
     */
    reviewDebounceSeconds: z
      .number()
      .int()
      .min(0)
      .max(1800)
      .default(60)
      .describe(
        "Seconds a push's review waits for the next push before it starts. A newer push in that time replaces it.",
      ),
    /**
     * Shadow mode: the review workflow records what it would post (the review, check run,
     * summary comment and labels) to the artifact bucket and the log instead of posting it to
     * GitHub. On by default until reviews have been checked on real PRs (M1).
     */
    shadow: z
      .boolean()
      .default(true)
      .describe(
        "Record reviews to the artifact bucket and the log instead of posting them to GitHub.",
      ),
    /**
     * Hosts sandbox tasks may reach through the egress proxy on top of the enabled providers'
     * model APIs (see `egressAllowlist`), such as a regional Vertex AI endpoint or a model
     * gateway. Exact hostnames only; everything else, GitHub included, is refused.
     */
    extraEgressHosts: z
      .array(
        hostname.refine(
          (host) => !isGitHubHost(host),
          "GitHub's hosts can't be allowed: the model sandbox must never reach GitHub",
        ),
      )
      .default([])
      .describe(
        "Extra hosts sandbox tasks may reach through the egress proxy, on top of the providers' model APIs. Exact hostnames only. On AWS, requests through the egress proxy to a same-region S3 bucket fail with 403 AccessDenied, because the proxy reaches S3 through the VPC's gateway endpoint, which allows only the deployment's artifact bucket and reads of ECR's image-layer bucket; the config doesn't reject such a host.",
      ),
    /**
     * Learnings retrieval. `embeddings` ranks a batch's learnings by similarity to its diff:
     * `bedrock` (Titan Text Embeddings in this account), `openai` (its embeddings API, with the
     * key stored in `SECRET_NAMES.openAiEmbeddings`), or `none` to rank by keywords with no
     * network call. Bedrock and OpenAI receive learning text and batch diffs.
     */
    learnings: z
      .object({
        embeddings: z
          .discriminatedUnion("provider", [
            z.object({ provider: z.literal("none") }).strict(),
            z
              .object({
                provider: z.literal("bedrock"),
                model: z
                  .string()
                  .regex(
                    /^amazon\.titan-embed-text-v2(?::\d+)?$/,
                    "use a Titan Text Embeddings v2 model ID",
                  )
                  .default("amazon.titan-embed-text-v2:0"),
              })
              .strict(),
            z
              .object({
                provider: z.literal("openai"),
                model: z
                  .string()
                  .regex(
                    /^text-embedding-3-(?:small|large)$/,
                    "use text-embedding-3-small or -large",
                  )
                  .default("text-embedding-3-small"),
              })
              .strict(),
          ])
          .default({ provider: "none" })
          .describe(
            "How learnings are ranked against a batch's diff: bedrock or openai embeddings, or none for keywords. The provider receives learning text and diffs.",
          ),
        maxPendingPerAuthor: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(5)
          .describe(
            "The most pending learnings one author without write access may have in an org. A new learn: past it is refused and nothing is stored.",
          ),
        bootstrapMaxCostUsd: z
          .number()
          .min(0)
          .max(1000)
          .default(5)
          .describe(
            "The most estimated model cost, in USD, of one bootstrap from a repository's review history (lgtmoose learnings bootstrap). A request can ask for less, never more.",
          ),
        /**
         * On how many PRs of a repo findings about the same thing must be declined, disputed or
         * 👎'd before LGTMoose proposes a learning not to raise it (NIC-1081).
         */
        repeatThreshold: z
          .number()
          .int()
          .min(2)
          .max(20)
          .default(2)
          .describe(
            "On how many PRs of a repository findings about the same thing must be declined, disputed or 👎'd before LGTMoose proposes a learning not to raise it. Never for protected categories.",
          ),
      })
      .strict()
      .default({
        embeddings: { provider: "none" },
        maxPendingPerAuthor: 5,
        repeatThreshold: 2,
        bootstrapMaxCostUsd: 5,
      })
      .describe(
        "Learnings: how the learnings for each review batch are ranked, how many pending learnings one author may have, and when repeated rejections make one.",
      ),
    /**
     * Ticket coverage (NIC-839): the review reads the tickets a PR names (in its branch, title,
     * description and commits) and checks the PR against their requirements. Only Linear is
     * built; its API key is stored by `lgtmoose auth linear` and read by the control task only.
     * Only PRs by the repository's owners, members and collaborators get tickets read, and a
     * public repository's summary shows no ticket text unless `detailsOnPublicRepos` is on.
     */
    tickets: z
      .object({
        provider: z
          .enum(["linear", "jira", "github-issues"])
          .refine((provider) => provider === "linear", "only linear is built so far")
          .describe("The ticket system: linear. jira and github-issues aren't built yet."),
        maxPerPullRequest: z
          .number()
          .int()
          .min(1)
          .max(10)
          .default(3)
          .describe(
            "The most tickets checked per pull request, in the order they're named. Each costs one fast-tier model run per commit reviewed.",
          ),
        teamKeys: z
          .array(z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,9}$/, "a team key, such as ENG"))
          .default([])
          .describe(
            "Only these teams' ticket keys count, such as ENG for ENG-123. Empty: any key the provider knows.",
          ),
        detailsOnPublicRepos: z
          .boolean()
          .default(false)
          .describe(
            "Show tickets' titles, links and requirements in the summary on public repositories too. Off: a public repository's summary shows only each key, its coverage level and how many core requirements look missing.",
          ),
      })
      .strict()
      .optional()
      .describe(
        "Ticket coverage: check each PR against the tickets it names. Left out: off. The provider receives no code; the model checks coverage in the sandbox.",
      ),
    /**
     * Personal credentials (NIC-1230): a PR whose author stored their own Claude token with
     * `lgtmoose auth claude --mine` is reviewed on that token, on the `claude-code` harness. Bots,
     * forks and authors without a token use the provider chain as before, and a limit or refusal
     * on the person's token moves the batch to it. Off by default.
     */
    personalCredentials: z
      .object({
        claude: z
          .boolean()
          .default(false)
          .describe(
            "Review a PR on its author's own Claude token (lgtmoose auth claude --mine), when they stored one. The provider chain stays the fallback.",
          ),
        concurrency: z
          .number()
          .int()
          .min(1)
          .max(4)
          .default(2)
          .describe(
            "Sandbox tasks one person's token may run at once, across reviews. The default, 2, matches other plan credentials. Batches past it wait 5 minutes for a slot, then use the provider chain.",
          ),
        models: z
          .partialRecord(z.enum(TIERS), modelName)
          .optional()
          .describe(
            "Model per tier (fast, standard, deep) on a person's token. Tiers left out use Claude Code's aliases: haiku, sonnet and opus.",
          ),
      })
      .strict()
      .default({ claude: false, concurrency: 2 })
      .describe(
        'Deprecated: use a provider with credentials: "personal" and the access block. claude: true still works for one release, as a personal Claude provider with access notify, shared, shared.',
      ),
    /**
     * Who may use LGTMoose, when any provider is `credentials: "personal"`: what happens to a PR
     * whose author stored nothing, to a batch whose author's credential hits a limit, and to PRs
     * from bots and forks, which have no person to store one. Ignored with no personal provider.
     */
    access: z
      .object({
        whenMissing: z
          .enum(["block", "notify"])
          .default("block")
          .describe(
            "An author with no personal credential stored. block: no review; the PR gets a check run and a comment saying how to add one. notify: the same notice, and the PR is reviewed on the shared providers.",
          ),
        whenLimited: z
          .enum(["next-personal", "wait", "shared"])
          .default("next-personal")
          .describe(
            "An author's credential hit a limit or was refused. next-personal: their next stored personal provider, in config order, then wait for a free slot (a little over an hour), then leave the batch unreviewed. wait: the same, on one only (roles.reviewer's when they stored it, else their first). shared: move to the shared providers.",
          ),
        bots: z
          .enum(["skip", "shared"])
          .default("skip")
          .describe(
            "PRs from bots and forks, which can't store a credential. skip: not reviewed. shared: reviewed on the shared providers.",
          ),
      })
      .strict()
      .optional()
      .describe(
        "Access with personal providers: no stored credential, no review. Left out: block, next-personal, skip. See docs/access.md.",
      ),
    /**
     * Verify runs (NIC-1247): start a pull request's own app and test it, for the repositories
     * listed here only. Left out or `enabled: false`, nothing changes. Distinct from the verifier
     * role and from a repository's `verify_plan`. See docs/verify.md.
     */
    verify: verifyRunsDeploySchema
      .optional()
      .describe(
        "Verify runs: start a pull request's own app with a named environment and test it, for the listed repositories only. Left out: off. Environment values must be test or staging credentials, never production. See docs/verify.md.",
      ),
    dashboard: z
      .boolean()
      .default(true)
      .describe(
        "Deploy the dashboard (Lgtmoose-Dashboard): a CloudFront site where members of allowedOrgs sign in with GitHub and see open findings and review runs for the repositories they can see. false: no dashboard stack.",
      ),
    coworker: coworkerSchema
      .default({
        enabled: false,
        monthlyCapUsd: 100,
        admins: [],
        auditRetentionDays: 90,
        caps: { maxToolCalls: 20, maxTokens: 400_000, maxSeconds: 120, maxCostUsd: 1 },
        sources: [],
        allowedTools: [],
        writes: { allow: [], approvalMinutes: 60, undoMinutes: 10, perPersonPerSourcePerHour: 30 },
        linkHosts: [],
        databaseMaxStorageGiB: 50,
      })
      .describe(
        "The coworker, which answers people in chat. Its own stack; the reviewer's stacks don't change when it's on. Its alarms notify `alarms.topicArn`, or, for `alarms.email`, a topic of its own, whose confirmation link AWS emails separately. It refuses guests, people from other workspaces, and channels shared with another workspace (Slack Connect); to tell, it reads each question's channel, which needs the Slack app's `channels:read`, `groups:read`, `im:read` and `mpim:read` scopes. Install the Slack app in one workspace: an Enterprise Grid org-wide install isn't supported, and each question there gets a reply that says an admin must install it in one workspace, while the worker logs why. Turning it off later leaves the stack deployed. To remove only the coworker, follow steps 1 to 5 of docs/upgrading.md#deleting-a-leftover-coworker-stack-by-hand; `pnpm lgtmoose destroy`, which that page also names, removes every LGTMoose stack, the reviewer's too.",
      ),
    logRetentionDays: z
      .number()
      .int()
      .min(1)
      .max(3653)
      .refine(
        (days) => (SUPPORTED_LOG_RETENTION_DAYS as readonly number[]).includes(days),
        "Must be a supported CloudWatch Logs retention period (for example 7, 14, 30, 90, or 365 days).",
      )
      .optional()
      .describe(
        "CloudWatch Logs retention in days for stacks in this environment (7 on lean and 30 on standard/cloud by default). Must match a CloudWatch Logs RetentionDays value.",
      ),
  })
  .strict()
  .superRefine((config, ctx) => {
    if (config.profile !== "cloud" && config.allowedOrgs.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["allowedOrgs"],
        message: "list at least one GitHub org or user",
      });
    }
    checkReconcileLookback(config, ctx);
    const seen = new Set<string>();
    config.providers.forEach((provider, index) => {
      if (seen.has(provider.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["providers", index, "id"],
          message: `duplicate provider id "${provider.id}"`,
        });
      }
      seen.add(provider.id);
      // A release's sandbox image is built without the Grok Build CLI (see docs/releasing.md).
      if (config.images.source === "release" && provider.harness === "grok-build") {
        ctx.addIssue({
          code: "custom",
          path: ["providers", index, "harness"],
          message:
            'a release\'s sandbox image has no Grok Build CLI: use images: { source: "build" } for grok-build',
        });
      }
    });
    const personal = config.providers.filter((provider) => provider.credentials === "personal");
    const shared = config.providers.filter((provider) => provider.credentials !== "personal");
    if (personal.length > 0 && config.personalCredentials.claude) {
      ctx.addIssue({
        code: "custom",
        path: ["personalCredentials", "claude"],
        message:
          'personalCredentials is replaced by providers with credentials: "personal": remove it',
      });
    }
    if (config.profile === "cloud") {
      config.providers.forEach((provider, index) => {
        if (provider.credentials === "personal") {
          ctx.addIssue({
            code: "custom",
            path: ["providers", index, "credentials"],
            message:
              'personal credentials ("credentials: \\"personal\\"") are disallowed in the "cloud" profile',
          });
        }
        const disallowed = provider.authMethods.find((method) =>
          isPlanCredential({ harness: provider.harness, auth: method }),
        );
        if (disallowed !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["providers", index, "auth"],
            message: `"${provider.harness}" with "${disallowed}" is a consumer/subscription auth method and is disallowed in the "cloud" profile`,
          });
        }
      });
      if (config.personalCredentials.claude) {
        ctx.addIssue({
          code: "custom",
          path: ["personalCredentials", "claude"],
          message: 'personalCredentials is disallowed in the "cloud" profile',
        });
      }
      if (config.access !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["access"],
          message: 'access (personal credentials) is disallowed in the "cloud" profile',
        });
      }
    } else {
      checkAccessProviders(config.access, personal.length, shared.length, ctx);
    }
    // The verify runner's image (NIC-1358): a release's needs its digest, only with verify runs.
    if (
      config.verify?.enabled === true &&
      config.images.source === "release" &&
      config.images.digests.verifyRunner === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["images", "digests", "verifyRunner"],
        message: "give the lgtmoose-verify-runner image's digest with verify runs enabled",
      });
    }
    // A verify run's repository must be one this deployment reviews at all. Off, none runs.
    const orgs = new Set(config.allowedOrgs.map((org) => org.toLowerCase()));
    const verifyRepos = config.verify?.enabled === true ? config.verify.repos : [];
    verifyRepos.forEach((repo, index) => {
      const owner = repo.split("/")[0]?.toLowerCase() ?? "";
      if (!orgs.has(owner)) {
        ctx.addIssue({
          code: "custom",
          path: ["verify", "repos", index],
          message: `${repo} isn't in allowedOrgs`,
        });
      }
    });
    for (const [role, providerId] of Object.entries(config.roles)) {
      if (providerId !== undefined && !seen.has(providerId)) {
        ctx.addIssue({
          code: "custom",
          path: ["roles", role],
          message: `no provider with id "${providerId}". Known ids: ${[...seen].join(", ")}`,
        });
      }
    }
  });

/** What a person writes in lgtmoose.config.ts. Optional keys get defaults. */
export type DeployConfigInput = z.input<typeof deployConfigSchema>;
/** The validated config with every default filled in. */
export type DeployConfig = z.output<typeof deployConfigSchema>;
export type ProviderConfig = DeployConfig["providers"][number];

/**
 * How many sandbox tasks may use a provider's credential at once: its `concurrency`, or a
 * default.
 * - A ChatGPT sign-in is always 1. Codex refreshes its tokens during a run, and the refresh
 *   retires the old refresh token. So one task holds it at a time, and only that task's
 *   refreshed `auth.json` is stored.
 * - Other plan credentials default to 2, since plans throttle or flag heavy parallel use.
 * - API keys and service accounts default to 16.
 */
export function credentialConcurrency(
  provider: Pick<ProviderConfig, "harness" | "auth" | "concurrency">,
): number {
  if (provider.auth === "chatgpt-login") return 1;
  if (provider.concurrency !== undefined) return provider.concurrency;
  return isPlanCredential(provider) ? 2 : 16;
}

/**
 * The personal Claude token's settings when they're on (`personalCredentials.claude`), else
 * undefined. A person's token is a `claude-code` / `oauth-token` credential: the `agent-sdk`
 * harness refuses OAuth tokens, so it never runs one.
 */
export function personalClaude(
  config: Pick<DeployConfig, "personalCredentials">,
): { limit: number; models: Partial<Record<Tier, string>> } | undefined {
  const personal = config.personalCredentials;
  if (!personal.claude) return undefined;
  return { limit: personal.concurrency, models: personal.models ?? {} };
}

/** The model a person's token runs for a tier: the configured one, else Claude Code's alias. */
export function personalModelFor(
  personal: { models: Partial<Record<Tier, string>> },
  tier: Tier,
): string {
  return personal.models[tier] ?? DEFAULT_TIER_MODELS["claude-code"][tier] ?? "default";
}

/** Typed helper for lgtmoose.config.ts. It returns its argument; validation happens at load time. */
export function defineConfig(config: DeployConfigInput): DeployConfigInput {
  return config;
}

/**
 * A JSON config (docker compose's `lgtmoose.config.json`) without its `$schema` key, which points
 * editors at the JSON Schema and isn't config. Anything else is returned as it is.
 */
export function withoutSchemaKey(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !("$schema" in raw)) {
    return raw;
  }
  const rest: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  delete rest.$schema;
  return rest;
}

/** Validates a deploy config and fills defaults. Throws ConfigError naming each bad key. */
export function parseDeployConfig(input: unknown, source = "lgtmoose.config.ts"): DeployConfig {
  const effectiveInput =
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    (input as Record<string, unknown>).profile === "cloud" &&
    (input as Record<string, unknown>).shadow === undefined
      ? { ...(input as Record<string, unknown>), shadow: false }
      : input;
  const result = deployConfigSchema.safeParse(effectiveInput);
  if (!result.success) {
    const error = toConfigError(source, result.error);
    if (typeof input === "object" && input !== null && !Array.isArray(input)) {
      const record = input as Record<string, unknown>;
      const orgs = record.allowedOrgs;
      const missingOrEmpty = orgs === undefined || (Array.isArray(orgs) && orgs.length === 0);
      if (record.profile !== "cloud" && missingOrEmpty) {
        const issues = error.issues.filter((issue) => issue.path !== "allowedOrgs");
        const orgIssue = {
          path: "allowedOrgs",
          message: "list at least one GitHub org or user",
        };
        const providersIndex = issues.findIndex((issue) => issue.path === "providers");
        if (providersIndex === -1) {
          issues.push(orgIssue);
        } else {
          issues.splice(providersIndex, 0, orgIssue);
        }
        throw new ConfigError(source, issues);
      }
    }
    throw error;
  }
  return result.data;
}

/** Providers on the deployment's own credentials (`credentials: "shared"`), in config order. */
export function sharedProviders(config: Pick<DeployConfig, "providers">): ProviderConfig[] {
  return config.providers.filter((provider) => provider.credentials !== "personal");
}

/**
 * Why a deployment can't learn from review history, or undefined when it can. A bootstrap's
 * batches read merged PRs by anyone, so they carry no PR author's credentials: they run on the
 * shared providers, and a deployment with only personal providers has none. Its personal
 * providers alone (`credentials: "personal"`) say so: the deprecated `personalCredentials` always
 * sits beside shared ones.
 */
export function bootstrapRefusal(config: Pick<DeployConfig, "providers">): string | undefined {
  if (config.providers.length === 0 || sharedProviders(config).length > 0) return undefined;
  return 'Learning from review history runs on the shared providers, and this deployment has only personal ones: add a provider with credentials: "shared" to lgtmoose.config.ts to use it.';
}

/**
 * Providers each PR author brings their own credential for (`credentials: "personal"`), in config
 * order. The deprecated `personalCredentials: { claude: true }` is one personal Claude provider
 * (`LEGACY_PERSONAL_PROVIDER_ID`, `claude-code`, `oauth-token`), with its concurrency and models.
 */
export function personalProviders(
  config: Pick<DeployConfig, "providers" | "personalCredentials">,
): ProviderConfig[] {
  const listed = config.providers.filter((provider) => provider.credentials === "personal");
  if (listed.length > 0 || !config.personalCredentials.claude) return listed;
  const legacy = config.personalCredentials;
  return [
    {
      id: LEGACY_PERSONAL_PROVIDER_ID,
      harness: "claude-code",
      credentials: "personal",
      auth: "oauth-token",
      authMethods: ["oauth-token"],
      concurrency: legacy.concurrency,
      ...(legacy.models === undefined ? {} : { models: legacy.models }),
    },
  ];
}

export type AccessPolicy = Required<NonNullable<DeployConfig["access"]>>;

/**
 * The access policy in force. With providers marked personal: `access`, or block, next-personal,
 * skip. The deprecated `personalCredentials: { claude: true }` keeps today's behaviour: notify,
 * shared, shared (no token stored, a limit, a bot or a fork: the shared providers review it).
 */
export function accessPolicy(
  config: Pick<DeployConfig, "providers" | "personalCredentials" | "access">,
): AccessPolicy {
  const listed = config.providers.some((provider) => provider.credentials === "personal");
  if (!listed && config.personalCredentials.claude) {
    return { whenMissing: "notify", whenLimited: "shared", bots: "shared" };
  }
  return {
    whenMissing: config.access?.whenMissing ?? "block",
    whenLimited: config.access?.whenLimited ?? "next-personal",
    bots: config.access?.bots ?? "skip",
  };
}

/** Who opened a PR, as far as credentials go: a person in the base repository, a bot, a fork. */
export type PullAuthor =
  | {
      kind: "person";
      userId: number;
      /** Personal provider ids they have a credential for. */ stored: readonly string[];
    }
  | { kind: "bot" }
  | { kind: "fork" };

/**
 * What a PR's batches run on (`chainFor`).
 * - `review`: `personal` first (the author's stored personal providers, in config order; under
 *   `whenLimited: "wait"` only one, the reviewer's when they stored it), then `shared`. `notice`: also post the add-a-credential notice (`whenMissing: "notify"`).
 *   `waitWhenLimited`: when every personal credential is limited, wait for a slot rather than
 *   move on (shared is then empty).
 * - `missing`: no review; post the check run and the notice (`whenMissing: "block"`).
 * - `skip`: no review and no notice (a bot or a fork with `bots: "skip"`).
 */
export type ChainDecision =
  | {
      kind: "review";
      personal: ProviderConfig[];
      shared: ProviderConfig[];
      notice: boolean;
      waitWhenLimited: boolean;
    }
  | { kind: "missing" }
  | { kind: "skip" };

/**
 * The providers a PR's batches use, from its author and the access policy. With no personal
 * provider, everything runs on the shared providers, as before personal credentials existed.
 */
export function chainFor(
  config: Pick<DeployConfig, "providers" | "personalCredentials" | "access"> &
    Partial<Pick<DeployConfig, "roles">>,
  author: PullAuthor,
): ChainDecision {
  const shared = sharedProviders(config);
  const personal = personalProviders(config);
  const sharedOnly = (notice: boolean): ChainDecision => ({
    kind: "review",
    personal: [],
    shared,
    notice,
    waitWhenLimited: false,
  });
  if (personal.length === 0) return sharedOnly(false);
  const policy = accessPolicy(config);
  if (author.kind !== "person")
    return policy.bots === "shared" ? sharedOnly(false) : { kind: "skip" };
  const stored = new Set(author.stored);
  const mine = personal.filter((provider) => stored.has(provider.id));
  if (mine.length === 0) {
    return policy.whenMissing === "notify" ? sharedOnly(true) : { kind: "missing" };
  }
  switch (policy.whenLimited) {
    case "shared":
      return { kind: "review", personal: mine, shared, notice: false, waitWhenLimited: false };
    case "wait":
      // The one provider a limit waits on: the reviewer's (`roles.reviewer`) when the author
      // stored it, else their first in config order, as `personalChainForRole` orders them.
      return {
        kind: "review",
        personal: personalChainForRole({ roles: config.roles ?? {} }, mine, "reviewer").slice(0, 1),
        shared: [],
        notice: false,
        waitWhenLimited: true,
      };
    case "next-personal":
      return { kind: "review", personal: mine, shared: [], notice: false, waitWhenLimited: true };
  }
}

/**
 * The provider each role uses, among the shared providers. Roles without an assignment, or
 * assigned a personal provider, use the first shared provider. Throws with no shared provider:
 * a deployment with only personal providers runs each
 * PR on `chainFor`'s personal chain.
 */
export function resolveRoles(config: DeployConfig): Record<Role, ProviderConfig> {
  const shared = sharedProviders(config);
  const byId = new Map(shared.map((provider) => [provider.id, provider]));
  const [first] = shared;
  if (first === undefined) throw new Error('config has no provider with credentials: "shared"');
  return Object.fromEntries(
    ROLES.map((role) => {
      const id = config.roles[role];
      return [role, (id === undefined ? undefined : byId.get(id)) ?? first];
    }),
  ) as Record<Role, ProviderConfig>;
}

/** The sandbox variable that sets each tier's effort, read by apps/sandbox `readSandboxEnv`. */
export const EFFORT_ENV: Readonly<Record<Tier, string>> = {
  fast: "LGTMOOSE_FAST_EFFORT",
  standard: "LGTMOOSE_EFFORT",
  deep: "LGTMOOSE_DEEP_EFFORT",
};

/** A provider's `effort` as sandbox variables, one per tier it sets. */
export function effortEnv(provider: Pick<ProviderConfig, "effort">): Record<string, string> {
  return Object.fromEntries(
    TIERS.flatMap((tier) => {
      const level = provider.effort?.[tier];
      return level === undefined ? [] : [[EFFORT_ENV[tier], level]];
    }),
  );
}

/** The model a provider uses for a tier: its own `models`, else the harness default. */
export function modelFor(
  provider: Pick<ProviderConfig, "harness" | "models">,
  tier: Tier,
): string | undefined {
  return provider.models?.[tier] ?? DEFAULT_TIER_MODELS[provider.harness][tier];
}

/**
 * The shared providers a role tries, in order: the one `roles` assigns (or the first shared
 * provider), then every other shared provider in config order, as fallbacks for rate and plan
 * limits. Personal providers are never in it: see `chainFor`. Empty with no shared provider.
 */
export function providerChain(config: DeployConfig, role: Role): ProviderConfig[] {
  if (sharedProviders(config).length === 0) return [];
  const first = resolveRoles(config)[role];
  return [first, ...sharedProviders(config).filter((provider) => provider.id !== first.id)];
}

/**
 * The provider whose models a role is described by: the first of its shared chain, else, in a
 * deployment with only personal providers, the first personal provider it tries.
 */
export function roleProvider(config: DeployConfig, role: Role): ProviderConfig | undefined {
  return (
    providerChain(config, role)[0] ??
    personalChainForRole(config, personalProviders(config), role)[0]
  );
}

/**
 * A personal chain ordered for a role: the provider `roles` assigns first when the author has
 * it, then the rest in config order.
 */
export function personalChainForRole(
  config: Pick<DeployConfig, "roles">,
  personal: readonly ProviderConfig[],
  role: Role,
): ProviderConfig[] {
  const id = config.roles[role];
  const first = personal.find((provider) => provider.id === id);
  return first === undefined ? [...personal] : [first, ...personal.filter((p) => p !== first)];
}
