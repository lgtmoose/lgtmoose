import { readFile, readdir, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  ListSecretVersionIdsCommand,
  ListSecretsCommand,
  TagResourceCommand,
} from "@aws-sdk/client-secrets-manager";
import {
  LEGACY_PERSONAL_PROVIDER_ID,
  PERSON_CREDENTIAL_TAGS,
  PERSON_REMOVED_DESCRIPTION,
  PERSON_SECRET_PREFIX,
  isPersonTokenTombstone,
  parsePersonFirstStored,
  personFirstStoredTag,
  personTokenFirstStored,
} from "@lgtmoose/config";
import {
  personCredentialName,
  personCredentialTags,
  personSecretFile,
  secretsDirPersonStore,
  type SecretsDirOptions,
  type SecretsManagerPersonStore,
} from "./store.js";
import { personTokenFingerprint, type PersonCredential } from "./token.js";

/**
 * `lgtmoose migrate person-secrets`: copies each person's old Claude-only token
 * (`lgtmoose/person/<id>`, from `personalCredentials: { claude: true }`) to the deprecated
 * personal Claude provider's own name (`lgtmoose/person/<id>/<LEGACY_PERSONAL_PROVIDER_ID>`),
 * then removes the old one the usual way: the tombstone, then the deletion. When it was first
 * stored carries over, so the token's expiry warning still counts from then. A person who already
 * stored a new one keeps it; their old token is only removed.
 */

/** The deprecated personal Claude provider's credential, as the old secrets hold it. */
const LEGACY: PersonCredential = {
  providerId: LEGACY_PERSONAL_PROVIDER_ID,
  harness: "claude-code",
  auth: "oauth-token",
};

/** What a migration did, per person: never a value. */
export interface MigrateReport {
  migrated: number[];
  /** Already had a credential under the new name: the old one was only removed. */
  superseded: number[];
  skipped: { userId: number; reason: string }[];
  /** Migrated, but something after the copy didn't work: a person in `migrated` too. */
  warnings: { userId: number; reason: string }[];
}

/** An old Claude-only secret's name: `lgtmoose/person/<id>`, with nothing after the id. */
const OLD_NAME = /^lgtmoose\/person\/(\d{1,16})$/;

/** The calls a migration makes on top of a store's own. */
export interface MigrateSender {
  send(
    command:
      | ListSecretsCommand
      | DescribeSecretCommand
      | GetSecretValueCommand
      | TagResourceCommand
      | ListSecretVersionIdsCommand,
  ): Promise<{
    Versions?: { VersionId?: string | undefined; CreatedDate?: Date | undefined }[] | undefined;
    SecretList?: { Name?: string | undefined }[] | undefined;
    NextToken?: string | undefined;
    SecretString?: string | undefined;
    VersionId?: string | undefined;
    DeletedDate?: Date | undefined;
    Description?: string | undefined;
    VersionIdsToStages?: Record<string, string[]> | undefined;
    Tags?: { Key?: string | undefined; Value?: string | undefined }[] | undefined;
  }>;
}

async function oldSecretNames(client: MigrateSender): Promise<string[]> {
  const names: string[] = [];
  let next: string | undefined;
  do {
    const page = await client.send(
      new ListSecretsCommand({
        Filters: [{ Key: "name", Values: [PERSON_SECRET_PREFIX] }],
        ...(next === undefined ? {} : { NextToken: next }),
      }),
    );
    for (const secret of page.SecretList ?? []) {
      // The name filter also matches later words of a name: keep only the old shape.
      if (secret.Name !== undefined && OLD_NAME.test(secret.Name)) names.push(secret.Name);
    }
    next = page.NextToken;
  } while (next !== undefined);
  return names;
}

/** Whether the secret exists at all, removed or not. */
async function secretExists(client: MigrateSender, name: string): Promise<boolean> {
  try {
    await client.send(new DescribeSecretCommand({ SecretId: name }));
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === "ResourceNotFoundException") return false;
    throw error;
  }
}

/** Migrates every old Claude-only secret in Secrets Manager. */
export async function migratePersonSecrets(
  client: MigrateSender,
  store: SecretsManagerPersonStore,
): Promise<MigrateReport> {
  const report: MigrateReport = { migrated: [], superseded: [], skipped: [], warnings: [] };
  for (const oldName of await oldSecretNames(client)) {
    const userId = Number(OLD_NAME.exec(oldName)?.[1]);
    // One person's failure is theirs alone: said in the report, and on to the next.
    try {
      await migrateOne(client, store, report, oldName, userId);
    } catch (error) {
      report.skipped.push({ userId, reason: `failed (${errorName(error)})` });
    }
  }
  return report;
}

/** An error's name, or a file error's code (`EISDIR`), never its message. */
function errorName(error: unknown): string {
  if (!(error instanceof Error)) return "error";
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === "string" ? code : error.name;
}

async function migrateOne(
  client: MigrateSender,
  store: SecretsManagerPersonStore,
  report: MigrateReport,
  oldName: string,
  userId: number,
): Promise<void> {
  const old = await client.send(new DescribeSecretCommand({ SecretId: oldName }));
  // Removed already (scheduled, or holding the tombstone): nothing to copy.
  if (old.DeletedDate !== undefined || old.Description === PERSON_REMOVED_DESCRIPTION) return;
  const newName = personCredentialName(userId, LEGACY_PERSONAL_PROVIDER_ID);
  // They stored a new one since, even one removed since (scheduled, or holding the
  // tombstone): theirs stands, and the old token goes. A removed one is never brought back.
  if (await secretExists(client, newName)) {
    await store.removeSecret(oldName);
    report.superseded.push(userId);
    return;
  }
  const value = (await client.send(new GetSecretValueCommand({ SecretId: oldName }))).SecretString;
  if (value === undefined || isPersonTokenTombstone(value)) return;
  const login = old.Tags?.find((tag) => tag.Key === PERSON_CREDENTIAL_TAGS.login)?.Value;
  if (login === undefined) {
    report.skipped.push({ userId, reason: "its secret has no login tag" });
    return;
  }
  const oldCurrent = Object.entries(old.VersionIdsToStages ?? {}).find(([, stages]) =>
    stages.includes("AWSCURRENT"),
  )?.[0];
  // When this token was first stored: its tag (if it's this token's), else its version's date,
  // as the broker reads it (`currentSince`). Unreadable, the copy's age counts from now.
  let versionDate: Date | undefined;
  try {
    const { Versions } = await client.send(
      new ListSecretVersionIdsCommand({ SecretId: oldName, IncludeDeprecated: false }),
    );
    versionDate = Versions?.find((v) => v.VersionId === oldCurrent)?.CreatedDate;
  } catch {
    versionDate = undefined;
  }
  const tag = parsePersonFirstStored(
    old.Tags?.find((t) => t.Key === PERSON_CREDENTIAL_TAGS.firstStored)?.Value,
  );
  const firstStored =
    tag !== undefined && tag.fingerprint === personTokenFingerprint(value.trim(), oldName)
      ? personTokenFirstStored(old.Tags, oldCurrent, versionDate)
      : versionDate;
  try {
    await store.store(userId, login, LEGACY, value);
  } catch (error) {
    report.skipped.push({
      userId,
      reason: `couldn't be copied (${error instanceof Error ? error.name : "error"})`,
    });
    return;
  }
  if (firstStored !== undefined) {
    // The copy stands without its date (it then counts from now): said, and on to the next.
    try {
      const copied = await client.send(new DescribeSecretCommand({ SecretId: newName }));
      const version = Object.entries(copied.VersionIdsToStages ?? {}).find(([, stages]) =>
        stages.includes("AWSCURRENT"),
      )?.[0];
      if (version !== undefined) {
        await client.send(
          new TagResourceCommand({
            SecretId: newName,
            Tags: personCredentialTags(
              userId,
              login,
              LEGACY,
              personFirstStoredTag(
                personTokenFingerprint(value.trim(), newName),
                firstStored,
                version,
              ),
            ),
          }),
        );
      }
    } catch (error) {
      report.warnings.push({
        userId,
        reason:
          "copied, but the date it was first stored couldn't be carried over " +
          `(${error instanceof Error ? error.name : "error"})`,
      });
    }
  }
  // Copied: moved, whatever happens to the old one.
  report.migrated.push(userId);
  try {
    const removed = await store.removeSecret(oldName);
    if (removed.status === "removed" && removed.scheduled === false) {
      report.warnings.push({
        userId,
        reason: "copied, and the old secret holds the tombstone, but its deletion isn't scheduled",
      });
    }
  } catch (error) {
    report.warnings.push({
      userId,
      reason: `copied, but the old secret couldn't be removed (${errorName(error)})`,
    });
  }
}

/** An old Claude-only file under docker compose: `lgtmoose__person__<id>`. */
const OLD_FILE = /^lgtmoose__person__(\d{1,16})$/;

/**
 * Migrates every old Claude-only file in the compose people's secrets directory: copied to the
 * deprecated personal Claude provider's file, then the old one deleted.
 */
export async function migratePersonSecretFiles(
  dir: string,
  options: SecretsDirOptions = {},
): Promise<MigrateReport & { runnerCannotRead: string[] }> {
  const report = {
    migrated: [],
    superseded: [],
    skipped: [],
    warnings: [],
    runnerCannotRead: [],
  } as MigrateReport & {
    runnerCannotRead: string[];
  };
  const store = secretsDirPersonStore(dir, options);
  let files: string[];
  try {
    files = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return report;
    throw error;
  }
  for (const file of files) {
    const match = OLD_FILE.exec(file);
    if (match === null) continue;
    const userId = Number(match[1]);
    try {
      await migrateFile(store, report, dir, file, userId);
    } catch (error) {
      report.skipped.push({ userId, reason: `failed (${errorName(error)})` });
    }
  }
  return report;
}

async function migrateFile(
  store: ReturnType<typeof secretsDirPersonStore>,
  report: MigrateReport & { runnerCannotRead: string[] },
  dir: string,
  file: string,
  userId: number,
): Promise<void> {
  const old = join(dir, file);
  const current = await store.describe(userId, LEGACY_PERSONAL_PROVIDER_ID);
  if (current !== undefined && current.legacy !== true) {
    report.superseded.push(userId);
  } else {
    const value = await readFile(old, "utf8");
    const login = await readFile(`${old}.login`, "utf8").then(
      (text) => text.trim(),
      () => "",
    );
    if (login === "") {
      report.skipped.push({ userId, reason: "it has no login file" });
      return;
    }
    // Its age is the file's time: carried to the copy, or its expiry would count from now.
    const { mtime } = await stat(old);
    try {
      const stored = await store.store(userId, login, LEGACY, value);
      report.runnerCannotRead.push(...(stored.runnerCannotRead ?? []));
    } catch (error) {
      report.skipped.push({
        userId,
        reason: `couldn't be copied (${error instanceof Error ? error.name : "error"})`,
      });
      return;
    }
    const copy = personSecretFile(dir, userId, LEGACY_PERSONAL_PROVIDER_ID);
    try {
      for (const path of [copy, `${copy}.auth`, `${copy}.login`]) {
        await utimes(path, mtime, mtime);
      }
    } catch (error) {
      report.warnings.push({
        userId,
        reason:
          "copied, but the date it was first stored couldn't be carried over " +
          `(${error instanceof Error ? error.name : "error"})`,
      });
    }
    report.migrated.push(userId);
  }
  await rm(old, { force: true });
  await rm(`${old}.login`, { force: true });
}
