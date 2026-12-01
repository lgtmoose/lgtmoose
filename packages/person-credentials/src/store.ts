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
  UpdateSecretCommand,
} from "@aws-sdk/client-secrets-manager";
import {
  PERSON_CREDENTIAL_KIND,
  PERSON_CREDENTIAL_TAGS,
  PERSON_RECOVERY_DAYS,
  SECRET_NAMES,
  assertGitHubUserId,
} from "@lgtmoose/config";
import { PersonTokenError, normalizePersonToken } from "./token.js";

/**
 * One person's own Claude token (NIC-1230), stored as `lgtmoose/person/<github user id>`. Whoever
 * calls this has already checked, with the person's own GitHub token, that `userId` is theirs:
 * the CLI (`lgtmoose auth claude --mine`) and the dashboard's form (NIC-1231) both do. Nothing
 * here ever returns or logs the value.
 */
export interface PersonCredentialStore {
  /**
   * Stores the token (trimmed and checked) as the person's, replacing any earlier one. In a
   * compose secrets directory, `runnerCannotRead` lists the paths the runner (uid
   * `COMPOSE_RUNNER_UID`) can't read yet, when they couldn't be given to it: until they are
   * `chown`ed, reviews don't use the token.
   */
  store(
    userId: number,
    login: string,
    token: string,
  ): Promise<{ outcome: StoreOutcome; runnerCannotRead?: readonly string[] }>;
  /** Removes it: on AWS, scheduled for deletion and recoverable for `PERSON_RECOVERY_DAYS`. */
  remove(userId: number): Promise<RemoveOutcome>;
  /** Whether one is stored, when, and under which login. Never the value. */
  describe(userId: number): Promise<PersonCredentialInfo | undefined>;
}

export type StoreOutcome = "created" | "updated" | "restored";

export type RemoveOutcome =
  | { status: "removed"; deletionDate?: Date }
  | { status: "already-removed" }
  | { status: "missing" };

export interface PersonCredentialInfo {
  /** When the current value was stored (the current version's creation date). */
  storedAt: Date | undefined;
  /** The login when it was stored, as tagged. */
  login: string | undefined;
}

/** The tags on a person's token's secret (`PERSON_CREDENTIAL_TAGS`). */
export function personCredentialTags(
  userId: number,
  login: string,
): { Key: string; Value: string }[] {
  return [
    { Key: PERSON_CREDENTIAL_TAGS.app, Value: "lgtmoose" },
    { Key: PERSON_CREDENTIAL_TAGS.kind, Value: PERSON_CREDENTIAL_KIND },
    { Key: PERSON_CREDENTIAL_TAGS.person, Value: String(assertGitHubUserId(userId)) },
    { Key: PERSON_CREDENTIAL_TAGS.login, Value: login },
    { Key: PERSON_CREDENTIAL_TAGS.harness, Value: "claude-code" },
    { Key: PERSON_CREDENTIAL_TAGS.auth, Value: "oauth-token" },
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

function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

function scheduledForDeletion(error: unknown): boolean {
  return (
    errorName(error) === "InvalidRequestException" &&
    error instanceof Error &&
    /(scheduled|marked) for deletion/i.test(error.message)
  );
}

type Command =
  | CreateSecretCommand
  | DeleteSecretCommand
  | DescribeSecretCommand
  | ListSecretVersionIdsCommand
  | RestoreSecretCommand
  | TagResourceCommand
  | UpdateSecretCommand;

/** The part of SecretsManagerClient this uses, so tests can fake `send`. */
export interface PersonSecretsSender {
  send(
    command: Command,
    options?: { abortSignal?: AbortSignal },
  ): Promise<{
    DeletionDate?: Date | undefined;
    DeletedDate?: Date | undefined;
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
async function versionLanded(
  client: PersonSecretsSender,
  name: string,
  versionId: string,
  sleep: (ms: number) => Promise<void>,
): Promise<true | undefined> {
  for (const [attempt, wait] of LANDED_CHECK_WAITS_MS.entries()) {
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
 * The restore worked but the new token didn't land, so the OLD token is live again: schedule the
 * deletion again, with the same window, and say so. As `undoRestore` in the CLI's provider store.
 */
async function undoRestore(client: PersonSecretsSender, name: string, cause: unknown) {
  try {
    await client.send(
      new DeleteSecretCommand({ SecretId: name, RecoveryWindowInDays: PERSON_RECOVERY_DAYS }),
    );
  } catch (deleteError) {
    throw new Error(
      `Restored ${name} but couldn't store the new token, and scheduling its deletion again ` +
        `failed too (${errorName(deleteError) ?? "error"}). It holds the OLD token: remove it ` +
        "with lgtmoose auth remove --mine.",
      { cause },
    );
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

export function secretsManagerPersonStore(
  client: PersonSecretsSender,
  options: {
    sleep?: (ms: number) => Promise<void>;
    /**
     * The longest one Secrets Manager call may take (`boundedSender`). The dashboard sets it so
     * a whole store, including putting a restored secret back up for deletion, ends well inside
     * its Lambda's timeout (`DASHBOARD_STORE_BOUND_MS`). Unset: no bound, as for the CLI.
     */
    callTimeoutMs?: number;
  } = {},
): PersonCredentialStore {
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const sender = boundedSender(client, options.callTimeoutMs);
  return {
    async store(userId, login, token) {
      const name = SECRET_NAMES.person(userId);
      const value = normalizePersonToken(token);
      const tags = personCredentialTags(userId, checkLogin(login));
      const description =
        `Claude token of GitHub user ${userId} (${login}), for reviews of their own pull ` +
        "requests. Written by lgtmoose auth claude --mine; read by the credential broker only.";
      let outcome: StoreOutcome;
      try {
        await sender.send(
          new CreateSecretCommand({
            Name: name,
            SecretString: value,
            Description: description,
            Tags: tags,
          }),
        );
        return { outcome: "created" };
      } catch (error) {
        const scheduled = scheduledForDeletion(error);
        if (errorName(error) !== "ResourceExistsException" && !scheduled) throw error;
        outcome = scheduled ? "restored" : "updated";
      }
      // A secret scheduled for deletion can't take a new value (Secrets Manager refuses any change
      // to it but a restore), so it has to be restored first, holding the OLD token, and only then
      // updated. That window is kept short and bounded: every call is bounded (`callTimeoutMs`),
      // and a failed or timed-out update that didn't surely land schedules the deletion again
      // (`undoRestore`), all well inside the dashboard Lambda's timeout.
      if (outcome === "restored") {
        try {
          await sender.send(new RestoreSecretCommand({ SecretId: name }));
        } catch (error) {
          // It may have restored anyway (a timeout): put it back up for deletion. If it's still
          // scheduled, Secrets Manager says so, and nothing was restored.
          try {
            await sender.send(
              new DeleteSecretCommand({
                SecretId: name,
                RecoveryWindowInDays: PERSON_RECOVERY_DAYS,
              }),
            );
          } catch (deleteError) {
            if (!scheduledForDeletion(deleteError)) await undoRestore(sender, name, error);
          }
          throw error;
        }
      }
      // Our own version id, so a failed call can be checked for whether it landed anyway.
      const versionId = randomUUID();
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
        // It may have landed anyway (a timeout, a dropped connection): then all is well.
        if ((await versionLanded(sender, name, versionId, sleep)) !== true) {
          // A restored secret holds the OLD token, which may be why it was removed: unless the
          // new one surely landed, it's scheduled for deletion again, never left live.
          if (outcome === "restored") await undoRestore(sender, name, error);
          throw error;
        }
      }
      // The login may have changed since it was first stored.
      await sender.send(new TagResourceCommand({ SecretId: name, Tags: tags }));
      return { outcome };
    },
    async remove(userId) {
      const name = SECRET_NAMES.person(userId);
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
        if (scheduledForDeletion(error)) return { status: "already-removed" };
        throw error;
      }
    },
    async describe(userId) {
      const name = SECRET_NAMES.person(userId);
      let secret;
      try {
        secret = await sender.send(new DescribeSecretCommand({ SecretId: name }));
      } catch (error) {
        if (errorName(error) === "ResourceNotFoundException") return undefined;
        throw error;
      }
      if (secret.DeletedDate !== undefined) return undefined;
      const current = Object.entries(secret.VersionIdsToStages ?? {}).find(([, stages]) =>
        stages.includes("AWSCURRENT"),
      )?.[0];
      if (current === undefined) return undefined;
      const versions = await sender.send(
        new ListSecretVersionIdsCommand({ SecretId: name, IncludeDeprecated: false }),
      );
      return {
        storedAt: versions.Versions?.find((version) => version.VersionId === current)?.CreatedDate,
        login: secret.Tags?.find((tag) => tag.Key === PERSON_CREDENTIAL_TAGS.login)?.Value,
      };
    },
  };
}

/**
 * The file a person's token is kept in under docker compose: its secret name with `/` written
 * as `__` (`lgtmoose__person__<id>`), as for every secret there. The login goes beside it, in
 * `<file>.login`, since a file has no tags.
 */
export function personSecretFile(dir: string, userId: number): string {
  return join(dir, SECRET_NAMES.person(userId).replaceAll("/", "__"));
}

async function replaceFile(file: string, body: string): Promise<void> {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temporary, body, { mode: 0o600 });
  await rename(temporary, file);
}

/** The uid the compose runner and dashboard run as (`apps/control/Dockerfile`). */
export const COMPOSE_RUNNER_UID = 10001;

/** Who's writing, and how a file is given to the runner; the defaults are this process's. */
export interface SecretsDirOptions {
  /** This process's uid; undefined where the OS has none (Windows). */
  uid?: number | undefined;
  chown?: (path: string, uid: number, gid: number) => Promise<void>;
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
): PersonCredentialStore {
  return {
    async store(userId, login, token) {
      const file = personSecretFile(dir, userId);
      const value = normalizePersonToken(token);
      const name = checkLogin(login);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const existed = await stat(file).then(
        () => true,
        () => false,
      );
      await replaceFile(file, value);
      await replaceFile(`${file}.login`, name);
      const blocked = await giveToRunner(
        [
          { path: dir, dir: true },
          { path: file, dir: false },
          { path: `${file}.login`, dir: false },
        ],
        options,
      );
      return {
        outcome: existed ? "updated" : "created",
        ...(blocked.length === 0 ? {} : { runnerCannotRead: blocked }),
      };
    },
    async remove(userId) {
      const file = personSecretFile(dir, userId);
      const existed = await stat(file).then(
        () => true,
        () => false,
      );
      await rm(file, { force: true });
      await rm(`${file}.login`, { force: true });
      return existed ? { status: "removed" } : { status: "missing" };
    },
    async describe(userId) {
      const file = personSecretFile(dir, userId);
      let storedAt: Date;
      try {
        storedAt = (await stat(file)).mtime;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      const login = await readFile(`${file}.login`, "utf8").then(
        (text) => text.trim() || undefined,
        () => undefined,
      );
      return { storedAt, login };
    },
  };
}
