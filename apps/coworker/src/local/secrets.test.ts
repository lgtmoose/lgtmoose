import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  fileSecretReader,
  MAX_SECRET_NAME_LENGTH,
  secretFile,
  SecretUnreadableError,
} from "./secrets.js";

describe("secrets from files under Compose (NIC-1921)", () => {
  it("reads a secret by its file name, trimmed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "coworker-secrets-"));
    await writeFile(join(dir, "coworker-chat"), '{"slack":{}}\n');
    expect(await fileSecretReader(dir)("coworker-chat")).toBe('{"slack":{}}');
  });

  it("reads a missing file as a secret with no value", async () => {
    const dir = await mkdtemp(join(tmpdir(), "coworker-secrets-"));
    expect(await fileSecretReader(dir)("coworker-grant-key")).toBeUndefined();
  });

  it("names a file it can't read, and never its value", async () => {
    const denied = Object.assign(new Error("EACCES: permission denied, open 'x' value-xyz"), {
      code: "EACCES",
    });
    const read = fileSecretReader("/run/secrets", async () => {
      throw denied;
    });
    const error = await read("coworker-chat").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SecretUnreadableError);
    expect((error as Error).message).toBe(
      "The secret file /run/secrets/coworker-chat is there, but this process may not read it (EACCES).",
    );
    // Any other failure names the file and its code, without saying the file is there.
    const dir = await mkdtemp(join(tmpdir(), "coworker-secrets-"));
    await writeFile(join(dir, "coworker-chat"), "{}");
    const notDir = await fileSecretReader(join(dir, "coworker-chat"))("coworker-db")
      .then(() => undefined)
      .catch((caught: unknown) => caught);
    expect(notDir).toBeInstanceOf(SecretUnreadableError);
    expect((notDir as Error).message).toBe(
      `The secret file ${join(dir, "coworker-chat", "coworker-db")} couldn't be read (ENOTDIR).`,
    );
  });

  it("never quotes a refused name, which could be a secret's value set by mistake", async () => {
    const value = '{"slack":{"botToken":"xoxb-secret-value"}}';
    const error = await fileSecretReader("/run/secrets")(value).catch((caught: unknown) => caught);
    expect((error as Error).message).not.toContain("xoxb");
    expect((error as Error).message).toContain("Not a secret name");
    // A long token made only of name characters is refused by its length, before any read could
    // fail with ENAMETOOLONG and name the file.
    const token = "eyJhbGciOiJIUzI1NiJ9." + "a".repeat(300);
    const long = await fileSecretReader("/run/secrets", async () => {
      throw Object.assign(new Error("too long"), { code: "ENAMETOOLONG" });
    })(token).catch((caught: unknown) => caught);
    expect((long as Error).message).toContain("Not a secret name");
    expect((long as Error).message).not.toContain("eyJ");
    expect(secretFile("/run/secrets", "a".repeat(MAX_SECRET_NAME_LENGTH))).toBe(
      `/run/secrets/${"a".repeat(MAX_SECRET_NAME_LENGTH)}`,
    );
  });

  it("refuses a name that would read outside the directory, before reading anything", async () => {
    let reads = 0;
    const read = fileSecretReader("/run/secrets", async () => {
      reads += 1;
      return "value";
    });
    for (const name of ["", ".", "..", "../etc/passwd", "a/b", "/etc/passwd", ".hidden", "a\\b"]) {
      expect(() => secretFile("/run/secrets", name)).toThrow("Not a secret name");
      await expect(read(name)).rejects.toThrow("Not a secret name");
    }
    expect(reads).toBe(0);
    expect(secretFile("/run/secrets", "coworker-db.json")).toBe("/run/secrets/coworker-db.json");
  });
});
