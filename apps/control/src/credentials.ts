import {
  COMMERCIAL_POOL_VENDORS,
  DEFAULT_COOLDOWN_MS,
  FURTHER_PERSON_ACCOUNTS,
  HARNESSES,
  LEGACY_PERSONAL_PROVIDER_ID,
  PLAN_AUTH_METHODS,
  SECRET_NAMES,
  assertPersonAccount,
  isCloudModeEnv,
  isCooldownReason,
  isPersonTokenTombstone,
  isPlanCredential,
  personalConcurrency,
  personalProviders,
  type AuthMethod,
  type ChainConfig,
  type CommercialPoolVendor,
  type Harness,
} from "@lgtmoose/config";
import { checkPersonCredential } from "@lgtmoose/person-credentials";
import {
  MAX_ATTEMPT_POSITION,
  assertRunId,
  attemptOutcome,
  byoHandoffPayload,
  STATED_PLAN_LIMIT_COOLDOWN_MS,
  recordAttempt,
  handoffKey,
  personRefreshKey,
  handoffPayload,
  isTenantKeyId,
  newHandoffKey,
  PERSON_LEASE_PREFIX,
  PERSON_WAITED_PREFIX,
  runKeys,
  sealHandoff,
  tenantKeyPrefix,
} from "@lgtmoose/pipeline";
import { z } from "zod";
import { redactByoError, type ByoProviderKind } from "@lgtmoose/db";
import { ownOutput, type StoredOutput } from "./batch-output.js";
import type { ByoBrokerDeps, ByoMaterializedCredential } from "./byo-credentials.js";
import {
  CommercialPoolBusyError,
  CommercialPoolExhaustedError,
  acquireCommercialPoolLease,
  commercialPoolFromEnv,
  compatiblePoolVendor,
  orderCommercialPoolKeys,
  releaseCommercialPoolLease,
  type CommercialPoolBrokerDeps,
  type CommercialPoolKey,
  type CommercialPoolStore,
} from "./commercial-pool.js";
import type { AuthorCredentialLookup } from "./author-credentials.js";
import type { ArtifactStore } from "./ports.js";

export {
  CommercialPoolBusyError,
  CommercialPoolExhaustedError,
  commercialPoolFromEnv,
  compatiblePoolVendor,
  orderCommercialPoolKeys,
  type CommercialPoolBrokerDeps,
  type CommercialPoolKey,
};

/**
 * The credential broker (NIC-825). Each sandbox task already gets only its own provider's
 * credential: one task definition per provider, with that one secret. The broker adds what
 * happens around a task:
 *
 * - **Leases.** Before a sandbox task starts, its batch takes one of the credential's slots
 *   (`credentialConcurrency` of them, across every review); after the task it gives it back.
 *   No free slot: `CredentialBusyError`, and the state machine waits and asks again.
 * - **Refreshed tokens.** A ChatGPT sign-in has one slot. When Codex refreshes it during a run,
 *   the sandbox writes the new `auth.json` to the batch's `credential.json`; the broker stores it
 *   in the provider's secret only while the batch still holds its lease, only when the secret
 *   hasn't changed since the lease was taken, and only for the same ChatGPT account. The object
 *   is deleted either way.
 * - **Audit.** Every lease taken, taken over, given back and every stored refresh is logged with
 *   the run, the batch, the slot and the secret's version: never a value.
 * - **Health.** A credential problem (missing, being deleted, a Claude token near its year's
 *   end, a run refused for auth) is a `CredentialProblem` metric of 1 for the provider, which
 *   alarms; a check that finds none reports 0.
 */

/** The lease objects' prefix in the artifact bucket. */
export const LEASE_PREFIX = "credentials/leases/";

/**
 * Writes and deletes that never read first (NIC-1230): a handoff, an attempt record or a
 * cooldown is written or removed whole, whatever is there. Needed for PR authors' own tokens only.
 */
export interface BlindWrites {
  putText(key: string, body: string): Promise<void>;
  /** Deletes the object; one that isn't there is fine. */
  delete(key: string): Promise<void>;
}

/** One provider's credential, as the broker Lambdas are configured with it. */
export interface BrokerCredential {
  /** The provider's secret: its name or ARN. Undefined for Bedrock providers (task role / BYO AssumeRole). */
  secretId?: string | undefined;
  /** The provider's harness (set in Cloud mode so `grok-build` `api-key` is distinguishable). */
  harness?: Harness | undefined;
  /** The provider's `auth`, such as `chatgpt-login`. */
  auth: string;
  /** How many tasks may hold it at once (`credentialConcurrency`). */
  limit: number;
}

export const brokerCredentialsSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  z
    .object({
      secretId: z.string().min(1).optional(),
      harness: z.enum(HARNESSES).optional(),
      auth: z.string().min(1),
      limit: z.number().int().min(1).max(64),
    })
    .strict()
    .refine((c) => c.auth === "bedrock" || c.secretId !== undefined, {
      message: "Non-Bedrock credentials require a secretId.",
    }),
);

/** Disallowed consumer/subscription or personal credential encountered by the broker in Cloud mode. */
export class CloudBrokerAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudBrokerAuthError";
  }
}

/**
 * Refuses consumer/subscription auth methods in Cloud mode (`oauth-token`, `chatgpt-login`,
 * `access-token`, and `grok-build` `api-key`). Never prints secret IDs or credential values.
 */
export function assertCloudAllowedBrokerCredential(
  providerId: string,
  credential: Pick<BrokerCredential, "harness" | "auth">,
): void {
  const auth = credential.auth as AuthMethod;
  if (
    (PLAN_AUTH_METHODS as readonly string[]).includes(credential.auth) ||
    (credential.harness !== undefined && isPlanCredential({ harness: credential.harness, auth }))
  ) {
    throw new CloudBrokerAuthError(
      `Cloud mode disallows consumer/subscription auth "${credential.auth}" on provider "${providerId}".`,
    );
  }
}

/**
 * Refuses personal-credential broker configuration and consumer/plan credentials when Cloud mode
 * is active (`deps.cloud === true` or `isCloudModeEnv(env)`).
 */
export function assertCloudSafeBroker(
  deps: Pick<BrokerDeps, "cloud" | "credentials" | "personal">,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const cloud = deps.cloud ?? isCloudModeEnv(env);
  if (!cloud) return;
  if (deps.personal !== undefined) {
    throw new CloudBrokerAuthError(
      "Cloud mode disallows personal credentials in the credential broker.",
    );
  }
  for (const [providerId, credential] of Object.entries(deps.credentials)) {
    assertCloudAllowedBrokerCredential(providerId, credential);
  }
}

/** Which credential is stored now, as described: what's known of its version and its method. */
export interface CredentialVersion {
  currentVersion?: string | undefined;
  currentSince?: Date | undefined;
  auth?: string | undefined;
  /** When the person stored it. A refresh the broker stores doesn't change this. */
  personStoredAt?: Date | undefined;
}

/** The provider's secret, without its value except where a refresh needs it. */
export interface CredentialSecrets {
  /**
   * The secret's state: whether it exists and isn't scheduled for deletion, its current version
   * (AWSCURRENT) and when that version was created. `dates: false` may leave out when
   * (`currentSince`): on AWS that takes a second call, `ListSecretVersionIds`, which the whole
   * account and region may make 50 times a second.
   */
  describe(
    secretId: string,
    options?: { dates?: boolean },
  ): Promise<{
    exists: boolean;
    deleting: boolean;
    currentVersion: string | undefined;
    currentSince: Date | undefined;
    /**
     * A person's token only: when this same token was first stored (its `firstStored` tag),
     * which its expiry counts from. Storing it again writes a new version, but keeps this.
     */
    firstStoredAt?: Date | undefined;
    /** A person's credential only: the auth method it was stored as (its `auth` tag). */
    auth?: string | undefined;
    /**
     * When anything about it last changed, its tags included: a store writes the method's tag
     * before the value, so a value that doesn't match its method this soon is a change under way.
     */
    changedAt?: Date | undefined;
    /** A person's credential only: `CredentialVersion.personStoredAt`. */
    personStoredAt?: Date | undefined;
    /** A person's credential only: its place among their accounts (its `order` tag). */
    order?: number | undefined;
  }>;
  /** The current value. Only read to check a refresh is for the same account. */
  read(secretId: string): Promise<string>;
  /** The current value with its version, read together: what a person's batch is handed. */
  readCurrent?(secretId: string): Promise<{ value: string; versionId?: string }>;
  /** Stores `value` as the new current version; `requestToken` makes a retry a no-op. */
  write(secretId: string, value: string, requestToken: string): Promise<string>;
}

export interface BrokerDeps {
  /** Cloud mode flag (`MULTI_TENANT` / `CLOUD_INSTALLATIONS` / `LGTMOOSE_PROFILE=cloud`). */
  cloud?: boolean;
  store: Pick<ArtifactStore, "createText" | "replaceText" | "getTagged" | "deleteIfMatch"> &
    Partial<BlindWrites>;
  /**
   * Unscoped global store for shared commercial pool leases/cooldowns/spend counters (`NIC-1563`).
   * Falls back to `store` when omitted in single-tenant/in-memory tests.
   */
  poolStore?: CommercialPoolStore;
  secrets: CredentialSecrets;
  /** Whether a Step Functions execution is still running (a lease's holder). */
  executionRunning(executionArn: string): Promise<boolean>;
  credentials: Readonly<Record<string, BrokerCredential>>;
  /** How long a lease lasts without being given back: longer than a sandbox task may run. */
  leaseTtlMs: number;
  now(): number;
  /** A fresh random token, unique to one lease. */
  newToken(): string;
  /** Where the first slot to try is: spreads tasks across slots. */
  random(): number;
  /** The audit log: one line per event, never a credential. */
  audit(event: string, fields: Record<string, unknown>): void;
  /** `CredentialProblem` for a provider: 1 with a reason, or 0 when it's fine. */
  problem(providerId: string, value: 0 | 1, reason?: string): void;
  /**
   * Optional per-tenant BYO encrypted API key and cross-account Bedrock AssumeRole resolver
   * (`NIC-1554`). Preferred ahead of shared Cloud pool keys when configured.
   */
  byo?: ByoBrokerDeps;
  /**
   * Optional Cloud commercial multi-key/multi-region/multi-vendor pool (`NIC-1563`) with
   * per-key concurrency/spend limits and instant 429/error failover.
   */
  commercialPool?: CommercialPoolBrokerDeps;
  /**
   * PR authors' own credentials (NIC-1230), when any provider is personal: the personal
   * providers, and how a problem with one person's credential is flagged (per person and
   * provider: never a shared provider's `CredentialProblem` or its alarm).
   */
  personal?: {
    /** The personal providers by id (`personalProviders`, from `LGTMOOSE_PERSONAL_PROVIDERS`). */
    providers: Readonly<Record<string, PersonalProvider>>;
    problem(userId: number, providerId: string, reason: string): void;
    /**
     * Seals a person's credential (`handoffPayload`) for one batch's handoff. On AWS, KMS under
     * the context `{ run, batch, person, provider }`, with no key returned; under docker compose,
     * AES with a fresh key the runner gives the container (`sealWithFreshKey`).
     */
    seal(
      payload: string,
      batch: { runId: string; index: number; userId: number; providerId: string },
    ): Promise<{ body: string; key?: string }>;
  };
}

/** A personal provider, as the broker needs it. */
export interface PersonalProvider {
  harness: Harness;
  /** What a person may store for it. */
  authMethods: readonly AuthMethod[];
  /** Tasks one person's credential may run at once (`personalConcurrency`). */
  concurrency?: number | undefined;
}

/** The personal providers the broker leases for, by id; undefined with none. */
export function personalProvidersOf(
  config: ChainConfig,
): Record<string, PersonalProvider> | undefined {
  const providers = personalProviders(config);
  if (providers.length === 0) return undefined;
  return Object.fromEntries(
    providers.map((provider) => [
      provider.id,
      {
        harness: provider.harness,
        authMethods: provider.authMethods,
        concurrency: provider.concurrency,
      },
    ]),
  );
}

/** The error name of `ByoCredentialPausedError`, which ends the workflow and names the failure. */
export const BYO_CREDENTIAL_PAUSED = "Lgtmoose.ByoCredentialPaused";

/** The error name of `PersonReleaseLimitedError`, which the workflow catches. */
export const PERSON_RELEASE_LIMITED = "Lgtmoose.PersonReleaseLimited";

/** No slot is free: the state machine waits and asks again. Its name is the error it matches. */
export class CredentialBusyError extends Error {
  constructor(providerId: string, limit: number) {
    super(`All ${limit} of ${providerId}'s credential slots are in use.`);
    this.name = "Lgtmoose.CredentialBusy";
  }
}

/**
 * A personal release that failed after judging its attempt limited: if every retry fails, the
 * workflow still reads it as a limit (so a batch that waits for a slot does), not just unknown.
 */
export class PersonReleaseLimitedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = PERSON_RELEASE_LIMITED;
  }
}

/** The credential can't be used at all (missing, being deleted): the batch fails, and alarms. */
export class CredentialUnavailableError extends Error {
  constructor(providerId: string, reason: string) {
    super(`${providerId}'s credential can't be used: ${reason}.`);
    this.name = "Lgtmoose.CredentialUnavailable";
  }
}

/**
 * Tenant BYO credential failed authentication/AssumeRole and `fallbackToPool` is disabled:
 * fails closed without falling back to the paid Cloud pool (`NIC-1554`).
 */
export class ByoCredentialPausedError extends Error {
  constructor(providerId: string, credentialId: string, reason: string) {
    super(
      `Tenant BYO credential ${credentialId} for ${providerId} is paused: ${redactByoError(reason)}`,
    );
    this.name = BYO_CREDENTIAL_PAUSED;
  }
}

const leaseSchema = z
  .object({
    /** Unique to this lease: the object's body is ours only while it names this. */
    holder: z.string().min(16),
    runId: z.string(),
    index: z.number().int().min(0),
    executionArn: z.string(),
    /** The secret's current version when the lease was taken: what the task was started with. */
    versionId: z.string(),
    takenAt: z.number(),
    expiresAt: z.number(),
    /** A person's lease only: the auth method handed over, so a sign-in's refresh is stored. */
    auth: z.string().optional(),
    /**
     * A stopped holder's lease given back because its refresh couldn't be stored: how many
     * takers tried (`MAX_REFRESH_TRIES`).
     */
    refreshTries: z.number().int().min(1).optional(),
    /**
     * Marked expired by its own release, which failed or couldn't store its refresh: taken over
     * at once, or once the credential's cooldown is over, and a sign-in's refresh left to that
     * take-over. Any method's.
     */
    handedOver: z.boolean().optional(),
    /** The holder of a handed-over lease this one took over: its release leaves the refresh. */
    from: z.string().optional(),
    /** That handed-over lease's auth method: whether it left a sign-in's refresh. */
    fromAuth: z.string().optional(),
    /** Handed over by a release that judged its attempt limited: its retries still say so. */
    limited: z.boolean().optional(),
  })
  .strict();

/** How many takers try to store a stopped holder's refresh before it's dropped. */
export const MAX_REFRESH_TRIES = 3;

export type Lease = z.infer<typeof leaseSchema>;

/** What the acquire step returns, for the release step after the task. */
export interface HeldLease {
  slot: number;
  holder: string;
  /** The secret's version the batch starts with: a refresh left after a later store isn't lost. */
  versionId?: string;
  /** True when the credential was sealed into the batch's one-time BYO handoff (`handoffKey`). */
  handoff?: boolean;
  /** True when fulfilled by a tenant BYO credential (exempts shared pool charges/limits). */
  isByo?: boolean;
  /** Attribution source for provider_usage and billing exemptions. */
  billingSource?: "byo" | "pool";
  /** Database ID of the active BYO credential when `isByo` is true. */
  byoCredentialId?: string;
  /** Provider kind of the leased BYO credential. */
  byoKind?: ByoProviderKind;
  /** Commercial pool key ID leased for this batch when `billingSource` is `"pool"` (`NIC-1563`). */
  poolKeyId?: string;
  /** Commercial pool vendor (`"anthropic" | "bedrock" | "openai"`). */
  poolVendor?: CommercialPoolVendor;
  /** AWS region when leased from a commercial Bedrock pool profile. */
  poolRegion?: string;
}

const tenantIdField = z.string().refine(isTenantKeyId, "not a tenant ID").optional();

const batchRefSchema = z
  .object({
    tenantId: tenantIdField,
    providerId: z.string(),
    runId: z.string().refine((id) => {
      try {
        assertRunId(id);
        return true;
      } catch {
        return false;
      }
    }, "not a run ID"),
    index: z.number().int().min(0),
  })
  .strict();

export const acquireEventSchema = batchRefSchema
  .extend({ action: z.literal("acquire"), executionArn: z.string().min(1) })
  .strict();
export const releaseEventSchema = batchRefSchema
  .extend({
    action: z.literal("release"),
    lease: z
      .object({
        slot: z.number().int().min(0),
        holder: z.string().min(16),
        versionId: z.string().optional(),
        handoff: z.boolean().optional(),
        isByo: z.boolean().optional(),
        billingSource: z.enum(["byo", "pool"]).optional(),
        byoCredentialId: z.string().uuid().optional(),
        byoKind: z.enum(["anthropic_api_key", "openai_api_key", "bedrock_assume_role"]).optional(),
        poolKeyId: z.string().min(1).optional(),
        poolVendor: z.enum(COMMERCIAL_POOL_VENDORS).optional(),
        poolRegion: z.string().min(4).optional(),
      })
      .strict(),
  })
  .strict();
/**
 * A PR author's own credential (NIC-1230): the batch, whose, by GitHub user ID, and for which
 * personal provider, with the attempt's position in the batch's chain.
 */
const personRefSchema = z
  .object({
    tenantId: tenantIdField,
    userId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    providerId: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
    /** The batch's first attempt when left out (a test or a one-off call). */
    position: z.number().int().min(0).max(MAX_ATTEMPT_POSITION).default(0),
    runId: batchRefSchema.shape.runId,
    index: z.number().int().min(0),
  })
  .strict();

/**
 * A slot on a person's account: its number for the first account, as before accounts, and
 * `<account>-<slot>` for the others (NIC-2618). A broker from before them refuses a slot that
 * isn't a number, so after a rollback it can't take another account's lease for the first's.
 */
const personSlotSchema = z.union([
  z.number().int().min(0),
  z.string().regex(new RegExp(`^[${FURTHER_PERSON_ACCOUNTS.join("")}]-\\d{1,2}$`)),
]);
export type PersonSlot = z.infer<typeof personSlotSchema>;

function personSlot(account: number, slot: number): PersonSlot {
  return account === 1 ? slot : `${account}-${slot}`;
}

/** The account a slot is on. */
function accountOfSlot(slot: PersonSlot): number {
  return typeof slot === "number" ? 1 : assertPersonAccount(Number(slot.split("-")[0]));
}

export const acquirePersonEventSchema = personRefSchema
  .extend({ action: z.literal("acquire-person"), executionArn: z.string().min(1) })
  .strict();
export const releasePersonEventSchema = personRefSchema
  .extend({
    action: z.literal("release-person"),
    lease: releaseEventSchema.shape.lease.extend({ slot: personSlotSchema }),
    /**
     * The attempt failed after taking its lease: it's retried, or falls back, whatever its output
     * says. An output it wrote itself only cools the credential down.
     */
    failed: z.boolean().optional(),
    /**
     * What may follow this attempt, to judge a fallback by (`followsAttempt`): whether the
     * shared chain does, the personal providers after this one in config order, the batch's
     * person (which it lists, and whether it waits), and its wait round of how many. Left out:
     * something follows.
     */
    follow: z
      .object({
        shared: z.boolean(),
        later: z.array(z.string()),
        person: z.looseObject({
          providers: z.array(z.string()),
          waitWhenLimited: z.boolean().optional(),
          stayWhenLimited: z.boolean().optional(),
          moveOnWhenLimited: z.boolean().optional(),
          extraTries: z.number().int().min(0).optional(),
        }),
        /**
         * How many of the round's extra tries (`person.extraTries`) the batch has used. Left out
         * by a state machine from before them, which can't try again.
         */
        tries: z.number().int().min(0).optional(),
        round: z.number().int().nonnegative(),
        rounds: z.number().int().positive(),
        /** Whether a credential used earlier in this round fell back for something else. */
        fellBack: z.boolean().optional(),
      })
      .optional(),
  })
  .strict();

/**
 * Whether anything follows a personal attempt that falls back for `reason`: the shared chain,
 * unless the batch waits on its author (`waitWhenLimited`: the access gate's policy keeps it off
 * the shared providers); else, unless the batch stays on its first credential or moves on to the
 * shared providers, a later personal provider it lists. Else, for a batch that waits on its
 * author, a limit is followed by another round or, past the last (or once the run waited them
 * out, or for a batch past the wait cap, `onePass`), by the batch's end as waiting on its author,
 * which a limit is, not a failure; unless one used earlier in the round fell back for something
 * else (`fellBack`), which ends the batch failed. Nothing: the attempt failed there. A later
 * provider in the round that then falls back for something else ends the batch failed too: this
 * attempt was followed (by that one), and that one is recorded as failed.
 */
export function followsAttempt(
  follow: z.infer<typeof releasePersonEventSchema>["follow"],
  reason: string,
): boolean {
  if (follow === undefined) return true;
  const { person } = follow;
  const strict = person.waitWhenLimited === true;
  if (follow.shared && !strict) return true;
  const onlyFirst = person.stayWhenLimited === true || person.moveOnWhenLimited === true;
  if (!onlyFirst && follow.later.some((id) => person.providers.includes(id))) return true;
  // Only a batch that waits on its author waits for a limit (`waitWhenLimited`), however many
  // rounds are left or the run waited them out: it then ends waiting on its author, which isn't
  // a failure.
  return strict && isLimit(reason) && follow.fellBack !== true;
}

export const skipPersonEventSchema = personRefSchema
  .extend({
    action: z.literal("skip-person"),
    /** Why the person's token wasn't used after all: every slot stayed busy. */
    reason: z.enum(["busy"]),
  })
  .strict();

/**
 * Before a batch waits for a person's limited credentials (`whenLimited` waits): whether it
 * should. A run waits about one wait period at most, however its batches are scheduled: the first
 * batch to spend every round records that it waited them out (`personWaitedOutKey`, for each of
 * its providers), and later batches of the run that find every credential limited again take
 * their post-wait path at once, as if they had waited too.
 */
export const waitCheckEventSchema = z
  .object({
    action: z.literal("wait-check"),
    tenantId: tenantIdField,
    userId: personRefSchema.shape.userId,
    providers: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/))
      .min(1)
      .max(32),
    runId: batchRefSchema.shape.runId,
    index: z.number().int().min(0),
    /** The round that just ended, from 0, of `rounds`. */
    round: z.number().int().nonnegative(),
    rounds: z.number().int().positive(),
  })
  .strict();
export type WaitCheckEvent = z.infer<typeof waitCheckEventSchema>;

export const brokerEventSchema = z.discriminatedUnion("action", [
  waitCheckEventSchema,
  acquireEventSchema,
  releaseEventSchema,
  acquirePersonEventSchema,
  releasePersonEventSchema,
  skipPersonEventSchema,
]);
export type AcquireEvent = z.infer<typeof acquireEventSchema>;
export type ReleaseEvent = z.infer<typeof releaseEventSchema>;
export type AcquirePersonEvent = z.input<typeof acquirePersonEventSchema>;
export type ReleasePersonEvent = z.input<typeof releasePersonEventSchema>;
export type SkipPersonEvent = z.input<typeof skipPersonEventSchema>;

export function leaseKey(providerId: string, slot: number, tenantId?: string): string {
  return `${tenantKeyPrefix(tenantId)}${LEASE_PREFIX}${providerId}/${slot}.json`;
}

function credentialOf(deps: BrokerDeps, providerId: string): BrokerCredential {
  assertCloudSafeBroker(deps);
  const credential = deps.credentials[providerId];
  if (credential === undefined) throw new Error(`No credential is configured for ${providerId}.`);
  return credential;
}

function parseLease(text: string): Lease | undefined {
  try {
    const parsed = leaseSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

type SecretState = Awaited<ReturnType<CredentialSecrets["describe"]>>;

/** Why a credential can't be used right now, from its secret's state; undefined when it can. */
function unavailable(
  state: Awaited<ReturnType<CredentialSecrets["describe"]>>,
): string | undefined {
  if (!state.exists) return "its secret doesn't exist (run lgtmoose auth)";
  if (state.deleting) return "its secret is scheduled for deletion";
  if (state.currentVersion === undefined) return "its secret has no current version";
  return undefined;
}

/** Tenant-isolated lease slot key for BYO credentials (exempt from shared pool slots). */
export function byoLeaseKey(tenantId: string, credentialId: string, slot: number): string {
  return `${tenantKeyPrefix(tenantId)}${LEASE_PREFIX}byo/${credentialId}/${slot}.json`;
}

/**
 * Takes one of the credential's slots for a batch. When an active tenant BYO credential exists
 * for the provider, leases, verifies, and seals it with KMS into the batch's one-time BYO
 * handoff (`handoffKey`) ahead of shared Cloud pool keys (exempting pool limits and pool charges
 * while enforcing per-tenant BYO concurrency) and fails closed unless `fallbackToPool` is enabled.
 */
export async function acquireLease(deps: BrokerDeps, event: AcquireEvent): Promise<HeldLease> {
  assertCloudSafeBroker(deps);
  const { tenantId, providerId, runId, index, executionArn } = acquireEventSchema.parse(event);
  const configuredCredential = deps.credentials[providerId];
  const now = deps.now();

  if (configuredCredential !== undefined && deps.byo !== undefined && tenantId !== undefined) {
    const byoRow = await deps.byo.resolveForProvider(tenantId, providerId, configuredCredential);
    if (byoRow !== undefined) {
      if (byoRow.status === "error") {
        if (!byoRow.fallbackToPool) {
          deps.audit("byo credential paused", {
            tenantId,
            providerId,
            credentialId: byoRow.id,
            runId,
            index,
          });
          throw new ByoCredentialPausedError(
            providerId,
            byoRow.id,
            byoRow.lastError ?? "previous authentication failure",
          );
        }
        deps.audit("byo credential in error; falling back to pool", {
          tenantId,
          providerId,
          credentialId: byoRow.id,
          runId,
          index,
        });
      } else {
        const byoLimit = deps.byo.defaultConcurrency ?? 8;
        const byoLease: Lease = {
          holder: deps.newToken(),
          runId,
          index,
          executionArn,
          versionId: "byo-pending",
          takenAt: now,
          expiresAt: now + deps.leaseTtlMs,
        };
        const got = await takeSlot(
          deps,
          (slot) => byoLeaseKey(tenantId, byoRow.id, slot),
          byoLimit,
          byoLease,
        );
        if (got === undefined) throw new CredentialBusyError(providerId, byoLimit);
        const slotKey = byoLeaseKey(tenantId, byoRow.id, got.slot);
        if (
          got.previous !== undefined &&
          (got.previous.runId !== runId || got.previous.index !== index)
        ) {
          await deps.store
            .delete?.(handoffKey(got.previous.runId, got.previous.index, providerId, tenantId))
            .catch(() => undefined);
        }
        let materialized: ByoMaterializedCredential | undefined;
        try {
          materialized = await deps.byo.materialize(tenantId, byoRow);
        } catch (error) {
          await deps.store.deleteIfMatch(slotKey, got.etag).catch(() => undefined);
          const reason = error instanceof Error ? error.message : String(error);
          const paused = !byoRow.fallbackToPool;
          await deps.byo.recordFailure({
            tenantId,
            credential: byoRow,
            reason,
            paused,
          });
          if (paused) {
            throw new ByoCredentialPausedError(providerId, byoRow.id, reason);
          }
          deps.audit("byo credential failed; falling back to pool", {
            tenantId,
            providerId,
            credentialId: byoRow.id,
            runId,
            index,
          });
        }
        if (materialized !== undefined) {
          const handoffObject = handoffKey(runId, index, providerId, tenantId);
          try {
            if (deps.byo.seal === undefined || deps.store.putText === undefined) {
              throw new Error("BYO handoff sealer or store writer is not configured.");
            }
            const payload =
              materialized.kind === "api_key"
                ? byoHandoffPayload({
                    kind: "api-key",
                    auth: "api-key",
                    value: materialized.apiKey,
                  })
                : byoHandoffPayload({
                    kind: "bedrock-sts",
                    auth: "bedrock",
                    accessKeyId: materialized.credentials.accessKeyId,
                    secretAccessKey: materialized.credentials.secretAccessKey,
                    sessionToken: materialized.credentials.sessionToken,
                    region: materialized.credentials.region,
                  });
            const sealed = await deps.byo.seal(payload, { runId, index, tenantId, providerId });
            await deps.store.putText(handoffObject, sealed.body);
          } catch (error) {
            await deps.store.deleteIfMatch(slotKey, got.etag).catch(() => undefined);
            await deps.store.delete?.(handoffObject).catch(() => undefined);
            throw error;
          }
          await deps.byo.recordVerified(tenantId, byoRow.id);
          const versionId = materialized.versionId ?? "byo-v1";
          await deps.store
            .replaceText(slotKey, JSON.stringify({ ...byoLease, versionId }), got.etag)
            .catch(() => undefined);
          deps.audit("byo credential lease taken", {
            tenantId,
            providerId,
            credentialId: byoRow.id,
            kind: byoRow.kind,
            runId,
            index,
            slot: got.slot,
            versionId,
            handoff: true,
            billingSource: "byo",
            isByo: true,
          });
          return {
            slot: got.slot,
            holder: byoLease.holder,
            versionId,
            handoff: true,
            isByo: true,
            billingSource: "byo",
            byoCredentialId: byoRow.id,
            byoKind: byoRow.kind,
          };
        }
      }
    }
  }

  const expectedVendor =
    configuredCredential === undefined
      ? undefined
      : compatiblePoolVendor(configuredCredential, providerId);
  if (
    deps.commercialPool !== undefined &&
    (configuredCredential === undefined || expectedVendor !== undefined) &&
    orderCommercialPoolKeys(deps.commercialPool.keys, providerId, expectedVendor).length > 0
  ) {
    return acquireCommercialPoolLease({
      poolStore: deps.poolStore ?? deps.store,
      handoffStore: deps.store,
      pool: deps.commercialPool,
      executionRunning: (arn) => deps.executionRunning(arn),
      leaseTtlMs: deps.leaseTtlMs,
      now: () => deps.now(),
      newToken: () => deps.newToken(),
      random: () => deps.random(),
      audit: (eventName, fields) => deps.audit(eventName, fields),
      tenantId,
      providerId,
      expectedVendor,
      runId,
      index,
      executionArn,
    });
  }

  const credential = credentialOf(deps, providerId);
  const poolFlags =
    deps.cloud === true || tenantId !== undefined
      ? { handoff: false, isByo: false, billingSource: "pool" as const }
      : {};
  const secretId = credential.secretId;
  if (secretId === undefined) {
    if (credential.auth !== "bedrock") {
      throw new Error(`No secretId is configured for ${providerId}.`);
    }
    deps.audit("credential lease taken", {
      providerId,
      runId,
      index,
      bedrockPool: true,
      ...poolFlags,
    });
    return {
      slot: 0,
      holder: deps.newToken(),
      ...poolFlags,
    };
  }

  const state = await deps.secrets.describe(secretId);
  const reason = unavailable(state);
  if (reason !== undefined || state.currentVersion === undefined) {
    deps.problem(providerId, 1, reason);
    throw new CredentialUnavailableError(providerId, reason ?? "unknown");
  }
  const lease: Lease = {
    holder: deps.newToken(),
    runId,
    index,
    executionArn,
    // As described now: the task reads the secret itself, later, so an operator's store in
    // between leaves this older than what it got. Its refresh is then refused at release as
    // stale (`storeRefresh`) and dropped, without a flag (`refreshSuperseded`): the sign-in
    // stored since is the one in use.
    versionId: state.currentVersion,
    takenAt: now,
    expiresAt: now + deps.leaseTtlMs,
  };
  const taken = (slot: number, previous?: Lease): HeldLease => {
    deps.audit(previous === undefined ? "credential lease taken" : "credential lease taken over", {
      providerId,
      runId,
      index,
      slot,
      versionId: lease.versionId,
      executionArn,
      ...poolFlags,
      ...(previous === undefined
        ? {}
        : { previousRunId: previous.runId, previousIndex: previous.index }),
    });
    return { slot, holder: lease.holder, versionId: lease.versionId, ...poolFlags };
  };

  const got = await takeSlot(
    deps,
    (slot) => leaseKey(providerId, slot),
    credential.limit,
    lease,
    async (key, held, etag) => {
      if (held === undefined || credential.auth !== "chatgpt-login") return etag;
      return refreshOnTakeOver(
        deps,
        key,
        held,
        etag,
        lease,
        { providerId },
        () => storeRefresh(deps, providerId, { secretId }, held),
        (reason) => dropRefresh(deps, held.runId, held.index, providerId, reason),
        (reason) => deps.problem(providerId, 1, reason),
      );
    },
  );
  if (got === undefined) throw new CredentialBusyError(providerId, credential.limit);
  return taken(got.slot, got.previous);
}

/**
 * Takes one of `limit` slots (`keyOf(slot)`) for `lease`, for a provider's credential or a
 * person's token alike. A slot is free when there's no lease object, or its lease has expired, is
 * unreadable, belongs to an earlier attempt of the same batch, or belongs to an execution that's
 * no longer running. Free slots are tried first, one conditional write each, from a random one;
 * then each held slot is read and taken over with a conditional write when its holder is done.
 * `afterTakeOver` can rewrite a slot just taken over, returning its new ETag, or undefined to
 * give it up and try the next. Undefined when every slot is busy, or when leases held in slots
 * up to `reach` already make up `limit`.
 */
export async function takeSlot(
  deps: BrokerDeps,
  keyOf: (slot: number) => string,
  limit: number,
  lease: Lease,
  afterTakeOver?: (
    key: string,
    previous: Lease | undefined,
    etag: string,
  ) => Promise<string | undefined>,
  reach = limit,
): Promise<{ slot: number; etag: string; previous?: Lease } | undefined> {
  // Serialised at each write: `afterTakeOver` may change the lease (a stored refresh's version),
  // and a slot taken after that must record the change.
  const body = () => JSON.stringify(lease);
  const done = async (held: Lease | undefined): Promise<boolean> =>
    held === undefined ||
    held.expiresAt <= deps.now() ||
    (held.runId === lease.runId && held.index === lease.index) ||
    !(await deps.executionRunning(held.executionArn));
  // Slots past the limit up to `reach` were taken under a method with more of them (a person who
  // switched from an API key to a ChatGPT sign-in): every lease still held, in any slot up to
  // `reach`, counts against the limit.
  if (reach > limit) {
    let held = 0;
    for (let slot = 0; slot < reach; slot += 1) {
      const current = await deps.store.getTagged(keyOf(slot));
      if (current !== undefined && !(await done(parseLease(current.text)))) held += 1;
    }
    if (held >= limit) return undefined;
  }
  const first = Math.floor(deps.random() * limit) % limit;
  const slots = Array.from({ length: limit }, (_, i) => (first + i) % limit);
  const busy: number[] = [];
  for (const slot of slots) {
    const etag = await deps.store.createText(keyOf(slot), body());
    if (etag !== undefined) return { slot, etag };
    busy.push(slot);
  }
  for (const slot of busy) {
    const key = keyOf(slot);
    const current = await deps.store.getTagged(key);
    if (current === undefined) {
      const etag = await deps.store.createText(key, body());
      if (etag !== undefined) return { slot, etag };
      continue;
    }
    const held = parseLease(current.text);
    if (!(await done(held))) continue;
    // Taking over a lease its release handed over: said in this one, so a retry of that release
    // leaves the refresh to this take-over.
    if (held?.handedOver === true) {
      lease.from = held.holder;
      if (held.auth === undefined) delete lease.fromAuth;
      else lease.fromAuth = held.auth;
    } else {
      delete lease.from;
      delete lease.fromAuth;
    }
    let etag = await deps.store.replaceText(key, body(), current.etag);
    if (etag === undefined) continue;
    if (afterTakeOver !== undefined) etag = await afterTakeOver(key, held, etag);
    if (etag === undefined) continue;
    return { slot, etag, ...(held === undefined ? {} : { previous: held }) };
  }
  return undefined;
}

/**
 * A ChatGPT sign-in's slot just taken over from a stopped holder: its refresh is stored first
 * (`store`), and `lease` records the version stored, which its task starts with, or that task's
 * own refresh would be refused at release. When storing throws (Secrets Manager or S3 didn't
 * answer), the slot goes back to the stopped holder's lease, with the tries counted, so the next
 * taker tries again, and this acquire tries its next slot: undefined. After `MAX_REFRESH_TRIES`,
 * or when the slot can't be given back after one more try, the refresh is dropped (`drop`),
 * flagged (`flag`) and the slot taken, so one that keeps failing doesn't hold the slot for good;
 * but a give-back read as landed (the slot no longer as this take-over wrote it) tries the next
 * slot instead, and one that can't be read back is flagged and tries the next slot. A lease that can't be rewritten once the refresh is stored also tries the
 * next slot, which then records the stored version.
 */
async function refreshOnTakeOver(
  deps: BrokerDeps,
  key: string,
  held: Lease,
  etag: string,
  lease: Lease,
  fields: Record<string, unknown>,
  store: () => Promise<string | undefined>,
  drop: (reason: string) => Promise<unknown>,
  /** Flags a refresh lost for good: the provider's `CredentialProblem`, or the person's. */
  flag: (reason: string) => void,
): Promise<string | undefined> {
  const where = { ...fields, runId: held.runId, index: held.index };
  // The refresh is lost: dropped, flagged, and the slot taken.
  const giveUp = async (reason: string): Promise<string> => {
    try {
      await drop(reason);
    } catch {
      // The bucket drops it with a run's objects (`ARTIFACT_RETENTION_DAYS`, the refresh prefix).
    }
    flag(
      "a refreshed ChatGPT sign-in couldn't be stored and was dropped: sign in again if reviews fail",
    );
    return etag;
  };
  let stored: string | undefined;
  try {
    stored = await store();
  } catch (error) {
    const tries = (held.refreshTries ?? 0) + 1;
    const failure = error instanceof Error ? error.name : "error";
    if (tries >= MAX_REFRESH_TRIES) return giveUp(`storing it failed ${tries} times (${failure})`);
    deps.audit("refreshed credential not stored: the slot taken over is given back", {
      ...where,
      tries,
      error: failure,
    });
    // Given back with its run and batch, so the next taker finds the refresh: one more try
    // when the rewrite throws. Never deleted, which would lose where the refresh is.
    const back = JSON.stringify({ ...held, refreshTries: tries });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await deps.store.replaceText(key, back, etag);
        return undefined;
      } catch {
        // Tried again once.
      }
    }
    // A rewrite that threw may still have landed: read as changed since this take-over wrote
    // it, the next slot is tried and the refresh kept. Unread, the slot may hold either lease:
    // never taken (two tasks on one sign-in is worse than a lost refresh), but flagged, since
    // the refresh may now be left behind with nobody to store it.
    const now = await deps.store.getTagged(key).then(
      (object) => ({ etag: object?.etag }),
      () => undefined,
    );
    if (now === undefined) {
      deps.audit("slot not read back after its give-back failed: trying the next slot", where);
      flag(
        "a refreshed ChatGPT sign-in couldn't be stored and may be lost: sign in again if reviews fail",
      );
      return undefined;
    }
    if (now.etag !== etag) return undefined;
    return giveUp(`storing it failed (${failure}) and its slot couldn't be given back`);
  }
  if (stored === undefined) return etag;
  deps.audit("refreshed credential stored on take-over", { ...where, versionId: stored });
  lease.versionId = stored;
  try {
    return await deps.store.replaceText(key, JSON.stringify(lease), etag);
  } catch (error) {
    deps.audit("lease not rewritten after its refresh was stored: trying the next slot", {
      ...where,
      error: error instanceof Error ? error.name : "error",
    });
    return undefined;
  }
}

/**
 * Gives a batch's slot back after its task, whatever the task did. While the batch still holds
 * it, a ChatGPT sign-in's refreshed `auth.json` is stored first; a batch whose lease was taken
 * over since (it ran past its lease) stores nothing, and its refresh is deleted. A run that
 * failed for auth reports a credential problem.
 */
export async function releaseLease(
  deps: BrokerDeps,
  event: ReleaseEvent,
  /**
   * The batch's output, if there is one: to tell an auth failure, and what a pool key spent. A
   * stored one counts only when this attempt wrote it (`ownOutput`).
   */
  output: string | StoredOutput | undefined,
): Promise<void> {
  const { tenantId, providerId, runId, index, lease } = releaseEventSchema.parse(event);

  if (lease.isByo === true && lease.byoCredentialId !== undefined && tenantId !== undefined) {
    const credential = credentialOf(deps, providerId);
    const key = byoLeaseKey(tenantId, lease.byoCredentialId, lease.slot);
    const current = await deps.store.getTagged(key);
    const held = current === undefined ? undefined : parseLease(current.text);
    const ours =
      held !== undefined &&
      held.holder === lease.holder &&
      held.runId === runId &&
      held.index === index;
    const sameBatchRetried =
      !ours && held !== undefined && held.runId === runId && held.index === index;
    if (!sameBatchRetried) {
      await deps.store
        .delete?.(handoffKey(runId, index, providerId, tenantId))
        .catch(() => undefined);
    }
    const authReason = authFailureReason(ownOutput(output, ours ? held : undefined));
    if (authReason !== undefined && deps.byo !== undefined) {
      const byoRow = await deps.byo.resolveForProvider(tenantId, providerId, credential);
      if (byoRow !== undefined && byoRow.id === lease.byoCredentialId) {
        await deps.byo.recordFailure({
          tenantId,
          credential: byoRow,
          reason: authReason,
          paused: !byoRow.fallbackToPool,
        });
      }
    }
    if (ours && current !== undefined) await deps.store.deleteIfMatch(key, current.etag);
    deps.audit("byo credential lease given back", {
      tenantId,
      providerId,
      credentialId: lease.byoCredentialId,
      runId,
      index,
      slot: lease.slot,
      held: ours,
      billingSource: "byo",
      isByo: true,
    });
    return;
  }

  if (lease.poolKeyId !== undefined && deps.commercialPool !== undefined) {
    await releaseCommercialPoolLease({
      poolStore: deps.poolStore ?? deps.store,
      handoffStore: deps.store,
      pool: deps.commercialPool,
      now: () => deps.now(),
      audit: (eventName, fields) => deps.audit(eventName, fields),
      tenantId,
      providerId,
      runId,
      index,
      lease: {
        slot: lease.slot,
        holder: lease.holder,
        poolKeyId: lease.poolKeyId,
        poolVendor: lease.poolVendor,
      },
      output,
    });
    return;
  }

  const credential = credentialOf(deps, providerId);
  const poolSecretId = credential.secretId;
  if (poolSecretId === undefined) {
    if (credential.auth === "bedrock") {
      deps.audit("credential lease given back", {
        providerId,
        runId,
        index,
        bedrockPool: true,
        billingSource: "pool",
        isByo: false,
      });
      return;
    }
    throw new Error(`No secretId is configured for ${providerId}.`);
  }

  const key = leaseKey(providerId, lease.slot);
  const current = await deps.store.getTagged(key);
  const held = current === undefined ? undefined : parseLease(current.text);
  const ours =
    held !== undefined &&
    held.holder === lease.holder &&
    held.runId === runId &&
    held.index === index;
  let stored: string | undefined;
  if (credential.auth === "chatgpt-login") {
    if (ours && held !== undefined) {
      stored = await storeRefresh(deps, providerId, { secretId: poolSecretId }, held);
    } else {
      const dropped = await dropRefresh(
        deps,
        runId,
        index,
        providerId,
        "the batch no longer holds its lease",
      );
      // Flagged as on a take-over that gives up, unless it was stored or superseded since.
      const secretId = async () => poolSecretId;
      if (
        dropped !== undefined &&
        !(await refreshSuperseded(deps, secretId, dropped, lease.versionId))
      )
        deps.problem(
          providerId,
          1,
          "a refreshed ChatGPT sign-in couldn't be stored and was dropped: sign in again if reviews fail",
        );
    }
  }
  if (authFailed(ownOutput(output, ours ? held : undefined))) {
    deps.problem(providerId, 1, "a review run was refused for auth");
  }
  if (ours && current !== undefined) await deps.store.deleteIfMatch(key, current.etag);
  deps.audit("credential lease given back", {
    providerId,
    runId,
    index,
    slot: lease.slot,
    held: ours,
    ...(held === undefined ? {} : { versionId: held.versionId }),
    ...(stored === undefined ? {} : { storedVersionId: stored }),
  });
}

function authFailureReason(output: string | undefined): string | undefined {
  if (output === undefined) return undefined;
  try {
    const parsed = z.object({ error: z.string() }).safeParse(JSON.parse(output));
    return parsed.success && parsed.data.error.startsWith("auth:") ? parsed.data.error : undefined;
  } catch {
    return undefined;
  }
}

/** A batch output whose error is the harness's `auth` failure (`errorText` in the pipeline). */
function authFailed(output: string | undefined): boolean {
  return authFailureReason(output) !== undefined;
}

/** The largest refreshed `auth.json` accepted; real ones are a few KB. */
const MAX_REFRESH_BYTES = 16 * 1024;

const authJsonSchema = z.looseObject({
  tokens: z.looseObject({
    refresh_token: z.string().min(1),
    access_token: z.string().min(1),
    account_id: z.string().optional(),
  }),
});

/**
 * A sign-in's `auth.json`, and its ChatGPT account: undefined when the text isn't an
 * `auth.json` at all; `account` undefined when it has no `tokens.account_id` (Codex's own type
 * makes it optional).
 */
function signInOf(text: string): { account: string | undefined } | undefined {
  try {
    const parsed = authJsonSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return undefined;
    const account = parsed.data.tokens.account_id?.trim();
    return { account: account === undefined || account === "" ? undefined : account };
  } catch {
    return undefined;
  }
}

/**
 * Stores the refreshed `auth.json` a lease's batch left, and deletes it. It's stored only when
 * it's a sign-in's `auth.json`, the secret is still the version the batch started with (so a
 * newer refresh or a new `lgtmoose auth` isn't overwritten), and both it and the stored one
 * name the same, non-empty ChatGPT account ID. Returns the new version's ID, when stored. It's
 * deleted once stored or found unusable: when a call throws, it's kept for a retry.
 */
async function storeRefresh(
  deps: BrokerDeps,
  providerId: string,
  credential: { secretId: string },
  lease: Lease,
  /** Flags a problem: the provider's `CredentialProblem`, or the person's. */
  flag: (reason: string) => void = (reason) => deps.problem(providerId, 1, reason),
  /** A PR author's own credential: their refresh is under their provider's own key. */
  userId?: number,
): Promise<string | undefined> {
  const key = refreshKey(lease.runId, lease.index, providerId, userId);
  const object = await deps.store.getTagged(key);
  if (object === undefined) return undefined;
  const fields = {
    providerId,
    ...(userId === undefined ? {} : { userId }),
    runId: lease.runId,
    index: lease.index,
  };
  const drop = () => deps.store.deleteIfMatch(key, object.etag);
  const refreshed = object.text;
  const signIn =
    Buffer.byteLength(refreshed) <= MAX_REFRESH_BYTES ? signInOf(refreshed) : undefined;
  if (signIn === undefined) {
    await drop();
    deps.audit("refreshed credential not stored: not a sign-in's auth.json", fields);
    flag("a task handed back a credential that isn't an auth.json");
    return undefined;
  }
  const state = await deps.secrets.describe(credential.secretId);
  if (state.currentVersion !== lease.versionId) {
    await drop();
    deps.audit("refreshed credential not stored: the secret changed since the task started", {
      ...fields,
      versionId: lease.versionId,
      currentVersionId: state.currentVersion,
    });
    return undefined;
  }
  // Only a refresh provably for the same ChatGPT account is stored: without an account ID on
  // both sides, a file written in the sandbox could swap in another account's tokens.
  const stored = signInOf(await deps.secrets.read(credential.secretId))?.account;
  if (stored === undefined) {
    await drop();
    deps.audit("refreshed credential not stored: the stored sign-in has no account ID", fields);
    // A person signs in again with their own command, for this provider.
    const command =
      userId === undefined
        ? "lgtmoose auth codex"
        : `lgtmoose auth codex --mine --id ${providerId}`;
    flag(
      `the stored ChatGPT sign-in has no account ID, so refreshed tokens can't be stored; run ${command} again`,
    );
    return undefined;
  }
  if (signIn.account !== stored) {
    await drop();
    deps.audit("refreshed credential not stored: it's not for the same account", fields);
    flag("a task handed back a credential that isn't for the same account");
    return undefined;
  }
  // The batch's own holder is the request token: a retry after a write that landed anyway
  // makes no second version.
  const versionId = await deps.secrets.write(credential.secretId, refreshed, lease.holder);
  // Stored: a refresh object left behind is only tidiness (the bucket expires it), and a later
  // take-over finds the secret changed and drops it.
  await drop().catch((error: unknown) =>
    deps.audit("stored refresh object not deleted", {
      ...fields,
      error: error instanceof Error ? error.name : "error",
    }),
  );
  deps.audit("refreshed credential stored", {
    ...fields,
    previousVersionId: lease.versionId,
    versionId,
  });
  return versionId;
}

/**
 * Where a batch's task hands a refreshed `auth.json` back: a person's under their provider
 * (`personRefreshKey`, outside `runs/`), so a shared provider's release on the same batch never reads it.
 */
function refreshKey(runId: string, index: number, providerId: string, userId?: number): string {
  const keys = runKeys(runId);
  return userId === undefined
    ? keys.batchCredential(index)
    : personRefreshKey(runId, index, providerId);
}

/**
 * Whether a dropped refresh needn't be flagged: the secret already holds it (stored, only its
 * object left), or it was stored again after the batch's lease began (`versionId`, when known),
 * so the batch's sign-in isn't the one in use. Unread: flagged.
 */
async function refreshSuperseded(
  deps: BrokerDeps,
  secretId: () => Promise<string>,
  value: string,
  versionId: string | undefined,
): Promise<boolean> {
  try {
    const id = await secretId();
    if (versionId !== undefined && (await deps.secrets.describe(id)).currentVersion !== versionId)
      return true;
    return (await deps.secrets.read(id)) === value;
  } catch {
    return false;
  }
}

/** Deletes a batch's refresh that won't be stored. What it held, when there was one. */
async function dropRefresh(
  deps: BrokerDeps,
  runId: string,
  index: number,
  providerId: string,
  reason: string,
  userId?: number,
): Promise<string | undefined> {
  const key = refreshKey(runId, index, providerId, userId);
  const object = await deps.store.getTagged(key);
  if (object === undefined) return undefined;
  await deps.store.deleteIfMatch(key, object.etag);
  deps.audit(`refreshed credential not stored: ${reason}`, {
    providerId,
    ...(userId === undefined ? {} : { userId }),
    runId,
    index,
  });
  return object.text;
}

/** `claude setup-token` tokens last a year; this long after storing one, it's flagged. */
export const OAUTH_TOKEN_WARN_AFTER_MS = 330 * 24 * 60 * 60 * 1000;

/**
 * The scheduled health check: each credential's secret is described (never read), and its
 * `CredentialProblem` reported: 1 when it's missing, scheduled for deletion, without a current
 * version, or a Claude `oauth-token` stored long enough ago to expire soon; else 0. Tokens
 * revoked or expired early show up as runs refused for auth (`releaseLease`).
 */
export async function checkCredentials(
  deps: Pick<BrokerDeps, "cloud" | "secrets" | "credentials" | "now" | "problem">,
): Promise<Record<string, string | undefined>> {
  assertCloudSafeBroker(deps);
  const results: Record<string, string | undefined> = {};
  for (const [providerId, credential] of Object.entries(deps.credentials)) {
    if (credential.secretId === undefined) continue;
    let reason: string | undefined;
    try {
      const state = await deps.secrets.describe(credential.secretId);
      reason = unavailable(state);
      if (
        reason === undefined &&
        credential.auth === "oauth-token" &&
        state.currentSince !== undefined &&
        deps.now() - state.currentSince.getTime() >= OAUTH_TOKEN_WARN_AFTER_MS
      ) {
        reason = "its Claude token was stored nearly a year ago and expires soon";
      }
    } catch (error) {
      reason = `its secret couldn't be described (${error instanceof Error ? error.name : "error"})`;
    }
    deps.problem(providerId, reason === undefined ? 0 : 1, reason);
    results[providerId] = reason;
  }
  return results;
}

// --- PR authors' own credentials, per personal provider (NIC-1230) ------------------------------

/** Where a person's leases live (`PERSON_LEASE_PREFIX` in @lgtmoose/pipeline). */
export { PERSON_LEASE_PREFIX };

/**
 * The prefix of one person's leases and cooldown for one personal provider. The personal Claude
 * provider keeps the names it had before personal providers, so leases taken across a deploy
 * still count.
 */
function personPrefix(userId: number, providerId: string): string {
  return providerId === LEGACY_PERSONAL_PROVIDER_ID
    ? `${PERSON_LEASE_PREFIX}${userId}/`
    : `${PERSON_LEASE_PREFIX}${userId}/${providerId}/`;
}

/**
 * Where a run records that its batches waited out a person's credential for a provider: under
 * `PERSON_WAITED_PREFIX`, which the bucket expires, never beside the leases.
 */
export function personWaitedOutKey(userId: number, providerId: string, runId: string): string {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(providerId)) throw new Error("Not a provider id.");
  return `${PERSON_WAITED_PREFIX}${userId}/${providerId}/${assertRunId(runId)}.json`;
}

export function personLeaseKey(
  userId: number,
  slot: PersonSlot,
  providerId: string = LEGACY_PERSONAL_PROVIDER_ID,
): string {
  return `${personPrefix(userId, providerId)}${slot}.json`;
}

/**
 * A person's credential's cooldown, beside its leases: written when a batch on it hits a limit
 * or is refused, so the run's later batches (and other runs) skip it at once. The post step also
 * records it in `provider_cooldowns` (`personProviderCooldownKey`) for prepare and the dashboard.
 * Each of the person's accounts has its own.
 */
export function personCooldownObject(
  userId: number,
  providerId: string = LEGACY_PERSONAL_PROVIDER_ID,
  account = 1,
): string {
  const name = assertPersonAccount(account) === 1 ? "cooldown" : `cooldown-${account}`;
  return `${personPrefix(userId, providerId)}${name}.json`;
}

const cooldownSchema = z
  .object({
    until: z.number(),
    reason: z.string().max(40),
    /** The lease holder whose release set it: its retries don't set it again. */
    holder: z.string().optional(),
    /**
     * The credential it's for: the version its lease was taken with, and when. One stored since
     * isn't on hold (`storedSince`). Undefined in a cooldown from before they were recorded, or
     * when the lease was already gone.
     */
    versionId: z.string().optional(),
    takenAt: z.number().optional(),
  })
  .strict();

type Cooldown = z.infer<typeof cooldownSchema>;

/**
 * Whether the credential described was stored after the one `cooldown` is for (NIC-2564): the
 * limit was the earlier one's, so the cooldown doesn't count. By its version, or by when that
 * was written: docker compose's version is a hash, so the same value stored again keeps it. A
 * ChatGPT sign-in only by when the person stored it: the broker stores its refreshes as new
 * versions, which are the same account and the same limit.
 */
export function storedSince(
  cooldown: Pick<Cooldown, "versionId" | "takenAt">,
  state: CredentialVersion,
): boolean {
  const { versionId, takenAt } = cooldown;
  const after = (at: Date | undefined) =>
    takenAt !== undefined && at !== undefined && at.getTime() > takenAt;
  if (state.auth === "chatgpt-login") return after(state.personStoredAt);
  const replaced =
    versionId !== undefined &&
    state.currentVersion !== undefined &&
    versionId !== state.currentVersion;
  return replaced || after(state.currentSince);
}

/** What the person's acquire step returns: a lease, or why the credential isn't used. */
export type PersonLeaseResult =
  | (Omit<HeldLease, "slot"> & {
      slot: PersonSlot;
      /**
       * Under docker compose only: the AES key that opens this lease's handoff, for the
       * container. On AWS the handoff is sealed with KMS, and no key is returned.
       */
      handoffKey?: string;
    })
  /**
   * No usable credential: the batch goes on at once, as for a PR without one. `limited`: there
   * is one, but it's cooling down after a limit or refusal, so a batch that waits when every
   * personal credential is limited waits for it. Always set: the workflow's Choice reads it.
   */
  | {
      none: string;
      limited: boolean;
      /**
       * The author has a credential stored for the provider, or may have (its secret couldn't
       * be described), but it can't be used now (cooling down, unreadable, the wrong auth
       * method, a bad value). `whenLimited: "wait"` uses only
       * the first one the author stored, so this ends the personal chain rather than tries the
       * next. Always set, like `limited`: the workflow's Choice reads it.
       */
      stored: boolean;
    };

function personalOf(deps: BrokerDeps): NonNullable<BrokerDeps["personal"]> {
  assertCloudSafeBroker(deps);
  if (deps.cloud ?? isCloudModeEnv(process.env)) {
    throw new CloudBrokerAuthError(
      "Cloud mode disallows personal credentials in the credential broker.",
    );
  }
  if (deps.personal === undefined) throw new Error("Personal credentials aren't on.");
  return deps.personal;
}

function personalProviderOf(deps: BrokerDeps, providerId: string): PersonalProvider {
  const provider = personalOf(deps).providers[providerId];
  if (provider === undefined) throw new Error(`${providerId} isn't a personal provider.`);
  return provider;
}

function blindOf(deps: BrokerDeps): BlindWrites {
  const { putText, delete: remove } = deps.store;
  if (putText === undefined || remove === undefined) {
    throw new Error("The broker's store can't write a person's handoff.");
  }
  return { putText, delete: remove };
}

/** A cooldown object's contents; undefined when it's unreadable. */
function parseCooldown(text: string): Cooldown | undefined {
  try {
    const parsed = cooldownSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The person's credential's cooldown as the broker recorded it (`personCooldownObject`): when it
 * ends and why. Undefined when there's none or it's unreadable.
 */
export async function brokerCooldown(
  store: Pick<ArtifactStore, "getText">,
  userId: number,
  providerId: string,
  account = 1,
): Promise<Cooldown | undefined> {
  const text = await store.getText(personCooldownObject(userId, providerId, account));
  return text === undefined ? undefined : parseCooldown(text);
}

/** A rate or plan limit, which passes with time; a refusal for auth doesn't. */
function isLimit(reason: string): boolean {
  return reason === "rate_limit" || reason === "plan_limit";
}

/**
 * When the first of the person's limited credentials is used again (NIC-2560), as the broker
 * recorded it: the reset its limit stated, or a default wait. Undefined when none sits out a limit
 * now, or that can't be read. A credential removed since doesn't count. One stored since
 * (`storedSince`), or another account of the person's that isn't resting (NIC-2618), can be used
 * now, so there's nothing to wait for. When `credentials` can't tell, the recorded cooldown stands.
 */
export async function limitedUntil(
  store: Pick<ArtifactStore, "getText">,
  person: { userId: number; providers: readonly string[] },
  now: number,
  credentials: Pick<AuthorCredentialLookup, "current"> | undefined,
): Promise<Date | undefined> {
  const { userId } = person;
  const accounts = person.providers.flatMap((id) =>
    [1, ...FURTHER_PERSON_ACCOUNTS].map((account) => ({ id, account })),
  );
  const limits = await Promise.all(
    accounts.map(async ({ id, account }) => {
      try {
        const cooldown = await brokerCooldown(store, userId, id, account);
        const resting = cooldown !== undefined && cooldown.until > now ? cooldown : undefined;
        // Can't tell whether it's stored: as recorded.
        const state = await credentials?.current?.(userId, id, account).catch(() => undefined);
        if (state === "none") return [];
        if (state !== undefined && (resting === undefined || storedSince(resting, state))) {
          return [now];
        }
        return resting !== undefined && isLimit(resting.reason) ? [resting.until] : [];
      } catch {
        // Its cooldown can't be read.
        return [];
      }
    }),
  );
  const ends = limits.flat();
  if (ends.includes(now)) return undefined;
  return ends.length === 0 ? undefined : new Date(Math.min(...ends));
}

/**
 * The cooldown the person's credential for the provider is in now, if any: whether it's for the
 * credential stored now is the caller's to tell (`storedSince`). A missing or unreadable
 * cooldown object reads as no cooldown.
 */
async function coolingDown(
  deps: BrokerDeps,
  userId: number,
  providerId: string,
  account: number,
): Promise<Cooldown | undefined> {
  const current = await deps.store.getTagged(personCooldownObject(userId, providerId, account));
  const cooldown = current === undefined ? undefined : parseCooldown(current.text);
  return cooldown !== undefined && cooldown.until > deps.now() ? cooldown : undefined;
}

/** How many times a cooldown write that raced another is tried again. */
const COOLDOWN_WRITE_TRIES = 5;

/**
 * Puts the person's credential in the cooldown `next`, never shortening one already there for the
 * credential stored now (`state`, when it could be described):
 * a later, shorter cooldown (a rate limit's minute) leaves an earlier, longer one (a plan limit's
 * hour) as it is. One this holder set (a retry of its release) is left as it is, even once it's
 * over. Each write is conditional on the object being what was read (its ETag, or absent), and
 * tried again when another release wrote first. Returns the cooldown's end as it stands, and
 * whether this call wrote it.
 */
async function extendCooldown(
  deps: BrokerDeps,
  key: string,
  next: Cooldown & { holder: string },
  state: CredentialVersion | undefined,
): Promise<{ until: number; wrote: boolean }> {
  const { until, holder } = next;
  const body = JSON.stringify(next);
  for (let attempt = 0; attempt < COOLDOWN_WRITE_TRIES; attempt += 1) {
    const current = await deps.store.getTagged(key);
    if (current === undefined) {
      if ((await deps.store.createText(key, body)) !== undefined) return { until, wrote: true };
      continue;
    }
    const existing = parseCooldown(current.text);
    const kept =
      existing?.holder === holder ||
      (existing !== undefined &&
        existing.until >= until &&
        !(state !== undefined && storedSince(existing, state)));
    if (existing !== undefined && kept) return { until: existing.until, wrote: false };
    if ((await deps.store.replaceText(key, body, current.etag)) !== undefined)
      return { until, wrote: true };
  }
  throw new Error("The cooldown kept changing while it was written.");
}

/**
 * The person's secret for a personal provider, described: `lgtmoose/person/<user id>/<provider
 * id>`. The personal Claude provider also reads the old `lgtmoose/person/<user id>` until it's
 * migrated (`lgtmoose migrate person-secrets`), as an `oauth-token`. That's their first account;
 * the others have one name each.
 */
async function describePersonSecret(
  deps: BrokerDeps,
  userId: number,
  providerId: string,
  account: number,
  options?: { dates?: boolean },
): Promise<{ secretId: string; state: SecretState }> {
  const secretId = SECRET_NAMES.personProvider(userId, providerId, account);
  const state = await deps.secrets.describe(secretId, options);
  if (state.exists || account !== 1 || providerId !== LEGACY_PERSONAL_PROVIDER_ID) {
    return { secretId, state };
  }
  const legacy = SECRET_NAMES.person(userId);
  const old = await deps.secrets.describe(legacy, options);
  return { secretId: legacy, state: { ...old, auth: "oauth-token" } };
}

/**
 * How long after a person's credential changed a value that doesn't match its method is taken
 * for a store under way (method first, then value), rather than flagged as wrong.
 */
export const METHOD_CHANGE_GRACE_MS = 5 * 60_000;

/** `claude setup-token` tokens' expiry warning applies to these only. */
const isClaudeOauth = (provider: PersonalProvider, auth: string) =>
  provider.harness === "claude-code" && auth === "oauth-token";

/**
 * A lease for a batch on one of a PR author's accounts for a personal provider (NIC-2618): their
 * accounts are tried in their order (`order` tag, else their numbers), and the first that isn't
 * resting, unusable or busy is leased (`acquireAccount`). None: `CredentialBusyError` when any was
 * only busy, else why none was used, `limited` or `stored` when any was. An author with only the
 * first account, or none, goes straight to it.
 */
export async function acquirePersonLease(
  deps: BrokerDeps,
  event: AcquirePersonEvent,
): Promise<PersonLeaseResult> {
  const { userId, providerId } = acquirePersonEventSchema.parse(event);
  personalProviderOf(deps, providerId);
  const describe = async (account: number) => {
    try {
      const { state } = await describePersonSecret(deps, userId, providerId, account, {
        dates: false,
      });
      return { account, known: true, exists: state.exists, place: state.order ?? account };
    } catch {
      // It may be stored: `acquireAccount` says so.
      return { account, known: false, exists: true, place: account };
    }
  };
  const further = (await Promise.all(FURTHER_PERSON_ACCOUNTS.map(describe))).filter(
    ({ exists }) => exists,
  );
  if (further.length === 0) return acquireAccount(deps, event, 1, false);
  const first = await describe(1);
  // When none can be described (their directory can't be read, say), the first says it for all.
  const accounts = [first, ...further.filter(({ known }) => known || first.known)].sort(
    (a, b) => a.place - b.place || a.account - b.account,
  );
  const none = { reasons: new Set<string>(), limited: false, stored: false };
  let busy: CredentialBusyError | undefined;
  for (const { account } of accounts) {
    try {
      const result = await acquireAccount(deps, event, account, true);
      if (!("none" in result)) return result;
      none.reasons.add(result.none);
      none.limited ||= result.limited;
      none.stored ||= result.stored;
    } catch (error) {
      if (!(error instanceof CredentialBusyError)) throw error;
      busy ??= error;
    }
  }
  if (busy !== undefined) throw busy;
  return { none: [...none.reasons].join("; "), limited: none.limited, stored: none.stored };
}

/**
 * This batch's lease on each of the person's accounts whose ChatGPT sign-in may have left a
 * refresh at `batch`'s key, latest first. A sign-in has one slot. The key names the batch and the
 * provider, not the account, so what's there is the latest lease's: a batch settles an earlier
 * account's before it takes another (`settleRefresh`).
 */
async function signInLeases(
  deps: BrokerDeps,
  userId: number,
  providerId: string,
  batch: { runId: string; index: number },
): Promise<{ account: number; key: string; etag: string; lease: Lease }[]> {
  const found = await Promise.all(
    [1, ...FURTHER_PERSON_ACCOUNTS].map(async (account) => {
      const key = personLeaseKey(userId, personSlot(account, 0), providerId);
      const object = await deps.store.getTagged(key);
      const lease = object === undefined ? undefined : parseLease(object.text);
      return object === undefined ||
        lease?.auth !== "chatgpt-login" ||
        lease.runId !== batch.runId ||
        lease.index !== batch.index
        ? []
        : [{ account, key, etag: object.etag, lease }];
    }),
  );
  return found.flat().sort((a, b) => b.lease.takenAt - a.lease.takenAt);
}

/**
 * Before a batch takes `account`: a refresh its earlier try on another account left is stored in
 * that account's secret, or the new task's refresh would overwrite it, and the leases such tries
 * left are given back. False when the refresh can't be stored yet: that failed, or the batch that
 * took its lease over is storing it now.
 */
async function settleRefresh(
  deps: BrokerDeps,
  userId: number,
  providerId: string,
  batch: { runId: string; index: number },
  account: number,
): Promise<boolean> {
  const left = async () =>
    (await deps.store.getTagged(personRefreshKey(batch.runId, batch.index, providerId))) !==
    undefined;
  const leases = await signInLeases(deps, userId, providerId, batch);
  const [owner] = leases;
  // Its own: the take-over of its slot stores it (`refreshOnTakeOver`).
  const own = owner?.account === account;
  if (!own && (await left())) {
    if (owner === undefined) return false;
    await storeRefresh(
      deps,
      providerId,
      { secretId: SECRET_NAMES.personProvider(userId, providerId, owner.account) },
      owner.lease,
      (reason) => personalOf(deps).problem(userId, providerId, reason),
      userId,
    );
    if (await left()) return false;
  }
  for (const lease of leases) {
    if (lease.account !== account) await deps.store.deleteIfMatch(lease.key, lease.etag);
  }
  return true;
}

/**
 * Whether the person has another account for the provider a batch can go on with now: stored,
 * under a method the provider takes, and not resting. It may be busy, which its lease step waits
 * for. One that can't be told isn't counted.
 */
async function anotherAccountReady(
  deps: BrokerDeps,
  userId: number,
  providerId: string,
  account: number,
): Promise<boolean> {
  const methods: readonly string[] = personalProviderOf(deps, providerId).authMethods;
  const ready = await Promise.all(
    [1, ...FURTHER_PERSON_ACCOUNTS].map(async (other) => {
      if (other === account) return false;
      try {
        const { state } = await describePersonSecret(deps, userId, providerId, other, {
          dates: false,
        });
        if (unavailable(state) !== undefined || !methods.includes(state.auth ?? "")) return false;
        const cooling = await coolingDown(deps, userId, providerId, other);
        return cooling === undefined || storedSince(cooling, state);
      } catch {
        return false;
      }
    }),
  );
  return ready.includes(true);
}

/**
 * Takes one of a PR author's slots on one account of theirs for a batch, and hands
 * their credential to that batch's task alone. A credential cooling down after a limit or
 * refusal isn't used, unless it was stored since (`storedSince`). The person's secret for the
 * provider is described next (`describePersonSecret`): when there's none, or it's being deleted, the batch goes on
 * (`{ none }`), as for a PR without one. Its auth method (the `auth` tag) must be one the
 * provider takes. A slot is taken as for a provider (`takeSlot`), up to the provider's
 * concurrency (`personalConcurrency`: a ChatGPT sign-in has one); taking over a stale lease
 * deletes its holder's handoff, and stores a sign-in's refresh it left. Then the credential is
 * read, checked (`checkPersonCredential`), sealed with its auth method for this run, batch,
 * person and provider (`personal.seal`: KMS on AWS) and written to the batch's handoff object.
 * Any failure after the slot was taken gives it back. All slots busy: `CredentialBusyError`. The
 * value is never returned, logged or put in the state machine.
 */
async function acquireAccount(
  deps: BrokerDeps,
  event: AcquirePersonEvent,
  account: number,
  /** The person has, or may have, an account past the first. */
  several: boolean,
): Promise<PersonLeaseResult> {
  const { userId, providerId, runId, index, executionArn } = acquirePersonEventSchema.parse(event);
  const handoffObject = handoffKey(runId, index, providerId);
  const personal = personalOf(deps);
  const provider = personalProviderOf(deps, providerId);
  const blind = blindOf(deps);
  const fields = {
    credential: "person",
    userId,
    providerId,
    ...(account === 1 ? {} : { account }),
    runId,
    index,
  };
  // With several, a batch may look at each in turn: only the calls whose rate is no concern.
  const looking = several ? { dates: false } : undefined;
  const notUsed = (
    reason: string,
    { limited = false, stored = false }: { limited?: boolean; stored?: boolean } = {},
  ): PersonLeaseResult => {
    deps.audit("personal credential not used", { ...fields, reason });
    return { none: reason, limited, stored };
  };
  const cooling = await coolingDown(deps, userId, providerId, account);
  const sitsOut = ({ reason }: Cooldown) =>
    notUsed(`cooling down after ${reason}`, { limited: isLimit(reason), stored: true });
  let secretId: string;
  let state: Awaited<ReturnType<CredentialSecrets["describe"]>>;
  try {
    ({ secretId, state } = await describePersonSecret(deps, userId, providerId, account, looking));
  } catch (error) {
    if (cooling !== undefined) return sitsOut(cooling);
    if (error instanceof Error && error.name === "SecretUnreadable") {
      // Stored, but this process can't read it (compose: a file not yet `chown 10001`). Said
      // for this person, so a review moving on isn't silent. Never the value.
      personal.problem(userId, providerId, error.message);
      return notUsed("its secret is stored but can't be read", { stored: true });
    }
    // It may well be stored: under `whenLimited: "wait"` a passing error ends the personal
    // chain rather than skip to a provider the author didn't pick first (`stored` is only read
    // there).
    return notUsed(
      `its secret couldn't be described (${error instanceof Error ? error.name : "error"})`,
      { stored: true },
    );
  }
  if (!state.exists || state.currentVersion === undefined) return notUsed("none stored");
  if (state.deleting) return notUsed("being deleted");
  if (cooling !== undefined && !storedSince(cooling, state)) return sitsOut(cooling);
  const auth = state.auth;
  if (auth === undefined || !(provider.authMethods as readonly string[]).includes(auth)) {
    personal.problem(
      userId,
      providerId,
      `their stored credential's auth method isn't one ${providerId} takes`,
    );
    return notUsed("its auth method isn't one the provider takes", { stored: true });
  }
  if (several && provider.authMethods.includes("chatgpt-login")) {
    const settled = await settleRefresh(deps, userId, providerId, { runId, index }, account).catch(
      () => false,
    );
    if (!settled) {
      deps.audit("personal account not leased: the batch's earlier refresh isn't stored", fields);
      throw new CredentialBusyError(`person ${userId} on ${providerId}`, 1);
    }
  }

  const now = deps.now();
  const lease: Lease = {
    holder: deps.newToken(),
    runId,
    index,
    executionArn,
    versionId: state.currentVersion,
    takenAt: now,
    expiresAt: now + deps.leaseTtlMs,
    auth,
  };
  const limit = personalConcurrency(provider, auth as AuthMethod);
  // Lease keys don't name the method, so leases taken under another of the provider's methods
  // are counted too.
  const reach = Math.max(
    limit,
    ...provider.authMethods.map((method) => personalConcurrency(provider, method)),
  );
  const got = await takeSlot(
    deps,
    (slot) => personLeaseKey(userId, personSlot(account, slot), providerId),
    limit,
    lease,
    async (key, held, etag) => {
      // A stopped holder's ChatGPT sign-in may have left a refresh: stored first, as for a
      // provider, and this lease records the version it starts with.
      if (held?.auth !== "chatgpt-login") return etag;
      // The refresh at that batch's key is another account's once the batch went on to it.
      const wentOn = async () =>
        several &&
        (await signInLeases(deps, userId, providerId, held)).some(
          (other) => other.account !== account && other.lease.takenAt > held.takenAt,
        );
      return refreshOnTakeOver(
        deps,
        key,
        held,
        etag,
        lease,
        { userId, providerId },
        async () =>
          (await wentOn())
            ? undefined
            : storeRefresh(
                deps,
                providerId,
                { secretId },
                held,
                (reason) => personal.problem(userId, providerId, reason),
                userId,
              ),
        async (reason) =>
          (await wentOn())
            ? undefined
            : dropRefresh(deps, held.runId, held.index, providerId, reason, userId),
        (reason) => personal.problem(userId, providerId, reason),
      );
    },
    reach,
  );
  if (got === undefined) throw new CredentialBusyError(`person ${userId} on ${providerId}`, limit);
  const { previous } = got;
  const slot = personSlot(account, got.slot);
  let { etag } = got;
  // Past here the author has one stored, unless it's a removal's tombstone.
  const giveBack = async (reason: string, stored = true): Promise<PersonLeaseResult> => {
    await deps.store.deleteIfMatch(personLeaseKey(userId, slot, providerId), etag);
    return notUsed(reason, { stored });
  };
  // A stale holder's handoff goes with its lease (if its task never read it). Its own batch's is
  // replaced just below. A failed delete doesn't stop this lease: the old handoff is sealed to
  // its own batch, its URLs expire within 15 minutes and the bucket drops it within a day.
  if (previous !== undefined && !(previous.runId === runId && previous.index === index)) {
    const stale = {
      credential: "person",
      userId,
      providerId,
      runId: previous.runId,
      index: previous.index,
    };
    try {
      // With several accounts, a batch that's still running may have gone on to another of them,
      // and the handoff there now be that one's.
      if (several && (await deps.executionRunning(previous.executionArn))) {
        deps.audit("stale credential handoff left: its batch may be on another account", stale);
      } else {
        // Only this provider's: another provider's lease on that batch keeps its own.
        await blind.delete(handoffKey(previous.runId, previous.index, providerId));
        deps.audit("credential handoff deleted: its lease expired or was taken over", stale);
      }
    } catch (error) {
      deps.audit("stale credential handoff not deleted", {
        ...stale,
        error: error instanceof Error ? error.name : "error",
      });
    }
  }

  let value: string;
  let readVersion: string | undefined;
  try {
    if (deps.secrets.readCurrent === undefined) value = await deps.secrets.read(secretId);
    else ({ value, versionId: readVersion } = await deps.secrets.readCurrent(secretId));
    value = value.trim();
  } catch (error) {
    return giveBack(
      `its secret couldn't be read (${error instanceof Error ? error.name : "error"})`,
    );
  }
  // A removal's tombstone (restored by a store that then failed): none, and nothing wrong.
  if (isPersonTokenTombstone(value)) return giveBack("none stored (removed)", false);
  if (checkPersonCredential(provider.harness, auth as AuthMethod, value) !== true) {
    // A store changes the method's tag, then the value: caught between the two, the value is
    // the old method's. Skipped for this batch, and not flagged, while the change is that recent.
    const recent = (described: typeof state) => {
      const changed = described.changedAt ?? described.currentSince;
      return changed !== undefined && deps.now() - changed.getTime() < METHOD_CHANGE_GRACE_MS;
    };
    if (recent(state)) return giveBack(`not a ${auth} credential, but changed just now`);
    // Described before the slot was taken: a store may have changed it since. Judged again by a
    // fresh description before it's flagged.
    let fresh: typeof state | undefined;
    try {
      fresh = (await describePersonSecret(deps, userId, providerId, account)).state;
    } catch {
      fresh = undefined;
    }
    if (fresh !== undefined && recent(fresh)) {
      return giveBack(`not a ${auth} credential, but changed just now`);
    }
    personal.problem(
      userId,
      providerId,
      `their stored value isn't a ${provider.harness} ${auth} credential`,
    );
    return giveBack(`not a ${auth} credential`);
  }
  // Only for a token it will use: never a tombstone's age. It counts from when this token was
  // first stored, not from storing it again.
  let firstStored = state.firstStoredAt ?? state.currentSince;
  if (several && firstStored === undefined && isClaudeOauth(provider, auth)) {
    firstStored = await deps.secrets.describe(secretId).then(
      (described) => described.currentSince,
      () => undefined,
    );
  }
  if (
    isClaudeOauth(provider, auth) &&
    firstStored !== undefined &&
    deps.now() - firstStored.getTime() >= OAUTH_TOKEN_WARN_AFTER_MS
  ) {
    // Still used: it may have days left. Flagged for this person only.
    personal.problem(
      userId,
      providerId,
      "their Claude token was stored nearly a year ago and expires soon",
    );
  }
  // Described before the slot was taken: a store since then changed what's handed over. The lease
  // records the version read, or its release would refuse the batch's refresh as stale.
  if (readVersion !== undefined && readVersion !== lease.versionId) {
    const leaseKey = personLeaseKey(userId, slot, providerId);
    lease.versionId = readVersion;
    // Its age is told from here too (`storedSince`): the value read was stored before now.
    lease.takenAt = deps.now();
    let rewritten: string | undefined;
    try {
      rewritten = await deps.store.replaceText(leaseKey, JSON.stringify(lease), etag);
    } catch {
      // It may have landed: given back by what's read back, as `refreshOnTakeOver` does.
      // Read back, a few times, before it's left alone.
      const now = await readBack(deps, leaseKey);
      if (now === undefined) {
        // Unread: left alone, as a take-over leaves a slot it can't read back. Another acquire of
        // this batch may hold it; if it's this lease, it's held until it runs out.
        deps.audit("lease not read back after recording its version failed: left to expire", {
          ...fields,
          slot,
        });
      } else if (now.object !== undefined && parseLease(now.object.text)?.holder === lease.holder) {
        await deps.store.deleteIfMatch(leaseKey, now.object.etag).catch(() => undefined);
      }
      return notUsed("its lease couldn't record the version read", { stored: true });
    }
    if (rewritten === undefined) return giveBack("its lease couldn't record the version read");
    etag = rewritten;
  }
  let sealed: { body: string; key?: string };
  try {
    sealed = await personal.seal(handoffPayload({ auth, value }), {
      runId,
      index,
      userId,
      providerId,
    });
    await blind.putText(handoffObject, sealed.body);
  } catch (error) {
    // Nothing handed over: the slot is free again, and the batch goes on.
    await blind.delete(handoffObject).catch(() => undefined);
    return giveBack(
      `its handoff couldn't be written (${error instanceof Error ? error.name : "error"})`,
    );
  }
  deps.audit(
    previous === undefined
      ? "personal credential lease taken"
      : "personal credential lease taken over",
    {
      ...fields,
      slot,
      auth,
      versionId: lease.versionId,
      executionArn,
      ...(previous === undefined
        ? {}
        : { previousRunId: previous.runId, previousIndex: previous.index }),
    },
  );
  return {
    slot,
    holder: lease.holder,
    versionId: lease.versionId,
    ...(sealed.key === undefined ? {} : { handoffKey: sealed.key }),
  };
}

/**
 * Seals a credential for docker compose: AES-256-GCM under a fresh key, which the runner gives
 * the container (`sealHandoff`). On AWS the broker seals with KMS instead (credentials-aws.ts).
 */
export async function sealWithFreshKey(
  payload: string,
  batch: { runId: string; index: number; providerId: string },
): Promise<{ body: string; key: string }> {
  const key = newHandoffKey();
  return { body: sealHandoff(payload, key, batch), key };
}

/**
 * Reads a lease back after a write whose answer was lost: up to three times, a short jittered
 * wait apart (well inside the broker's 30s). Undefined when no read answered.
 */
async function readBack(
  deps: BrokerDeps,
  key: string,
): Promise<{ object: Awaited<ReturnType<BrokerDeps["store"]["getTagged"]>> } | undefined> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) {
      const ms = 100 + Math.floor(deps.random() * 200);
      await new Promise((resolve) => setTimeout(resolve, ms));
    }
    try {
      return { object: await deps.store.getTagged(key) };
    } catch {
      // Read again.
    }
  }
  return undefined;
}

/** How long a retried release holds the lease it reclaimed: past the broker Lambda's 30s. */
const RECLAIM_MS = 60_000;

/**
 * How long a release that failed before its cooldown step holds its lease: past the rest of the
 * release step's retries (5 tries of up to 30 seconds each, with jittered waits of 5, 10, 20 and
 * 40 seconds between them: about 225 seconds in all).
 */
export const PERSON_UNSETTLED_HOLD_MS = 4 * 60_000;

/**
 * Gives a person's slot back after its batch's task, whatever the task did. The handoff object
 * is deleted if the task left it (it deletes it as soon as it reads it). A ChatGPT sign-in's
 * refreshed `auth.json` is stored in the person's own secret, as for a provider (`storeRefresh`:
 * only while the batch holds its lease, the secret is unchanged, and for the same account). When
 * storing it throws, a batch that falls back throws, for the release step's retries; one that's
 * done keeps its lease, marked expired, for the next taker to store it (`refreshOnTakeOver`). The
 * batch's output (read here, or given) says whether to go on (`attemptOutcome`): a plan limit, a
 * rate limit or an auth refusal does, as does no usable output. A limit or refusal also puts the
 * credential in a cooldown at once (`personCooldownObject`, naming this lease's holder), and a
 * refusal for auth is flagged for this person and provider only. The attempt is recorded at the
 * event's position, by user ID and provider. A failed attempt isn't judged by its output, but a
 * limit or refusal it wrote itself (`ownOutput`) still puts the credential in a cooldown (NIC-2470).
 *
 * A release that throws hands any method's lease over once its cooldown step is done (see the
 * catch below), and throws `PersonReleaseLimitedError` when it or an earlier try judged a limit.
 */
export async function releasePersonLease(
  deps: BrokerDeps,
  event: ReleasePersonEvent,
  output: string | StoredOutput | undefined | (() => Promise<string | StoredOutput | undefined>),
): Promise<{
  fallback: boolean;
  reason: string;
  limited: boolean;
  failed?: true;
  /** Another of the person's accounts for this provider can take the batch now: try again. */
  again?: true;
}> {
  const { userId, providerId, position, runId, index, lease, failed, follow } =
    releasePersonEventSchema.parse(event);
  const personal = personalOf(deps);
  const key = personLeaseKey(userId, lease.slot, providerId);
  const account = accountOfSlot(lease.slot);
  const which = account === 1 ? {} : { account };
  const cooldownKey = personCooldownObject(userId, providerId, account);
  const isOurs = (lease_: Lease | undefined): lease_ is Lease =>
    lease_ !== undefined &&
    lease_.holder === lease.holder &&
    lease_.runId === runId &&
    lease_.index === index;
  // For the catch below: the cooldown step is done (stored, already this holder's, or none due),
  // and a limit this try judged.
  let cooldownSettled = false;
  let limitedOutcome = false;
  const release = async () => {
    // Read here, so a failed read is a failed release, handled by the catch.
    let current = await deps.store.getTagged(key);
    let held = current === undefined ? undefined : parseLease(current.text);
    let text: string | undefined;
    try {
      const read = typeof output === "function" ? await output() : output;
      // A failed attempt may have left an earlier one's there.
      if (failed === true) text = ownOutput(read, isOurs(held) ? held : undefined);
      else text = typeof read === "object" ? read.text : read;
    } catch (error) {
      // A failed attempt is given back all the same, with no cooldown.
      if (failed !== true) throw error;
      deps.audit("failed attempt's output not read", {
        credential: "person",
        userId,
        providerId,
        runId,
        index,
        error: error instanceof Error ? error.name : "error",
      });
    }
    // Judged first as if something followed, for its reason; then by what does.
    const judged: ReturnType<typeof attemptOutcome> =
      failed === true
        ? { fallback: true, outcome: "fell_back" as const, reason: "attempt failed" }
        : attemptOutcome(text, true);
    // What the output reported, kept for when a later attempt replaces it (NIC-1467).
    const reported = judged.usage === undefined ? {} : { usage: judged.usage };
    // Flagged on every try that sees it: the metric is a gauge set to 1, so a repeat is harmless.
    if (failed !== true && authFailed(text)) {
      personal.problem(userId, providerId, "a review run on their credential was refused for auth");
    }
    // A limit or a refusal: the credential sits out now, so the run's later batches skip it.
    // Whatever follows: the credential is limited for the run's later batches all the same. First,
    // before anything that can throw: a lease handed over on a failure (below) always has its
    // cooldown on record, so its take-over never uses a just-limited credential. A Claude or Grok
    // Build plan limit sits out until the reset its message states, when it states one
    // (NIC-1471, NIC-2616).
    // A failed attempt's own output counts here only.
    const cooled = failed === true ? attemptOutcome(text, true) : judged;
    let coolMs =
      cooled.fallback && isCooldownReason(cooled.reason)
        ? DEFAULT_COOLDOWN_MS[cooled.reason]
        : undefined;
    const harness = personal.providers[providerId]?.harness;
    if (cooled.reason === "plan_limit" && coolMs !== undefined && harness !== undefined) {
      coolMs = STATED_PLAN_LIMIT_COOLDOWN_MS[harness]?.(text, deps.now()) ?? coolMs;
    }
    limitedOutcome = coolMs !== undefined && isLimit(judged.reason);
    if (coolMs !== undefined) {
      const taken = {
        versionId: isOurs(held) ? held.versionId : lease.versionId,
        ...(isOurs(held) ? { takenAt: held.takenAt } : {}),
      };
      // Undescribed: put in a cooldown all the same, which the next batch checks again.
      const state = await describePersonSecret(deps, userId, providerId, account).then(
        (described) => described.state,
        () => undefined,
      );
      try {
        // Not one stored since this batch took the earlier one (NIC-2564): the limit isn't its.
        const cooldown =
          state !== undefined && storedSince(taken, state)
            ? undefined
            : await extendCooldown(
                deps,
                cooldownKey,
                {
                  until: deps.now() + coolMs,
                  reason: cooled.reason,
                  holder: lease.holder,
                  ...taken,
                },
                state,
              );
        if (cooldown?.wrote === true)
          deps.audit("personal credential cooling down", {
            credential: "person",
            userId,
            providerId,
            ...which,
            reason: cooled.reason,
            until: new Date(cooldown.until).toISOString(),
          });
      } catch (error) {
        deps.audit("personal credential cooldown not stored", {
          credential: "person",
          userId,
          providerId,
          error: error instanceof Error ? error.name : "error",
        });
        throw error;
      }
    }
    cooldownSettled = true;
    // A limit or a refusal, with a try left (`extraTries`, which prepare gives only an author with
    // several accounts): another account that isn't resting takes the batch before the next
    // provider, a wait or the shared chain does. Asked once this one's cooldown is on record.
    const again =
      failed !== true &&
      judged.fallback &&
      isCooldownReason(judged.reason) &&
      follow?.tries !== undefined &&
      follow.tries < (follow.person.extraTries ?? 0) &&
      (await anotherAccountReady(deps, userId, providerId, account));
    const result =
      judged.fallback && !again && !followsAttempt(follow, judged.reason)
        ? { fallback: false, outcome: "failed" as const, reason: judged.reason }
        : judged;
    // A retry after this release handed its lease over: reclaimed first, with a conditional write,
    // so a take-over racing it fails its own write. Not reclaimed: lost, and left to the take-over.
    if (current !== undefined && isOurs(held) && held.handedOver === true) {
      // Only for as long as a release can run: a release killed before handing it over again
      // frees the slot soon, not after a whole lease.
      const reclaimed: Lease = { ...held, expiresAt: deps.now() + RECLAIM_MS };
      delete reclaimed.handedOver;
      const etag = await deps.store
        .replaceText(key, JSON.stringify(reclaimed), current.etag)
        .catch(() => undefined);
      if (etag !== undefined) {
        current = { text: JSON.stringify(reclaimed), etag };
        held = reclaimed;
      } else {
        current = await deps.store.getTagged(key);
        held = current === undefined ? undefined : parseLease(current.text);
        // Still handed over (the write threw and nobody took it): retried later.
        if (isOurs(held) && held.handedOver === true)
          throw new Error("its handed-over lease couldn't be reclaimed");
      }
    }
    const ours = isOurs(held);
    const blind = blindOf(deps);
    // Gone already when the task read it; deleted here whatever happened.
    await blind.delete(handoffKey(runId, index, providerId));
    // Not ours: the version the batch was handed, as its lease said.
    const versionId = ours ? held?.versionId : lease.versionId;
    let stored: string | undefined;
    // Its refresh couldn't be stored, but the batch is done: left for a take-over.
    let handOver = false;
    const expireLease = async (): Promise<void> => {
      if (held === undefined || current === undefined) return;
      await deps.store
        .replaceText(
          key,
          JSON.stringify({
            ...held,
            expiresAt: deps.now(),
            handedOver: true,
            ...(limitedOutcome ? { limited: true } : {}),
          }),
          current.etag,
        )
        .catch(() => undefined);
    };
    if (ours && held?.auth === "chatgpt-login") {
      try {
        const { secretId } = await describePersonSecret(deps, userId, providerId, account);
        stored = await storeRefresh(
          deps,
          providerId,
          { secretId },
          held,
          (reason) => personal.problem(userId, providerId, reason),
          userId,
        );
      } catch (error) {
        // Whoever takes the slot over stores it (`refreshOnTakeOver`). Flagged for this person at
        // once, so they know to sign in again if it's lost (the refresh token they have may be
        // spent).
        personal.problem(
          userId,
          providerId,
          "their refreshed ChatGPT sign-in couldn't be stored: if reviews then fail, they sign in again",
        );
        deps.audit("refreshed credential not stored", {
          userId,
          providerId,
          runId,
          index,
          outcome: result.outcome,
          reason: result.reason,
          error: error instanceof Error ? error.name : "error",
        });
        // A batch that falls back goes on either way: thrown, so the release step's retries can
        // still store it. One that reviewed or failed here is done: a throw would be read as an
        // unknown outcome, and the batch reviewed again. The lease is kept but marked expired, so
        // the next batch on this credential takes it over and stores the refresh first. A batch
        // that falls back marks it expired too, so if every retry fails it's still taken over.
        handOver = true;
        if (result.fallback) {
          await expireLease();
          throw error;
        }
      }
    } else if (!ours && held?.from === lease.holder) {
      // This batch handed its lease over, and the slot's holder took it over: a sign-in's
      // refresh is that take-over's to store (or drop and flag). Left to it.
      deps.audit(
        held.fromAuth === "chatgpt-login"
          ? "refreshed credential left for the take-over"
          : "personal credential lease taken over after it was handed over",
        { credential: "person", userId, providerId, runId, index },
      );
    } else if (!ours) {
      const dropped = await dropRefresh(
        deps,
        runId,
        index,
        providerId,
        "the batch no longer holds its lease",
        userId,
      );
      // Flagged as on a take-over that gives up: the refresh token they have may be spent. Not
      // when it's what the secret holds (stored, only its object left), or the secret was stored
      // again after this lease began.
      const secretId = async () =>
        (await describePersonSecret(deps, userId, providerId, account)).secretId;
      if (
        dropped !== undefined &&
        !(await refreshSuperseded(deps, secretId, dropped, lease.versionId))
      )
        personal.problem(
          userId,
          providerId,
          "a refreshed ChatGPT sign-in couldn't be stored and was dropped: sign in again if reviews fail",
        );
    }
    if (handOver) {
      await expireLease();
    } else if (ours && current !== undefined) {
      await deps.store.deleteIfMatch(key, current.etag);
    }
    deps.audit("personal credential lease given back", {
      credential: "person",
      userId,
      providerId,
      runId,
      index,
      slot: lease.slot,
      held: ours,
      ...(versionId === undefined ? {} : { versionId }),
      ...(stored === undefined ? {} : { storedVersionId: stored }),
      ...(handOver ? { refreshLeftForTakeOver: true } : {}),
      outcome: result.outcome,
      reason: result.reason,
    });
    // Recorded last: a release that fails before this records nothing, so a batch the chain then
    // reviews isn't read as one the author's plan paid for (`paidByPerson`).
    await recordAttempt(
      (key, body) => blind.putText(key, body),
      runId,
      index,
      {
        position,
        credential: {
          kind: "person",
          userId,
          providerId,
          ...(versionId === undefined ? {} : { versionId }),
        },
        outcome: result.outcome,
        reason: result.reason,
        ...reported,
      },
      new Date(deps.now()),
      (event, fields) => deps.audit(event, fields),
    );
    // `limited`: it hit a rate or plan limit, so a batch told to wait for a slot does. A refusal
    // for auth cools down too, but waiting won't fix a revoked key: the batch moves on.
    return {
      fallback: result.fallback,
      reason: result.reason,
      limited: coolMs !== undefined && isLimit(result.reason),
      // It wanted a fallback and nothing followed: the attempt failed there (the batch ends with
      // no output). Not a failure that has no fallback, which is done, as on AWS (`BatchDone`).
      ...(judged.fallback && !result.fallback ? { failed: true as const } : {}),
      ...(again ? { again: true as const } : {}),
    };
  };
  // On a failure once the cooldown step is done, the lease, if still ours and not handed over
  // (reclaimed, whether or not that write answered, or never handed over), is handed over: any
  // method's, so the slot is taken over at once, or once the credential's cooldown is over (and a
  // sign-in's refresh stored), rather than held. The batch's task is done either way.
  // A failure before that (reading the lease or the output, judging, or storing a cooldown due)
  // of any attempt, failed ones included (their own output can leave a cooldown due, NIC-2470),
  // doesn't hand it over, so a lease is never taken over before its cooldown is on record. It's
  // held for `PERSON_UNSETTLED_HOLD_MS` instead: still ours for the step's retries to judge
  // again, and if they all fail, free in minutes rather than after `LEASE_TTL`. The cost: a
  // cooldown that was due but never stored isn't kept, so a later batch may try the credential
  // once more and be limited again.
  // A limit judged by this try or an earlier one (marked on the lease, or the cooldown this
  // holder set) throws `PersonReleaseLimitedError`, so a release that keeps failing still reads
  // as a limit, whether or not its cooldown was stored. A last try killed by the Lambda's timeout
  // runs no catch: the workflow reads it as `OutcomeUnknown`, and a cooldown an earlier try stored
  // still applies.
  try {
    return await release();
  } catch (error) {
    const now = (await readBack(deps, key))?.object;
    const lease_ = now === undefined ? undefined : parseLease(now.text);
    if (now !== undefined && isOurs(lease_) && lease_.handedOver !== true) {
      const next: Lease = cooldownSettled
        ? {
            ...lease_,
            expiresAt: deps.now(),
            handedOver: true,
            ...(limitedOutcome ? { limited: true } : {}),
          }
        : { ...lease_, expiresAt: deps.now() + PERSON_UNSETTLED_HOLD_MS };
      await deps.store.replaceText(key, JSON.stringify(next), now.etag).catch(() => undefined);
    }
    const limited =
      limitedOutcome ||
      (isOurs(lease_) && lease_.limited === true) ||
      (await limitSetBy(deps, cooldownKey, lease.holder));
    throw limited ? new PersonReleaseLimitedError(error) : error;
  }
}

/** Whether the stored cooldown is a limit this holder set; false when it can't be read. */
async function limitSetBy(deps: BrokerDeps, key: string, holder: string): Promise<boolean> {
  const object = (await readBack(deps, key))?.object;
  const cooldown = object === undefined ? undefined : parseCooldown(object.text);
  return cooldown?.holder === holder && isLimit(cooldown.reason);
}

/**
 * Whether a batch whose personal credentials are all limited waits for another round
 * (`waitCheckEventSchema`). After its last round it records the wait as spent for the run and
 * doesn't wait; one that finds the run already waited them out doesn't either. A marker that
 * can't be read or written doesn't stop the wait: it only shortens the run.
 */
export async function personWaitCheck(
  deps: BrokerDeps,
  event: WaitCheckEvent,
): Promise<{ wait: boolean }> {
  assertCloudSafeBroker(deps);
  if (deps.cloud ?? isCloudModeEnv(process.env)) {
    throw new CloudBrokerAuthError(
      "Cloud mode disallows personal credentials in the credential broker.",
    );
  }
  const { userId, providers, runId, index, round, rounds } = waitCheckEventSchema.parse(event);
  const fields = { credential: "person", userId, runId, index, round };
  if (round >= rounds - 1) {
    const blind = blindOf(deps);
    for (const providerId of providers) {
      await blind
        .putText(
          personWaitedOutKey(userId, providerId, runId),
          JSON.stringify({ index, at: deps.now() }),
        )
        .catch(() => undefined);
    }
    deps.audit("personal credentials waited out for this run", fields);
    return { wait: false };
  }
  for (const providerId of providers) {
    const marker = await deps.store
      .getTagged(personWaitedOutKey(userId, providerId, runId))
      .catch(() => undefined);
    if (marker !== undefined) {
      deps.audit("personal credentials already waited out for this run: no wait", {
        ...fields,
        providerId,
      });
      return { wait: false };
    }
  }
  return { wait: true };
}

/**
 * A batch that never got a slot on its author's credential for a provider (every one stayed
 * busy): recorded as falling back, so the run's record says why it moved on.
 */
export async function skipPerson(deps: BrokerDeps, event: SkipPersonEvent): Promise<void> {
  assertCloudSafeBroker(deps);
  if (deps.cloud ?? isCloudModeEnv(process.env)) {
    throw new CloudBrokerAuthError(
      "Cloud mode disallows personal credentials in the credential broker.",
    );
  }
  const { userId, providerId, position, runId, index, reason } = skipPersonEventSchema.parse(event);
  await recordAttempt(
    (key, body) => blindOf(deps).putText(key, body),
    runId,
    index,
    {
      position,
      credential: { kind: "person", userId, providerId },
      outcome: "fell_back",
      reason,
    },
    new Date(deps.now()),
    (event, fields) => deps.audit(event, fields),
  );
  deps.audit("personal credential not used", {
    credential: "person",
    userId,
    providerId,
    runId,
    index,
    reason,
  });
}
