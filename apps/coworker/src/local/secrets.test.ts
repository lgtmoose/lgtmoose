import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { fileSecretReader, secretFile, SecretUnreadableError } from "./secrets.js";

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
      "The secret file /run/secrets/coworker-chat is there, but this process can't read it (EACCES).",
    );
    // A directory where the file should be, or any other failure, fails the same way.
    const dir = await mkdtemp(join(tmpdir(), "coworker-secrets-"));
    await expect(fileSecretReader(join(dir, ".."))(dir.split("/").pop()!)).rejects.toThrow(
      "(EISDIR)",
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
