import { createHash, randomBytes } from "node:crypto";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PERSON_SECRET_PREFIX, personAccountOrder } from "@lgtmoose/config";
import type { CredentialSecrets } from "../credentials.js";

/**
 * Secrets for the docker compose deployment (NIC-843): one file per secret in a directory the
 * runner alone mounts, in place of Secrets Manager. A secret's file is its Secrets Manager name
 * with `/` written as `__` (Docker secrets can't hold a `/`): `lgtmoose/github-app` is
 * `lgtmoose__github-app`. Values are never logged.
 */

/** The file a secret name is kept in, inside `dir`. */
export function secretFile(dir: string, name: string): string {
  const file = name.replaceAll("/", "__");
  if (!/^[A-Za-z0-9._-]+$/.test(file) || file.startsWith(".")) {
    throw new Error(`Not a secret name: ${name}`);
  }
  return join(dir, file);
}

/** Reads a secret's value, or undefined when there's no file. */
export async function readSecretFile(dir: string, name: string): Promise<string | undefined> {
  try {
    return (await readFile(secretFile(dir, name), "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * A secret's file is there but the runner can't read it: most often one written on the host
 * (`lgtmoose auth claude --mine --secrets-dir`) and not yet `chown 10001`. The message names the
 * file, never its value.
 */
export class SecretUnreadableError extends Error {
  override readonly name = "SecretUnreadable";
  constructor(file: string, code: string) {
    super(
      `${file} is there but this process (uid ${process.getuid?.() ?? "?"}) can't read it (${code}): chown 10001 it and its directory.`,
    );
  }
}

const UNREADABLE = new Set(["EACCES", "EPERM"]);

function version(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

/** A person's credential's auth method from its `.auth` file; undefined when there's none. */
export async function readAuthFile(file: string): Promise<string | undefined> {
  try {
    const auth = (await readFile(file, "utf8")).trim();
    return auth === "" ? undefined : auth;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== undefined && UNREADABLE.has(code)) throw new SecretUnreadableError(file, code);
    if (code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * The credential broker's view of the secrets directory (`CredentialSecrets`). A secret's
 * version is a hash of its value, so the broker's "unchanged since the lease was taken" check
 * holds as with Secrets Manager. A write replaces the file atomically (write, then rename), so a
 * sandbox starting meanwhile reads the old value or the new one, never half of either.
 */
export function fileCredentialSecrets(
  dir: string,
  options: {
    /**
     * Where people's own tokens (`lgtmoose/person/*`, NIC-1230) are, when not in `dir`: the
     * subdirectory the dashboard shares for its token form (NIC-1231), so the dashboard never
     * mounts the rest of the secrets.
     */
    personDir?: string;
  } = {},
): CredentialSecrets {
  const dirFor = (secretId: string) =>
    options.personDir !== undefined && secretId.startsWith(PERSON_SECRET_PREFIX)
      ? options.personDir
      : dir;
  return {
    async describe(secretId) {
      const file = secretFile(dirFor(secretId), secretId);
      try {
        const [value, info] = await Promise.all([readFile(file, "utf8"), stat(file)]);
        // A person's credential's auth method is beside it, in `<file>.auth` (the CLI and the
        // dashboard write it), as a tag is on Secrets Manager.
        const person = secretId.startsWith(PERSON_SECRET_PREFIX);
        const auth = person ? await readAuthFile(`${file}.auth`) : undefined;
        // The method's file is written before the value: the later of the two is the last change.
        const authSince = person
          ? await stat(`${file}.auth`).then(
              (beside) => beside.mtime,
              () => undefined,
            )
          : undefined;
        // The account's place, beside it too. Unread, its number counts.
        const order = person
          ? personAccountOrder(await readFile(`${file}.order`, "utf8").catch(() => undefined))
          : undefined;
        const changedAt =
          authSince !== undefined && authSince > info.mtime ? authSince : info.mtime;
        return {
          exists: true,
          deleting: false,
          currentVersion: version(value.trim()),
          currentSince: info.mtime,
          changedAt,
          ...(auth === undefined ? {} : { auth }),
          ...(order === undefined ? {} : { order }),
          // Written with each store by the person, never with a refresh (`write`).
          ...(authSince === undefined ? {} : { personStoredAt: authSince }),
        };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== undefined && UNREADABLE.has(code)) throw new SecretUnreadableError(file, code);
        if (code !== "ENOENT") throw error;
        return {
          exists: false,
          deleting: false,
          currentVersion: undefined,
          currentSince: undefined,
        };
      }
    },
    async read(secretId) {
      const value = await readSecretFile(dirFor(secretId), secretId);
      if (value === undefined) throw new Error(`No secret ${secretId} in the secrets directory.`);
      return value;
    },
    async readCurrent(secretId) {
      const value = await readSecretFile(dirFor(secretId), secretId);
      if (value === undefined) throw new Error(`No secret ${secretId} in the secrets directory.`);
      return { value, versionId: version(value.trim()) };
    },
    async write(secretId, value) {
      const file = secretFile(dirFor(secretId), secretId);
      const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
      await writeFile(temporary, value, { mode: 0o600 });
      await rename(temporary, file);
      return version(value.trim());
    },
  };
}
