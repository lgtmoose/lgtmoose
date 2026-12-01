import {
  DEFAULT_COOLDOWN_MS,
  SECRET_NAMES,
  isClaudeOauthToken,
  isCooldownReason,
  type CooldownReason,
} from "@lgtmoose/config";
import {
  assertRunId,
  attemptOutcome,
  batchAttemptSchema,
  handoffKey,
  newHandoffKey,
  runKeys,
  sealHandoff,
  type BatchAttempt,
} from "@lgtmoose/pipeline";
import { z } from "zod";
import type { ArtifactStore } from "./ports.js";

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
  /** The provider's secret: its name or ARN. */
  secretId: string;
  /** The provider's `auth`, such as `chatgpt-login`. */
  auth: string;
  /** How many tasks may hold it at once (`credentialConcurrency`). */
  limit: number;
}

export const brokerCredentialsSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  z
    .object({
      secretId: z.string().min(1),
      auth: z.string().min(1),
      limit: z.number().int().min(1).max(64),
    })
    .strict(),
);

/** The provider's secret, without its value except where a refresh needs it. */
export interface CredentialSecrets {
  /**
   * The secret's state: whether it exists and isn't scheduled for deletion, its current version
   * (AWSCURRENT) and when that version was created.
   */
  describe(secretId: string): Promise<{
    exists: boolean;
    deleting: boolean;
    currentVersion: string | undefined;
    currentSince: Date | undefined;
  }>;
  /** The current value. Only read to check a refresh is for the same account. */
  read(secretId: string): Promise<string>;
  /** Stores `value` as the new current version; `requestToken` makes a retry a no-op. */
  write(secretId: string, value: string, requestToken: string): Promise<string>;
}

export interface BrokerDeps {
  store: Pick<ArtifactStore, "createText" | "replaceText" | "getTagged" | "deleteIfMatch"> &
    Partial<BlindWrites>;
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
   * PR authors' own Claude tokens (NIC-1230), when `personalCredentials.claude` is on: how many
   * tasks one person's token may run at once, and how a problem with one person's token is
   * flagged (per person: never a provider's `CredentialProblem` or its alarm).
   */
  personal?: {
    limit: number;
    problem(userId: number, reason: string): void;
    /**
     * Seals a person's token for one batch's handoff. On AWS, KMS under the context `{ run,
     * batch, person }`, with no key returned; under docker compose, AES with a fresh key the
     * runner gives the container (`sealWithFreshKey`).
     */
    seal(
      token: string,
      batch: { runId: string; index: number; userId: number },
    ): Promise<{ body: string; key?: string }>;
  };
}

/** No slot is free: the state machine waits and asks again. Its name is the error it matches. */
export class CredentialBusyError extends Error {
  constructor(providerId: string, limit: number) {
    super(`All ${limit} of ${providerId}'s credential slots are in use.`);
    this.name = "Lgtmoose.CredentialBusy";
  }
}

/** The credential can't be used at all (missing, being deleted): the batch fails, and alarms. */
export class CredentialUnavailableError extends Error {
  constructor(providerId: string, reason: string) {
    super(`${providerId}'s credential can't be used: ${reason}.`);
    this.name = "Lgtmoose.CredentialUnavailable";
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
  })
  .strict();

export type Lease = z.infer<typeof leaseSchema>;

/** What the acquire step returns, for the release step after the task. */
export interface HeldLease {
  slot: number;
  holder: string;
}

const batchRefSchema = z
  .object({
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
    lease: z.object({ slot: z.number().int().min(0), holder: z.string().min(16) }).strict(),
  })
  .strict();
/** A PR author's own token (NIC-1230): the batch, and whose token, by GitHub user ID. */
const personRefSchema = z
  .object({
    userId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    runId: batchRefSchema.shape.runId,
    index: z.number().int().min(0),
  })
  .strict();

export const acquirePersonEventSchema = personRefSchema
  .extend({ action: z.literal("acquire-person"), executionArn: z.string().min(1) })
  .strict();
export const releasePersonEventSchema = personRefSchema
  .extend({
    action: z.literal("release-person"),
    lease: releaseEventSchema.shape.lease,
    /** The attempt failed after taking its lease (no output to judge): it's retried, or falls back. */
    failed: z.boolean().optional(),
  })
  .strict();
export const skipPersonEventSchema = personRefSchema
  .extend({
    action: z.literal("skip-person"),
    /** Why the person's token wasn't used after all: every slot stayed busy. */
    reason: z.enum(["busy"]),
  })
  .strict();

export const brokerEventSchema = z.discriminatedUnion("action", [
  acquireEventSchema,
  releaseEventSchema,
  acquirePersonEventSchema,
  releasePersonEventSchema,
  skipPersonEventSchema,
]);
export type AcquireEvent = z.infer<typeof acquireEventSchema>;
export type ReleaseEvent = z.infer<typeof releaseEventSchema>;
export type AcquirePersonEvent = z.infer<typeof acquirePersonEventSchema>;
export type ReleasePersonEvent = z.infer<typeof releasePersonEventSchema>;
export type SkipPersonEvent = z.infer<typeof skipPersonEventSchema>;

export function leaseKey(providerId: string, slot: number): string {
  return `${LEASE_PREFIX}${providerId}/${slot}.json`;
}

function credentialOf(deps: BrokerDeps, providerId: string): BrokerCredential {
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

/** Why a credential can't be used right now, from its secret's state; undefined when it can. */
function unavailable(
  state: Awaited<ReturnType<CredentialSecrets["describe"]>>,
): string | undefined {
  if (!state.exists) return "its secret doesn't exist (run lgtmoose auth)";
  if (state.deleting) return "its secret is scheduled for deletion";
  if (state.currentVersion === undefined) return "its secret has no current version";
  return undefined;
}

/**
 * Takes one of the credential's slots for a batch. A slot is free when there's no lease object,
 * or its lease has expired, is unreadable, belongs to an earlier attempt of the same batch, or
 * belongs to an execution that's no longer running (stopped by a newer push, say). A slot is
 * taken with a conditional write, so two batches can't both take it. Taking over a stopped
 * holder's slot first stores that holder's refreshed credential, if it left one.
 */
export async function acquireLease(deps: BrokerDeps, event: AcquireEvent): Promise<HeldLease> {
  const { providerId, runId, index, executionArn } = acquireEventSchema.parse(event);
  const credential = credentialOf(deps, providerId);
  const state = await deps.secrets.describe(credential.secretId);
  const reason = unavailable(state);
  if (reason !== undefined || state.currentVersion === undefined) {
    deps.problem(providerId, 1, reason);
    throw new CredentialUnavailableError(providerId, reason ?? "unknown");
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
  };
  const taken = (slot: number, previous?: Lease): HeldLease => {
    deps.audit(previous === undefined ? "credential lease taken" : "credential lease taken over", {
      providerId,
      runId,
      index,
      slot,
      versionId: lease.versionId,
      executionArn,
      ...(previous === undefined
        ? {}
        : { previousRunId: previous.runId, previousIndex: previous.index }),
    });
    return { slot, holder: lease.holder };
  };

  const got = await takeSlot(
    deps,
    (slot) => leaseKey(providerId, slot),
    credential.limit,
    lease,
    async (key, held, etag) => {
      if (held === undefined || credential.auth !== "chatgpt-login") return etag;
      const stored = await storeRefresh(deps, providerId, credential, held);
      if (stored === undefined) return etag;
      // The task this lease is for starts after this, with the version just stored: the lease
      // must record that one, or this task's own refresh would be refused at release.
      lease.versionId = stored;
      return deps.store.replaceText(key, JSON.stringify(lease), etag);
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
 * give it up and try the next. Undefined when every slot is busy.
 */
async function takeSlot(
  deps: BrokerDeps,
  keyOf: (slot: number) => string,
  limit: number,
  lease: Lease,
  afterTakeOver?: (
    key: string,
    previous: Lease | undefined,
    etag: string,
  ) => Promise<string | undefined>,
): Promise<{ slot: number; etag: string; previous?: Lease } | undefined> {
  // Serialised at each write: `afterTakeOver` may change the lease (a stored refresh's version),
  // and a slot taken after that must record the change.
  const body = () => JSON.stringify(lease);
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
    const done =
      held === undefined ||
      held.expiresAt <= deps.now() ||
      (held.runId === lease.runId && held.index === lease.index) ||
      !(await deps.executionRunning(held.executionArn));
    if (!done) continue;
    let etag = await deps.store.replaceText(key, body(), current.etag);
    if (etag === undefined) continue;
    if (afterTakeOver !== undefined) etag = await afterTakeOver(key, held, etag);
    if (etag === undefined) continue;
    return { slot, etag, ...(held === undefined ? {} : { previous: held }) };
  }
  return undefined;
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
  /** The batch's output, if it wrote one: to tell an auth failure. */
  output: string | undefined,
): Promise<void> {
  const { providerId, runId, index, lease } = releaseEventSchema.parse(event);
  const credential = credentialOf(deps, providerId);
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
      stored = await storeRefresh(deps, providerId, credential, held);
    } else {
      await dropRefresh(deps, runId, index, providerId, "the batch no longer holds its lease");
    }
  }
  if (authFailed(output)) {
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

/** A batch output whose error is the harness's `auth` failure (`errorText` in the pipeline). */
function authFailed(output: string | undefined): boolean {
  if (output === undefined) return false;
  try {
    const parsed = z.object({ error: z.string() }).safeParse(JSON.parse(output));
    return parsed.success && parsed.data.error.startsWith("auth:");
  } catch {
    return false;
  }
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
 * name the same, non-empty ChatGPT account ID. Returns the new version's ID, when stored.
 */
async function storeRefresh(
  deps: BrokerDeps,
  providerId: string,
  credential: BrokerCredential,
  lease: Lease,
): Promise<string | undefined> {
  const key = runKeys(lease.runId).batchCredential(lease.index);
  const object = await deps.store.getTagged(key);
  if (object === undefined) return undefined;
  const fields = { providerId, runId: lease.runId, index: lease.index };
  try {
    const refreshed = object.text;
    const signIn =
      Buffer.byteLength(refreshed) <= MAX_REFRESH_BYTES ? signInOf(refreshed) : undefined;
    if (signIn === undefined) {
      deps.audit("refreshed credential not stored: not a sign-in's auth.json", fields);
      deps.problem(providerId, 1, "a task handed back a credential that isn't an auth.json");
      return undefined;
    }
    const state = await deps.secrets.describe(credential.secretId);
    if (state.currentVersion !== lease.versionId) {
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
      deps.audit("refreshed credential not stored: the stored sign-in has no account ID", fields);
      deps.problem(
        providerId,
        1,
        "the stored ChatGPT sign-in has no account ID, so refreshed tokens can't be stored; run lgtmoose auth codex again",
      );
      return undefined;
    }
    if (signIn.account !== stored) {
      deps.audit("refreshed credential not stored: it's not for the same account", fields);
      deps.problem(
        providerId,
        1,
        "a task handed back a credential that isn't for the same account",
      );
      return undefined;
    }
    const versionId = await deps.secrets.write(credential.secretId, refreshed, lease.holder);
    deps.audit("refreshed credential stored", {
      ...fields,
      previousVersionId: lease.versionId,
      versionId,
    });
    return versionId;
  } finally {
    await deps.store.deleteIfMatch(key, object.etag);
  }
}

async function dropRefresh(
  deps: BrokerDeps,
  runId: string,
  index: number,
  providerId: string,
  reason: string,
): Promise<void> {
  const key = runKeys(runId).batchCredential(index);
  const object = await deps.store.getTagged(key);
  if (object === undefined) return;
  await deps.store.deleteIfMatch(key, object.etag);
  deps.audit(`refreshed credential not stored: ${reason}`, { providerId, runId, index });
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
  deps: Pick<BrokerDeps, "secrets" | "credentials" | "now" | "problem">,
): Promise<Record<string, string | undefined>> {
  const results: Record<string, string | undefined> = {};
  for (const [providerId, credential] of Object.entries(deps.credentials)) {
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

// --- PR authors' own Claude tokens (NIC-1230) -------------------------------------------------

/**
 * Where a person's leases live: apart from the providers' (`LEASE_PREFIX`), so no provider id can
 * name one.
 */
export const PERSON_LEASE_PREFIX = "credentials/person-leases/";

export function personLeaseKey(userId: number, slot: number): string {
  return `${PERSON_LEASE_PREFIX}${userId}/${slot}.json`;
}

/**
 * A person's token's cooldown, beside their leases: written when a batch on it hits a limit or is
 * refused, so the run's later batches (and other runs) skip it at once. The post step also records
 * it in `provider_cooldowns` (`person:<id>`) for prepare and the dashboard.
 */
export function personCooldownObject(userId: number): string {
  return `${PERSON_LEASE_PREFIX}${userId}/cooldown.json`;
}

const cooldownSchema = z.object({ until: z.number(), reason: z.string().max(40) }).strict();

/** How long a person's token sits out after each kind of failure: the harness's own defaults. */
export const PERSON_COOLDOWN_MS: Readonly<Record<CooldownReason, number>> = DEFAULT_COOLDOWN_MS;

/** What the person's acquire step returns: a lease, or why the token isn't used. */
export type PersonLeaseResult =
  | (HeldLease & {
      /**
       * Under docker compose only: the AES key that opens this lease's handoff, for the
       * container. On AWS the handoff is sealed with KMS, and no key is returned.
       */
      handoffKey?: string;
    })
  /** No usable token: the batch goes to the provider chain at once, as for a PR without one. */
  | { none: string };

function personalOf(deps: BrokerDeps): NonNullable<BrokerDeps["personal"]> {
  if (deps.personal === undefined) throw new Error("Personal credentials aren't on.");
  return deps.personal;
}

function blindOf(deps: BrokerDeps): BlindWrites {
  const { putText, delete: remove } = deps.store;
  if (putText === undefined || remove === undefined) {
    throw new Error("The broker's store can't write a person's handoff.");
  }
  return { putText, delete: remove };
}

/**
 * Records one attempt at a batch (`runKeys().batchAttempt`), written whole with no read first.
 * A retry of the same position replaces it. A failure is logged, never thrown.
 */
export async function recordAttempt(
  store: Pick<BlindWrites, "putText">,
  runId: string,
  index: number,
  attempt: Omit<BatchAttempt, "at">,
  now: Date,
  log: (event: string, fields: Record<string, unknown>) => void,
): Promise<void> {
  try {
    const record = batchAttemptSchema.parse({ ...attempt, at: now.toISOString() });
    await store.putText(
      runKeys(runId).batchAttempt(index, attempt.position),
      JSON.stringify(record),
    );
  } catch (error) {
    log("batch attempt not recorded", {
      runId,
      index,
      position: attempt.position,
      error: error instanceof Error ? error.name : "error",
    });
  }
}

/** A cooldown object's contents; undefined when it's unreadable. */
function parseCooldown(text: string): z.infer<typeof cooldownSchema> | undefined {
  try {
    const parsed = cooldownSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the person's token is cooling down now, and why. A missing or unreadable cooldown
 * object reads as no cooldown.
 */
async function coolingDown(deps: BrokerDeps, userId: number): Promise<string | undefined> {
  const current = await deps.store.getTagged(personCooldownObject(userId));
  const cooldown = current === undefined ? undefined : parseCooldown(current.text);
  return cooldown !== undefined && cooldown.until > deps.now() ? cooldown.reason : undefined;
}

/** How many times a cooldown write that raced another is tried again. */
const COOLDOWN_WRITE_TRIES = 5;

/**
 * Puts the person's token in a cooldown until `until`, never shortening one already there: a
 * later, shorter cooldown (a rate limit's minute) leaves an earlier, longer one (a plan limit's
 * hour) as it is. Each write is conditional on the object being what was read (its ETag, or
 * absent), and tried again when another release wrote first. Returns the cooldown's end as it
 * stands.
 */
async function extendCooldown(
  deps: BrokerDeps,
  userId: number,
  until: number,
  reason: string,
): Promise<number> {
  const key = personCooldownObject(userId);
  const body = JSON.stringify({ until, reason });
  for (let attempt = 0; attempt < COOLDOWN_WRITE_TRIES; attempt += 1) {
    const current = await deps.store.getTagged(key);
    if (current === undefined) {
      if ((await deps.store.createText(key, body)) !== undefined) return until;
      continue;
    }
    const existing = parseCooldown(current.text);
    if (existing !== undefined && existing.until >= until) return existing.until;
    if ((await deps.store.replaceText(key, body, current.etag)) !== undefined) return until;
  }
  throw new Error("The cooldown kept changing while it was written.");
}

/**
 * Takes one of a PR author's token slots for a batch, and hands their token to that batch's task
 * alone. A token cooling down after a limit or refusal isn't used. The person's secret
 * (`lgtmoose/person/<user id>`) is described next: when there's none, or it's being deleted, the
 * batch uses the provider chain (`{ none }`), as for a PR without a token. A slot is taken as for
 * a provider (`takeSlot`); taking over a stale lease deletes its holder's handoff. Then the token
 * is read, sealed for this run, batch and person (`personal.seal`: KMS on AWS) and written to the
 * batch's handoff object. Any failure after the slot was taken gives it back. All slots busy:
 * `CredentialBusyError`. The token is never returned, logged or put in the state machine.
 */
export async function acquirePersonLease(
  deps: BrokerDeps,
  event: AcquirePersonEvent,
): Promise<PersonLeaseResult> {
  const { userId, runId, index, executionArn } = acquirePersonEventSchema.parse(event);
  const personal = personalOf(deps);
  const blind = blindOf(deps);
  const secretId = SECRET_NAMES.person(userId);
  const fields = { credential: "person", userId, runId, index };
  const notUsed = (reason: string): PersonLeaseResult => {
    deps.audit("personal credential not used", { ...fields, reason });
    return { none: reason };
  };
  const cooling = await coolingDown(deps, userId);
  if (cooling !== undefined) return notUsed(`cooling down after ${cooling}`);
  let state: Awaited<ReturnType<CredentialSecrets["describe"]>>;
  try {
    state = await deps.secrets.describe(secretId);
  } catch (error) {
    return notUsed(
      `its secret couldn't be described (${error instanceof Error ? error.name : "error"})`,
    );
  }
  if (!state.exists || state.currentVersion === undefined) return notUsed("none stored");
  if (state.deleting) return notUsed("being deleted");
  if (
    state.currentSince !== undefined &&
    deps.now() - state.currentSince.getTime() >= OAUTH_TOKEN_WARN_AFTER_MS
  ) {
    // Still used: it may have days left. Flagged for this person only.
    personal.problem(userId, "their Claude token was stored nearly a year ago and expires soon");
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
  };
  const got = await takeSlot(deps, (slot) => personLeaseKey(userId, slot), personal.limit, lease);
  if (got === undefined) throw new CredentialBusyError(`person ${userId}`, personal.limit);
  const { slot, etag, previous } = got;
  const giveBack = async (reason: string): Promise<PersonLeaseResult> => {
    await deps.store.deleteIfMatch(personLeaseKey(userId, slot), etag);
    return notUsed(reason);
  };
  // A stale holder's handoff goes with its lease (if its task never read it). Its own batch's is
  // replaced just below. A failed delete doesn't stop this lease: the old handoff is sealed to
  // its own batch, its URLs expire within 15 minutes and the bucket drops it within a day.
  if (previous !== undefined && !(previous.runId === runId && previous.index === index)) {
    const stale = { credential: "person", userId, runId: previous.runId, index: previous.index };
    try {
      await blind.delete(handoffKey(previous.runId, previous.index));
      deps.audit("credential handoff deleted: its lease expired or was taken over", stale);
    } catch (error) {
      deps.audit("stale credential handoff not deleted", {
        ...stale,
        error: error instanceof Error ? error.name : "error",
      });
    }
  }

  let token: string;
  try {
    token = (await deps.secrets.read(secretId)).trim();
  } catch (error) {
    return giveBack(
      `its secret couldn't be read (${error instanceof Error ? error.name : "error"})`,
    );
  }
  if (!isClaudeOauthToken(token)) {
    personal.problem(userId, "their stored value isn't a Claude token from claude setup-token");
    return giveBack("not a Claude token");
  }
  let sealed: { body: string; key?: string };
  try {
    sealed = await personal.seal(token, { runId, index, userId });
    await blind.putText(handoffKey(runId, index), sealed.body);
  } catch (error) {
    // Nothing handed over: the slot is free again, and the batch uses the chain.
    await blind.delete(handoffKey(runId, index)).catch(() => undefined);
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
    ...(sealed.key === undefined ? {} : { handoffKey: sealed.key }),
  };
}

/**
 * Seals a token for docker compose: AES-256-GCM under a fresh key, which the runner gives the
 * container (`sealHandoff`). On AWS the broker seals with KMS instead (credentials-aws.ts).
 */
export async function sealWithFreshKey(
  token: string,
  batch: { runId: string; index: number },
): Promise<{ body: string; key: string }> {
  const key = newHandoffKey();
  return { body: sealHandoff(token, key, batch), key };
}

/**
 * Gives a person's slot back after its batch's task, whatever the task did. The handoff object
 * is deleted if the task left it (it deletes it as soon as it reads it). The batch's output says
 * whether to go on to the provider chain (`attemptOutcome`): a plan limit, a rate limit or an
 * auth refusal does, as does no usable output. A limit or refusal also puts the token in a
 * cooldown at once (`personCooldownObject`), and a refusal for auth is flagged for this person
 * only. The attempt is recorded as the batch's position 0, by the person's user ID.
 */
export async function releasePersonLease(
  deps: BrokerDeps,
  event: ReleasePersonEvent,
  output: string | undefined,
): Promise<{ fallback: boolean; reason: string }> {
  const { userId, runId, index, lease, failed } = releasePersonEventSchema.parse(event);
  const personal = personalOf(deps);
  const key = personLeaseKey(userId, lease.slot);
  const current = await deps.store.getTagged(key);
  const held = current === undefined ? undefined : parseLease(current.text);
  const ours =
    held !== undefined &&
    held.holder === lease.holder &&
    held.runId === runId &&
    held.index === index;
  const blind = blindOf(deps);
  // Gone already when the task read it; deleted here whatever happened.
  await blind.delete(handoffKey(runId, index));
  const versionId = ours ? held.versionId : undefined;
  const result =
    failed === true
      ? { fallback: true, outcome: "fell_back" as const, reason: "attempt failed" }
      : attemptOutcome(output, true);
  if (failed !== true && authFailed(output)) {
    personal.problem(userId, "a review run on their token was refused for auth");
  }
  // A limit or a refusal: the token sits out now, so the run's later batches skip it at once.
  const coolMs =
    result.fallback && isCooldownReason(result.reason)
      ? PERSON_COOLDOWN_MS[result.reason]
      : undefined;
  if (coolMs !== undefined) {
    try {
      const until = await extendCooldown(deps, userId, deps.now() + coolMs, result.reason);
      deps.audit("personal credential cooling down", {
        credential: "person",
        userId,
        reason: result.reason,
        until: new Date(until).toISOString(),
      });
    } catch (error) {
      deps.audit("personal credential cooldown not stored", {
        credential: "person",
        userId,
        error: error instanceof Error ? error.name : "error",
      });
    }
  }
  if (ours && current !== undefined) await deps.store.deleteIfMatch(key, current.etag);
  deps.audit("personal credential lease given back", {
    credential: "person",
    userId,
    runId,
    index,
    slot: lease.slot,
    held: ours,
    ...(versionId === undefined ? {} : { versionId }),
    outcome: result.outcome,
    reason: result.reason,
  });
  // Recorded last: a release that fails before this records nothing, so a batch the chain then
  // reviews isn't read as one the author's plan paid for (`paidByPerson`).
  await recordAttempt(
    blind,
    runId,
    index,
    {
      position: 0,
      credential: { kind: "person", userId, ...(versionId === undefined ? {} : { versionId }) },
      outcome: result.outcome,
      reason: result.reason,
    },
    new Date(deps.now()),
    (event, fields) => deps.audit(event, fields),
  );
  return { fallback: result.fallback, reason: result.reason };
}

/**
 * A batch that never got a slot on its author's token (every one stayed busy): recorded as
 * falling back, so the run's record says why the provider chain reviewed it.
 */
export async function skipPerson(deps: BrokerDeps, event: SkipPersonEvent): Promise<void> {
  const { userId, runId, index, reason } = skipPersonEventSchema.parse(event);
  await recordAttempt(
    blindOf(deps),
    runId,
    index,
    { position: 0, credential: { kind: "person", userId }, outcome: "fell_back", reason },
    new Date(deps.now()),
    (event, fields) => deps.audit(event, fields),
  );
  deps.audit("personal credential not used", {
    credential: "person",
    userId,
    runId,
    index,
    reason,
  });
}
