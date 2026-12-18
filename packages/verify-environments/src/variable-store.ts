import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DeleteSecretCommand, ListSecretsCommand } from "@aws-sdk/client-secrets-manager";
import {
  DeleteParameterCommand,
  GetParametersByPathCommand,
  PutParameterCommand,
} from "@aws-sdk/client-ssm";
import {
  SECRET_NAMES,
  VERIFY_ENVIRONMENT_KIND,
  VERIFY_ENVIRONMENT_NAME,
  VERIFY_ENVIRONMENT_TAGS,
  VERIFY_VARIABLE_NAME,
  verifyEnvironmentPrefix,
  verifySecretFile,
  verifySettingParameter,
  verifySettingPath,
  verifySettingRepoPath,
  verifyVariablePrefix,
} from "@lgtmoose/config";
import { CLI_CREDENTIALS_HINT, awsError, errorName, isScheduledForDeletion } from "./aws-errors.js";
import {
  storeSecret,
  type AwsVerifyEnvStoreOptions,
  type VerifyRemoveResult,
  type VerifySecretsSender,
} from "./env-store.js";

/**
 * A verify environment's variables stored one at a time (NIC-1910), beside the environment's own
 * secret (`VerifyEnvStore`, now the legacy way):
 *
 * - Settings, public values: on AWS one SSM Parameter Store `String` parameter each, at
 *   `/lgtmoose/verify/<owner>/<repo>/<environment>/<NAME>`; under docker compose one file each in
 *   a settings directory. Read and written with their values.
 * - Secrets: on AWS one Secrets Manager secret each, `lgtmoose/verify/<owner>/<repo>/<environment>/<NAME>`,
 *   tagged as a verify environment's with its name in `lgtmoose:variable`; under docker compose
 *   one file each. Listed by name only: nothing here reads a secret's value back, and only the
 *   control task reads one, when it prepares a run.
 *
 * `verify-variables.ts` checks a name against the other places before a store is asked to put it.
 */

/**
 * The key of a store's put (NIC-1913). The package doesn't export it, so code outside the
 * package writes a variable only through `putVerifyVariable`, which runs every refusal first. It
 * isn't `Symbol.for`, so a store and `putVerifyVariable` must come from the same copy of the package.
 */
export const putVariable: unique symbol = Symbol("putVariable");

/** One stored setting: a public value, so it's listed with its value. */
export interface StoredVerifySetting {
  environment: string;
  name: string;
  value: string;
  lastChanged: Date | undefined;
}

/** One stored secret variable: its name, never its value. */
export interface StoredVerifySecret {
  environment: string;
  name: string;
  lastChanged: Date | undefined;
}

export interface VerifySettingStore {
  /** Where one setting lives, for messages: a parameter's name and region, or a file. */
  where(repo: string, environment: string, name: string): string;
  /** One environment's settings, or with no environment every one of the repository's. */
  list(repo: string, environment?: string): Promise<StoredVerifySetting[]>;
  /** Creates or replaces one setting, unchecked: `putVerifyVariable` checks it first. */
  [putVariable](
    repo: string,
    environment: string,
    name: string,
    value: string,
  ): Promise<{ outcome: "created" | "updated" }>;
  /**
   * Under docker compose: the temporary files an interrupted `put` left for the repository, by
   * path, never read (NIC-1914). Not on AWS.
   */
  leftovers?(repo: string): Promise<string[]>;
  /** Deletes one setting at once: a setting is public, so nothing is kept to restore. */
  remove(
    repo: string,
    environment: string,
    name: string,
  ): Promise<{ status: "removed" | "missing" }>;
}

export interface VerifySecretStore {
  /** Where one secret variable lives, for messages: a secret's name and region, or a file. */
  where(repo: string, environment: string, name: string): string;
  /** One environment's secret variables by name, or with no environment every one of the repository's. */
  list(repo: string, environment?: string): Promise<StoredVerifySecret[]>;
  /**
   * Creates or replaces one secret variable, restoring it when a removal scheduled its deletion.
   * Unchecked: `putVerifyVariable` checks it first.
   */
  [putVariable](
    repo: string,
    environment: string,
    name: string,
    value: string,
  ): Promise<{ outcome: "created" | "updated" | "restored" }>;
  /**
   * Under docker compose: the temporary files an interrupted `put` left for the repository, by
   * path, never read: such a file holds a value (NIC-1914). Not on AWS.
   */
  leftovers?(repo: string): Promise<string[]>;
  remove(
    repo: string,
    environment: string,
    name: string,
    recoveryDays: number,
  ): Promise<VerifyRemoveResult>;
}

const byPlace = <T extends { environment: string; name: string }>(a: T, b: T) =>
  a.environment.localeCompare(b.environment) || a.name.localeCompare(b.name);

/** `environment/NAME` split, when it's exactly one of each. */
function splitPlace(rest: string): { environment: string; name: string } | undefined {
  const parts = rest.split("/");
  if (parts.length !== 2) return undefined;
  const [environment = "", name = ""] = parts;
  if (!VERIFY_ENVIRONMENT_NAME.test(environment) || !VERIFY_VARIABLE_NAME.test(name)) {
    return undefined;
  }
  return { environment, name };
}

type SsmCommand = DeleteParameterCommand | GetParametersByPathCommand | PutParameterCommand;

/** The subset of SSMClient the settings store uses, so tests can fake `send`. */
export interface VerifySettingsSender {
  send(command: SsmCommand): Promise<{
    Parameters?:
      | {
          Name?: string | undefined;
          Type?: string | undefined;
          Value?: string | undefined;
          LastModifiedDate?: Date | undefined;
        }[]
      | undefined;
    NextToken?: string | undefined;
    /** PutParameter's: 1 when it created the parameter. */
    Version?: number | undefined;
  }>;
}

/** Settings in SSM Parameter Store: `String` parameters, never `SecureString`. */
export function awsVerifySettingStore(
  client: VerifySettingsSender,
  region: string,
  options: AwsVerifyEnvStoreOptions = {},
): VerifySettingStore {
  const hint = options.credentialsHint ?? CLI_CREDENTIALS_HINT;
  const failed = (what: string, error: unknown) =>
    awsError("Systems Manager Parameter Store", region, what, error, hint);
  return {
    where: (repo, environment, name) =>
      `${verifySettingParameter(repo, environment, name)} (${region})`,
    async list(repo, environment) {
      const path =
        environment === undefined
          ? verifySettingRepoPath(repo)
          : verifySettingPath(repo, environment);
      const found: StoredVerifySetting[] = [];
      let token: string | undefined;
      do {
        let reply;
        try {
          reply = await client.send(
            new GetParametersByPathCommand({
              Path: path,
              Recursive: environment === undefined,
              ...(token === undefined ? {} : { NextToken: token }),
            }),
          );
        } catch (error) {
          throw failed(`listing ${path}/`, error);
        }
        for (const parameter of reply.Parameters ?? []) {
          // Only a String parameter is a setting: anything else under the path isn't ours.
          if (parameter.Type !== "String" || !parameter.Name?.startsWith(`${path}/`)) continue;
          const rest = parameter.Name.slice(path.length + 1);
          const place =
            environment === undefined ? splitPlace(rest) : splitPlace(`${environment}/${rest}`);
          if (place === undefined) continue;
          found.push({
            ...place,
            value: parameter.Value ?? "",
            lastChanged: parameter.LastModifiedDate,
          });
        }
        token = reply.NextToken;
      } while (token !== undefined);
      return found.sort(byPlace);
    },
    async [putVariable](repo, environment, name, value) {
      const parameter = verifySettingParameter(repo, environment, name);
      try {
        const { Version } = await client.send(
          new PutParameterCommand({
            Name: parameter,
            Value: value,
            Type: "String",
            Overwrite: true,
            Description: `Verify setting for ${repo.toLowerCase()} "${environment}": a public value.`,
          }),
        );
        return { outcome: Version === 1 ? "created" : "updated" };
      } catch (error) {
        throw failed(`storing ${parameter}`, error);
      }
    },
    async remove(repo, environment, name) {
      const parameter = verifySettingParameter(repo, environment, name);
      try {
        await client.send(new DeleteParameterCommand({ Name: parameter }));
        return { status: "removed" };
      } catch (error) {
        if (errorName(error) === "ParameterNotFound") return { status: "missing" };
        throw failed(`deleting ${parameter}`, error);
      }
    },
  };
}

/** The tags on one secret variable: what it is for, never its value. */
export function verifySecretVariableTags(
  repo: string,
  environment: string,
  name: string,
): { Key: string; Value: string }[] {
  return [
    { Key: VERIFY_ENVIRONMENT_TAGS.app, Value: "lgtmoose" },
    // The environments' own kind, so what's granted on verify environments covers these too.
    { Key: VERIFY_ENVIRONMENT_TAGS.kind, Value: VERIFY_ENVIRONMENT_KIND },
    { Key: VERIFY_ENVIRONMENT_TAGS.repo, Value: repo.toLowerCase() },
    { Key: VERIFY_ENVIRONMENT_TAGS.environment, Value: environment },
    { Key: VERIFY_ENVIRONMENT_TAGS.variable, Value: name },
  ];
}

/** Secret variables in Secrets Manager, one secret each, listed from names and tags only. */
export function awsVerifySecretStore(
  client: VerifySecretsSender,
  region: string,
  options: AwsVerifyEnvStoreOptions = {},
): VerifySecretStore {
  const hint = options.credentialsHint ?? CLI_CREDENTIALS_HINT;
  const failed = (what: string, error: unknown) =>
    awsError("Secrets Manager", region, what, error, hint);
  return {
    where: (repo, environment, name) =>
      `${SECRET_NAMES.verifyVariable(repo, environment, name)} (${region})`,
    async list(repo, environment) {
      const prefix =
        environment === undefined
          ? verifyEnvironmentPrefix(repo)
          : verifyVariablePrefix(repo, environment);
      const found: StoredVerifySecret[] = [];
      let token: string | undefined;
      do {
        let reply;
        try {
          reply = await client.send(
            new ListSecretsCommand({
              Filters: [
                { Key: "name", Values: [prefix] },
                { Key: "tag-key", Values: [VERIFY_ENVIRONMENT_TAGS.variable] },
              ],
              ...(token === undefined ? {} : { NextToken: token }),
            }),
          );
        } catch (error) {
          throw failed(`listing ${prefix}*`, error);
        }
        for (const entry of reply.SecretList ?? []) {
          // The name filter isn't a strict prefix match (it ignores case, and matches words
          // inside a name), and ListSecrets leaves out a secret scheduled for deletion anyway.
          if (!entry.Name?.startsWith(prefix) || entry.DeletedDate !== undefined) continue;
          const rest = entry.Name.slice(verifyEnvironmentPrefix(repo).length);
          const place = splitPlace(rest);
          if (place === undefined) continue;
          const tag = (key: string) => entry.Tags?.find((t) => t.Key === key)?.Value;
          // Only what the store wrote: the kind, and the variable's own name.
          if (
            tag(VERIFY_ENVIRONMENT_TAGS.kind) !== VERIFY_ENVIRONMENT_KIND ||
            tag(VERIFY_ENVIRONMENT_TAGS.variable) !== place.name
          ) {
            continue;
          }
          found.push({ ...place, lastChanged: entry.LastChangedDate ?? entry.CreatedDate });
        }
        token = reply.NextToken;
      } while (token !== undefined);
      return found.sort(byPlace);
    },
    async [putVariable](repo, environment, name, value) {
      return storeSecret(client, region, hint, {
        name: SECRET_NAMES.verifyVariable(repo, environment, name),
        value,
        tags: verifySecretVariableTags(repo, environment, name),
        description:
          `Verify secret ${name} of "${environment}" for ${repo.toLowerCase()}: a test or ` +
          "staging value only. Read only by the verify runner.",
      });
    },
    async remove(repo, environment, name, recoveryDays) {
      const secret = SECRET_NAMES.verifyVariable(repo, environment, name);
      try {
        const reply = await client.send(
          new DeleteSecretCommand({ SecretId: secret, RecoveryWindowInDays: recoveryDays }),
        );
        return {
          status: "scheduled",
          ...(reply.DeletionDate === undefined ? {} : { deletionDate: reply.DeletionDate }),
        };
      } catch (error) {
        if (errorName(error) === "ResourceNotFoundException") return { status: "missing" };
        if (isScheduledForDeletion(error)) return { status: "already-scheduled" };
        throw failed(`deleting ${secret}`, error);
      }
    },
  };
}

/** Only a missing file or directory is "not there": any other error is a failure. */
function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function entries(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

/**
 * One variable per file under docker compose: `<root>/<environment's file name>/<NAME>`, holding
 * the value as written. The environment's file name is its secret's, as `verifySecretFile` says.
 * Written atomically with mode 0600, in directories of mode 0700.
 */
function fileVariables(root: string) {
  const dirOf = (repo: string, environment: string) =>
    join(root, verifySecretFile(repo, environment));
  /** The variable's file; throws for a name that isn't a variable's, so no path is ever built from one. */
  const fileOf = (repo: string, environment: string, name: string) => {
    if (!VERIFY_VARIABLE_NAME.test(name)) throw new Error("not a verify variable name");
    return join(dirOf(repo, environment), name);
  };
  const exists = (file: string) =>
    stat(file).then(
      () => true,
      (error: unknown) => {
        if (missing(error)) return false;
        throw error;
      },
    );
  /** The repository's environments that have a directory here. */
  const environmentsOf = async (repo: string) => {
    const prefix = verifySecretFile(repo, "x").slice(0, -1);
    return (await entries(root))
      .filter((entry) => entry.startsWith(prefix))
      .map((entry) => entry.slice(prefix.length))
      .filter((name) => VERIFY_ENVIRONMENT_NAME.test(name));
  };
  return {
    fileOf,
    /** Each variable's environment, name and file, never reading one. */
    async list(repo: string, environment: string | undefined) {
      const environments = environment === undefined ? await environmentsOf(repo) : [environment];
      const found: { environment: string; name: string; file: string }[] = [];
      for (const each of environments) {
        for (const name of await entries(dirOf(repo, each))) {
          if (!VERIFY_VARIABLE_NAME.test(name)) continue;
          found.push({ environment: each, name, file: join(dirOf(repo, each), name) });
        }
      }
      return found.sort(byPlace);
    },
    async put(repo: string, environment: string, name: string, value: string) {
      const file = fileOf(repo, environment, name);
      const dir = dirOf(repo, environment);
      for (const each of [root, dir]) {
        await mkdir(each, { recursive: true, mode: 0o700 });
        // mkdir's mode applies only to a directory it makes: hold one that was there to 0700 too.
        await chmod(each, 0o700);
      }
      const existed = await exists(file);
      // Not a name `list` takes: a variable's name has no `.`.
      const temporary = join(dir, `.${name}.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, value, { mode: 0o600, flag: "wx" });
        await rename(temporary, file);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      return existed;
    },
    /** `put`'s temporary files, `.<NAME>.<uuid>.tmp`, left when it was interrupted before rename. */
    async leftovers(repo: string) {
      const found: string[] = [];
      for (const environment of await environmentsOf(repo)) {
        for (const entry of await entries(dirOf(repo, environment))) {
          const match = /^\.(.+)\.[0-9a-f-]{36}\.tmp$/.exec(entry);
          if (match?.[1] !== undefined && VERIFY_VARIABLE_NAME.test(match[1])) {
            found.push(join(dirOf(repo, environment), entry));
          }
        }
      }
      return found.sort();
    },
    async remove(repo: string, environment: string, name: string) {
      const file = fileOf(repo, environment, name);
      const existed = await exists(file);
      await rm(file, { force: true });
      return existed;
    },
  };
}

/** Settings under docker compose: one file each in `dir` (a settings directory beside the compose files). */
export function settingsDirVerifySettingStore(dir: string): VerifySettingStore {
  const files = fileVariables(dir);
  return {
    where: (repo, environment, name) => files.fileOf(repo, environment, name),
    async list(repo, environment) {
      const found: StoredVerifySetting[] = [];
      for (const { file, ...place } of await files.list(repo, environment)) {
        let value: string;
        let lastChanged: Date;
        try {
          value = await readFile(file, "utf8");
          lastChanged = (await stat(file)).mtime;
        } catch (error) {
          // Removed since it was listed.
          if (missing(error)) continue;
          throw error;
        }
        found.push({ ...place, value, lastChanged });
      }
      return found;
    },
    async [putVariable](repo, environment, name, value) {
      return { outcome: (await files.put(repo, environment, name, value)) ? "updated" : "created" };
    },
    leftovers: (repo) => files.leftovers(repo),
    async remove(repo, environment, name) {
      return { status: (await files.remove(repo, environment, name)) ? "removed" : "missing" };
    },
  };
}

/**
 * Secret variables under docker compose: one file each under `variables/` in `dir`, the
 * `secrets/verify/` directory the environments' files are in. Listed from the file names only;
 * a removal deletes the file at once.
 */
export function secretsDirVerifySecretStore(dir: string): VerifySecretStore {
  // No environment's file is named `variables`: each starts with `lgtmoose__`.
  const files = fileVariables(join(dir, "variables"));
  return {
    where: (repo, environment, name) => files.fileOf(repo, environment, name),
    async list(repo, environment) {
      const found: StoredVerifySecret[] = [];
      for (const { file, ...place } of await files.list(repo, environment)) {
        let lastChanged: Date;
        try {
          lastChanged = (await stat(file)).mtime;
        } catch (error) {
          if (missing(error)) continue;
          throw error;
        }
        found.push({ ...place, lastChanged });
      }
      return found;
    },
    async [putVariable](repo, environment, name, value) {
      return { outcome: (await files.put(repo, environment, name, value)) ? "updated" : "created" };
    },
    leftovers: (repo) => files.leftovers(repo),
    async remove(repo, environment, name) {
      return { status: (await files.remove(repo, environment, name)) ? "removed" : "missing" };
    },
  };
}

/** A setting store's parts, `put` included. */
export type VerifySettingStoreParts = Omit<VerifySettingStore, typeof putVariable> & {
  put: VerifySettingStore[typeof putVariable];
};

/** A secret store's parts, `put` included. */
export type VerifySecretStoreParts = Omit<VerifySecretStore, typeof putVariable> & {
  put: VerifySecretStore[typeof putVariable];
};

/**
 * A setting store from its parts, for a test's fake: the store writes only through the `put`
 * given here, which `putVerifyVariable` calls after its checks. Exported only from
 * `@lgtmoose/verify-environments/testing`.
 */
export function verifySettingStoreOf({
  put,
  ...rest
}: VerifySettingStoreParts): VerifySettingStore {
  return { ...rest, [putVariable]: put };
}

/**
 * A secret store from its parts, for a test's fake: the store writes only through the `put`
 * given here, which `putVerifyVariable` calls after its checks. Exported only from
 * `@lgtmoose/verify-environments/testing`.
 */
export function verifySecretStoreOf({ put, ...rest }: VerifySecretStoreParts): VerifySecretStore {
  return { ...rest, [putVariable]: put };
}
