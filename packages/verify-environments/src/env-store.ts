import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  DescribeSecretCommand,
  ListSecretsCommand,
  PutSecretValueCommand,
  RestoreSecretCommand,
  TagResourceCommand,
} from "@aws-sdk/client-secrets-manager";
import {
  SECRET_NAMES,
  VERIFY_ENVIRONMENT_KIND,
  VERIFY_ENVIRONMENT_NAME,
  VERIFY_ENVIRONMENT_TAGS,
  VERIFY_LOGIN_PREFIX,
  VERIFY_RECOVERY_DAYS,
  parseVerifyEnvironmentValue,
  verifyEnvironmentPrefix,
  verifySecretFile,
} from "@lgtmoose/config";
import {
  CLI_CREDENTIALS_HINT,
  DEFINITE_CLIENT_ERRORS,
  awsError,
  awsMessage,
  awsReason,
  errorName,
  isScheduledForDeletion,
} from "./aws-errors.js";

/**
 * Where verify environments (NIC-1319) are stored: Secrets Manager in the deployment's region,
 * or docker compose's `secrets/verify/` directory. Only `lgtmoose verify env` writes them.
 * Listing shows names only: on AWS from tags, never reading a secret's value; under compose each
 * file is parsed and its values dropped at once, keeping only the names. `loginNames` reads the
 * same way.
 */

/** A stored verify environment: its name and its variables' names, never their values. */
export interface StoredVerifyEnvironment {
  environment: string;
  /** Variables' names, as far as they're known without reading values (see `keyCount`). */
  keys: string[];
  /** How many variables it has; more than `keys.length` when the tag couldn't hold every name. */
  keyCount: number | undefined;
  lastChanged: Date | undefined;
  /**
   * Why it couldn't be read, when it couldn't (docker compose: a file that isn't a stored
   * environment). Names the file, never its contents; `keys` is then empty.
   */
  unreadable?: string;
}

export type VerifyRemoveResult =
  /** Deleted at once (docker compose). */
  | { status: "removed" }
  /** Scheduled for deletion (AWS); `deletionDate` when AWS said. */
  | { status: "scheduled"; deletionDate?: Date }
  /** An earlier remove scheduled it already (AWS), and that schedule still applies. */
  | { status: "already-scheduled" }
  | { status: "missing" };

/**
 * The key of the environment store's put (NIC-1965). The package doesn't export it, so code
 * outside the package saves a whole environment only through `putVerifyEnvironment`, which runs
 * every refusal first. It isn't `Symbol.for`, so a store and `putVerifyEnvironment` must come from
 * the same copy of the package.
 */
export const putEnvironment: unique symbol = Symbol("putEnvironment");

export interface VerifyEnvStore {
  /** Where an environment lives, for messages: a secret's name and region, or a file. */
  where(repo: string, environment: string): string;
  /**
   * Creates or replaces one environment's variables, unchecked: `putVerifyEnvironment` checks
   * them first.
   */
  [putEnvironment](
    repo: string,
    environment: string,
    variables: Readonly<Record<string, string>>,
  ): Promise<{ outcome: "created" | "updated" | "restored" }>;
  /** A repository's environments, by name. */
  list(repo: string): Promise<StoredVerifyEnvironment[]>;
  /**
   * One environment's variables whose names start with `VERIFY_LOGIN_PREFIX` (NIC-1874), by name
   * only, as `list` reads names: what a scenario may type. Empty when it isn't stored, or is
   * scheduled for deletion.
   */
  loginNames(repo: string, environment: string): Promise<string[]>;
  /**
   * Files an interrupted `set` left behind (docker compose): they may hold values, so `list`
   * names them. Optional: AWS writes no such file.
   */
  leftovers?(repo: string): Promise<string[]>;
  /** Whether one environment is stored, scheduled for deletion by an earlier remove, or not there. */
  state(repo: string, environment: string): Promise<"stored" | "scheduled" | "missing">;
  remove(repo: string, environment: string, recoveryDays: number): Promise<VerifyRemoveResult>;
}

/** How long a removed environment can be restored on AWS (`VERIFY_RECOVERY_DAYS` in @lgtmoose/config). */
export { VERIFY_RECOVERY_DAYS };

/** A tag value's limit on Secrets Manager. */
const TAG_VALUE_MAX = 256;

/** As many whole names as fit in a tag, space-separated, in order. */
export function keysTag(keys: readonly string[]): string {
  let out = "";
  for (const key of keys) {
    const next = out === "" ? key : `${out} ${key}`;
    if (next.length > TAG_VALUE_MAX) break;
    out = next;
  }
  return out;
}

/** The names a scenario may type (`fromEnv`, NIC-1874): those with the login prefix. */
export function loginNamesOf(keys: readonly string[]): string[] {
  return keys.filter((key) => key.startsWith(VERIFY_LOGIN_PREFIX));
}

export function verifyEnvironmentTags(
  repo: string,
  environment: string,
  keys: readonly string[],
): { Key: string; Value: string }[] {
  return [
    { Key: VERIFY_ENVIRONMENT_TAGS.app, Value: "lgtmoose" },
    { Key: VERIFY_ENVIRONMENT_TAGS.kind, Value: VERIFY_ENVIRONMENT_KIND },
    { Key: VERIFY_ENVIRONMENT_TAGS.repo, Value: repo.toLowerCase() },
    { Key: VERIFY_ENVIRONMENT_TAGS.environment, Value: environment },
    { Key: VERIFY_ENVIRONMENT_TAGS.keys, Value: keysTag(keys) },
    { Key: VERIFY_ENVIRONMENT_TAGS.keyCount, Value: String(keys.length) },
    // Always written, empty when there are none: a later `set` replaces an earlier one's.
    { Key: VERIFY_ENVIRONMENT_TAGS.loginKeys, Value: keysTag(loginNamesOf(keys)) },
  ];
}

type Command =
  | CreateSecretCommand
  | DeleteSecretCommand
  | DescribeSecretCommand
  | ListSecretsCommand
  | PutSecretValueCommand
  | RestoreSecretCommand
  | TagResourceCommand;

interface SecretListEntry {
  Name?: string | undefined;
  Tags?: { Key?: string | undefined; Value?: string | undefined }[] | undefined;
  LastChangedDate?: Date | undefined;
  CreatedDate?: Date | undefined;
  DeletedDate?: Date | undefined;
}

/** The subset of SecretsManagerClient the store uses, so tests can fake `send`. */
export interface VerifySecretsSender {
  send(command: Command): Promise<{
    SecretList?: SecretListEntry[] | undefined;
    /** DescribeSecret's: the secret's tags. */
    Tags?: SecretListEntry["Tags"];
    NextToken?: string | undefined;
    DeletionDate?: Date | undefined;
    DeletedDate?: Date | undefined;
  }>;
}

export interface AwsVerifyEnvStoreOptions {
  /**
   * What an error adds when AWS found no usable credentials. Left out, the CLI's: sign in to AWS
   * (`CLI_CREDENTIALS_HINT`). The dashboard has no one to sign in, so it passes its own.
   */
  credentialsHint?: string;
}

/**
 * Creates the secret `name`, or replaces its value and tags, restoring it first when an earlier
 * removal scheduled its deletion. Never reads a value back. Shared by the environment store and
 * the per-variable secret store (NIC-1910).
 */
export async function storeSecret(
  client: VerifySecretsSender,
  region: string,
  hint: string,
  target: {
    name: string;
    value: string;
    tags: { Key: string; Value: string }[];
    description: string;
  },
): Promise<{ outcome: "created" | "updated" | "restored" }> {
  const { name, value, tags, description } = target;
  const failed = (what: string, error: unknown) =>
    awsError("Secrets Manager", region, what, error, hint);
  /**
   * The restore worked but storing the new values didn't, so the OLD values would be live
   * again: as `auth` does, schedule the deletion again. Only when AWS refused the values
   * outright: otherwise they may have landed, and deleting would remove them.
   */
  const undoRestore = async (secret: string, putError: unknown): Promise<Error> => {
    const reason = `AWS Secrets Manager (${region}) failed on storing ${secret}: ${awsMessage(putError, hint)}`;
    if (!DEFINITE_CLIENT_ERRORS.has(errorName(putError) ?? "")) {
      return new Error(
        `${reason} It was restored first, so it may hold its OLD values or the new ones. ` +
          "Run this again, or remove it.",
        { cause: putError },
      );
    }
    try {
      const { DeletionDate } = await client.send(
        new DeleteSecretCommand({
          SecretId: secret,
          RecoveryWindowInDays: VERIFY_RECOVERY_DAYS,
        }),
      );
      const when =
        DeletionDate === undefined
          ? `in ${VERIFY_RECOVERY_DAYS} days`
          : `on ${DeletionDate.toISOString().slice(0, 16).replace("T", " ")} UTC`;
      return new Error(
        `${reason} It was restored first, so it's been scheduled for deletion again, ${when}: ` +
          "its OLD values aren't used. The earlier removal's date isn't kept.",
        { cause: putError },
      );
    } catch (deleteError) {
      return new Error(
        `${reason} It was restored first, and scheduling its deletion again failed too ` +
          `(${awsReason(deleteError, hint)}): it holds its OLD values. Run this again, or remove it.`,
        { cause: putError },
      );
    }
  };
  try {
    await client.send(
      // No KmsKeyId: the AWS managed aws/secretsmanager key, used only through Secrets
      // Manager. A key of our own would need the CDK IAM scan (verify-runs.test.ts) to read
      // its key policy, which it doesn't (docs/verify.md, Security).
      new CreateSecretCommand({
        Name: name,
        SecretString: value,
        Description: description,
        Tags: tags,
        ClientRequestToken: randomUUID(),
      }),
    );
    return { outcome: "created" };
  } catch (error) {
    let outcome: "updated" | "restored";
    if (errorName(error) === "ResourceExistsException") {
      outcome = "updated";
    } else if (isScheduledForDeletion(error)) {
      try {
        await client.send(new RestoreSecretCommand({ SecretId: name }));
      } catch (restoreError) {
        throw failed(`restoring ${name}`, restoreError);
      }
      outcome = "restored";
    } else {
      throw failed(`creating ${name}`, error);
    }
    try {
      await client.send(
        new PutSecretValueCommand({
          SecretId: name,
          SecretString: value,
          ClientRequestToken: randomUUID(),
        }),
      );
    } catch (putError) {
      if (outcome !== "restored") throw failed(`storing ${name}`, putError);
      throw await undoRestore(name, putError);
    }
    try {
      await client.send(new TagResourceCommand({ SecretId: name, Tags: tags }));
    } catch (tagError) {
      // The values are stored, but the tags are the old ones until this is run again: `list`
      // shows the old names, and `loginNames` gives the planner the old sign-in names, so a
      // scenario can fill from a variable that's gone (`env_missing`).
      throw failed(`tagging ${name} (its values are stored; run this again)`, tagError);
    }
    return { outcome };
  }
}

export function awsVerifyEnvStore(
  client: VerifySecretsSender,
  region: string,
  options: AwsVerifyEnvStoreOptions = {},
): VerifyEnvStore {
  const hint = options.credentialsHint ?? CLI_CREDENTIALS_HINT;
  const failed = (what: string, error: unknown) =>
    awsError("Secrets Manager", region, what, error, hint);
  return {
    where: (repo, environment) =>
      `${SECRET_NAMES.verifyEnvironment(repo, environment)} (${region})`,
    async [putEnvironment](repo, environment, variables) {
      const name = SECRET_NAMES.verifyEnvironment(repo, environment);
      return storeSecret(client, region, hint, {
        name,
        value: JSON.stringify(variables),
        tags: verifyEnvironmentTags(repo, environment, Object.keys(variables)),
        description:
          `Verify environment "${environment}" for ${repo.toLowerCase()}: test or staging ` +
          "values only. Written by lgtmoose verify env set; read only by the verify runner.",
      });
    },
    async list(repo) {
      const prefix = verifyEnvironmentPrefix(repo);
      const found: StoredVerifyEnvironment[] = [];
      let token: string | undefined;
      do {
        let reply;
        try {
          reply = await client.send(
            new ListSecretsCommand({
              Filters: [{ Key: "name", Values: [prefix] }],
              ...(token === undefined ? {} : { NextToken: token }),
            }),
          );
        } catch (error) {
          throw failed(`listing ${prefix}*`, error);
        }
        for (const entry of reply.SecretList ?? []) {
          const environment = entry.Name?.startsWith(prefix)
            ? entry.Name.slice(prefix.length)
            : undefined;
          // ListSecrets' name filter isn't a strict prefix match (it ignores case, and matches
          // words inside a name too): keep only an environment right under this exact prefix.
          // A secret variable (NIC-1910) is under its environment's name, so it never is one.
          if (environment === undefined || !VERIFY_ENVIRONMENT_NAME.test(environment)) continue;
          // Defensive: ListSecrets leaves out secrets scheduled for deletion unless it's asked
          // for them (IncludePlannedDeletion, which this doesn't set).
          if (entry.DeletedDate !== undefined) continue;
          const tag = (key: string) => entry.Tags?.find((t) => t.Key === key)?.Value;
          const keys = (tag(VERIFY_ENVIRONMENT_TAGS.keys) ?? "").split(" ").filter(Boolean);
          const count = Number(tag(VERIFY_ENVIRONMENT_TAGS.keyCount));
          found.push({
            environment,
            keys,
            keyCount: Number.isSafeInteger(count) ? count : undefined,
            lastChanged: entry.LastChangedDate ?? entry.CreatedDate,
          });
        }
        token = reply.NextToken;
      } while (token !== undefined);
      return found.sort((a, b) => a.environment.localeCompare(b.environment));
    },
    async loginNames(repo, environment) {
      const name = SECRET_NAMES.verifyEnvironment(repo, environment);
      let reply;
      try {
        // DescribeSecret only: its tags. The value is never read.
        reply = await client.send(new DescribeSecretCommand({ SecretId: name }));
      } catch (error) {
        if (errorName(error) === "ResourceNotFoundException") return [];
        throw failed(`describing ${name}`, error);
      }
      if (reply.DeletedDate !== undefined) return [];
      const tag = (key: string) => reply.Tags?.find((t) => t.Key === key)?.Value;
      const split = (value: string) => value.split(" ").filter(Boolean);
      const login = tag(VERIFY_ENVIRONMENT_TAGS.loginKeys);
      // Stored before the login tag: the names tag, which may have been cut, filtered.
      if (login === undefined) return loginNamesOf(split(tag(VERIFY_ENVIRONMENT_TAGS.keys) ?? ""));
      return loginNamesOf(split(login));
    },
    async state(repo, environment) {
      const name = SECRET_NAMES.verifyEnvironment(repo, environment);
      try {
        const reply = await client.send(new DescribeSecretCommand({ SecretId: name }));
        return reply.DeletedDate === undefined ? "stored" : "scheduled";
      } catch (error) {
        if (errorName(error) === "ResourceNotFoundException") return "missing";
        throw failed(`describing ${name}`, error);
      }
    },
    async remove(repo, environment, recoveryDays) {
      const name = SECRET_NAMES.verifyEnvironment(repo, environment);
      try {
        const reply = await client.send(
          new DeleteSecretCommand({ SecretId: name, RecoveryWindowInDays: recoveryDays }),
        );
        return {
          status: "scheduled",
          ...(reply.DeletionDate === undefined ? {} : { deletionDate: reply.DeletionDate }),
        };
      } catch (error) {
        if (errorName(error) === "ResourceNotFoundException") return { status: "missing" };
        if (isScheduledForDeletion(error)) return { status: "already-scheduled" };
        throw failed(`deleting ${name}`, error);
      }
    },
  };
}

/**
 * Verify environments under docker compose: one file each in `dir` (`secrets/verify/`), named
 * as `verifySecretFile` says, holding the same JSON as on AWS. Written atomically with mode 0600
 * in a directory of mode 0700, which each write sets. A removal deletes the file at once.
 */
export function secretsDirVerifyEnvStore(dir: string): VerifyEnvStore {
  const fileOf = (repo: string, environment: string) =>
    join(dir, verifySecretFile(repo, environment));
  // Only a missing file is "not there": any other error (EACCES, ENOTDIR) is a failure.
  const exists = (file: string) =>
    stat(file).then(
      () => true,
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      },
    );
  const names = async () => {
    try {
      return await readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  return {
    where: (repo, environment) => fileOf(repo, environment),
    async [putEnvironment](repo, environment, variables) {
      const file = fileOf(repo, environment);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // mkdir's mode applies only to a directory it makes: hold one that was there to 0700 too.
      await chmod(dir, 0o700);
      const existed = await exists(file);
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(variables), { mode: 0o600, flag: "wx" });
        await rename(temporary, file);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      return { outcome: existed ? "updated" : "created" };
    },
    async list(repo) {
      const prefix = verifySecretFile(repo, "x").slice(0, -1);
      const found: StoredVerifyEnvironment[] = [];
      for (const name of await names()) {
        if (!name.startsWith(prefix)) continue;
        const environment = name.slice(prefix.length);
        if (!VERIFY_ENVIRONMENT_NAME.test(environment)) continue;
        const file = join(dir, name);
        // Only the names are kept: the values are dropped as soon as they're parsed.
        let keys: string[];
        let lastChanged: Date;
        try {
          keys = Object.keys(parseVerifyEnvironmentValue(await readFile(file, "utf8")));
          // In here too: a file removed since it was read is skipped, not a failed list.
          lastChanged = (await stat(file)).mtime;
        } catch (error) {
          // Skipped, so the others still list. The message names the file, never its contents.
          found.push({
            environment,
            keys: [],
            keyCount: undefined,
            lastChanged: undefined,
            unreadable: `${file}: ${error instanceof Error ? error.message : "unreadable"}`,
          });
          continue;
        }
        found.push({
          environment,
          keys,
          keyCount: keys.length,
          lastChanged,
        });
      }
      return found.sort((a, b) => a.environment.localeCompare(b.environment));
    },
    async loginNames(repo, environment) {
      let text: string;
      try {
        text = await readFile(fileOf(repo, environment), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      // As `list`: only the names are kept, the values dropped as soon as they're parsed.
      return loginNamesOf(Object.keys(parseVerifyEnvironmentValue(text)));
    },
    async leftovers(repo) {
      // `put`'s temporary file, `<file>.<uuid>.tmp`, left when it was interrupted before rename.
      const prefix = verifySecretFile(repo, "x").slice(0, -1);
      return (await names())
        .filter((name) => {
          const match = /^(.+)\.[0-9a-f-]{36}\.tmp$/.exec(name);
          return (
            match?.[1]?.startsWith(prefix) === true &&
            VERIFY_ENVIRONMENT_NAME.test(match[1].slice(prefix.length))
          );
        })
        .map((name) => join(dir, name))
        .sort();
    },
    async state(repo, environment) {
      return (await exists(fileOf(repo, environment))) ? "stored" : "missing";
    },
    async remove(repo, environment) {
      const file = fileOf(repo, environment);
      const existed = await exists(file);
      await rm(file, { force: true });
      return existed ? { status: "removed" } : { status: "missing" };
    },
  };
}

/** An environment store's parts, `put` included. */
export type VerifyEnvStoreParts = Omit<VerifyEnvStore, typeof putEnvironment> & {
  put: VerifyEnvStore[typeof putEnvironment];
};

/**
 * An environment store from its parts, for a test's fake: the store writes only through the `put`
 * given here, which `putVerifyEnvironment` calls after its checks. Exported only from
 * `@lgtmoose/verify-environments/testing`.
 */
export function verifyEnvStoreOf({ put, ...rest }: VerifyEnvStoreParts): VerifyEnvStore {
  return { ...rest, [putEnvironment]: put };
}
