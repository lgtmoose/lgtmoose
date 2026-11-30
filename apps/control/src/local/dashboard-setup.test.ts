import type * as FsPromises from "node:fs/promises";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Every path `writeFile` was called with, to check the key file is never written in place.
const written: string[] = [];
// Set to make `link` fail as on a filesystem without hard links.
let linkError: string | undefined;
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    writeFile: (async (path: unknown, ...rest: unknown[]) => {
      written.push(String(path));
      return (actual.writeFile as (...args: unknown[]) => Promise<void>)(path, ...rest);
    }) as typeof actual.writeFile,
    link: (async (...args: Parameters<typeof actual.link>) => {
      if (linkError !== undefined) {
        throw Object.assign(new Error(linkError), { code: linkError });
      }
      return actual.link(...args);
    }) as typeof actual.link,
  };
});

const { signingKey } = await import("./dashboard-setup.js");

describe("signingKey", () => {
  afterEach(() => {
    written.length = 0;
    linkError = undefined;
  });

  // A start that finds the file while another is still writing it would read an empty key
  // ("The dashboard signing key is too short"). So the key file only ever appears whole: it's
  // written under another name and linked into place.
  it("never writes the key file in place", async () => {
    const secrets = await mkdtemp(join(tmpdir(), "lgtmoose-dashboard-secrets-"));
    try {
      const key = await signingKey(secrets);
      expect(key.length).toBeGreaterThanOrEqual(32);
      const file = join(secrets, "lgtmoose__dashboard-signing-key");
      expect(written.length).toBeGreaterThan(0);
      expect(written).not.toContain(file);
    } finally {
      await rm(secrets, { recursive: true, force: true });
    }
  });

  it("falls back to an exclusive create where there are no hard links", async () => {
    const secrets = await mkdtemp(join(tmpdir(), "lgtmoose-dashboard-secrets-"));
    linkError = "EPERM";
    try {
      const key = await signingKey(secrets);
      expect(key.length).toBeGreaterThanOrEqual(32);
      expect((await signingKey(secrets)).equals(key)).toBe(true);
      expect((await readdir(secrets)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      await rm(secrets, { recursive: true, force: true });
    }
  });
});
