import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Secrets under Docker Compose (NIC-1921): one file per secret in a directory, `/run/secrets` for
 * Docker secrets, in place of Secrets Manager. Each `*_SECRET_ARN` variable holds the secret's file
 * name, and `fileSecretReader` is the `readSecret` the Lambdas get from `secretReader`. Copied from
 * the reviewer's local mode (`apps/control/src/local/secrets.ts`); values are never logged.
 */

/** The longest secret name read. Real names are short, such as `coworker-chat`. */
export const MAX_SECRET_NAME_LENGTH = 128;

/**
 * The file a secret is kept in, inside `dir`. Only a plain file name is a secret's name: one with a
 * path separator or a leading dot (so also `.` and `..`) is refused, so no name reads outside `dir`.
 * A name is also at most `MAX_SECRET_NAME_LENGTH` characters. The error doesn't quote the name: a
 * secret's value set in a `*_SECRET_ARN` variable by mistake would be refused here, and must not
 * reach the logs. A long token made only of name characters is refused by its length, so it never
 * reaches a read error that names the file.
 */
export function secretFile(dir: string, name: string): string {
  if (
    !/^[A-Za-z0-9._-]+$/.test(name) ||
    name.startsWith(".") ||
    name.length > MAX_SECRET_NAME_LENGTH
  ) {
    throw new Error(
      "Not a secret name: a *_SECRET_ARN variable must hold a secret's file name, such as coworker-chat.",
    );
  }
  return join(dir, name);
}

/** Read errors that mean the file is there but this process may not read it. */
const UNREADABLE = new Set(["EACCES", "EPERM"]);

/**
 * A secret's file couldn't be read. For `EACCES` or `EPERM` the file is there but this process may
 * not read it, as for a file written on the host and not given to the container's user; any other
 * code is said as it is. The message names the file and the error's code, never the value.
 */
export class SecretUnreadableError extends Error {
  override readonly name = "SecretUnreadable";
  constructor(file: string, code: string) {
    super(
      UNREADABLE.has(code)
        ? `The secret file ${file} is there, but this process may not read it (${code}).`
        : `The secret file ${file} couldn't be read (${code}).`,
    );
  }
}

/** How a file is read: `readFile`, or a fake in tests. */
export type ReadText = (file: string, encoding: "utf8") => Promise<string>;

/**
 * Reads secrets from files in `dir`, by name, trimmed. A missing file reads as undefined, as a
 * secret with no value does on Secrets Manager, so the caller's own "has no value" error applies.
 * Any other failure throws `SecretUnreadableError`, which names the file only.
 */
export function fileSecretReader(
  dir: string,
  read: ReadText = readFile,
): (name: string) => Promise<string | undefined> {
  return async (name) => {
    const file = secretFile(dir, name);
    try {
      return (await read(file, "utf8")).trim();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return undefined;
      throw new SecretUnreadableError(file, code ?? "unknown error");
    }
  };
}
