import { randomBytes, randomUUID } from "node:crypto";
import { chown, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  DescribeSecretCommand,
  ListSecretVersionIdsCommand,
  RestoreSecretCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateSecretCommand,
  UpdateSecretVersionStageCommand,
} from "@aws-sdk/client-secrets-manager";
import {
  LEGACY_PERSONAL_PROVIDER_ID,
  MAX_PERSON_ACCOUNTS,
  PERSON_CREDENTIAL_KIND,
  PERSON_CREDENTIAL_TAGS,
  PERSON_RECOVERY_DAYS,
  PERSON_REMOVED_DESCRIPTION,
  PERSON_TOKEN_TOMBSTONE,
  SECRET_NAMES,
  assertGitHubUserId,
  errorName,
  isScheduledForDeletion,
  parsePersonFirstStored,
  personAccountOrder,
  personFirstStoredTag,
  personStoredTag,
  personTokenFirstStored,
  type AuthMethod,
} from "@lgtmoose/config";
import {
  accountChanges,
  accountNotStored,
  accountsFull,
  newAccountName,
  nextAccountOrder,
  sortAccounts,
  storedAccountName,
  type AccountsOverview,
  type PersonAccount,
  type RemovedAccount,
  type ReorderResult,
} from "./accounts.js";
import {
  PersonTokenError,
  assertPersonCredentialsAllowed,
  normalizePersonCredential,
  personTokenFingerprint,
  type PersonAuthCheckOptions,
  type PersonCredential,
} from "./token.js";

/**
 * The secret name of one person's credential for one personal provider:
 * `lgtmoose/person/<github user id>/<provider id>`, and `/<n>` for their accounts past the first.
 */
export function personCredentialName(userId: number, providerId: string, account = 1): string {
  return SECRET_NAMES.personProvider(userId, providerId, account);
}

/**
 * The names a person's credential for `providerId` may be under, newest first: its own, and for
 * the deprecated personal Claude provider (`LEGACY_PERSONAL_PROVIDER_ID`) the old Claude-only
 * `lgtmoose/person/<github user id>`, read until `lgtmoose migrate person-secrets` moves it. That
 * one is their first account; the others have one name each.
 */
export function personCredentialNames(userId: number, providerId: string, account = 1): string[] {
  const name = personCredentialName(userId, providerId, account);
  return providerId === LEGACY_PERSONAL_PROVIDER_ID && account === 1
    ? [name, SECRET_NAMES.person(userId)]
    : [name];
}

/**
 * One person's own credentials, one per personal provider (`credentials: "personal"`), stored as
 * `lgtmoose/person/<github user id>/<provider id>`. Whoever calls this has already checked, with
 * the person's own GitHub token, that `userId` is theirs: the CLI (`lgtmoose auth <harness>
 * --mine`) and the dashboard's form (NIC-1231) both do. Nothing here ever returns or logs the
 * value.
 */
export interface PersonCredentialStore {
  /**
   * Stores the credential (trimmed and checked for its harness and auth) as the person's for
   * `credential.providerId`, replacing any earlier one. In a
   * compose secrets directory, `runnerCannotRead` lists the paths the runner (uid
   * `COMPOSE_RUNNER_UID`) can't read yet, when they couldn't be given to it: until they are
   * `chown`ed, reviews don't use the token. `tagged: false`: its tags weren't updated (the
   * login, and when it was first stored). `dateTagged: false`: only that date wasn't, so
   * its expiry counts from now (no store returns it now: one that can't read the tags fails). `firstStoredAt`: the same token was
   * stored again, and kept this earlier date as when it was first stored.
   */
  store(
    userId: number,
    login: string,
    credential: PersonCredential,
    token: string,
    options?: StoreOptions,
  ): Promise<StoreResult>;
  /**
   * Removes it. On AWS the value is first overwritten with `PERSON_TOKEN_TOMBSTONE`, which every
   * reader takes as no token, so LGTMoose stops using the token at once. The token's version then
   * loses its `AWSPREVIOUS` stage, best-effort, so nothing reads it by stage. Last, the secret is
   * scheduled for deletion, with a recovery window of `PERSON_RECOVERY_DAYS` (storing a token
   * within it restores the secret, holding the tombstone, before writing the new token). Until
   * then the token's version is still in the secret, readable by its version ID by whoever may
   * read the secret: removing doesn't revoke a token with the vendor. For the deprecated personal
   * Claude provider, the old Claude-only secret is removed too.
   */
  remove(userId: number, providerId: string, options?: RemoveOptions): Promise<RemoveOutcome>;
  /**
   * Whether one is stored for `providerId`, when, under which login and for which auth method.
   * Never the value.
   */
  describe(
    userId: number,
    providerId: string,
    account?: number,
  ): Promise<PersonCredentialInfo | undefined>;
}

/**
 * A person's several accounts for one provider (NIC-2618), on top of one account's store, remove
 * and describe. Refusals are `PersonAccountError`s, with nothing changed.
 */
export interface PersonAccountStore extends PersonCredentialStore {
  /** Every account stored for `providerId`, in the order reviews use them. */
  list(userId: number, providerId: string): Promise<PersonAccount[]>;
  /** The same, with the numbers that removed accounts still hold. */
  overview(
    userId: number,
    providerId: string,
    options?: OverviewOptions,
  ): Promise<AccountsOverview>;
  /**
   * Stores a further account, last in the order, under the lowest free number. It only creates:
   * a number another add takes meanwhile is passed over for the next, and on AWS a removed
   * account's isn't free until its secret is deleted. Except with no account stored at all and
   * the first removed: then it's `store`'s, which restores that one. Of two of those at once, the
   * last one's credential stands, perhaps under the other's name.
   */
  add(
    userId: number,
    login: string,
    credential: PersonCredential,
    token: string,
    options?: ChangeOptions & { name?: string | undefined },
  ): Promise<StoreResult & { account: number }>;
  /** Changes what the person calls one account. Its credential isn't touched. */
  rename(
    userId: number,
    providerId: string,
    account: number,
    name: string,
    options?: ChangeOptions,
  ): Promise<{ runnerCannotRead?: readonly string[] }>;
  /**
   * Puts the accounts in this order, by number; each stored one must be there once. A failure
   * part-way is in `failed`, with the order it left.
   */
  reorder(
    userId: number,
    providerId: string,
    order: readonly number[],
    options?: ChangeOptions,
  ): Promise<ReorderResult>;
}

export interface OverviewOptions {
  /**
   * False: on AWS, leave out when the current version was written (`versionStoredAt`, and the
   * `lastStoredAt` that comes from it) where the `firstStored` tag already gives `storedAt`. That
   * saves a `ListSecretVersionIds` call, of which AWS allows an account about 50 a second.
   */
  versionDates?: boolean;
}

/** What `store` says it did. */
export interface StoreResult {
  outcome: StoreOutcome;
  runnerCannotRead?: readonly string[];
  tagged?: false;
  dateTagged?: false;
  firstStoredAt?: Date;
}

export type StoreOutcome = "created" | "updated" | "restored";

export interface ChangeOptions {
  /**
   * When the caller must have its answer (ms since the epoch): the dashboard's Lambda's remaining
   * time. A store or remove that hasn't time for the calls it may need refuses before changing
   * anything (`PersonStoreNoTimeError`). Unset: no limit.
   */
  deadline?: number;
}

export interface StoreOptions extends ChangeOptions {
  /** Which of the person's accounts, by number; the first by default. */
  account?: number | undefined;
  /** Its name when nothing is stored there now. One that's replaced keeps its own. */
  name?: string | undefined;
  /**
   * Only replace: refuse (`not-stored`) when the account isn't stored, removed since perhaps, and
   * never restore it.
   */
  replace?: boolean | undefined;
}

export interface RemoveOptions extends ChangeOptions {
  /** Which of the person's accounts, by number; the first by default. */
  account?: number | undefined;
}

export type RemoveOutcome =
  /**
   * The tombstone landed: the token is no longer used. `scheduled: false` when the secret then
   * couldn't be scheduled for deletion; removing again schedules it.
   */
  | { status: "removed"; deletionDate?: Date; scheduled?: false }
  | { status: "already-removed" }
  | { status: "missing" };

export interface PersonCredentialInfo {
  /**
   * When this token was first stored, which its expiry counts from: storing the same token again
   * keeps it (the `firstStored` tag); without that tag, the current version's creation date.
   */
  storedAt: Date | undefined;
  /** When the current version was written, which a store of the same token moves on. */
  versionStoredAt?: Date | undefined;
  /**
   * When the person last stored it, the same token again included: an earlier cooldown no longer
   * counts, as for the broker (NIC-2576). Not when the broker stored a ChatGPT sign-in's refresh.
   */
  lastStoredAt?: Date | undefined;
  /** The login when it was stored, as tagged. */
  login: string | undefined;
  /**
   * The auth method it was stored for, as tagged. The old Claude-only secret is `oauth-token`.
   * Undefined when the tag is missing.
   */
  auth?: AuthMethod | undefined;
  /** It's the old Claude-only secret (`lgtmoose/person/<id>`), not yet migrated. */
  legacy?: true;
  /** What the person calls the account. For them alone: never log it. */
  name?: string | undefined;
  /** Its place among their accounts for the provider; without one, its number counts. */
  order?: number | undefined;
}

/**
 * The tags that set a person's secret's auth method alone. With the kind tag: the dashboard's role
 * may tag a person's secret only with it (`aws:RequestTag/lgtmoose:kind`).
 */
export function authTags(auth: string): { Key: string; Value: string }[] {
  return [
    { Key: PERSON_CREDENTIAL_TAGS.kind, Value: PERSON_CREDENTIAL_KIND },
    { Key: PERSON_CREDENTIAL_TAGS.auth, Value: auth },
  ];
}

/** An account's name and place, when it has them. */
interface Labels {
  name?: string | undefined;
  order?: number | undefined;
}

type Tags = readonly { Key?: string | undefined; Value?: string | undefined }[];

const tagValue = (tags: Tags | undefined, key: string) =>
  tags?.find((tag) => tag.Key === key)?.Value;

/**
 * The tags that give an account its name and place, where `existing` differ. An account removed
 * and stored anew under the same secret must not keep the old one's, and the dashboard's role
 * can't untag them, so a label it hasn't got is written empty, which readers take as none.
 */
function labelTags({ name, order }: Labels, existing: Tags = []): { Key: string; Value: string }[] {
  return [
    { Key: PERSON_CREDENTIAL_TAGS.name, Value: name ?? "" },
    { Key: PERSON_CREDENTIAL_TAGS.order, Value: order === undefined ? "" : String(order) },
  ].filter((tag) => tag.Value !== (tagValue(existing, tag.Key) ?? ""));
}

/** The tags on a person's credential's secret (`PERSON_CREDENTIAL_TAGS`). */
export function personCredentialTags(
  userId: number,
  login: string,
  credential: PersonCredential,
  /** The `firstStored` tag's value (`personFirstStoredTag`), when it's written. */
  firstStored?: string,
): { Key: string; Value: string }[] {
  return [
    { Key: PERSON_CREDENTIAL_TAGS.app, Value: "lgtmoose" },
    { Key: PERSON_CREDENTIAL_TAGS.kind, Value: PERSON_CREDENTIAL_KIND },
    { Key: PERSON_CREDENTIAL_TAGS.person, Value: String(assertGitHubUserId(userId)) },
    { Key: PERSON_CREDENTIAL_TAGS.login, Value: login },
    { Key: PERSON_CREDENTIAL_TAGS.provider, Value: credential.providerId },
    { Key: PERSON_CREDENTIAL_TAGS.harness, Value: credential.harness },
    { Key: PERSON_CREDENTIAL_TAGS.auth, Value: credential.auth },
    ...(firstStored === undefined
      ? []
      : [{ Key: PERSON_CREDENTIAL_TAGS.firstStored, Value: firstStored }]),
  ];
}

/**
 * A GitHub login: letters, digits and hyphens, not starting with a hyphen, up to 39 characters.
 * Enterprise Managed Users' logins add an underscore and the enterprise's short code
 * (`jdoe_acme`), so `_` is allowed too.
 */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;

/** The login, or a `PersonTokenError` saying why it can't be stored with a token. */
function checkLogin(login: string): string {
  if (!LOGIN.test(login)) {
    throw new PersonTokenError(
      "GitHub gave a login LGTMoose can't store a token under: it expects letters, digits, hyphens and underscores, up to 39 characters.",
    );
  }
  return login;
}

type Command =
  | CreateSecretCommand
  | DeleteSecretCommand
  | DescribeSecretCommand
  | ListSecretVersionIdsCommand
  | RestoreSecretCommand
  | TagResourceCommand
  | UntagResourceCommand
  | UpdateSecretCommand
  | UpdateSecretVersionStageCommand;

/** The part of SecretsManagerClient this uses, so tests can fake `send`. */
export interface PersonSecretsSender {
  send(
    command: Command,
    options?: { abortSignal?: AbortSignal },
  ): Promise<{
    DeletionDate?: Date | undefined;
    DeletedDate?: Date | undefined;
    Description?: string | undefined;
    VersionIdsToStages?: Record<string, string[]> | undefined;
    Tags?: { Key?: string | undefined; Value?: string | undefined }[] | undefined;
    Versions?: { VersionId?: string | undefined; CreatedDate?: Date | undefined }[] | undefined;
  }>;
}

/** People's tokens in AWS Secrets Manager. */
/** Waits before each DescribeSecret that checks whether a failed update landed. */
const LANDED_CHECK_WAITS_MS = [0, 300, 1000];

/**
 * After an UpdateSecret failed: did its version become current anyway? A timeout or a dropped
 * connection can fail a call AWS still applied, and DescribeSecret can lag, so it asks a few
 * times. True once it shows as current; undefined otherwise, since not seeing it doesn't prove it
 * isn't coming. As `versionLanded` in the CLI's provider store.
 */
export async function versionLanded(
  client: PersonSecretsSender,
  name: string,
  versionId: string,
  sleep: (ms: number) => Promise<void>,
  deadline?: number,
  callMs = 0,
  reserveCalls = 0,
): Promise<true | undefined> {
  for (const [attempt, wait] of LANDED_CHECK_WAITS_MS.entries()) {
    // The first check, with no wait, is always made when one call fits: what follows a check
    // that finds it landed needs less than what follows one that doesn't. Each later check, and
    // the calls kept back for after it (`undoRestore`'s, after a restore), must fit.
    const needs = attempt === 0 ? callMs : wait + (1 + reserveCalls) * callMs;
    if (deadline !== undefined && deadline - Date.now() < needs) break;
    if (attempt > 0) await sleep(wait);
    try {
      const { VersionIdsToStages } = await client.send(
        new DescribeSecretCommand({ SecretId: name }),
      );
      if (VersionIdsToStages?.[versionId]?.includes("AWSCURRENT")) return true;
    } catch {
      // No answer this time; ask again.
    }
  }
  return undefined;
}

/**
 * A store restored a removed secret, couldn't put the new token in, and couldn't schedule the
 * deletion again, and the secret doesn't hold the tombstone: it was removed before removals left
 * one (NIC-1231), so it holds the OLD token, live again. The person must remove it.
 */
export class OldTokenMayBeLiveError extends Error {
  constructor(name: string, cause: unknown) {
    super(
      `Restored ${name} but couldn't store the new token, and couldn't schedule its deletion ` +
        "again. It was removed before removals left a tombstone, so it may hold your OLD token, " +
        "in use again: remove it (lgtmoose auth remove --mine, or the dashboard).",
      { cause },
    );
    this.name = "OldTokenMayBeLiveError";
  }
}

/**
 * Secrets Manager didn't answer an add, and doesn't show the account: it may still appear, whole,
 * since one call writes all of it. Nothing else was changed.
 */
export class PersonAddUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super(
      "Secrets Manager didn't confirm that the account was stored. Your other accounts are as they " +
        "were. List your accounts: if it isn't there, it's safe to add it again.",
      { cause },
    );
    this.name = "PersonAddUnconfirmedError";
  }
}

/** There isn't time left for the calls a store or remove needs: nothing was changed. */
export class PersonStoreNoTimeError extends Error {
  constructor() {
    super("There isn't time to change the token safely now: nothing was changed. Try again.");
    this.name = "PersonStoreNoTimeError";
  }
}

/**
 * A removal of the personal Claude provider's credential removed its own secret but not the old
 * Claude-only one (`lgtmoose/person/<id>`). That one would be read again once the provider's own
 * is deleted, so the person is told to remove it again; a retry removes only what's left.
 */
export class PersonLegacyNotRemovedError extends Error {
  constructor(name: string, cause: unknown) {
    super(
      `Removed your credential, but not your old Claude token in ${name}, which reviews could ` +
        "use again once the new one is deleted. Remove it again (lgtmoose auth remove --mine, " +
        "or the dashboard).",
      { cause },
    );
    this.name = "PersonLegacyNotRemovedError";
  }
}

/**
 * A store restored a removed secret and couldn't put the new token in or schedule the deletion
 * again, and Secrets Manager didn't say what the secret now holds. It may be the tombstone (no
 * token) or, for a secret removed before tombstones, the old token: the person should check.
 */
export class PersonTokenStateUnknownError extends Error {
  constructor(name: string, cause: unknown, during: "store" | "remove" = "store") {
    super(
      during === "store"
        ? `Restored ${name} but couldn't store the new token or schedule its deletion again, ` +
            "and couldn't tell what it holds now. Check your token's state, and remove it if in " +
            "doubt (lgtmoose auth remove --mine, or the dashboard)."
        : `Couldn't confirm that ${name} no longer holds your token: Secrets Manager didn't ` +
            "answer in time. It may still be in use: remove it again (lgtmoose auth remove " +
            "--mine, or the dashboard).",
      { cause },
    );
    this.name = "PersonTokenStateUnknownError";
  }
}

/**
 * Whether a failed call may still have been applied: a timeout, an abort or a dropped
 * connection, or a server error. A refusal (throttling, a validation or access error) wasn't.
 */
function mayHaveLanded(error: unknown): boolean {
  const name = errorName(error) ?? "";
  if (
    [
      "PersonSecretsTimeoutError",
      "TimeoutError",
      "AbortError",
      "RequestTimeout",
      "RequestTimeoutException",
      "NetworkingError",
      "InternalServiceError",
    ].includes(name)
  ) {
    return true;
  }
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && ["ECONNRESET", "ETIMEDOUT", "EPIPE"].includes(code);
}

/**
 * What the secret holds, by its description (never its value): `scheduled` when it's scheduled
 * for deletion (a delete that failed but landed: nothing reads it), the tombstone a removal
 * leaves, something else, or `unknown` when Secrets Manager didn't answer.
 */
async function tombstoned(
  client: PersonSecretsSender,
  name: string,
): Promise<"scheduled" | "tombstone" | "other" | "unknown"> {
  try {
    const { DeletedDate, Description } = await client.send(
      new DescribeSecretCommand({ SecretId: name }),
    );
    // Before the description: an update that landed late leaves the new token's description on
    // a secret that a delete, landing late too, scheduled after all. That's safe.
    if (DeletedDate !== undefined) return "scheduled";
    return Description === PERSON_REMOVED_DESCRIPTION ? "tombstone" : "other";
  } catch {
    return "unknown";
  }
}

/**
 * Calls `undoRestore` may make: DeleteSecret, then, if that fails, a DescribeSecret.
 */
const UNDO_CALLS = 2;
/**
 * The most calls a store makes from restoring on: restore, the auth tag, update, at least one
 * check whether a failed update landed, and `undoRestore`'s. A store doesn't restore without time
 * for them all.
 */
const RESTORE_PATH_CALLS = 1 + 1 + 1 + 1 + UNDO_CALLS;
/** An existing secret, not restored: the auth tag, then the update. */
const UPDATE_PATH_CALLS = 2;
/** Before anything: create, then at least the restore and update. */
const STORE_FIRST_CALLS = 3;
/**
 * The most a removal needs before it can say where it stands: the tombstone, and then either
 * the delete, or, when the tombstone's write timed out, a check whether it landed and a look at
 * what the secret holds.
 */
const REMOVE_CALLS = 3;
/** Taking `AWSPREVIOUS` off the token's version: a DescribeSecret, then the stage change. */
const UNSTAGE_CALLS = 2;
/** What a removal logs when the token's version keeps `AWSPREVIOUS`. */
const KEEPS_PREVIOUS = "person token's earlier version keeps AWSPREVIOUS";

/** Where a store logs what went wrong without failing the call: never a value. */
export type PersonStoreWarn = (message: string, fields: Record<string, unknown>) => void;

/**
 * After the tombstone landed as version `tombstone`: takes `AWSPREVIOUS` off the version before
 * it (the token), so nothing reads the token by stage. Best-effort: the token is no longer used
 * either way, so a failure is only logged.
 */
async function unstagePrevious(
  client: PersonSecretsSender,
  name: string,
  tombstone: string,
  warn: PersonStoreWarn,
): Promise<void> {
  const kept = KEEPS_PREVIOUS;
  try {
    const { VersionIdsToStages } = await client.send(new DescribeSecretCommand({ SecretId: name }));
    const stages = VersionIdsToStages ?? {};
    // Not shown as current yet (DescribeSecret can lag): which version is the token's isn't known.
    if (!stages[tombstone]?.includes("AWSCURRENT")) {
      warn(kept, { secret: name, reason: "tombstone-not-current-yet" });
      return;
    }
    const previous = Object.entries(stages).find(
      ([id, names]) => id !== tombstone && names.includes("AWSPREVIOUS"),
    )?.[0];
    if (previous === undefined) return;
    await client.send(
      new UpdateSecretVersionStageCommand({
        SecretId: name,
        VersionStage: "AWSPREVIOUS",
        RemoveFromVersionId: previous,
      }),
    );
  } catch (error) {
    warn(kept, { secret: name, error: errorName(error) ?? "error" });
  }
}

/**
 * The restore may have worked, but the new token didn't land: schedule the deletion again. With
 * tombstones that's tidiness: the restored secret holds no token. If that fails, it depends on
 * what the secret holds: the tombstone (fine), anything else (removed before tombstones: the OLD
 * token may be live, `OldTokenMayBeLiveError`), or no answer (`PersonTokenStateUnknownError`).
 */
async function undoRestore(client: PersonSecretsSender, name: string, cause: unknown) {
  try {
    await client.send(
      new DeleteSecretCommand({ SecretId: name, RecoveryWindowInDays: PERSON_RECOVERY_DAYS }),
    );
  } catch (deleteError) {
    // Still scheduled: nothing was restored.
    if (isScheduledForDeletion(deleteError)) return;
    const holds = await tombstoned(client, name);
    if (holds === "scheduled" || holds === "tombstone") return;
    if (holds === "unknown") throw new PersonTokenStateUnknownError(name, cause);
    throw new OldTokenMayBeLiveError(name, cause);
  }
}

/** A call to Secrets Manager that took longer than its bound (`callTimeoutMs`). */
export class PersonSecretsTimeoutError extends Error {
  constructor(ms: number) {
    super(`Secrets Manager didn't answer within ${ms} ms.`);
    this.name = "PersonSecretsTimeoutError";
  }
}

/**
 * `client` with each call bounded to `ms`: aborted (the SDK's `abortSignal`) and rejected at
 * `ms`, whether or not the client gives up, so no call can outlast its caller's own deadline.
 */
export function boundedSender(
  client: PersonSecretsSender,
  ms: number | undefined,
): PersonSecretsSender {
  if (ms === undefined) return client;
  return {
    send(command) {
      const controller = new AbortController();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          controller.abort();
          reject(new PersonSecretsTimeoutError(ms));
        }, ms);
        client.send(command, { abortSignal: controller.signal }).then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (error: unknown) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      });
    },
  };
}

/**
 * People's credentials in AWS Secrets Manager. `removeSecret` removes one secret by name, as
 * `remove` does (the tombstone, then the deletion): `lgtmoose migrate person-secrets` uses it
 * for an old Claude-only secret it has copied.
 */
export type SecretsManagerPersonStore = PersonAccountStore & {
  removeSecret(name: string): Promise<RemoveOutcome>;
};

export function secretsManagerPersonStore(
  client: PersonSecretsSender,
  options: {
    sleep?: (ms: number) => Promise<void>;
    /**
     * The longest one Secrets Manager call may take (`boundedSender`). The dashboard sets it so
     * a whole store, including putting a restored secret back up for deletion, ends well inside
     * its Lambda's timeout (`PERSON_SECRETS_CALL_MS`). Unset: no bound, as for the CLI.
     */
    callTimeoutMs?: number;
    /** Logs what went wrong without failing the call (`console.warn` by default). */
    warn?: PersonStoreWarn;
    /** Whether Cloud mode is active (`isCloudModeEnv`). */
    cloud?: boolean;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): SecretsManagerPersonStore {
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const warn: PersonStoreWarn =
    options.warn ?? ((message, fields) => console.warn(message, JSON.stringify(fields)));
  const cloudCheck: PersonAuthCheckOptions = {
    ...(options.cloud === undefined ? {} : { cloud: options.cloud }),
    ...(options.env === undefined ? {} : { env: options.env }),
  };
  const sender = boundedSender(client, options.callTimeoutMs);
  const call = options.callTimeoutMs ?? 0;
  // Whether `calls` more calls fit before `deadline`, each at its bound. Without a deadline (the
  // CLI), always.
  const timeFor = (deadline: number | undefined, calls: number) =>
    deadline === undefined || deadline - Date.now() >= calls * call;
  const describe = async (
    userId: number,
    providerId: string,
    account = 1,
    options: OverviewOptions = {},
  ) => {
    const [own, legacy] = personCredentialNames(userId, providerId, account);
    const info = await describeOne(own!, options);
    // The old Claude-only name only while the provider's own was never made: one removed
    // (scheduled, or holding the tombstone) means none, never the old token again.
    if (info !== "missing" || legacy === undefined) return info === "missing" ? undefined : info;
    const old = await describeOne(legacy, options);
    return old === "missing" || old === undefined
      ? undefined
      : { ...old, auth: "oauth-token" as const, legacy: true as const };
  };
  const overview = async (
    userId: number,
    providerId: string,
    options: OverviewOptions = {},
  ): Promise<AccountsOverview> => {
    const removed: RemovedAccount[] = [];
    const accounts = await listAccounts(async (account) => {
      const [own, legacy] = personCredentialNames(userId, providerId, account);
      const info = await describeOne(own!, options, (freeAt) => removed.push({ account, freeAt }));
      return info === "missing" && legacy !== undefined
        ? describe(userId, providerId, account, options)
        : info;
    });
    return { accounts, removed: removed.toSorted((a, b) => a.account - b.account) };
  };
  const list = async (userId: number, providerId: string) =>
    (await overview(userId, providerId)).accounts;
  const store: SecretsManagerPersonStore = {
    async store(userId, login, credential, token, options = {}) {
      const { deadline, account } = options;
      assertPersonCredentialsAllowed(cloudCheck);
      const name = personCredentialName(userId, credential.providerId, account);
      const value = normalizePersonCredential(
        credential.harness,
        credential.auth,
        token,
        cloudCheck,
      );
      const checkedLogin = checkLogin(login);
      const replace = options.replace === true;
      const replaced = replace ? await describe(userId, credential.providerId, account) : undefined;
      if (replace && replaced === undefined) throw accountNotStored();
      // What AWS says when the account was removed after that look.
      const orNotStored = (error: unknown) =>
        replace &&
        (isScheduledForDeletion(error) || errorName(error) === "ResourceNotFoundException")
          ? accountNotStored()
          : error;
      // Never the token: 12 hex characters of its hash, to tell whether it's stored again.
      const fingerprint = personTokenFingerprint(value, name);
      // Our own version id, so a failed call can be checked for whether it landed anyway, and
      // the `firstStored` tag can say which version it describes.
      const versionId = randomUUID();
      const tagsWith = (firstStoredAt: Date) =>
        personCredentialTags(
          userId,
          checkedLogin,
          credential,
          personFirstStoredTag(fingerprint, firstStoredAt, versionId),
        );
      const description = describesCredential(userId, login, credential);
      // Create, restore and update, at least.
      if (!timeFor(deadline, STORE_FIRST_CALLS)) throw new PersonStoreNoTimeError();
      let outcome: StoreOutcome = "updated";
      // One to replace has its secret, unless it's still under the old Claude-only name.
      if (!replace || replaced?.legacy === true) {
        try {
          await sender.send(
            new CreateSecretCommand({
              Name: name,
              SecretString: value,
              Description: description,
              ClientRequestToken: versionId,
              Tags: [...tagsWith(new Date()), ...labelTags(options)],
            }),
          );
          return { outcome: "created" };
        } catch (error) {
          const scheduled = isScheduledForDeletion(error);
          if (errorName(error) !== "ResourceExistsException" && !scheduled) throw error;
          if (scheduled) outcome = "restored";
        }
      }
      // Its tags first: the broker takes the auth method from its tag, so a store that changes
      // the method tags it before the value, and a failed or skipped tag changes nothing. They
      // also hold the same token's first date (`firstStored`). Describing works on a secret
      // scheduled for deletion.
      if (
        !timeFor(deadline, 1 + (outcome === "restored" ? RESTORE_PATH_CALLS : UPDATE_PATH_CALLS))
      ) {
        throw new PersonStoreNoTimeError();
      }
      // Unreadable, the store is refused, nothing changed: without the method stored now, a
      // new one tagged first couldn't be put back if the value then didn't land.
      const found = await sender
        .send(new DescribeSecretCommand({ SecretId: name }))
        .catch((error: unknown) => {
          throw orNotStored(error);
        });
      if (
        replace &&
        (found.DeletedDate !== undefined || found.Description === PERSON_REMOVED_DESCRIPTION)
      ) {
        throw accountNotStored();
      }
      const existing = found.Tags ?? [];
      const previousAuth = tagValue(existing, PERSON_CREDENTIAL_TAGS.auth);
      // Stored anew after a removal: it doesn't take the removed account's name or place.
      const anew = outcome === "restored" || found.Description === PERSON_REMOVED_DESCRIPTION;
      const labels = anew ? labelTags(options, existing) : [];
      const retag = previousAuth !== credential.auth;
      let firstStoredAt = new Date();
      // The same token's earlier first date, when one was found and kept.
      let kept: Date | undefined;
      // A tag with another fingerprint is another token's (or, written before fingerprints were
      // keyed per secret, unreadable as this one's): this token starts its date now.
      const earlier = parsePersonFirstStored(
        existing.find((tag) => tag.Key === PERSON_CREDENTIAL_TAGS.firstStored)?.Value,
      );
      if (earlier?.fingerprint === fingerprint) {
        firstStoredAt = earlier.at;
        kept = earlier.at;
      }
      // After a new method was tagged but its value didn't land: the old method's tag back, so the
      // old value still reads, or none when it had none. A restored secret goes back up for
      // deletion instead.
      const putBackAuth = async () => {
        if (outcome !== "updated" || !retag) return;
        if (!timeFor(deadline, 1)) return;
        try {
          await sender.send(
            previousAuth === undefined
              ? new UntagResourceCommand({
                  SecretId: name,
                  TagKeys: [PERSON_CREDENTIAL_TAGS.auth],
                })
              : new TagResourceCommand({
                  SecretId: name,
                  Tags: authTags(previousAuth),
                }),
          );
        } catch (error) {
          warn("Couldn't put back the auth method's tag after a failed store", {
            secret: name,
            error: errorName(error),
          });
        }
      };
      // A secret scheduled for deletion can't take a new value (Secrets Manager refuses any change
      // to it but a restore), so it's restored first, then updated. Removing a token overwrote it
      // with the tombstone first, so what a restore brings back is no token: a store killed or
      // failed after it leaves no token, never the old one. Only a secret removed before
      // tombstones (NIC-1231) brings an old token back, and `undoRestore` deals with that.
      if (outcome === "restored") {
        // Every call the restore path may make (`RESTORE_PATH_CALLS`), or nothing is restored.
        if (!timeFor(deadline, RESTORE_PATH_CALLS)) throw new PersonStoreNoTimeError();
        try {
          await sender.send(new RestoreSecretCommand({ SecretId: name }));
        } catch (error) {
          // It may have restored anyway (a timeout): put it back up for deletion.
          await undoRestore(sender, name, error);
          throw error;
        }
      }
      if (retag || labels.length > 0) {
        if (outcome === "updated" && !timeFor(deadline, UPDATE_PATH_CALLS)) {
          throw new PersonStoreNoTimeError();
        }
        try {
          await sender.send(
            new TagResourceCommand({
              SecretId: name,
              Tags: [...authTags(credential.auth), ...labels],
            }),
          );
        } catch (error) {
          // It may have landed anyway (a timeout).
          if (outcome === "restored") await undoRestore(sender, name, error);
          else await putBackAuth();
          throw orNotStored(error);
        }
      }
      try {
        await sender.send(
          new UpdateSecretCommand({
            SecretId: name,
            SecretString: value,
            Description: description,
            ClientRequestToken: versionId,
          }),
        );
      } catch (error) {
        // It may have landed anyway (a timeout, a dropped connection): then all is well. If not,
        // a restored secret goes back up for deletion: it holds no token (the tombstone), or,
        // removed before tombstones, possibly the old one. An existing one gets its method back.
        // Time is kept back for `undoRestore`, or for putting the method back.
        let reserve = 0;
        if (outcome === "restored") reserve = UNDO_CALLS;
        else if (retag) reserve = 1;
        const landed = await versionLanded(sender, name, versionId, sleep, deadline, call, reserve);
        if (landed !== true) {
          if (outcome === "restored") await undoRestore(sender, name, error);
          else await putBackAuth();
          throw orNotStored(error);
        }
      }
      // The token is stored, under its method. Then the rest of its tags: the login may have
      // changed since it was first stored, and `firstStored` keeps the date the same token was
      // first stored (its expiry counts from then), or starts it now for a new token. Either way a
      // failed or skipped tag is said in `tagged`: the login on it may be old, and the date falls
      // back to this version's.
      if (!timeFor(deadline, 1)) return { outcome, tagged: false };
      try {
        await sender.send(
          new TagResourceCommand({
            SecretId: name,
            Tags: tagsWith(firstStoredAt),
          }),
        );
      } catch {
        return { outcome, tagged: false };
      }
      // Only once the tag holding it was written.
      return kept === undefined ? { outcome } : { outcome, firstStoredAt: kept };
    },
    async remove(userId, providerId, options = {}) {
      const names = personCredentialNames(userId, providerId, options.account);
      // Time for every name's removal, or none is started.
      if (!timeFor(options.deadline, names.length * REMOVE_CALLS)) {
        throw new PersonStoreNoTimeError();
      }
      // Each name on its own: one that fails doesn't stop the other. Either failing is thrown:
      // reviews read the old Claude-only name again once the provider's own is deleted, so it
      // must go too. A retry finds the removed one already removed.
      const outcomes: RemoveOutcome[] = [];
      const failures: { name: string; error: unknown }[] = [];
      for (const name of names) {
        try {
          outcomes.push(await removeOne(name, options));
        } catch (error) {
          failures.push({ name, error });
        }
      }
      const [failed] = failures;
      if (failed === undefined) return combineRemoves(outcomes);
      if (failed.name !== names[0])
        throw new PersonLegacyNotRemovedError(failed.name, failed.error);
      throw failed.error;
    },
    removeSecret: (name) => removeOne(name, {}),
    describe,
    list,
    overview,
    async add(userId, login, credential, token, { deadline, name } = {}) {
      assertPersonCredentialsAllowed(cloudCheck);
      const value = normalizePersonCredential(
        credential.harness,
        credential.auth,
        token,
        cloudCheck,
      );
      checkLogin(login);
      const create = (account: number, labels: Labels) =>
        createOne(userId, login, credential, value, account, labels, deadline);
      let before = await overview(userId, credential.providerId);
      let labels = newLabels(before, name);
      if (before.accounts.length === 0) {
        const first = await create(1, { name: labels.name });
        if (first !== undefined) return { ...first, account: 1 };
        // Removed, or another add's by now.
        before = await overview(userId, credential.providerId);
        labels = newLabels(before, name);
        if (before.accounts.length === 0 && before.removed.some(({ account }) => account === 1)) {
          const options = { name: labels.name, ...(deadline === undefined ? {} : { deadline }) };
          const result = await store.store(userId, login, credential, token, options);
          return { ...result, account: 1 };
        }
      }
      for (const account of freeNumbers(before)) {
        const result = await create(account, labels);
        if (result !== undefined) return { ...result, account };
      }
      // Full from the start, or since: other adds took what was free.
      throw accountsFull(await overview(userId, credential.providerId));
    },
    ...accountChanges({
      list,
      timeFor(deadline, calls) {
        if (!timeFor(deadline, calls)) throw new PersonStoreNoTimeError();
      },
      async label(userId, providerId, account, key, value) {
        await sender.send(
          new TagResourceCommand({
            SecretId: personCredentialName(userId, providerId, account),
            // With the kind tag, as `authTags`.
            Tags: [
              { Key: PERSON_CREDENTIAL_TAGS.kind, Value: PERSON_CREDENTIAL_KIND },
              { Key: PERSON_CREDENTIAL_TAGS[key], Value: value },
            ],
          }),
        );
        return [];
      },
    }),
  };
  return store;

  /**
   * Creates the secret for account `account`, its name and place in the same call: undefined when
   * there is one already, stored or removed, which stays as it is.
   */
  async function createOne(
    userId: number,
    login: string,
    credential: PersonCredential,
    value: string,
    account: number,
    labels: Labels,
    deadline: number | undefined,
  ): Promise<StoreResult | undefined> {
    const name = personCredentialName(userId, credential.providerId, account);
    // The create, and a check whether it landed when it isn't answered.
    if (!timeFor(deadline, 2)) throw new PersonStoreNoTimeError();
    const versionId = randomUUID();
    const firstStored = personFirstStoredTag(
      personTokenFingerprint(value, name),
      new Date(),
      versionId,
    );
    try {
      await sender.send(
        new CreateSecretCommand({
          Name: name,
          SecretString: value,
          Description: describesCredential(userId, login, credential),
          ClientRequestToken: versionId,
          Tags: [
            ...personCredentialTags(userId, login, credential, firstStored),
            ...labelTags(labels),
          ],
        }),
      );
    } catch (error) {
      if (errorName(error) === "ResourceExistsException" || isScheduledForDeletion(error)) {
        return undefined;
      }
      if (!mayHaveLanded(error)) throw error;
      const landed = await versionLanded(sender, name, versionId, sleep, deadline, call);
      if (landed !== true) throw new PersonAddUnconfirmedError(error);
    }
    return { outcome: "created" };
  }

  async function removeOne(name: string, { deadline }: ChangeOptions): Promise<RemoveOutcome> {
    // The tombstone, then the delete.
    if (!timeFor(deadline, REMOVE_CALLS)) throw new PersonStoreNoTimeError();
    // First overwrite the token with the tombstone, so that restoring the secret (a store
    // within the recovery window) never brings the token back. If that fails, nothing is
    // deleted: the failure is reported, and the token stays as it was.
    const tombstone = randomUUID();
    try {
      await sender.send(
        new UpdateSecretCommand({
          SecretId: name,
          SecretString: PERSON_TOKEN_TOMBSTONE,
          Description: PERSON_REMOVED_DESCRIPTION,
          ClientRequestToken: tombstone,
        }),
      );
    } catch (error) {
      if (errorName(error) === "ResourceNotFoundException") return { status: "missing" };
      if (isScheduledForDeletion(error)) return { status: "already-removed" };
      // A refusal changed nothing: say so. A timeout or a dropped connection may have landed.
      if (!mayHaveLanded(error)) throw error;
      // Keeping back the delete's call.
      const landed = await versionLanded(sender, name, tombstone, sleep, deadline, call, 1);
      if (landed !== true) {
        // Not confirmed. If the secret holds the tombstone after all (by its description),
        // the token is no longer used: removed, though not scheduled. Otherwise it may still
        // be in use, and that is what the person is told.
        const holds = await tombstoned(sender, name);
        if (holds === "scheduled") return { status: "already-removed" };
        if (holds !== "tombstone") throw new PersonTokenStateUnknownError(name, error, "remove");
        // It holds the tombstone: schedule the deletion too, with time for it.
        if (timeFor(deadline, 1)) {
          try {
            const { DeletionDate } = await sender.send(
              new DeleteSecretCommand({
                SecretId: name,
                RecoveryWindowInDays: PERSON_RECOVERY_DAYS,
              }),
            );
            return {
              status: "removed",
              ...(DeletionDate === undefined ? {} : { deletionDate: DeletionDate }),
            };
          } catch {
            // Not scheduled: said below.
          }
        }
        warn("person token tombstoned but not scheduled for deletion", {
          secret: name,
          error: errorName(error) ?? "error",
        });
        return { status: "removed", scheduled: false };
      }
    }
    // Before the delete, since a secret scheduled for deletion takes no change; and only with
    // time left for it and the delete.
    if (timeFor(deadline, UNSTAGE_CALLS + 1)) {
      await unstagePrevious(sender, name, tombstone, warn);
    } else {
      warn(KEEPS_PREVIOUS, { secret: name, reason: "no-time" });
    }
    try {
      const { DeletionDate } = await sender.send(
        new DeleteSecretCommand({ SecretId: name, RecoveryWindowInDays: PERSON_RECOVERY_DAYS }),
      );
      return {
        status: "removed",
        ...(DeletionDate === undefined ? {} : { deletionDate: DeletionDate }),
      };
    } catch (error) {
      if (errorName(error) === "ResourceNotFoundException") return { status: "missing" };
      if (isScheduledForDeletion(error)) return { status: "already-removed" };
      // The tombstone landed, so the token is no longer used, whatever the delete did.
      // Removing again schedules it.
      warn("person token tombstoned but not scheduled for deletion", {
        secret: name,
        error: errorName(error) ?? "error",
      });
      return { status: "removed", scheduled: false };
    }
  }

  /** One name's credential: undefined when it holds none, "missing" when there's no secret. */
  async function describeOne(
    name: string,
    { versionDates = true }: OverviewOptions,
    /** Told of a removed one, and when its name is free again, unless that isn't scheduled. */
    onRemoved: (freeAt: Date | undefined) => void = () => undefined,
  ): Promise<PersonCredentialInfo | "missing" | undefined> {
    let secret;
    try {
      secret = await sender.send(new DescribeSecretCommand({ SecretId: name }));
    } catch (error) {
      if (errorName(error) === "ResourceNotFoundException") return "missing";
      throw error;
    }
    // Scheduled for deletion, or a tombstone a removal left (restored by a store that then
    // failed): no token.
    if (secret.DeletedDate !== undefined || secret.Description === PERSON_REMOVED_DESCRIPTION) {
      onRemoved(secret.DeletedDate === undefined ? undefined : freeAgainAt(secret.DeletedDate));
      return undefined;
    }
    const current = currentVersion(secret.VersionIdsToStages);
    if (current === undefined) return undefined;
    // The tag's date counts only while it names the current version (`personTokenFirstStored`).
    const tagged = personTokenFirstStored(secret.Tags, current, undefined);
    const versionStoredAt =
      versionDates || tagged === undefined ? await versionCreatedAt(name, current) : undefined;
    const auth = tagValue(secret.Tags, PERSON_CREDENTIAL_TAGS.auth) as AuthMethod | undefined;
    const label = storedAccountName(tagValue(secret.Tags, PERSON_CREDENTIAL_TAGS.name));
    const order = personAccountOrder(tagValue(secret.Tags, PERSON_CREDENTIAL_TAGS.order));
    return {
      storedAt: tagged ?? versionStoredAt,
      versionStoredAt,
      lastStoredAt: auth === "chatgpt-login" ? personStoredTag(secret.Tags) : versionStoredAt,
      login: tagValue(secret.Tags, PERSON_CREDENTIAL_TAGS.login),
      auth,
      ...(label === undefined ? {} : { name: label }),
      ...(order === undefined ? {} : { order }),
    };
  }

  /**
   * When a version was written: undefined when it isn't known, as for someone who may not list
   * versions. That's for the dates alone, so it must not stop them removing a token.
   */
  async function versionCreatedAt(name: string, version: string): Promise<Date | undefined> {
    try {
      const { Versions } = await sender.send(
        new ListSecretVersionIdsCommand({ SecretId: name, IncludeDeprecated: false }),
      );
      return Versions?.find(({ VersionId }) => VersionId === version)?.CreatedDate;
    } catch (error) {
      if (errorName(error) === "AccessDeniedException") return undefined;
      throw error;
    }
  }
}

/** The description of a secret holding a person's credential. */
function describesCredential(userId: number, login: string, credential: PersonCredential): string {
  return (
    `${credential.harness} ${credential.auth} of GitHub user ${userId} (${login}) for ` +
    `provider ${credential.providerId}, for reviews of their own pull requests. Written by ` +
    "lgtmoose auth --mine; read by the credential broker only."
  );
}

function currentVersion(stages: Record<string, string[]> | undefined): string | undefined {
  return Object.entries(stages ?? {}).find(([, names]) => names.includes("AWSCURRENT"))?.[0];
}

const ACCOUNT_NUMBERS = Array.from({ length: MAX_PERSON_ACCOUNTS }, (_, i) => i + 1);

/**
 * When a removed secret's name is free again, at the earliest, from its `DeletedDate`. AWS's docs
 * give that both as the date of the deletion's request and as the date it's scheduled for: one
 * that has passed is the request's, and the recovery window follows it.
 */
function freeAgainAt(deleted: Date): Date {
  return deleted.getTime() > Date.now()
    ? deleted
    : new Date(deleted.getTime() + PERSON_RECOVERY_DAYS * 24 * 60 * 60 * 1000);
}

/** A new account's name, checked, and its place, last. */
function newLabels({ accounts }: AccountsOverview, name: string | undefined): Labels {
  return {
    name: name === undefined ? undefined : newAccountName(accounts, name),
    order: nextAccountOrder(accounts),
  };
}

/** The numbers an add may create, lowest first. */
function freeNumbers({ accounts, removed }: AccountsOverview): number[] {
  const held = new Set([...accounts, ...removed].map(({ account }) => account));
  return ACCOUNT_NUMBERS.filter((number) => !held.has(number));
}

/** Every account `describe` finds, in the order reviews use them. */
async function listAccounts(
  describe: (account: number) => Promise<PersonCredentialInfo | "missing" | undefined>,
): Promise<PersonAccount[]> {
  const found = await Promise.all(
    ACCOUNT_NUMBERS.map(async (account) => {
      const info = await describe(account);
      return info === undefined || info === "missing" ? [] : [{ ...info, account }];
    }),
  );
  return sortAccounts(found.flat());
}

/**
 * One removal's outcome from several names' (a person's credential, and for the deprecated
 * personal Claude provider its old secret too): removed when any was, with the first deletion
 * date, and `scheduled: false` when any wasn't scheduled; else already removed when any was;
 * else missing.
 */
function combineRemoves(outcomes: readonly RemoveOutcome[]): RemoveOutcome {
  const removed = outcomes.filter(
    (outcome): outcome is Extract<RemoveOutcome, { status: "removed" }> =>
      outcome.status === "removed",
  );
  if (removed.length > 0) {
    const date = removed.find((outcome) => outcome.deletionDate !== undefined)?.deletionDate;
    return {
      status: "removed",
      ...(date === undefined ? {} : { deletionDate: date }),
      ...(removed.some((outcome) => outcome.scheduled === false) ? { scheduled: false } : {}),
    };
  }
  if (outcomes.some((outcome) => outcome.status === "already-removed")) {
    return { status: "already-removed" };
  }
  return { status: "missing" };
}

/**
 * The file a person's credential is kept in under docker compose: its secret name with `/`
 * written as `__` (`lgtmoose__person__<id>__<provider id>`), as for every secret there. The
 * login and the auth method go beside it, in `<file>.login` and `<file>.auth`, and an account's
 * name and place in `<file>.name` and `<file>.order`, since a file has no tags. Without a
 * provider id, the deprecated Claude-only file (`lgtmoose__person__<id>`).
 */
export function personSecretFile(
  dir: string,
  userId: number,
  providerId?: string,
  account = 1,
): string {
  const name =
    providerId === undefined
      ? SECRET_NAMES.person(userId)
      : personCredentialName(userId, providerId, account);
  return join(dir, name.replaceAll("/", "__"));
}

/** The files a person's credential for `providerId` may be in, newest first (`personCredentialNames`). */
function personSecretFiles(
  dir: string,
  userId: number,
  providerId: string,
  account?: number,
): string[] {
  return personCredentialNames(userId, providerId, account).map((name) =>
    join(dir, name.replaceAll("/", "__")),
  );
}

async function replaceFile(file: string, body: string): Promise<void> {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temporary, body, { mode: 0o600 });
  await rename(temporary, file);
}

/** The files beside a credential's, by suffix. */
const BESIDE = ["login", "auth", "name", "order"] as const;

const fileExists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

/** The uid the compose runner and dashboard run as (`apps/control/Dockerfile`). */
export const COMPOSE_RUNNER_UID = 10001;

/** Who's writing, and how a file is given to the runner; the defaults are this process's. */
export interface SecretsDirOptions {
  /** This process's uid; undefined where the OS has none (Windows). */
  uid?: number | undefined;
  chown?: (path: string, uid: number, gid: number) => Promise<void>;
  /** Whether Cloud mode is active (`isCloudModeEnv`). */
  cloud?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Makes `paths` readable by the runner: as root, `chown`s them to it. Otherwise returns those it
 * can't read (a directory it can't enter, a file it can't read), to `chown` by hand.
 */
async function giveToRunner(
  paths: readonly { path: string; dir: boolean }[],
  options: SecretsDirOptions,
): Promise<string[]> {
  const uid = "uid" in options ? options.uid : process.getuid?.();
  if (uid === undefined || uid === COMPOSE_RUNNER_UID) return [];
  if (uid === 0) {
    const give = options.chown ?? chown;
    for (const { path } of paths) await give(path, COMPOSE_RUNNER_UID, COMPOSE_RUNNER_UID);
    return [];
  }
  const blocked: string[] = [];
  for (const { path, dir } of paths) {
    const info = await stat(path);
    const others = dir ? 0o001 : 0o004;
    if (info.uid !== COMPOSE_RUNNER_UID && (info.mode & others) === 0) blocked.push(path);
  }
  return blocked;
}

/**
 * People's tokens in the docker compose secrets directory, which only the runner mounts. A write
 * creates the directory (mode 0700) if it's missing and replaces the file atomically (write, then
 * rename), with mode 0600, then gives it to the runner's uid (`giveToRunner`). A removal deletes
 * the file at once: there is no recovery window here.
 */
export function secretsDirPersonStore(
  dir: string,
  options: SecretsDirOptions = {},
): PersonAccountStore {
  const cloudCheck: PersonAuthCheckOptions = {
    ...(options.cloud === undefined ? {} : { cloud: options.cloud }),
    ...(options.env === undefined ? {} : { env: options.env }),
  };
  const describe = async (
    userId: number,
    providerId: string,
    account = 1,
  ): Promise<PersonCredentialInfo | undefined> => {
    const [own, legacy] = personSecretFiles(dir, userId, providerId, account);
    for (const file of [own, legacy]) {
      if (file === undefined) continue;
      let storedAt: Date;
      try {
        storedAt = (await stat(file)).mtime;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const beside = (suffix: string) =>
        readFile(`${file}.${suffix}`, "utf8").then(
          (text) => text.trim() || undefined,
          () => undefined,
        );
      const login = await beside("login");
      if (file === legacy) {
        return { storedAt, lastStoredAt: storedAt, login, auth: "oauth-token", legacy: true };
      }
      const auth = (await beside("auth")) as AuthMethod | undefined;
      // A refresh writes the value's file only, never the method's.
      const lastStoredAt = auth === "chatgpt-login" ? (await stat(`${file}.auth`)).mtime : storedAt;
      const name = storedAccountName(await beside("name"));
      const order = personAccountOrder(await beside("order"));
      return {
        storedAt,
        lastStoredAt,
        login,
        ...(auth === undefined ? {} : { auth }),
        ...(name === undefined ? {} : { name }),
        ...(order === undefined ? {} : { order }),
      };
    }
    return undefined;
  };
  const list = (userId: number, providerId: string) =>
    listAccounts((account) => describe(userId, providerId, account));
  // A removal deletes the files at once, so it holds no number.
  const overview = async (userId: number, providerId: string): Promise<AccountsOverview> => ({
    accounts: await list(userId, providerId),
    removed: [],
  });
  const give = (files: readonly string[]) =>
    giveToRunner(
      [{ path: dir, dir: true }, ...files.map((path) => ({ path, dir: false }))],
      options,
    );
  /**
   * Writes a credential and the files beside it. `add`: only where there is none, else undefined,
   * nothing changed. The method's file comes first, and only one add can make it.
   */
  const write = async (
    file: string,
    login: string,
    credential: PersonCredential,
    token: string,
    labels: Labels,
    add: boolean,
  ): Promise<StoreResult | undefined> => {
    assertPersonCredentialsAllowed(cloudCheck);
    const value = normalizePersonCredential(credential.harness, credential.auth, token, cloudCheck);
    const name = checkLogin(login);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const existed = await fileExists(file);
    if (add && existed) return undefined;
    // The method first, as on AWS: the runner reads the value under it. A value that then
    // can't be written puts the old method back.
    const previousAuth = await readFile(`${file}.auth`, "utf8").catch(() => undefined);
    if (add) {
      try {
        await writeFile(`${file}.auth`, credential.auth, { mode: 0o600, flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
        throw error;
      }
    } else {
      await replaceFile(`${file}.auth`, credential.auth);
    }
    const written = [file, `${file}.login`, `${file}.auth`];
    try {
      // Its name and place, unless it replaces one, which keeps its own. A new one's value comes
      // last, so that it's stored whole or not at all.
      if (!existed) {
        await replaceFile(`${file}.login`, name);
        for (const key of ["name", "order"] as const) {
          const text = labels[key];
          if (text === undefined) await rm(`${file}.${key}`, { force: true });
          else {
            await replaceFile(`${file}.${key}`, String(text));
            written.push(`${file}.${key}`);
          }
        }
      }
      await replaceFile(file, value);
    } catch (error) {
      if (!existed) {
        for (const key of ["login", "name", "order"]) {
          await rm(`${file}.${key}`, { force: true }).catch(() => undefined);
        }
      }
      await (
        add || previousAuth === undefined
          ? rm(`${file}.auth`, { force: true })
          : replaceFile(`${file}.auth`, previousAuth)
      ).catch(() => undefined);
      throw error;
    }
    if (existed) await replaceFile(`${file}.login`, name);
    const blocked = await give(written);
    return {
      outcome: existed ? "updated" : "created",
      ...(blocked.length === 0 ? {} : { runnerCannotRead: blocked }),
    };
  };
  const store: PersonAccountStore = {
    async store(userId, login, credential, token, { account, name: label, replace } = {}) {
      if (
        replace === true &&
        (await describe(userId, credential.providerId, account)) === undefined
      ) {
        throw accountNotStored();
      }
      const file = personSecretFile(dir, userId, credential.providerId, account);
      const labels = { name: label };
      const result = await write(file, login, credential, token, labels, false);
      // Only an add is refused a file that's there.
      return result!;
    },
    async remove(userId, providerId, { account } = {}) {
      let removed = false;
      for (const file of personSecretFiles(dir, userId, providerId, account)) {
        const existed = await fileExists(file);
        await rm(file, { force: true });
        for (const suffix of BESIDE) await rm(`${file}.${suffix}`, { force: true });
        removed ||= existed;
      }
      return removed ? { status: "removed" } : { status: "missing" };
    },
    describe,
    list,
    overview,
    async add(userId, login, credential, token, { name } = {}) {
      const create = (account: number, labels: Labels) => {
        const file = personSecretFile(dir, userId, credential.providerId, account);
        return write(file, login, credential, token, labels, true);
      };
      let before = await overview(userId, credential.providerId);
      let labels = newLabels(before, name);
      if (before.accounts.length === 0) {
        const first = await create(1, { name: labels.name });
        if (first !== undefined) return { ...first, account: 1 };
        // Another add's by now.
        before = await overview(userId, credential.providerId);
        labels = newLabels(before, name);
      }
      for (const account of freeNumbers(before)) {
        const result = await create(account, labels);
        if (result !== undefined) return { ...result, account };
      }
      throw accountsFull(await overview(userId, credential.providerId));
    },
    ...accountChanges({
      list,
      timeFor: () => undefined,
      async label(userId, providerId, account, key, value) {
        const file = `${personSecretFile(dir, userId, providerId, account)}.${key}`;
        await replaceFile(file, value);
        return give([file]);
      },
    }),
  };
  return store;
}
